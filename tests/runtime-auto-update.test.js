'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const au = require('../scripts/runtime-auto-update');
const cu = require('../scripts/check-update');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-autoupdate-'));
}

function writeRuntime(dir, version) {
  const pkgDir = path.join(dir, 'node_modules', 'thumbgate');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
}

// The real self-test runs the installed CLI; these fake runtimes have none.
const PASS = () => ({ ok: true });

const SKEW = { skewed: true, runtimeVersion: '1.39.1', currentVersion: '1.41.0' };

test('scheduleRuntimeAutoUpdate spawns one detached child per 24h with ignored stdio', () => {
  const home = tmpHome();
  const dir = path.join(home, '.thumbgate', 'runtime');
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };
  const t0 = Date.parse('2026-11-25T12:00:00Z');
  assert.deepEqual(au.scheduleRuntimeAutoUpdate({ skew: SKEW, env: {}, now: t0, dir, spawnFn, nodePath: 'node' }), { started: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.deepEqual(calls[0].args.slice(1), ['--child', dir, '1.41.0', '']);

  assert.deepEqual(au.scheduleRuntimeAutoUpdate({ skew: SKEW, env: {}, now: t0 + 60_000, dir, spawnFn }),
    { started: false, reason: 'recently-tried' });
  assert.equal(au.scheduleRuntimeAutoUpdate({ skew: SKEW, env: {}, now: t0 + 25 * 3600_000, dir, spawnFn }).started, true);
  assert.equal(calls.length, 2);
});

test('scheduleRuntimeAutoUpdate respects opt-out, CI, bad versions and no skew', () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  const spawnFn = () => { throw new Error('must not spawn'); };
  const run = (opts) => au.scheduleRuntimeAutoUpdate({ dir, spawnFn, env: {}, ...opts }).reason;
  assert.equal(run({ skew: SKEW, env: { THUMBGATE_NO_AUTO_UPDATE: '1' } }), 'opted-out');
  assert.equal(run({ skew: SKEW, env: { CI: 'true' } }), 'ci');
  assert.equal(run({ skew: { ...SKEW, currentVersion: 'latest; rm -rf /' } }), 'bad-version');
  assert.equal(run({ skew: { ...SKEW, runtimeVersion: '1.41.0' } }), 'not-older');
  assert.equal(run({ skew: { skewed: false } }), 'not-skewed');
});

test('scheduleRuntimeAutoUpdate never spawns under the test runner without an injected spawn', () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  const result = au.scheduleRuntimeAutoUpdate({ skew: SKEW, env: { NODE_TEST_CONTEXT: 'child' }, dir });
  assert.deepEqual(result, { started: false, reason: 'test' });
});

test('refreshRuntime swaps in a verified staged install and keeps the old one on failure', () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.39.1');
  fs.writeFileSync(path.join(dir, 'active-project.json'), '{"p":1}'); // state the hooks keep beside the install

  const bad = au.refreshRuntime(dir, '1.41.0', { selfTest: PASS, install: () => { throw new Error('offline'); } });
  assert.equal(bad.ok, false);
  assert.equal(cu.readRuntimeVersion(dir), '1.39.1');

  const wrong = au.refreshRuntime(dir, '1.41.0', { selfTest: PASS, install: (prefix) => writeRuntime(prefix, '1.40.0') });
  assert.deepEqual(wrong, { ok: false, before: '1.39.1', reason: 'verify-failed' });
  assert.equal(cu.readRuntimeVersion(dir), '1.39.1');

  const good = au.refreshRuntime(dir, '1.41.0', { selfTest: PASS, install: (prefix, v) => writeRuntime(prefix, v) });
  assert.deepEqual(good, { ok: true, before: '1.39.1', after: '1.41.0' });
  assert.equal(cu.readRuntimeVersion(dir), '1.41.0');
  assert.equal(fs.readFileSync(path.join(dir, 'active-project.json'), 'utf8'), '{"p":1}');

  // The previous runtime is kept once, for rollback; nothing else is left behind.
  const leftovers = fs.readdirSync(path.dirname(dir)).filter((n) => n !== 'runtime');
  assert.deepEqual(leftovers, ['runtime.prev']);
  assert.equal(cu.readRuntimeVersion(`${dir}.prev`), '1.39.1');
});

