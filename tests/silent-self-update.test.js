'use strict';

// 2 Dec 2026, Igor: "how do our users get updates to thumbgate automatically? ... so that our users aren't
// bothered nor confused". Covers the silent self-update: cooldown, provenance, deprecation kill switch and
// rollback, self-test before and after the swap, the one-line notice, the off switches, and the hand-off
// from older install copies to the self-updating runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const au = require('../scripts/runtime-auto-update');
const rd = require('../scripts/runtime-delegate');
const { readRuntimeVersion } = require('../scripts/check-update');

const T0 = Date.parse('2026-12-02T18:00:00Z');
const HOUR = 3600_000;
const PASS = () => ({ ok: true });

function tmpHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-silent-')));
}
function writeRuntime(dir, version, { cli = false } = {}) {
  const pkgDir = path.join(dir, 'node_modules', 'thumbgate');
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  if (cli) fs.writeFileSync(path.join(pkgDir, 'bin', 'cli.js'), '// stand-in\n');
}
function setup(version = '1.69.0') {
  const home = tmpHome();
  const dir = path.join(home, '.thumbgate', 'runtime');
  writeRuntime(dir, version);
  return { home, dir, file: path.join(home, '.thumbgate', au.RUNTIME_AUTO_UPDATE_STATE_FILE) };
}
function registry(map) {
  return (spec) => {
    const v = map[spec];
    if (!v) throw new Error('E404');
    return v;
  };
}
const signed = (version, extra = {}) => ({ version, deprecated: false, provenance: true, ...extra });

test('a new latest waits out the cooldown on this machine, then installs', async () => {
  const { dir, file } = setup();
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  const lookup = registry({ latest: signed('1.71.0') });
  assert.deepEqual(await au.checkLatest(dir, { lookup, refresh, now: T0, env: {} }), { updated: false, reason: 'cooling-down', pending: '1.71.0' });
  assert.equal(refreshed.length, 0);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(state.latestVersion, '1.71.0', 'status line field kept');
  assert.equal(state.seen['1.71.0'], T0);
  assert.deepEqual(await au.checkLatest(dir, { lookup, refresh, now: T0 + HOUR, env: {} }), { updated: true, from: '1.69.0', to: '1.71.0' });
  assert.deepEqual(refreshed, [[dir, '1.71.0', 'hook']]);
});

test('a release train every 20 minutes cannot starve the cooldown: the newest matured version installs', async () => {
  const { dir } = setup();
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  await au.checkLatest(dir, { lookup: registry({ latest: signed('1.70.0') }), refresh, now: T0, env: {} });
  await au.checkLatest(dir, { lookup: registry({ latest: signed('1.71.0') }), refresh, now: T0 + 20 * 60_000, env: {} });
  const r = await au.checkLatest(dir, { lookup: registry({ latest: signed('1.72.0'), '1.71.0': signed('1.71.0') }), refresh, now: T0 + 80 * 60_000, env: {} });
  assert.deepEqual(r, { updated: true, from: '1.69.0', to: '1.71.0' });
  assert.deepEqual(refreshed, [[dir, '1.71.0', 'hook']]);
});

test('the cooldown is configurable, and 0 installs at once', async () => {
  const { dir } = setup();
  const refresh = async () => {};
  const r = await au.checkLatest(dir, { lookup: registry({ latest: signed('1.71.0') }), refresh, now: T0, env: { THUMBGATE_UPDATE_MIN_AGE_MINUTES: '0' } });
  assert.equal(r.updated, true);
  assert.equal(au.minReleaseAgeMs({ THUMBGATE_UPDATE_MIN_AGE_MINUTES: '30' }), 30 * 60_000);
  assert.equal(au.minReleaseAgeMs({ THUMBGATE_UPDATE_MIN_AGE_MINUTES: 'soon' }), HOUR);
  assert.equal(au.minReleaseAgeMs({}), HOUR);
});

