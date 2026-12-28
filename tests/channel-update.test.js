'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const au = require('../scripts/runtime-auto-update');
const ch = require('../scripts/channel-update');

const SHA = 'a'.repeat(64);

function setup(version) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-channel-'));
  const dir = path.join(home, '.thumbgate', 'runtime');
  const pkg = path.join(dir, 'node_modules', 'thumbgate');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  return dir;
}

const npmAt = (version, extra = {}) => (spec) => (spec === 'latest' ? { version, deprecated: false, provenance: true, ...extra } : { version: spec, deprecated: false, provenance: true });

test('channelLatest needs latest.txt and the .sha256 file to agree', async () => {
  const files = { '/latest.txt': `1.95.0 ${SHA}\n`, '/thumbgate-1.95.0.tgz.sha256': `${SHA}  thumbgate-1.95.0.tgz\n` };
  const fetchBuffer = (url) => (files[new URL(url).pathname.replace(/^.*channel-github/, '')] ? Promise.resolve(Buffer.from(files[new URL(url).pathname.replace(/^.*channel-github/, '')])) : Promise.reject(new Error('404')));
  assert.deepEqual(await ch.channelLatest({ env: {}, fetchBuffer }), { version: '1.95.0', sha256: SHA });
  files['/thumbgate-1.95.0.tgz.sha256'] = `${'b'.repeat(64)}\n`;
  assert.equal(await ch.channelLatest({ env: {}, fetchBuffer }), null);
  // Matching metadata again: only the opt-out can explain a null, and it must not touch the network.
  files['/thumbgate-1.95.0.tgz.sha256'] = `${SHA}\n`;
  let calls = 0;
  const counting = (url) => { calls += 1; return fetchBuffer(url); };
  assert.equal(await ch.channelLatest({ env: { THUMBGATE_UPDATE_CHANNEL: '0' }, fetchBuffer: counting }), null);
  assert.equal(calls, 0);
  assert.deepEqual(await ch.channelLatest({ env: {}, fetchBuffer: counting }), { version: '1.95.0', sha256: SHA });
  files['/latest.txt'] = 'not-a-version abc';
  assert.equal(await ch.channelLatest({ env: {}, fetchBuffer }), null);
});

test('downloadVerified refuses bytes that do not match the checksum and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dl-'));
  const bytes = Buffer.from('tarball bytes');
  const good = crypto.createHash('sha256').update(bytes).digest('hex');
  const fetchBuffer = () => Promise.resolve(bytes);
  const file = await ch.downloadVerified(dir, '1.95.0', good, { env: {}, fetchBuffer });
  assert.equal(fs.readFileSync(file, 'utf8'), 'tarball bytes');
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dl-'));
  await assert.rejects(() => ch.downloadVerified(dir2, '1.95.0', SHA, { env: {}, fetchBuffer }), /sha256-mismatch/);
  assert.deepEqual(fs.readdirSync(dir2), []);
  await assert.rejects(() => ch.downloadVerified(dir2, '../x', good, { env: {}, fetchBuffer }), /bad-channel-args/);
});

test('a non-https mirror override is ignored', async () => {
  const seen = [];
  const fetchBuffer = (url) => { seen.push(url); return Promise.reject(new Error('x')); };
  await ch.channelLatest({ env: { THUMBGATE_CHANNEL_BASE_URL: 'http://evil.example' }, fetchBuffer });
  assert.ok(seen[0].startsWith(ch.DEFAULT_BASE));
});

test('npm stuck at the runtime version: a newer channel build installs after the cooldown, with its checksum', async () => {
  const dir = setup('1.93.0');
  const calls = [];
  const refresh = async (argv) => { calls.push(argv); };
  const channel = async () => ({ version: '1.95.0', sha256: SHA });
  const t0 = Date.parse('2026-12-10T12:00:00Z');
  const base = { lookup: npmAt('1.93.0'), refresh, channel, env: {} };
  assert.deepEqual(await au.checkLatest(dir, { ...base, now: t0 }), { updated: false, reason: 'cooling-down', pending: '1.95.0', source: 'channel' });
  assert.equal(calls.length, 0);
  assert.deepEqual(await au.checkLatest(dir, { ...base, now: t0 + 30 * 60 * 1000 }), { updated: false, reason: 'cooling-down', pending: '1.95.0', source: 'channel' });
  const r = await au.checkLatest(dir, { ...base, now: t0 + 61 * 60 * 1000 });
  assert.deepEqual(r, { updated: true, from: '1.93.0', to: '1.95.0', source: 'channel' });
  assert.deepEqual(calls, [[dir, '1.95.0', 'channel', `--channel=${SHA}`]]);
});