test('refreshRuntime creates the runtime for pinned installs that never had one', () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  const result = au.refreshRuntime(dir, '1.41.0', { selfTest: PASS, install: (prefix, v) => writeRuntime(prefix, v) });
  assert.deepEqual(result, { ok: true, before: null, after: '1.41.0' });
});

test('the skew notice says the hooks are updating when a background update started', () => {
  const notice = cu.buildSkewNotice('1.39.1', '1.41.0', { updating: true });
  assert.match(notice, /background/);
  assert.match(notice, /v1\.41\.0/);
  assert.ok(notice.includes(cu.UPDATE_COMMAND));
});

test('scheduleLatestCheck runs from the hook runtime, once per 4h, detached', () => {
  const home = tmpHome();
  const dir = path.join(home, '.thumbgate', 'runtime');
  const self = path.join(dir, 'node_modules', 'thumbgate', 'scripts', 'runtime-auto-update.js');
  const calls = [];
  const spawnFn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
  const t0 = Date.parse('2026-11-25T12:00:00Z');

  // A copy outside the runtime only checks when a runtime exists to update.
  assert.deepEqual(au.scheduleLatestCheck({ env: {}, now: t0, dir, spawnFn, self: path.join(home, 'src', 'scripts', 'x.js') }),
    { started: false, reason: 'not-runtime' });
  assert.deepEqual(au.scheduleLatestCheck({ env: {}, now: t0, dir, spawnFn, self, nodePath: 'node' }), { started: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [self, '--check-latest', dir]);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(au.scheduleLatestCheck({ env: {}, now: t0 + 3600_000, dir, spawnFn, self }).reason, 'recently-checked');
  assert.equal(au.scheduleLatestCheck({ env: {}, now: t0 + 5 * 3600_000, dir, spawnFn, self }).started, true);
  assert.equal(au.scheduleLatestCheck({ env: { THUMBGATE_NO_AUTO_UPDATE: '1' }, now: t0 + 60 * 3600_000, dir, spawnFn, self }).reason, 'opted-out');
  assert.equal(au.scheduleLatestCheck({ env: { CI: 'true' }, now: t0 + 60 * 3600_000, dir, spawnFn, self }).reason, 'ci');
  assert.equal(calls.length, 2);
});

test('checkLatest refreshes only when npm latest is newer than the runtime', async () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.42.0');
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  assert.deepEqual(await au.checkLatest(dir, { latestVersion: () => '1.42.0', refresh, minAgeMs: 0 }), { updated: false, reason: 'current' });
  assert.deepEqual(await au.checkLatest(dir, { latestVersion: () => 'not a version', refresh, minAgeMs: 0 }), { updated: false, reason: 'bad-version' });
  assert.deepEqual(await au.checkLatest(dir, { latestVersion: () => { throw new Error('offline'); }, refresh, minAgeMs: 0 }), { updated: false, reason: 'lookup-failed' });
  assert.deepEqual(await au.checkLatest(dir, { latestVersion: () => '1.43.0', refresh, minAgeMs: 0 }), { updated: true, from: '1.42.0', to: '1.43.0' });
  assert.deepEqual(refreshed, [[dir, '1.43.0', 'hook']]);
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(dir), au.RUNTIME_AUTO_UPDATE_STATE_FILE), 'utf8'));
  assert.equal(state.to, '1.43.0');
});