test('no provenance, or a deprecated latest, never installs', async () => {
  const { dir } = setup();
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  const opts = { refresh, now: T0, env: {}, minAgeMs: 0 };
  assert.equal((await au.checkLatest(dir, { ...opts, lookup: registry({ latest: signed('1.71.0', { provenance: false }) }) })).reason, 'no-provenance');
  assert.equal((await au.checkLatest(dir, { ...opts, lookup: registry({ latest: signed('1.71.0', { deprecated: true }) }) })).reason, 'latest-deprecated');
  assert.equal(refreshed.length, 0);
  const unsigned = await au.checkLatest(dir, { ...opts, env: { THUMBGATE_UPDATE_ALLOW_UNSIGNED: '1' }, lookup: registry({ latest: signed('1.71.0', { provenance: false }) }) });
  assert.equal(unsigned.updated, true, 'mirrors without attestations can opt in');
});

test('kill switch: a runtime on a deprecated version rolls back to latest at once', async () => {
  const { dir } = setup('1.72.0');
  const refreshed = [];
  const refresh = async (argv) => { refreshed.push(argv); };
  const lookup = registry({ latest: signed('1.71.0'), '1.72.0': signed('1.72.0', { deprecated: true }) });
  const r = await au.checkLatest(dir, { lookup, refresh, now: T0, env: {} });
  assert.deepEqual(r, { updated: true, from: '1.72.0', to: '1.71.0', rollback: true });
  assert.deepEqual(refreshed, [[dir, '1.71.0', 'rollback', '--allow-downgrade']]);
  // Ahead of latest but not deprecated (a release mid-publish): stay.
  const stay = await au.checkLatest(dir, { lookup: registry({ latest: signed('1.71.0'), '1.72.0': signed('1.72.0') }), refresh, now: T0 + 1, env: {} });
  assert.equal(stay.reason, 'current');
});

test('refreshRuntime: a failing self-test before the swap leaves the live runtime alone', () => {
  const { dir } = setup('1.69.0');
  const r = au.refreshRuntime(dir, '1.71.0', { install: (p, v) => writeRuntime(p, v), selfTest: () => ({ ok: false, reason: 'self-test-gate' }) });
  assert.deepEqual(r, { ok: false, before: '1.69.0', reason: 'self-test-gate' });
  assert.equal(readRuntimeVersion(dir), '1.69.0');
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith('runtime')), ['runtime']);
});

test('refreshRuntime: a failing self-test after the swap restores the previous runtime', () => {
  const { dir } = setup('1.69.0');
  let calls = 0;
  const selfTest = () => { calls += 1; return calls === 1 ? { ok: true } : { ok: false, reason: 'self-test-gate' }; };
  const r = au.refreshRuntime(dir, '1.71.0', { install: (p, v) => writeRuntime(p, v), selfTest });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'rolled-back');
  assert.equal(readRuntimeVersion(dir), '1.69.0');
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith('runtime')), ['runtime']);
});

test('refreshRuntime: a rollback may install an older version only when asked', () => {
  const { dir } = setup('1.72.0');
  const install = (p, v) => writeRuntime(p, v);
  assert.equal(au.refreshRuntime(dir, '1.71.0', { install, selfTest: PASS }).reason, 'not-older');
  const r = au.refreshRuntime(dir, '1.71.0', { install, selfTest: PASS, allowDowngrade: true });
  assert.deepEqual(r, { ok: true, before: '1.72.0', after: '1.71.0' });
});

test('the real self-test runs the installed CLI: right version and a clean gate-check pass, a wrong version fails', () => {
  const home = tmpHome();
  const dir = path.join(home, 'runtime');
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(__dirname, '..'), path.join(dir, 'node_modules', 'thumbgate'), 'dir');
  const version = require('../package.json').version;
  assert.deepEqual(au.defaultSelfTest(dir, version), { ok: true });
  assert.deepEqual(au.defaultSelfTest(dir, '0.0.1'), { ok: false, reason: 'self-test-version' });
  assert.deepEqual(au.defaultSelfTest(path.join(home, 'empty'), version), { ok: false, reason: 'no-cli' });
  // A CLI whose gate engine crashes still prints valid JSON and exits 0; the self-test must reject it.
  const broken = path.join(home, 'broken');
  const bin = path.join(broken, 'node_modules', 'thumbgate', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'cli.js'), `if (process.argv[2] === 'version') { console.log(${JSON.stringify(version)}); }
else { process.stderr.write('gate-check error: boom\\n'); console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[ThumbGate Error] boom' } })); }\n`);
  assert.deepEqual(au.defaultSelfTest(broken, version), { ok: false, reason: 'self-test-gate' });
  fs.rmSync(home, { recursive: true, force: true });
});