test('the channel is ignored when npm is ahead, equal, deprecated, or the channel is older', async () => {
  const refresh = async () => { throw new Error('must not refresh'); };
  const offer = (version) => async () => ({ version, sha256: SHA });
  const run = (runtime, npm, channel, extra) => au.checkLatest(setup(runtime), { lookup: npmAt(npm, extra), refresh, channel, env: {}, minAgeMs: 0 });
  assert.equal((await run('1.93.0', '1.93.0', offer('1.93.0'))).reason, 'current');
  assert.equal((await run('1.93.0', '1.93.0', offer('1.92.0'))).reason, 'current');
  assert.equal((await run('1.93.0', '1.93.0', async () => null)).reason, 'current');
  assert.equal((await run('1.93.0', '1.93.0', async () => { throw new Error('offline'); })).reason, 'current');
  assert.equal((await run('1.93.0', '1.93.0', offer('1.95.0'), { deprecated: 'pulled' })).reason, 'current');
  assert.equal((await run('1.95.0', '1.93.0', offer('1.95.0'))).reason, 'current');
});

test('the quiet unchanged path still consults the channel', async () => {
  const dir = setup('1.93.0');
  const calls = [];
  const r = await au.checkLatest(dir, {
    probe: async () => ({ unchanged: true }),
    channel: async () => ({ version: '1.95.0', sha256: SHA }),
    refresh: async (argv) => { calls.push(argv); },
    env: {},
    minAgeMs: 0,
  });
  assert.equal(r.updated, true);
  assert.equal(calls[0][3], `--channel=${SHA}`);
  const dir2 = setup('1.93.0');
  const same = await au.checkLatest(dir2, { probe: async () => ({ unchanged: true }), channel: async () => null, refresh: async () => {}, env: {}, minAgeMs: 0 });
  assert.deepEqual(same, { updated: false, reason: 'unchanged' });
});

test('opt-outs still win', async () => {
  const dir = setup('1.93.0');
  const r = await au.checkLatest(dir, { lookup: npmAt('1.93.0'), channel: async () => ({ version: '1.95.0', sha256: SHA }), refresh: async () => { throw new Error('no'); }, env: { THUMBGATE_NO_AUTO_UPDATE: '1' }, minAgeMs: 0 });
  assert.equal(r.reason, 'opted-out');
});

test('defaultInstall installs the verified local tarball instead of the npm spec', () => {
  const runs = [];
  au.defaultInstall('/tmp/p', '1.95.0', (args) => { runs.push(args); }, '/tmp/x/thumbgate-1.95.0.tgz');
  assert.equal(runs[0][runs[0].length - 1], '/tmp/x/thumbgate-1.95.0.tgz');
  assert.ok(!runs[0].includes('thumbgate@1.95.0'));
});

test('a malformed redirect rejects instead of crashing', async () => {
  const get = (url, opts, cb) => {
    const res = { statusCode: 302, headers: { location: 'https://[bad' }, resume() {}, on() {} };
    setImmediate(() => cb(res));
    return { on() {}, destroy() {} };
  };
  await assert.rejects(() => ch.getBuffer('https://example.test/x', { get }), /bad-redirect/);
});

