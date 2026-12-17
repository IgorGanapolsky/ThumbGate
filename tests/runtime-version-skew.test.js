'use strict';

// Loop 2 of docs/decisions/2026-11-24-revenue-funnel-activation.md: old hook runtimes never
// self-upgrade, so fixes never reached them. Detect and report the gap; update only on request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cu = require('../scripts/check-update');

function fakeRuntime(version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runtime-'));
  if (version) {
    const pkgDir = path.join(dir, 'node_modules', 'thumbgate');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  }
  return dir;
}

test('isOlder compares semver triples and refuses junk', () => {
  assert.equal(cu.isOlder('1.39.1', '1.40.13'), true);
  assert.equal(cu.isOlder('1.40.13', '1.40.13'), false);
  assert.equal(cu.isOlder('2.0.0', '1.99.99'), false);
  assert.equal(cu.isOlder('unknown', '1.40.13'), false);
});

test('detectSkew flags an older cached runtime and ignores a missing one', () => {
  assert.deepEqual(cu.detectSkew({ currentVersion: '1.40.13', dir: fakeRuntime('1.39.1') }),
    { skewed: true, runtimeVersion: '1.39.1', currentVersion: '1.40.13' });
  assert.equal(cu.detectSkew({ currentVersion: '1.40.13', dir: fakeRuntime('1.40.13') }).skewed, false);
  assert.equal(cu.detectSkew({ currentVersion: '1.40.13', dir: fakeRuntime(null), settingsFiles: [] }).skewed, false);
});

test('the notice names both versions and the one update command', () => {
  const notice = cu.buildSkewNotice('1.39.1', '1.40.13');
  assert.match(notice, /v1\.39\.1/);
  assert.match(notice, /v1\.40\.13/);
  assert.ok(notice.includes(cu.UPDATE_COMMAND));
});

test('reportSkewOnce pings at most once per 24h and respects opt-out', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skew-state-'));
  const calls = [];
  const track = (eventType, metadata) => calls.push({ eventType, metadata });
  const skew = { skewed: true, runtimeVersion: '1.39.1', currentVersion: '1.40.13' };
  const t0 = Date.parse('2026-11-24T12:00:00Z');
  const on = { THUMBGATE_TELEMETRY: '1' };
  assert.equal(cu.reportSkewOnce({ skew, env: {}, now: t0 - 1, stateDir, track }), false, 'off by default');
  assert.equal(cu.reportSkewOnce({ skew, env: on, now: t0, stateDir, track }), true);
  assert.equal(cu.reportSkewOnce({ skew, env: on, now: t0 + 60_000, stateDir, track }), false);
  assert.equal(cu.reportSkewOnce({ skew, env: on, now: t0 + 25 * 3600_000, stateDir, track }), true);
  assert.equal(cu.reportSkewOnce({ skew, env: { ...on, THUMBGATE_NO_TELEMETRY: '1' }, now: t0 + 60 * 3600_000, stateDir, track }), false);
  assert.equal(cu.reportSkewOnce({ skew: { skewed: false }, env: {}, now: t0 + 90 * 3600_000, stateDir, track }), false);
  assert.deepEqual(calls.map((c) => c.eventType), ['runtime_version_skew', 'runtime_version_skew']);
  assert.deepEqual(calls[0].metadata, { runtimeVersion: '1.39.1', currentVersion: '1.40.13' });
});

test('refreshHookRuntime updates an existing runtime with npm and skips when none exists', () => {
  const runs = [];
  const dir = fakeRuntime('1.39.1');
  const res = cu.refreshHookRuntime({ dir, run: (cmd, args) => runs.push([cmd, ...args]) });
  assert.equal(res.refreshed, true);
  assert.deepEqual(runs[0].slice(0, 4), ['npm', 'install', '--prefix', dir]);
  assert.equal(runs[0][runs[0].length - 1], 'thumbgate@latest');

  const missing = path.join(os.tmpdir(), `tg-runtime-missing-${process.pid}-${Date.now()}`);
  assert.deepEqual(cu.refreshHookRuntime({ dir: missing, pinnedVersion: null, run: () => { throw new Error('must not run'); } }),
    { refreshed: false, reason: 'no-runtime' });

  // A runtime folder with a missing or broken manifest is still repaired.
  const broken = fakeRuntime(null);
  assert.equal(cu.refreshHookRuntime({ dir: broken, run: (cmd, args) => runs.push([cmd, ...args]) }).refreshed, true);
  assert.equal(runs[1][3], broken);

  const failed = cu.refreshHookRuntime({ dir, run: () => { throw new Error('offline'); } });
  assert.equal(failed.reason, 'install-failed');
});