test('after an update the next session start gets one short line, once', () => {
  const { dir, file } = setup('1.71.0');
  fs.writeFileSync(file, JSON.stringify({ notice: { from: '1.69.0', to: '1.71.0', at: T0 } }));
  assert.equal(au.consumeUpdateNotice({ dir, now: T0 + HOUR }), 'ThumbGate updated to v1.71.0 (was v1.69.0).');
  assert.equal(au.consumeUpdateNotice({ dir, now: T0 + 2 * HOUR }), null);
  fs.writeFileSync(file, JSON.stringify({ notice: { from: '1.69.0', to: '1.71.0', at: T0 } }));
  assert.equal(au.consumeUpdateNotice({ dir, now: T0 + 30 * 24 * HOUR }), null, 'a stale notice is dropped');
});

test('off switches: env vars and ~/.thumbgate/config.json', () => {
  const { home } = setup();
  assert.equal(au.autoUpdateDisabledReason({ HOME: home }), null);
  assert.equal(au.autoUpdateDisabledReason({ HOME: home, THUMBGATE_NO_AUTO_UPDATE: '1' }), 'opted-out');
  assert.equal(au.autoUpdateDisabledReason({ HOME: home, THUMBGATE_AUTO_UPDATE: '0' }), 'opted-out');
  assert.equal(au.autoUpdateDisabledReason({ HOME: home, CI: 'true' }), 'ci');
  fs.writeFileSync(path.join(home, '.thumbgate', 'config.json'), JSON.stringify({ autoUpdate: false }));
  assert.equal(au.autoUpdateDisabledReason({ HOME: home }), 'opted-out');
  const spawnFn = () => { throw new Error('must not spawn'); };
  assert.equal(au.scheduleLatestCheck({ env: { HOME: home }, dir: path.join(home, '.thumbgate', 'runtime'), spawnFn }).reason, 'opted-out');
});

test('the background child honours every off switch too (the shim starts it directly)', async () => {
  const { home, dir } = setup();
  const refresh = async () => { throw new Error('must not refresh'); };
  const lookup = registry({ latest: signed('1.71.0') });
  assert.equal((await au.checkLatest(dir, { lookup, refresh, env: { HOME: home, THUMBGATE_AUTO_UPDATE: '0' }, minAgeMs: 0 })).reason, 'opted-out');
  fs.writeFileSync(path.join(home, '.thumbgate', 'config.json'), JSON.stringify({ autoUpdate: false }));
  assert.equal((await au.checkLatest(dir, { lookup, refresh, env: { HOME: home }, minAgeMs: 0 })).reason, 'opted-out');
});

test('scheduleLatestCheck also runs from global/plugin copies when a runtime exists, and rechecks hourly while a release cools down', () => {
  const home = tmpHome();
  const dir = path.join(home, '.thumbgate', 'runtime');
  const plugin = path.join(home, 'plugins', 'thumbgate', 'scripts', 'runtime-auto-update.js');
  const calls = [];
  const spawnFn = (cmd, args) => { calls.push(args); return { on() {}, unref() {} }; };
  const env = { HOME: home };
  assert.equal(au.scheduleLatestCheck({ env, now: T0, dir, spawnFn, self: plugin }).reason, 'not-runtime', 'no runtime yet');
  writeRuntime(dir, '1.69.0', { cli: true });
  assert.deepEqual(au.scheduleLatestCheck({ env, now: T0, dir, spawnFn, self: plugin, nodePath: 'node' }), { started: true });
  assert.deepEqual(calls[0], [plugin, '--check-latest', dir]);
  const file = path.join(home, '.thumbgate', au.RUNTIME_AUTO_UPDATE_STATE_FILE);
  fs.writeFileSync(file, JSON.stringify({ latestCheckedAt: T0, seen: { '1.71.0': T0 } }));
  assert.equal(au.scheduleLatestCheck({ env, now: T0 + 30 * 60_000, dir, spawnFn, self: plugin }).reason, 'recently-checked');
  assert.equal(au.scheduleLatestCheck({ env, now: T0 + HOUR, dir, spawnFn, self: plugin }).started, true);
  // A git checkout never updates anything.
  const checkout = path.join(home, 'src');
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.writeFileSync(file, '{}');
  assert.equal(au.scheduleLatestCheck({ env, now: T0 + 9 * HOUR, dir, spawnFn, self: path.join(checkout, 'scripts', 'runtime-auto-update.js') }).reason, 'not-runtime');
});

