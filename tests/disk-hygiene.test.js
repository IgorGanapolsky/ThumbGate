'use strict';

// ~/.thumbgate disk report and safe cleanup (scripts/disk-hygiene.js, `thumbgate doctor --disk/--clean/--dry-run`).
// Every case runs against a synthetic HOME under the OS temp dir; the real ~/.thumbgate is never read or touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  cleanDisk,
  diskReport,
  formatCleanResult,
  formatDiskReport,
  planCleanup,
} = require('../scripts/disk-hygiene');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const PKG_VERSION = require('../package.json').version;

// A runtime whose CLI answers the runtime updater's real self-test (version, gate-check, cursor-gate).
const HEALTHY_CLI = [
  "'use strict';",
  "const v = require('../package.json').version;",
  "try { require('fs').readFileSync(0); } catch (_) { /* no stdin */ }",
  "const cmd = process.argv[2];",
  "if (cmd === 'version') { console.log(v); process.exit(0); }",
  "if (cmd === 'gate-check') { console.log('{}'); process.exit(0); }",
  "if (cmd === 'cursor-gate') { console.log(JSON.stringify({ permission: 'allow' })); process.exit(0); }",
  'process.exit(2);',
].join('\n');
const BROKEN_CLI = "'use strict';\nprocess.exit(1);\n";

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeRuntime(dir, version, cli = HEALTHY_CLI, padBytes = 0) {
  const pkg = path.join(dir, 'node_modules', 'thumbgate');
  write(path.join(pkg, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  write(path.join(pkg, 'bin', 'cli.js'), cli);
  if (padBytes) write(path.join(pkg, 'blob.bin'), Buffer.alloc(padBytes));
}

/**
 * Synthetic ~/.thumbgate: active runtime (healthy, broken or missing), a runtime.prev rollback copy, desktop bundles
 * (stale file, stale unpacked folder, current, newer, unrecognized) and the local data that must always survive.
 */
function makeHome({ runtime = 'healthy', version = PKG_VERSION } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-disk-'));
  const root = path.join(home, '.thumbgate');
  if (runtime !== 'missing') writeRuntime(path.join(root, 'runtime'), version, runtime === 'broken' ? BROKEN_CLI : HEALTHY_CLI, 2048);
  writeRuntime(path.join(root, 'runtime.prev'), '1.50.1', HEALTHY_CLI, 4096);
  const desktop = path.join(root, 'desktop');
  write(path.join(desktop, 'thumbgate-claude-desktop-v1.50.1.mcpb'), Buffer.alloc(3000));
  write(path.join(desktop, 'thumbgate-claude-desktop-v1.60.0.mcpb', 'server', 'index.js'), Buffer.alloc(1000));
  write(path.join(desktop, `thumbgate-claude-desktop-v${version}.mcpb`), Buffer.alloc(500));
  write(path.join(desktop, 'thumbgate-claude-desktop-v999.0.0.mcpb'), Buffer.alloc(500));
  write(path.join(desktop, 'thumbgate-claude-desktop.mcpb'), Buffer.alloc(500));
  write(path.join(desktop, 'notes.txt'), 'keep');
  write(path.join(root, 'feedback-log.jsonl'), '{"signal":"up"}\n');
  write(path.join(root, 'memory-log.jsonl'), '{"m":1}\n');
  write(path.join(root, 'mcp-pins.json'), '{}');
  write(path.join(root, 'prevention-rules.md'), '# rules\n');
  write(path.join(root, 'rules', 'learned.json'), '[]');
  write(path.join(root, 'logs', 'daemon.log'), 'log\n');
  return { home, root, desktop, version };
}

function preserved(root) {
  return [
    'runtime/node_modules/thumbgate/package.json',
    'feedback-log.jsonl',
    'memory-log.jsonl',
    'mcp-pins.json',
    'prevention-rules.md',
    'rules/learned.json',
    'logs/daemon.log',
    'desktop/thumbgate-claude-desktop-v999.0.0.mcpb',
    'desktop/thumbgate-claude-desktop.mcpb',
    'desktop/notes.txt',
  ].filter((rel) => !fs.existsSync(path.join(root, rel)));
}

const STALE = ['thumbgate-claude-desktop-v1.50.1.mcpb', 'thumbgate-claude-desktop-v1.60.0.mcpb'];

test('report: total and top-level breakdown of the synthetic root', () => {
  const { home, root } = makeHome();
  try {
    const r = diskReport({ root, thresholdBytes: 1000 });
    assert.equal(r.exists, true);
    assert.ok(r.breakdown.runtime >= 2048);
    assert.ok(r.breakdown['runtime.prev'] >= 4096);
    assert.ok(r.breakdown.desktop >= 5500);
    assert.ok(r.breakdown.logs > 0);
    assert.equal(r.totalBytes, Object.values(r.breakdown).reduce((a, b) => a + b, 0));
    assert.equal(r.overThreshold, true);
    const rendered = formatDiskReport(r);
    assert.match(rendered, /`thumbgate doctor --clean --dry-run`/);
    assert.doesNotMatch(rendered, /npx thumbgate/);
    assert.equal(diskReport({ root }).overThreshold, false, 'a few KB stays under the 500 MB default');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('dry run reports reclaimable bytes and deletes nothing', () => {
  const { home, root, desktop } = makeHome();
  try {
    const before = diskReport({ root }).totalBytes;
    const r = cleanDisk({ root, packageVersion: PKG_VERSION, dryRun: true });
    assert.equal(r.dryRun, true);
    assert.deepEqual(r.candidates.map((c) => path.basename(c.path)).sort(), [...STALE, 'runtime.prev'].sort());
    assert.ok(r.reclaimableBytes >= 3000 + 1000 + 4096);
    assert.equal(r.reclaimedBytes, 0);
    assert.deepEqual(r.removed, []);
    assert.equal(diskReport({ root }).totalBytes, before);
    for (const name of STALE) assert.ok(fs.existsSync(path.join(desktop, name)));
    assert.ok(fs.existsSync(path.join(root, 'runtime.prev')));
    assert.match(formatCleanResult(r), /reclaimable .*nothing was removed/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('healthy runtime: clean prunes stale bundles and runtime.prev, keeps the active runtime and local data', () => {
  const { home, root, desktop, version } = makeHome();
  try {
    const plan = planCleanup({ root, packageVersion: PKG_VERSION });
    const r = cleanDisk({ root, packageVersion: PKG_VERSION });
    assert.deepEqual(r.errors, []);
    assert.equal(r.removed.length, 3);
    assert.equal(r.reclaimedBytes, plan.candidates.reduce((a, c) => a + c.bytes, 0));
    for (const name of STALE) assert.equal(fs.existsSync(path.join(desktop, name)), false, `${name} removed`);
    assert.equal(fs.existsSync(path.join(root, 'runtime.prev')), false);
    assert.ok(fs.existsSync(path.join(desktop, `thumbgate-claude-desktop-v${version}.mcpb`)), 'current bundle kept');
    assert.deepEqual(preserved(root), []);
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('.thumbgate-clean-')), [], 'no leftovers');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

for (const runtime of ['missing', 'broken']) {
  test(`${runtime} runtime: clean keeps runtime.prev (fail closed)`, () => {
    const { home, root, desktop } = makeHome({ runtime });
    try {
      const r = cleanDisk({ root, packageVersion: PKG_VERSION });
      assert.ok(fs.existsSync(path.join(root, 'runtime.prev', 'node_modules', 'thumbgate', 'package.json')));
      const skip = r.skipped.find((s) => path.basename(s.path) === 'runtime.prev');
      assert.equal(skip.reason, runtime === 'missing' ? 'runtime-missing' : 'runtime-unhealthy');
      assert.equal(r.removed.some((c) => c.kind === 'runtime-prev'), false);
      for (const name of STALE) assert.equal(fs.existsSync(path.join(desktop, name)), false);
      assert.deepEqual(preserved(root).filter((rel) => !rel.startsWith('runtime/')), []);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}

test('native regression: clean keeps runtime.prev when active better-sqlite3 fails and rollback loads', () => {
  const { home, root } = makeHome();
  try {
    write(path.join(root, 'runtime', 'node_modules', 'better-sqlite3', 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
    write(path.join(root, 'runtime', 'node_modules', 'better-sqlite3', 'index.js'), "const e = new Error('Could not locate the bindings file.'); e.code = 'ERR_DLOPEN_FAILED'; throw e;\n");
    write(path.join(root, 'runtime.prev', 'node_modules', 'better-sqlite3', 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
    write(path.join(root, 'runtime.prev', 'node_modules', 'better-sqlite3', 'index.js'), 'module.exports = class { prepare() { return { get() { return 1; } }; } close() {} };\n');
    const r = cleanDisk({ root, packageVersion: PKG_VERSION });
    assert.ok(fs.existsSync(path.join(root, 'runtime.prev', 'node_modules', 'thumbgate', 'package.json')));
    const skip = r.skipped.find((s) => path.basename(s.path) === 'runtime.prev');
    assert.equal(skip.reason, 'runtime-unhealthy');
    assert.equal(skip.detail, 'self-test-native');
    assert.equal(r.removed.some((c) => c.kind === 'runtime-prev'), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a running runtime update keeps runtime.prev', () => {
  const { home, root } = makeHome();
  try {
    write(path.join(root, 'runtime-auto-update.json'), JSON.stringify({ startedAt: Date.now(), finishedAt: 0 }));
    const r = cleanDisk({ root, packageVersion: PKG_VERSION });
    assert.ok(fs.existsSync(path.join(root, 'runtime.prev')));
    assert.equal(r.skipped.find((s) => path.basename(s.path) === 'runtime.prev').reason, 'update-in-progress');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('symlinks are never followed or removed', () => {
  const { home, root, desktop } = makeHome();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-outside-'));
  try {
    write(path.join(outside, 'old.mcpb'), Buffer.alloc(100));
    writeRuntime(path.join(outside, 'prev'), '1.0.0');
    fs.symlinkSync(path.join(outside, 'old.mcpb'), path.join(desktop, 'thumbgate-claude-desktop-v1.0.0.mcpb'));
    fs.rmSync(path.join(root, 'runtime.prev'), { recursive: true, force: true });
    fs.symlinkSync(path.join(outside, 'prev'), path.join(root, 'runtime.prev'));
    const r = cleanDisk({ root, packageVersion: PKG_VERSION });
    assert.ok(fs.lstatSync(path.join(desktop, 'thumbgate-claude-desktop-v1.0.0.mcpb')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(root, 'runtime.prev')).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(outside, 'old.mcpb')));
    assert.ok(fs.existsSync(path.join(outside, 'prev', 'node_modules', 'thumbgate', 'package.json')));
    assert.equal(r.skipped.filter((s) => s.reason === 'symlink').length, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

function runDoctor(home, args) {
  const r = spawnSync(process.execPath, [CLI, 'doctor', ...args], {
    cwd: home,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      THUMBGATE_NO_TELEMETRY: '1',
      THUMBGATE_NO_AUTO_UPDATE: '1',
      THUMBGATE_FEEDBACK_DIR: path.join(home, 'feedback'),
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test('CLI: doctor --clean --dry-run previews, doctor --clean removes', () => {
  const { home, root, desktop } = makeHome();
  try {
    const dry = runDoctor(home, ['--clean', '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.err);
    const preview = JSON.parse(dry.out);
    assert.equal(preview.disk.root, root);
    assert.equal(preview.clean.dryRun, true);
    assert.ok(preview.clean.reclaimableBytes > 0);
    for (const name of STALE) assert.ok(fs.existsSync(path.join(desktop, name)));
    assert.ok(fs.existsSync(path.join(root, 'runtime.prev')));

    const disk = runDoctor(home, ['--disk']);
    assert.equal(disk.status, 0, disk.err);
    assert.match(disk.out, /runtime\.prev/);

    const clean = runDoctor(home, ['--clean']);
    assert.equal(clean.status, 0, clean.err);
    assert.match(clean.out, /Clean: reclaimed /);
    for (const name of STALE) assert.equal(fs.existsSync(path.join(desktop, name)), false);
    assert.equal(fs.existsSync(path.join(root, 'runtime.prev')), false);
    assert.deepEqual(preserved(root), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