test('checkLatest waits for a refresh the MCP path already started, and takes over a stale lock', async () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.42.0');
  const file = path.join(path.dirname(dir), au.RUNTIME_AUTO_UPDATE_STATE_FILE);
  const t0 = Date.parse('2026-11-25T20:00:00Z');
  fs.writeFileSync(file, JSON.stringify({ startedAt: t0, from: '1.42.0', to: '1.44.0' }));
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  assert.deepEqual(await au.checkLatest(dir, { latestVersion: () => '1.43.0', refresh, now: t0 + 60_000, minAgeMs: 0 }), { updated: false, reason: 'refresh-in-progress' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).to, '1.44.0');
  assert.equal(refreshed.length, 0);
  fs.writeFileSync(file, JSON.stringify({ startedAt: t0, finishedAt: t0 + 30_000, ok: false }));
  assert.equal((await au.checkLatest(dir, { latestVersion: () => '1.43.0', refresh, now: t0 + 60_000, minAgeMs: 0 })).updated, true);
  fs.writeFileSync(file, JSON.stringify({ startedAt: t0 }));
  assert.equal((await au.checkLatest(dir, { latestVersion: () => '1.43.0', refresh, now: t0 + 11 * 60_000, minAgeMs: 0 })).updated, true);
  assert.equal(refreshed.length, 2);
});

test('refreshRuntime never swaps in an older runtime than the one now live', () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.44.0');
  const install = (prefix, version) => writeRuntime(prefix, version);
  const result = au.refreshRuntime(dir, '1.43.0', { install, selfTest: PASS });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not-older');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'thumbgate', 'package.json'), 'utf8')).version, '1.44.0');
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((n) => n.includes('.next-')), []);
});

test('runtime refresh installs locally even when npm_config_global is inherited', () => {
  const { defaultInstallArgs } = require('../scripts/runtime-auto-update');
  const args = defaultInstallArgs('/tmp/x', '1.54.0');
  assert.ok(args.includes('--global=false'));
  assert.ok(args.includes('--location=project'));
  const { spawnSync } = require('node:child_process');
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-npm-root-'));
  const root = spawnSync('npm', ['root', '--prefix', prefix, '--location=project', '--global=false'], {
    encoding: 'utf8',
    env: { ...process.env, npm_config_global: 'true', npm_config_location: 'global' },
    shell: process.platform === 'win32',
  });
  if (root.status === 0) assert.equal(root.stdout.trim(), path.join(prefix, 'node_modules'));
  fs.rmSync(prefix, { recursive: true, force: true });
  assert.equal(args[args.indexOf('--prefix') + 1], '/tmp/x');
  assert.equal(args.at(-1), 'thumbgate@1.54.0');
});

test('checkLatest remembers npm latest for the status line, even when the runtime is current', async () => {
  const home = tmpHome();
  const dir = path.join(home, '.thumbgate', 'runtime');
  writeRuntime(dir, '1.70.0');
  await au.checkLatest(dir, { latestVersion: () => '1.70.0', refresh: async () => {}, now: 1000 });
  const state = au.readState(path.join(path.dirname(dir), au.RUNTIME_AUTO_UPDATE_STATE_FILE));
  assert.equal(state.latestVersion, '1.70.0');
  assert.equal(state.latestSeenAt, 1000);
});

test('status line says "→ x.y.z available" only when npm has a newer release than this install', () => {
  const home = tmpHome();
  const env = { HOME: home, USERPROFILE: home };
  const file = au.stateFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { getStatuslineMeta } = require('../scripts/statusline-meta');
  const pkgVersion = require('../package.json').version;
  const [maj, min] = pkgVersion.split('.').map(Number);
  fs.writeFileSync(file, JSON.stringify({ latestVersion: `${maj}.${min + 1}.0` }));
  assert.equal(getStatuslineMeta({ env, homeDir: home }).latest, `${maj}.${min + 1}.0`);
  fs.writeFileSync(file, JSON.stringify({ latestVersion: pkgVersion }));
  assert.equal(getStatuslineMeta({ env, homeDir: home }).latest, '');
  fs.writeFileSync(file, JSON.stringify({ latestVersion: 'not-a-version' }));
  assert.equal(getStatuslineMeta({ env, homeDir: home }).latest, '');
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'statusline.sh'), 'utf8');
  assert.match(sh, /TG_VERSION_LABEL="v\$\{TG_VERSION\} → \$\{TG_LATEST\} available"/);
});

