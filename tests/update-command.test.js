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

test('detectInstallMethod tells plugin, runtime, npx and global apart', () => {
  const mk = (...parts) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-method-')); const p = path.join(d, ...parts); fs.mkdirSync(p, { recursive: true }); return p; };
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('.claude', 'plugins', 'cache', 'm', 'thumbgate', '1.0.0'), env: {} }), 'plugin');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('.thumbgate', 'runtime', 'node_modules', 'thumbgate'), env: {} }), 'runtime');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('.npm', '_npx', 'abc', 'node_modules', 'thumbgate'), env: {} }), 'npx');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('lib', 'node_modules', 'thumbgate'), env: {} }), 'global');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('Cellar', 'thumbgate', '1.0.0', 'libexec', 'lib', 'node_modules', 'thumbgate'), env: {} }), 'homebrew');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('scoop', 'apps', 'thumbgate', '1.0.0', 'node_modules', 'thumbgate'), env: {} }), 'scoop');
  assert.equal(uc.detectInstallMethod({ pkgRoot: mk('Tools', 'apps', 'thumbgate', '1.0.0', 'node_modules', 'thumbgate'), env: {} }), 'scoop', 'a custom SCOOP root');
  const src = mk('checkout'); fs.mkdirSync(path.join(src, '.git'));
  assert.equal(uc.detectInstallMethod({ pkgRoot: src, env: {} }), 'source');
});

test('a Homebrew copy answers `update` itself, and refuses what Homebrew cannot do', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-brew-'));
  const put = (root, version) => {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(root, 'bin', 'cli.js'), '');
    return root;
  };
  const brew = put(path.join(home, 'Cellar', 'thumbgate', '1.0.0', 'libexec', 'lib', 'node_modules', 'thumbgate'), '1.0.0');
  put(path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate'), '1.1.0');
  const { delegateIfNewer } = require('../scripts/runtime-delegate');
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0 }; };
  assert.equal(delegateIfNewer({ argv: ['update'], env: { HOME: home }, pkgRoot: brew, run }), null);
  assert.equal(calls.length, 0, 'update is not handed to the runtime');
  assert.equal(delegateIfNewer({ argv: ['gate-check'], env: { HOME: home }, pkgRoot: brew, run }), 0);
  assert.equal(calls.length, 1, 'everything else still is');

  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(await uc.runUpdate(['--version', '9.9.9'], { env: { HOME: home }, pkgRoot: brew }), 1);
    assert.equal(await uc.runUpdate(['--channel', 'stable'], { env: { HOME: home }, pkgRoot: brew }), 1);
    assert.equal(await uc.runUpdate([], { env: { HOME: home, THUMBGATE_UPDATE_CHANNEL: '0' }, pkgRoot: brew }), 0);
  } finally { console.log = log; }
  assert.match(lines.join('\n'), /Homebrew always installs the newest version, so it cannot follow version 9\.9\.9\. Nothing was changed\./);
  assert.match(lines.join('\n'), /cannot follow the stable channel/);
  assert.match(lines.join('\n'), /Update it with: brew update && brew upgrade thumbgate/);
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
