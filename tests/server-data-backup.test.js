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

test('a SQLite database that a running server still holds open is backed up with its committed rows', () => {
  const Database = require('better-sqlite3');
  const data = tmp();
  const live = new Database(path.join(data, 'lessons.sqlite'));
  try {
    live.pragma('journal_mode = WAL');
    live.pragma('wal_autocheckpoint = 0');
    live.exec('CREATE TABLE lessons (id TEXT)');
    live.prepare('INSERT INTO lessons VALUES (?)').run('committed-row');
    const out = path.join(tmp(), 'x.tgbak');
    // One file: the database is snapshotted whole, so its -wal and -shm sidecars are not copied.
    assert.equal(bk.backup(data, out, env).files, 1);
    const to = path.join(tmp(), 'restored');
    bk.restore(out, to, env);
    const restored = new Database(path.join(to, 'lessons.sqlite'), { readonly: true });
    assert.deepEqual(restored.prepare('SELECT id FROM lessons').all(), [{ id: 'committed-row' }]);
    restored.close();
  } finally {
    live.close();
  }
});

test('restored folders are owner-only, the vector table is kept, and a failed write keeps the old backup', (t) => {
  const data = tmp();
  fs.mkdirSync(path.join(data, 'lancedb'));
  fs.writeFileSync(path.join(data, 'lancedb', 'vectors.bin'), 'v');
  const dir = tmp();
  const out = path.join(dir, 'x.tgbak');
  assert.equal(bk.backup(data, out, env).files, 1);
  const to = tmp();
  fs.chmodSync(to, 0o755);
  bk.restore(out, to, env);
  assert.equal(fs.statSync(to).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(to, 'lancedb')).mode & 0o777, 0o700);

  const before = fs.readFileSync(out);
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; });
  fs.renameSync = () => { throw new Error('disk full'); };
  assert.throws(() => bk.backup(data, out, env), /disk full/);
  assert.deepEqual(fs.readFileSync(out), before);
  assert.deepEqual(fs.readdirSync(dir), ['x.tgbak']);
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

test('restore holds device tokens aside, and backup refuses to write inside the data directory', () => {
  const data = tmp();
  fs.writeFileSync(path.join(data, 'sync-devices.json'), '{"devices":[]}');
  const out = path.join(tmp(), 'x.tgbak');
  bk.backup(data, out, env);
  const to = path.join(tmp(), 'restored');
  bk.restore(out, to, env);
  assert.deepEqual(fs.readdirSync(to), ['sync-devices.json.restored']);
  assert.throws(() => bk.backup(data, path.join(data, 'self.tgbak'), env), /outside the data directory/);
  assert.deepEqual(fs.readdirSync(data), ['sync-devices.json']);
});