test('a release train cannot restart the cooldown: the newest matured version installs', async () => {
  const dir = setup('1.93.0');
  const calls = [];
  const SHA2 = 'c'.repeat(64);
  const base = { lookup: npmAt('1.93.0'), refresh: async (argv) => { calls.push(argv); }, env: {}, channelSha: async (v) => (v === '1.95.0' ? SHA : null) };
  const t0 = Date.parse('2026-12-10T12:00:00Z');
  await au.checkLatest(dir, { ...base, now: t0, channel: async () => ({ version: '1.95.0', sha256: SHA }) });
  // Three hours later 1.95.1 is the pointer; 1.95.0 has waited, 1.95.1 has not.
  const r = await au.checkLatest(dir, { ...base, now: t0 + 3 * 3600 * 1000, channel: async () => ({ version: '1.95.1', sha256: SHA2 }) });
  assert.equal(r.updated, true);
  assert.deepEqual(calls[0], [dir, '1.95.0', 'channel', `--channel=${SHA}`]);
  // If the older checksum cannot be fetched, nothing installs.
  const dir2 = setup('1.93.0');
  await au.checkLatest(dir2, { ...base, channelSha: async () => null, now: t0, channel: async () => ({ version: '1.95.0', sha256: SHA }) });
  const r2 = await au.checkLatest(dir2, { ...base, channelSha: async () => null, now: t0 + 3 * 3600 * 1000, channel: async () => ({ version: '1.95.1', sha256: SHA2 }) });
  assert.equal(r2.updated, false);
});

test('a deprecated npm latest also blocks the channel on the quiet unchanged path', async () => {
  const dir = setup('1.93.0');
  const refresh = async () => { throw new Error('must not refresh'); };
  const channel = async () => ({ version: '1.95.0', sha256: SHA });
  const first = await au.checkLatest(dir, { lookup: npmAt('1.93.0', { deprecated: 'pulled' }), channel, refresh, env: {}, minAgeMs: 0 });
  assert.equal(first.reason, 'current');
  const quiet = await au.checkLatest(dir, { probe: async () => ({ unchanged: true }), channel, refresh, env: {}, minAgeMs: 0 });
  assert.deepEqual(quiet, { updated: false, reason: 'unchanged' });
});

test('a pending channel release shortens the next check interval', () => {
  const dir = setup('1.93.0');
  const file = path.join(path.dirname(dir), 'runtime-auto-update.json');
  fs.writeFileSync(file, JSON.stringify({ channelSeen: { '1.95.0': 1 }, latestCheckedAt: Date.parse('2026-12-10T12:00:00Z') }));
  fs.mkdirSync(path.join(dir, 'node_modules', 'thumbgate', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'thumbgate', 'bin', 'cli.js'), '');
  const spawnFn = () => ({ on() {}, unref() {} });
  const at = (ms) => au.scheduleLatestCheck({ env: {}, now: Date.parse('2026-12-10T12:00:00Z') + ms, dir, spawnFn, self: path.join(dir, 'node_modules', 'thumbgate', 'scripts', 'runtime-auto-update.js') });
  assert.equal(at(30 * 60 * 1000).started, false);
  assert.equal(at(61 * 60 * 1000).started, true);
});

test('an update asked for by init uses the channel when npm does not have that version', async () => {
  const dir = setup('1.94.0');
  const asked = [];
  const npmLacksIt = (d, version, { install } = {}) => {
    asked.push(install ? 'channel' : 'npm');
    return install ? { ok: true, before: '1.94.0', after: version } : { ok: false, before: '1.94.0', reason: 'install-failed' };
  };
  const channel = { channelSha: async () => SHA, download: async (tmp, version, sha) => { asked.push(sha); return path.join(tmp, `${version}.tgz`); } };
  assert.equal((await au.refreshToRunningVersion(dir, '1.95.0', { refresh: npmLacksIt, ...channel })).ok, true);
  assert.deepEqual(asked, ['npm', SHA, 'channel']);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((f) => f.startsWith('.channel-')), []);

  // Not on the channel either, or the channel switched off: the npm failure stands and nothing is downloaded.
  const never = async () => { throw new Error('must not download'); };
  const none = await au.refreshToRunningVersion(dir, '1.95.0', { refresh: npmLacksIt, channelSha: async () => null, download: never });
  assert.deepEqual(none, { ok: false, before: '1.94.0', reason: 'install-failed' });

  // A build that installed from npm and failed its self-test is not retried from somewhere else.
  const broken = await au.refreshToRunningVersion(dir, '1.95.0', { refresh: () => ({ ok: false, before: '1.94.0', reason: 'self-test-gate' }), channelSha: never });
  assert.equal(broken.reason, 'self-test-gate');

  const tampered = await au.refreshToRunningVersion(dir, '1.95.0', { refresh: npmLacksIt, channelSha: async () => SHA, download: async () => { throw new Error('sha256-mismatch'); } });
  assert.equal(tampered.reason, 'sha256-mismatch');
});