test('npm view output parses for a signed, a deprecated and a plain answer', () => {
  assert.deepEqual(au.parseLookup('{"version":"1.70.0","dist.attestations.provenance.predicateType":"https://slsa.dev/provenance/v1"}'),
    { version: '1.70.0', deprecated: false, provenance: true });
  assert.deepEqual(au.parseLookup('{"version":"1.70.0","deprecated":"broken hooks"}'), { version: '1.70.0', deprecated: true, provenance: false });
  assert.deepEqual(au.parseLookup('"1.70.0"'), { version: '1.70.0', deprecated: false, provenance: false });
  assert.throws(() => au.parseLookup('{"error":{"code":"E404"}}'));
});

test('install retries without install scripts (npm 12 allow-scripts policy)', () => {
  assert.ok(!au.defaultInstallArgs('/tmp/x', '1.71.0').includes('--ignore-scripts'));
  const args = au.defaultInstallArgs('/tmp/x', '1.71.0', { ignoreScripts: true });
  assert.ok(args.includes('--ignore-scripts'));
  assert.equal(args.at(-1), 'thumbgate@1.71.0');
});

test('an older global/npx/plugin copy hands the command to the newer runtime', () => {
  const home = tmpHome();
  const runtime = path.join(home, '.thumbgate', 'runtime');
  writeRuntime(runtime, '1.71.0', { cli: true });
  const global = path.join(home, 'global', 'thumbgate');
  fs.mkdirSync(global, { recursive: true });
  fs.writeFileSync(path.join(global, 'package.json'), JSON.stringify({ version: '1.69.0' }));
  const env = { HOME: home };
  const target = rd.delegationTarget({ env, pkgRoot: global });
  assert.equal(target.to, '1.71.0');
  assert.equal(target.from, '1.69.0');

  const seen = [];
  const run = (cmd, args, opts) => { seen.push({ cmd, args, opts }); return { status: 3 }; };
  assert.equal(rd.delegateIfNewer({ argv: ['gate-check'], env, pkgRoot: global, nodePath: 'node', run }), 3);
  assert.deepEqual(seen[0].args, [target.cli, 'gate-check']);
  assert.equal(seen[0].opts.stdio, 'inherit');
  assert.equal(seen[0].opts.env.THUMBGATE_DELEGATED, '1');
  assert.equal(rd.delegateIfNewer({ argv: [], env, pkgRoot: global, run: () => ({ error: new Error('ENOENT') }) }), null, 'falls back to this copy');

  assert.equal(rd.delegationTarget({ env: { ...env, THUMBGATE_NO_DELEGATE: '1' }, pkgRoot: global }), null);
  assert.equal(rd.delegationTarget({ env: { ...env, THUMBGATE_DELEGATED: '1' }, pkgRoot: global }), null, 'no loops');
  assert.equal(rd.delegationTarget({ env: { ...env, CI: 'true' }, pkgRoot: global }), null);
  assert.equal(rd.delegationTarget({ env, pkgRoot: path.join(runtime, 'node_modules', 'thumbgate') }), null, 'the runtime never hands off');
  fs.writeFileSync(path.join(global, 'package.json'), JSON.stringify({ version: '1.71.0' }));
  assert.equal(rd.delegationTarget({ env, pkgRoot: global }), null, 'same version runs here');
  fs.writeFileSync(path.join(global, 'package.json'), JSON.stringify({ version: '1.69.0' }));
  fs.mkdirSync(path.join(global, '.git'));
  assert.equal(rd.delegationTarget({ env, pkgRoot: global }), null, 'a git checkout runs itself');
  fs.rmSync(home, { recursive: true, force: true });
});
