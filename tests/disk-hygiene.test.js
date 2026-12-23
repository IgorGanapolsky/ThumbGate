'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDiskHygiene } = require('../scripts/disk-hygiene');

const CURRENT = '1.104.0';

function makeRoot(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-disk-hygiene-'));
  const root = path.join(home, '.thumbgate');
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root };
}

function put(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function addRuntime(root, version = CURRENT) {
  put(path.join(root, 'runtime', 'node_modules', 'thumbgate', 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  put(path.join(root, 'runtime', 'runtime.marker'), 'active');
}

function addPreviousRuntime(root, content = 'previous') {
  put(path.join(root, 'runtime.prev', 'runtime.marker'), content);
}

function healthySelfTest() {
  return { ok: true };
}

test('reports total bytes and the requested top-level directory breakdown', (t) => {
  const { root } = makeRoot(t);
  put(path.join(root, 'runtime', 'a'), 'run');
  put(path.join(root, 'runtime.prev', 'b'), 'old');
  put(path.join(root, 'desktop', 'c'), 'app');
  put(path.join(root, 'logs', 'd'), 'log');
  put(path.join(root, 'feedback-log.jsonl'), 'x');

  const result = runDiskHygiene({ rootDir: root, currentVersion: CURRENT });
  assert.equal(result.totalBytes, 13);
  assert.deepEqual(result.breakdownBytes, {
    runtime: 3,
    'runtime.prev': 3,
    desktop: 3,
    logs: 3,
    other: 1,
  });
  assert.equal(result.shouldReport, false);
  assert.equal(runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    reportThresholdBytes: 12,
  }).shouldReport, true);
  assert.equal(runDiskHygiene({ rootDir: root, currentVersion: CURRENT, disk: true }).shouldReport, true);
});

test('dry-run reports reclaimable bytes and leaves every candidate intact', (t) => {
  const { root } = makeRoot(t);
  addRuntime(root);
  addPreviousRuntime(root, 'prev!');
  const staleBundle = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.50.1.mcpb'), 'old!');
  let healthChecks = 0;

  const result = runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    clean: true,
    dryRun: true,
    selfTest: () => { healthChecks += 1; return healthySelfTest(); },
  });

  assert.equal(healthChecks, 1);
  assert.equal(result.reclaimableBytes, 9);
  assert.equal(result.reclaimedBytes, 0);
  assert.deepEqual(result.removedFiles, []);
  assert.equal(fs.existsSync(staleBundle), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime.prev')), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime', 'runtime.marker')), true);
});

test('clean prunes only older versioned bundles and runtime.prev after a healthy runtime check', (t) => {
  const { home, root } = makeRoot(t);
  addRuntime(root);
  addPreviousRuntime(root, 'previous copy');
  const stale = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.50.1.mcpb'), 'stale');
  const current = put(path.join(root, 'desktop', `thumbgate-claude-desktop-v${CURRENT}.mcpb`), 'current');
  const newer = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.105.0.mcpb'), 'newer');
  const unversioned = put(path.join(root, 'desktop', 'thumbgate-claude-desktop.mcpb'), 'latest');
  const next = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-next.mcpb'), 'next');
  const unrelated = put(path.join(root, 'desktop', 'unrelated-v1.0.0.mcpb'), 'unrelated');
  const ambiguous = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v01.50.1.mcpb'), 'ambiguous');
  const shortVersion = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.50.mcpb'), 'ambiguous');
  const staged = put(path.join(root, 'desktop', 'staging', 'thumbgate-claude-desktop-v1.50.1.mcpb'), 'staged');
  const outsideBundle = put(path.join(home, 'outside.mcpb'), 'outside');
  const symlinkBundle = path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.50.2.mcpb');
  fs.symlinkSync(outsideBundle, symlinkBundle);
  const feedback = put(path.join(root, 'feedback-log.jsonl'), 'feedback');
  const memory = put(path.join(root, 'memory-log.jsonl'), 'memory');
  const rules = put(path.join(root, 'prevention-rules.md'), 'rules');
  const pins = put(path.join(root, 'mcp-pins.json'), '{"pins":[]}');
  const log = put(path.join(root, 'logs', 'doctor.log'), 'log');
  let checkedPath;
  let checkedVersion;

  const result = runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    clean: true,
    selfTest: (runtimePath, version) => {
      checkedPath = runtimePath;
      checkedVersion = version;
      return healthySelfTest();
    },
  });

  assert.equal(checkedPath, path.join(root, 'runtime'));
  assert.equal(checkedVersion, CURRENT);
  assert.deepEqual(result.removedFiles.sort(), ['desktop/thumbgate-claude-desktop-v1.50.1.mcpb', 'runtime.prev']);
  assert.equal(result.reclaimedBytes, Buffer.byteLength('stale') + Buffer.byteLength('previous copy'));
  for (const preserved of [current, newer, unversioned, next, unrelated, ambiguous, shortVersion, staged, symlinkBundle, outsideBundle, feedback, memory, rules, pins, log, path.join(root, 'runtime', 'runtime.marker')]) {
    assert.equal(fs.existsSync(preserved), true, `${path.relative(root, preserved)} should remain`);
  }
  assert.equal(fs.lstatSync(symlinkBundle).isSymbolicLink(), true);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime.prev')), false);
});

