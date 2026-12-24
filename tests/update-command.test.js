'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const uc = require('../scripts/update-command');
const parity = require('../scripts/check-plugin-version-parity');

const DAY = 864e5;

test('pickStable returns the newest tarball that has been public for a day', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const release = { assets: [
    { name: 'thumbgate-1.99.0.tgz', created_at: '2026-12-09T00:00:00Z' },
    { name: 'thumbgate-1.100.0.tgz', created_at: '2026-12-12T00:00:00Z' },
    { name: 'thumbgate-1.99.3.tgz', created_at: '2026-12-11T10:00:00Z' },
    { name: 'thumbgate-1.99.3.tgz.sha256', created_at: '2026-12-11T10:00:00Z' },
    { name: 'latest.txt', created_at: '2026-12-12T00:00:00Z' },
  ] };
  assert.equal(uc.pickStable(release, { now }), '1.99.3');
  assert.equal(uc.pickStable(release, { now: now + 2 * DAY }), '1.100.0');
  assert.equal(uc.pickStable({ assets: [] }, { now }), null);
  assert.equal(uc.pickStable(null, { now }), null);
});

function installation(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg update-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const mk = (dir, portable = false) => {
    const pkgRoot = path.join(home, dir);
    fs.mkdirSync(pkgRoot, { recursive: true });
    const pkg = { version: '1.0.0', ...(portable ? { thumbgatePortable: 1 } : {}) };
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify(pkg));
    return { pkgRoot, env };
  };
  return { home, mk };
}

test('install method distinguishes source, plugins, embedded, portable and older installations', (t) => {
  const { mk } = installation(t);
  assert.equal(uc.detectInstallMethod(mk('.claude/plugins/cache/m/thumbgate/1.0.0', true)), 'plugin');
  assert.equal(uc.detectInstallMethod(mk('.thumbgate/runtime/node_modules/thumbgate')), 'runtime');
  assert.equal(uc.detectInstallMethod(mk('lib/thumbgate/1.0.0')), 'legacy');
  assert.equal(uc.detectInstallMethod(mk('lib/thumbgate/2.0.0', true)), 'portable');
  assert.equal(uc.detectInstallMethod(mk('extension/runtime', true)), 'embedded');
  const src = mk('checkout');
  fs.mkdirSync(path.join(src.pkgRoot, '.git'));
  assert.equal(uc.detectInstallMethod(src), 'source');
});

test('a pinned update runs the bundled installer only in a managed portable prefix', { skip: process.platform === 'win32' }, async (t) => {
  const { home, mk } = installation(t);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const script = (dir, portable) => {
    const opt = mk(dir, portable);
    fs.mkdirSync(path.join(opt.pkgRoot, 'public'));
    fs.writeFileSync(path.join(opt.pkgRoot, 'public', 'install.sh'), `#!/bin/sh
printf '%s\n' "$THUMBGATE_PREFIX" "$THUMBGATE_BASE_URL" "$THUMBGATE_DRY_RUN" "$@" > "$HOME/call"
`);
    return opt;
  };
  const call = path.join(home, 'call');
  const args = ['--version', '2.0.0'];
  for (const opts of [script('extension/runtime', true), script('lib/thumbgate/0.9.0', false),
    script('.thumbgate/runtime/node_modules/thumbgate', false), script('.claude/plugins/cache/app', true)]) {
    assert.equal(await uc.runUpdate(args, opts), 1);
    assert.equal(fs.existsSync(call), false);
  }
  const opts = script('lib/thumbgate/1.0.0', true);
  assert.equal(await uc.runUpdate([...args, '--check'], opts), 0);
  assert.equal(fs.existsSync(call), false);
  for (const dry of [true, false]) {
    assert.equal(await uc.runUpdate(dry ? [...args, '--dry-run'] : args, opts), 0);
    assert.deepEqual(fs.readFileSync(call, 'utf8').trim().split('\n'), [
      home, require('../scripts/channel-update').DEFAULT_BASE, dry ? '1' : '0', '--version', '2.0.0',
    ]);
    fs.unlinkSync(call);
  }
  fs.unlinkSync(path.join(opts.pkgRoot, 'public', 'install.sh'));
  assert.equal(await uc.runUpdate(args, opts), 1);
  assert.equal(fs.existsSync(call), false);
});

test('stable versions come from the portable channel and fail safely on bad listings', async () => {
  const seen = [];
  const fetchText = async (url) => {
    seen.push(url);
    return JSON.stringify({ assets: [{ name: 'thumbgate-1.0.1.tgz', created_at: '2020-01-01T00:00:00Z' }] });
  };
  assert.equal(await uc.targetVersion({ channel: 'stable', fetchText }), '1.0.1');
  assert.deepEqual(seen, ['https://api.github.com/repos/IgorGanapolsky/ThumbGate/releases/tags/channel-portable']);
  assert.equal(await uc.stableVersion({ fetchText: async () => 'invalid' }), null);
});

test('dailyNotice shows once a day, only when a newer version is cached', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notice-'));
  const env = { HOME: home };
  const pkgRoot = path.join(__dirname, '..');
  const current = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version;
  const [a, b, c] = current.split('.').map(Number);
  const now = Date.now();
  assert.equal(uc.dailyNotice({ env, pkgRoot, now, refresh: false }), null, 'nothing cached yet');
  fs.mkdirSync(path.join(home, '.thumbgate'));
  fs.writeFileSync(uc.stateFile(env), JSON.stringify({ latestVersion: current, checkedAt: now }));
  assert.equal(uc.dailyNotice({ env, pkgRoot, now, refresh: false }), null, 'already current');
  fs.writeFileSync(uc.stateFile(env), JSON.stringify({ latestVersion: `${a}.${b}.${c + 1}`, checkedAt: now }));
  assert.match(uc.dailyNotice({ env, pkgRoot, now, refresh: false }), /is available .*thumbgate update/);
  assert.equal(uc.dailyNotice({ env, pkgRoot, now: now + 3600e3, refresh: false }), null, 'not twice in a day');
  assert.match(uc.dailyNotice({ env, pkgRoot, now: now + 25 * 3600e3, refresh: false }), /is available/, 'again next day');
});

test('thumbgate update rejects a malformed version and an unknown channel', () => {
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-upd-')), THUMBGATE_NO_AUTO_UPDATE: '1' };
  assert.equal(spawnSync('node', [cli, 'update', '--version', 'latest'], { env }).status, 2);
  assert.equal(spawnSync('node', [cli, 'update', '--channel', 'nightly'], { env }).status, 2);
});

test('plugin version sources agree in this repo, and a mismatch is reported', () => {
  assert.deepEqual(parity.mismatches(parity.collect()), []);
  assert.equal(parity.mismatches([{ label: 'package.json', version: '1.2.3' }, { label: 'plugin.json', version: '1.2.2' }]).length, 1);
});