test('the Windows npm launcher passes a path with %VAR% through literally, without cmd.exe', () => {
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-node-'));
  const nodePath = path.join(nodeDir, path.basename(process.execPath));
  // Windows may refuse symlinks without the privilege; a copy of node works everywhere.
  try { fs.symlinkSync(process.execPath, nodePath); } catch { fs.copyFileSync(process.execPath, nodePath); }
  const cliDir = path.join(nodeDir, 'node_modules', 'npm', 'bin');
  fs.mkdirSync(cliDir, { recursive: true });
  const out = path.join(nodeDir, 'argv.json');
  fs.writeFileSync(path.join(cliDir, 'npm-cli.js'),
    `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  const target = 'C:\\Users\\%USERNAME%\\.thumbgate\\runtime';
  cu.npmRunner('win32', nodePath)('npm', ['install', '--prefix', target]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ['install', '--prefix', target]);
});

// Loop 3: a first `thumbgate init` before 1.40.15 pinned every hook to its own version.
function fakeSettings(commands) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-settings-'));
  const file = path.join(dir, 'settings.local.json');
  fs.writeFileSync(file, JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: commands.map((command) => ({ type: 'command', command })) }],
      Stop: 'not-an-array',
    },
  }));
  return file;
}

const pinned = (v) => `[ -x "$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate" ] && exec x || exec npm "exec" "--package" "thumbgate@${v}" -- thumbgate gate-check`;

test('readPinnedHookVersion returns the oldest pinned hook version and ignores @latest and junk', () => {
  const file = fakeSettings([pinned('1.40.3'), pinned('1.39.1'), 'npx --yes --package thumbgate@latest -- thumbgate x', '"$HOME/.thumbgate/bin/thumbgate-hook" gate-check']);
  assert.equal(cu.readPinnedHookVersion([file, path.join(os.tmpdir(), 'missing-settings.json')]), '1.39.1');
  assert.equal(cu.readPinnedHookVersion([fakeSettings(['"$HOME/.thumbgate/bin/thumbgate-hook" gate-check'])]), null);
  const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bad-')), 's.json');
  fs.writeFileSync(bad, '{not json');
  assert.equal(cu.readPinnedHookVersion([bad]), null);
});

test('detectSkew reports pinned hooks when no runtime exists, and the runtime wins when it does', () => {
  const file = fakeSettings([pinned('1.39.1')]);
  assert.deepEqual(cu.detectSkew({ currentVersion: '1.40.15', dir: fakeRuntime(null), settingsFiles: [file] }),
    { skewed: true, runtimeVersion: '1.39.1', currentVersion: '1.40.15', source: 'pinned-hooks' });
  assert.equal(cu.detectSkew({ currentVersion: '1.40.15', dir: fakeRuntime('1.40.15'), settingsFiles: [file] }).skewed, false);
  assert.equal(cu.detectSkew({ currentVersion: '1.39.1', dir: fakeRuntime(null), settingsFiles: [file] }).skewed, false);
});

test('refreshHookRuntime creates the runtime folder when hooks are pinned, so the pin stops applying', () => {
  const runs = [];
  const missing = path.join(os.tmpdir(), `tg-runtime-pinned-${process.pid}-${Date.now()}`);
  const res = cu.refreshHookRuntime({ dir: missing, pinnedVersion: '1.39.1', run: (cmd, args) => runs.push([cmd, ...args]) });
  assert.equal(res.refreshed, true);
  assert.ok(fs.existsSync(missing));
  assert.deepEqual(runs[0].slice(0, 4), ['npm', 'install', '--prefix', missing]);
});

// Review, 12 Dec 2026: inside Claude Code the plugin said its hooks ran v1.93.0 (a leftover npm copy in
// ~/.thumbgate/runtime) and pointed at an npm update that cannot go past 1.93.0. Plugin hooks run from the plugin.
const { spawnSync } = require('node:child_process');
const PLUGIN_TEST_ROOT = path.join(__dirname, '..');
const PLUGIN_TEST_VERSION = require('../package.json').version;


function homeWithOldRuntime() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-msg-'));
  const pkg = path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.93.0' }));
  return home;
}

function initialize(home, extraEnv) {
  const res = spawnSync(process.execPath, [path.join(PLUGIN_TEST_ROOT, 'adapters', 'mcp', 'server-stdio.js')], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    env: { PATH: process.env.PATH, HOME: home, THUMBGATE_NO_AUTO_UPDATE: '1', THUMBGATE_NO_TELEMETRY: '1', ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
  const line = String(res.stdout).split('\n').find((l) => l.includes('"id":1'));
  return JSON.parse(line).result;
}

test('the plugin MCP server does not claim its hooks run an older ~/.thumbgate/runtime', () => {
  const home = homeWithOldRuntime();
  try {
    const plugin = initialize(home, { CLAUDE_PLUGIN_ROOT: PLUGIN_TEST_ROOT });
    assert.equal(plugin.serverInfo.version, PLUGIN_TEST_VERSION);
    assert.equal(plugin.instructions, undefined, 'no hook-version notice when running as the plugin');
    const npmCopy = initialize(home, {});
    assert.match(npmCopy.instructions, /run v1\.93\.0/, 'a non-plugin copy still reports a stale hook runtime');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctor names the plugin as the hook source and gives the plugin update command', () => {
  const { summarizeHookRuntime } = require('../scripts/agent-readiness');
  const home = homeWithOldRuntime();
  try {
    const summary = summarizeHookRuntime(home, PLUGIN_TEST_VERSION, { plugin: { active: true, source: 'plugin-copy' } });
    assert.equal(summary.stale, false);
    assert.equal(summary.drifted, false);
    assert.match(summary.recommendation, new RegExp(`Hooks run from the ThumbGate Claude Code plugin \\(${PLUGIN_TEST_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
    assert.match(summary.recommendation, /claude plugin update thumbgate@thumbgate-marketplace/);
    assert.doesNotMatch(summary.recommendation, /npx|self-update/);
    assert.match(summary.recommendation, /the plugin's hooks do not use it/);
    // Older hooks still in settings next to the plugin do run the runtime copy.
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'thumbgate@thumbgate-marketplace': [{ scope: 'user', installPath: PLUGIN_TEST_ROOT }] } }));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] } }));
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-proj-'));
    const legacy = summarizeHookRuntime(home, PLUGIN_TEST_VERSION, { plugin: { active: true, source: 'plugin-copy' }, projectRoot: project });
    fs.rmSync(project, { recursive: true, force: true });
    assert.equal(legacy.legacyHooks, true);
    assert.equal(legacy.stale, true);
    assert.match(legacy.recommendation, /still run 1\.93\.0 from ~\/\.thumbgate\/runtime[\s\S]*thumbgate migrate-to-plugin/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runningAsPlugin matches CLAUDE_PLUGIN_ROOT through a symlink', () => {
  const { runningAsPlugin } = require('../scripts/plugin-install');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-link-'));
  const link = path.join(dir, 'link');
  fs.symlinkSync(PLUGIN_TEST_ROOT, link);
  try {
    assert.equal(runningAsPlugin({ CLAUDE_PLUGIN_ROOT: link }, PLUGIN_TEST_ROOT), true);
    assert.equal(runningAsPlugin({}, PLUGIN_TEST_ROOT), PLUGIN_TEST_ROOT.split(path.sep).join('/').includes('/.claude/plugins/'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