test('preserves runtime.prev when the active runtime is missing', (t) => {
  const { root } = makeRoot(t);
  addPreviousRuntime(root, 'keep');
  let healthChecks = 0;

  const result = runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    clean: true,
    selfTest: () => { healthChecks += 1; return healthySelfTest(); },
  });

  assert.equal(healthChecks, 0);
  assert.equal(fs.existsSync(path.join(root, 'runtime.prev', 'runtime.marker')), true);
  assert.equal(result.reclaimedBytes, 0);
});

test('preserves runtime.prev when the active runtime health check fails', (t) => {
  const { root } = makeRoot(t);
  addRuntime(root);
  addPreviousRuntime(root, 'keep');

  const result = runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    clean: true,
    selfTest: () => ({ ok: false, reason: 'self-test-gate' }),
  });

  assert.equal(fs.existsSync(path.join(root, 'runtime.prev', 'runtime.marker')), true);
  assert.equal(result.reclaimedBytes, 0);
});

test('preserves runtime.prev when the active runtime path is a symlink', (t) => {
  const { home, root } = makeRoot(t);
  const activeTarget = path.join(home, 'active-runtime');
  put(path.join(activeTarget, 'node_modules', 'thumbgate', 'package.json'), JSON.stringify({ name: 'thumbgate', version: CURRENT }));
  fs.symlinkSync(activeTarget, path.join(root, 'runtime'), 'dir');
  addPreviousRuntime(root, 'keep');
  let healthChecks = 0;

  runDiskHygiene({
    rootDir: root,
    currentVersion: CURRENT,
    clean: true,
    selfTest: () => { healthChecks += 1; return healthySelfTest(); },
  });

  assert.equal(healthChecks, 0);
  assert.equal(fs.existsSync(path.join(root, 'runtime.prev', 'runtime.marker')), true);
  assert.equal(fs.existsSync(path.join(activeTarget, 'node_modules', 'thumbgate', 'package.json')), true);
});

test('preserves runtime.prev when it contains protected local state', (t) => {
  const { root } = makeRoot(t);
  addRuntime(root);
  addPreviousRuntime(root, 'keep');
  const protectedFiles = [
    put(path.join(root, 'runtime.prev', 'feedback-log.jsonl'), 'feedback'),
    put(path.join(root, 'runtime.prev', 'memory-log.jsonl'), 'memory'),
    put(path.join(root, 'runtime.prev', 'prevention-rules.md'), 'rules'),
    put(path.join(root, 'runtime.prev', 'mcp-pins.json'), '{"pins":[]}'),
  ];

  const result = runDiskHygiene({ rootDir: root, currentVersion: CURRENT, clean: true, selfTest: healthySelfTest });

  assert.equal(fs.existsSync(path.join(root, 'runtime.prev', 'runtime.marker')), true);
  for (const file of protectedFiles) assert.equal(fs.existsSync(file), true);
  assert.equal(result.reclaimedBytes, 0);
});

test('preserves all candidates when the current version is ambiguous', (t) => {
  const { root } = makeRoot(t);
  addRuntime(root);
  addPreviousRuntime(root, 'keep');
  const stale = put(path.join(root, 'desktop', 'thumbgate-claude-desktop-v1.50.1.mcpb'), 'stale');

  const result = runDiskHygiene({
    rootDir: root,
    currentVersion: '1.104',
    clean: true,
    selfTest: healthySelfTest,
  });

  assert.equal(fs.existsSync(stale), true);
  assert.equal(fs.existsSync(path.join(root, 'runtime.prev', 'runtime.marker')), true);
  assert.equal(result.reclaimedBytes, 0);
});

test('does not traverse a symlinked desktop directory or remove files outside the store', (t) => {
  const { home, root } = makeRoot(t);
  const outside = path.join(home, 'outside-desktop');
  const stale = put(path.join(outside, 'thumbgate-claude-desktop-v1.50.1.mcpb'), 'outside');
  fs.symlinkSync(outside, path.join(root, 'desktop'), 'dir');

  runDiskHygiene({ rootDir: root, currentVersion: CURRENT, clean: true, selfTest: healthySelfTest });

  assert.equal(fs.lstatSync(path.join(root, 'desktop')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(stale), true);
});
