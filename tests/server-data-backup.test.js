'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bk = require('../scripts/server-data-backup');

const env = { THUMBGATE_BACKUP_KEY: 'test-passphrase-not-a-real-secret' };
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tgbak-')); }

test('backup then restore into an empty dir returns identical files, and the file is not readable plaintext', () => {
  const data = tmp();
  fs.writeFileSync(path.join(data, 'team-store.json'), '{"teams":{"t1":{"name":"SECRET-TEAM-NAME"}}}');
  fs.mkdirSync(path.join(data, 'sub'));
  fs.writeFileSync(path.join(data, 'sub', 'a.jsonl'), 'one\ntwo\n');
  const out = path.join(tmp(), 'x.tgbak');
  assert.equal(bk.backup(data, out, env).files, 2);
  assert.ok(!fs.readFileSync(out).includes('SECRET-TEAM-NAME'), 'ciphertext must not contain plaintext');
  const to = path.join(tmp(), 'restored');
  assert.equal(bk.restore(out, to, env).files, 2);
  assert.equal(fs.readFileSync(path.join(to, 'team-store.json'), 'utf8'), fs.readFileSync(path.join(data, 'team-store.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(to, 'sub', 'a.jsonl'), 'utf8'), 'one\ntwo\n');
});

test('wrong key, short key, damaged file and non-empty target are all refused', () => {
  const data = tmp();
  fs.writeFileSync(path.join(data, 'f.json'), '{}');
  const out = path.join(tmp(), 'x.tgbak');
  bk.backup(data, out, env);
  assert.throws(() => bk.open(out, { THUMBGATE_BACKUP_KEY: 'another-long-passphrase-xx' }), /wrong key/);
  assert.throws(() => bk.open(out, { THUMBGATE_BACKUP_KEY: 'short' }), /at least/);
  const bad = Buffer.from(fs.readFileSync(out)); bad[bad.length - 1] ^= 1;
  const badFile = path.join(tmp(), 'bad.tgbak'); fs.writeFileSync(badFile, bad);
  assert.throws(() => bk.open(badFile, env), /wrong key or damaged/);
  assert.throws(() => bk.restore(out, data, env), /not empty/);
});