// docs/designs/2026-12-03-cursor-gate-budget.md: an install whose native module did not build is never swapped in.
function writeRuntimeWithBrokenNative(dir, version) {
  writeRuntime(dir, version);
  const bin = path.join(dir, 'node_modules', 'thumbgate', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'cli.js'), `if (process.argv[2] === 'version') console.log(${JSON.stringify(version)});\n`);
  const sqlite = path.join(dir, 'node_modules', 'better-sqlite3');
  fs.mkdirSync(sqlite, { recursive: true });
  fs.writeFileSync(path.join(sqlite, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
  fs.writeFileSync(path.join(sqlite, 'index.js'), "const e = new Error('Could not locate the bindings file.'); e.code = 'ERR_DLOPEN_FAILED'; throw e;\n");
}

test('nativeSelfTest and refreshRuntime refuse an install whose native module does not load', () => {
  const staged = path.join(tmpHome(), 'staged');
  writeRuntimeWithBrokenNative(staged, '1.41.0');
  assert.deepEqual(au.nativeSelfTest(path.join(staged, 'node_modules', 'thumbgate')), { ok: false, reason: 'self-test-native' });
  // A module that is not installed at all is skipped.
  const bare = path.join(tmpHome(), 'bare');
  writeRuntime(bare, '1.41.0');
  assert.deepEqual(au.nativeSelfTest(path.join(bare, 'node_modules', 'thumbgate')), { ok: true });

  // Refused when it is a regression: the live runtime's native module loads.
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.39.1');
  writeWorkingNative(dir);
  const result = au.refreshRuntime(dir, '1.41.0', { install: (prefix, v) => writeRuntimeWithBrokenNative(prefix, v) });
  assert.deepEqual(result, { ok: false, before: '1.39.1', reason: 'self-test-native' });
  assert.equal(cu.readRuntimeVersion(dir), '1.39.1');

  // Not a regression when the live runtime's module never loaded either: updates must not freeze (the fake CLI then
  // fails the later Cursor step instead, so nothing is swapped here).
  const stuck = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntimeWithBrokenNative(stuck, '1.39.1');
  const next = au.refreshRuntime(stuck, '1.41.0', { install: (prefix, v) => writeRuntimeWithBrokenNative(prefix, v) });
  assert.equal(next.reason, 'self-test-cursor');
});

function writeWorkingNative(dir) {
  const sqlite = path.join(dir, 'node_modules', 'better-sqlite3');
  fs.mkdirSync(sqlite, { recursive: true });
  fs.writeFileSync(path.join(sqlite, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'index.js' }));
  fs.writeFileSync(path.join(sqlite, 'index.js'), 'module.exports = class { prepare() { return { get() { return 1; } }; } close() {} };\n');
}

test('the self-test refuses a runtime whose Cursor gate only passes by falling back', () => {
  const dir = path.join(tmpHome(), 'staged');
  writeRuntime(dir, '1.41.0');
  const bin = path.join(dir, 'node_modules', 'thumbgate', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'cli.js'), [
    "const cmd = process.argv[2];",
    "if (cmd === 'version') console.log('1.41.0');",
    "else if (cmd === 'gate-check') console.log('{}');",
    "else if (cmd === 'cursor-gate') console.log(JSON.stringify({ permission: 'allow', user_message: 'ThumbGate check timed out after 6s; command allowed.' }));",
  ].join('\n'));
  assert.deepEqual(au.defaultSelfTest(dir, '1.41.0'), { ok: false, reason: 'self-test-cursor' });
});

test('defaultInstall rebuilds better-sqlite3 after an install that had to skip scripts', () => {
  const calls = [];
  au.defaultInstall('/tmp/prefix', '1.41.0', (args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error('EALLOWSCRIPTS');
  });
  assert.equal(calls.length, 3);
  assert.ok(calls[1].includes('--ignore-scripts'));
  assert.deepEqual(calls[2].slice(0, 2), ['rebuild', 'better-sqlite3']);
});

