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

const SKEW = { skewed: true, runtimeVersion: '1.39.1', currentVersion: '1.41.0' };
const STOP = { started: false, reason: 'explicit-update-only' };

for (const existing of [false, true]) {
  test(`startup, stale checks and init never install into a ${existing ? 'legacy' : 'fresh'} runtime`, async (t) => {
    const home = tmpHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, THUMBGATE_AUTO_UPDATE: '1', THUMBGATE_UPDATE_MIN_AGE_MINUTES: '0' };
    const dir = cu.runtimeDir(env);
    if (existing) {
      writeRuntime(dir, SKEW.runtimeVersion);
      fs.writeFileSync(au.stateFile(env), JSON.stringify({ pending: SKEW.currentVersion, checkedAt: 1 }));
      fs.mkdirSync(path.join(dir, 'update.lock'));
    }
    const before = fs.readdirSync(home, { recursive: true });
    const events = [];
    const record = (name) => () => { events.push(name); };
    const opts = {
      dir, env, skew: SKEW, self: au.runtimeCliPath(dir), minAgeMs: 0,
      spawnFn: record('worker'), probe: record('probe'), lookup: record('lookup'),
      channel: record('channel'), channelSha: record('checksum'), download: record('download'),
      refresh: record('refresh'), install: record('install'),
    };
    assert.deepEqual(au.scheduleRuntimeAutoUpdate(opts), STOP);
    assert.deepEqual(au.scheduleLatestCheck(opts), STOP);
    assert.deepEqual(au.refreshRuntimeOnInit(opts), STOP);
    assert.deepEqual(await au.checkLatest(dir, opts), { updated: false, reason: STOP.reason });
    assert.deepEqual(await au.refreshToRunningVersion(dir, SKEW.currentVersion, opts), { ok: false, reason: STOP.reason });
    assert.deepEqual(events, []);
    assert.deepEqual(fs.readdirSync(home, { recursive: true }), before);
    assert.equal(cu.readRuntimeVersion(dir), existing ? SKEW.runtimeVersion : null);
    if (existing) assert.deepEqual(au.readState(au.stateFile(env)), { pending: SKEW.currentVersion, checkedAt: 1 });
  });
}

test('environment, CI and configuration opt-outs remain readable', (t) => {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  assert.equal(au.autoUpdateDisabledReason(env), null);
  assert.equal(au.autoUpdateDisabledReason({ ...env, CI: 'true' }), 'ci');
  for (const option of [{ THUMBGATE_NO_AUTO_UPDATE: '1' }, { THUMBGATE_AUTO_UPDATE: '0' }]) {
    assert.equal(au.autoUpdateDisabledReason({ ...env, ...option }), 'opted-out');
  }
  fs.mkdirSync(path.join(home, '.thumbgate'));
  fs.writeFileSync(path.join(home, '.thumbgate', 'config.json'), '{"autoUpdate":false}');
  assert.equal(au.autoUpdateDisabledReason(env), 'opted-out');
});

test('only previously saved successful updates can display a notice, once and within 14 days', (t) => {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const now = Date.now();
  const file = au.stateFile(env);
  assert.equal(au.consumeUpdateNotice({ env, now }), null);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const save = (to, at) => fs.writeFileSync(file, JSON.stringify({ notice: { from: '1.0.0', to, at } }));
  save('bad', now);
  assert.equal(au.consumeUpdateNotice({ env, now }), null);
  save('2.0.0', now - 15 * 864e5);
  assert.equal(au.consumeUpdateNotice({ env, now }), null);
  save('2.0.0', now);
  assert.match(au.consumeUpdateNotice({ env, now }), /v2\.0\.0 .*v1\.0\.0/);
  assert.equal(au.consumeUpdateNotice({ env, now }), null);
});

test('status line says "→ x.y.z available" only for a newer cached release', (t) => {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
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
