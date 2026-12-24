'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ch = require('../scripts/channel-update');

const SHA = 'a'.repeat(64);

test('channelLatest needs latest.txt and the .sha256 file to agree', async () => {
  const files = { '/latest.txt': `1.95.0 ${SHA}\n`, '/thumbgate-1.95.0.tgz.sha256': `${SHA}  thumbgate-1.95.0.tgz\n` };
  assert.equal(ch.DEFAULT_BASE, 'https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-portable');
  const fetchBuffer = async (url) => {
    assert.ok(url.startsWith(ch.DEFAULT_BASE + '/'));
    return Buffer.from(files[url.slice(ch.DEFAULT_BASE.length)]);
  };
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

test('downloadVerified refuses bytes that do not match the checksum and writes nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('tarball bytes');
  const good = crypto.createHash('sha256').update(bytes).digest('hex');
  const fetchBuffer = () => Promise.resolve(bytes);
  const file = await ch.downloadVerified(dir, '1.95.0', good, { env: {}, fetchBuffer });
  assert.equal(fs.readFileSync(file, 'utf8'), 'tarball bytes');
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dl-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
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

test('a malformed redirect rejects instead of crashing', async () => {
  const get = (url, opts, cb) => {
    const res = { statusCode: 302, headers: { location: 'https://[bad' }, resume() {}, on() {} };
    setImmediate(() => cb(res));
    return { on() {}, destroy() {} };
  };
  await assert.rejects(() => ch.getBuffer('https://example.test/x', { get }), /bad-redirect/);
});

test('pinned checksums use the configured secure channel and reject malformed or disabled requests locally', async () => {
  const seen = [];
  const env = { THUMBGATE_CHANNEL_BASE_URL: 'https://mirror.example/stable/' };
  const fetchBuffer = async (url) => { seen.push(url); return Buffer.from(SHA); };
  assert.equal(await ch.channelSha('1.2.3', { env, fetchBuffer }), SHA);
  assert.equal(await ch.channelSha('1x2x3', { env, fetchBuffer }), null);
  assert.equal(await ch.channelSha('1.2.3', { env: { ...env, THUMBGATE_UPDATE_CHANNEL: '0' }, fetchBuffer }), null);
  assert.deepEqual(seen, ['https://mirror.example/stable/thumbgate-1.2.3.tgz.sha256']);
  assert.equal(await ch.channelSha('1.2.3', { env, fetchBuffer: async () => Buffer.from('incomplete') }), null);
});

test('a redirect cannot downgrade a secure channel to plain HTTP', async () => {
  let requests = 0;
  const get = (url, opts, cb) => {
    requests++;
    setImmediate(() => cb({ statusCode: 302, headers: { location: 'http://mirror.example' }, resume() {} }));
    return { on() {} };
  };
  await assert.rejects(ch.getBuffer('https://mirror.example/latest.txt', { get }), /https-only/);
  assert.equal(requests, 1);
});