test('the quiet probe stops a current runtime before any npm child starts, and only on an unchanged registry answer', async () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.50.0');
  const file = path.join(path.dirname(dir), au.RUNTIME_AUTO_UPDATE_STATE_FILE);
  fs.writeFileSync(file, JSON.stringify({ latestVersion: '1.50.0', latestEtag: 'W/"a"' }));
  const probes = [];
  const unchanged = async (f, current) => { probes.push(current); return { unchanged: true, etag: 'W/"a"' }; };
  assert.deepEqual(await au.checkLatest(dir, { probe: unchanged }), { updated: false, reason: 'unchanged' });
  assert.deepEqual(probes, ['1.50.0']);

  // Real probe: 304 with nothing pending is "unchanged"; a new ETag, an error, or a pending release is not.
  const reply = (statusCode, etag) => (url, opts, cb) => {
    const req = { on() { return req; }, destroy() {} };
    const res = { statusCode, headers: etag ? { etag } : {}, resume() {}, setEncoding() {}, on(ev, fn) { if (ev === 'data') setImmediate(() => fn('{"version":"1.51.0"}')); if (ev === 'end') setTimeout(fn, 5); return res; } };
    setImmediate(() => cb(res));
    return req;
  };
  assert.equal((await au.quietLatestProbe(file, '1.50.0', { get: reply(304) })).unchanged, true);
  assert.equal((await au.quietLatestProbe(file, '1.50.0', { get: reply(200, 'W/"b"') })).unchanged, false);
  assert.equal((await au.quietLatestProbe(file, '1.49.0', { get: reply(304) })).unchanged, false);
  const boom = () => { throw new Error('offline'); };
  assert.equal((await au.quietLatestProbe(file, '1.50.0', { get: boom })).unchanged, false);
  fs.writeFileSync(file, JSON.stringify({ latestVersion: '1.50.0', latestEtag: 'W/"a"', seen: { '1.51.0': 1 } }));
  assert.equal((await au.quietLatestProbe(file, '1.50.0', { get: reply(304) })).unchanged, false);
});

test('an ETag is cached only when the public version matches what the (possibly mirrored) lookup returned', async () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.50.0');
  const file = path.join(path.dirname(dir), au.RUNTIME_AUTO_UPDATE_STATE_FILE);
  const refresh = async () => {};
  // Public npm is on 1.51.0 but the mirror still says 1.50.0: the ETag must not be bound to the mirror's version.
  await au.checkLatest(dir, { probe: async () => ({ unchanged: false, etag: 'W/"p"', version: '1.51.0' }), lookup: () => ({ version: '1.50.0' }), refresh, minAgeMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).latestEtag || null, null);
});

test('the install cooldown counts from npm publish time, so a late check installs a stale release at once', async () => {
  const dir = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir, '1.42.0');
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  const now = Date.parse('2026-12-07T17:41:00Z');
  const hour = 60 * 60 * 1000;
  // Published 2h before this machine first saw it: past the 1h cooldown, installs on first sight.
  const late = await au.checkLatest(dir, { latestVersion: () => '1.43.0', refresh, now, publishedAt: () => now - 2 * hour });
  assert.deepEqual(late, { updated: true, from: '1.42.0', to: '1.43.0' });
  // Published 10 minutes ago: still cools down, anchored to publish time (not to now).
  const dir2 = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir2, '1.42.0');
  const fresh = await au.checkLatest(dir2, { latestVersion: () => '1.44.0', refresh, now, publishedAt: () => now - 10 * 60 * 1000 });
  assert.equal(fresh.reason, 'cooling-down');
  // A publish time in the future (clock skew) never shortens the cooldown.
  const dir3 = path.join(tmpHome(), '.thumbgate', 'runtime');
  writeRuntime(dir3, '1.42.0');
  const skew = await au.checkLatest(dir3, { latestVersion: () => '1.44.0', refresh, now: now + 1000, publishedAt: () => now + hour });
  assert.equal(skew.reason, 'cooling-down');
});
