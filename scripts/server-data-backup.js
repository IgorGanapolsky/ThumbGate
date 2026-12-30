#!/usr/bin/env node
'use strict';

/**
 * server-data-backup.js — encrypted, restorable snapshot of the hosted server's data directory
 * (team-store.json, sync-devices.json, key store, revenue ledger ...). It holds customers' team rules and
 * device tokens, so the snapshot is always AES-256-GCM encrypted; the key comes from an environment variable and is never
 * printed or written. Free: no Railway backup plan, no third-party service.
 *
 *   THUMBGATE_BACKUP_KEY=<passphrase> node scripts/server-data-backup.js backup  <dataDir> <out.tgbak>
 *   THUMBGATE_BACKUP_KEY=<passphrase> node scripts/server-data-backup.js restore <in.tgbak> <emptyDir>
 *   THUMBGATE_BACKUP_KEY=<passphrase> node scripts/server-data-backup.js verify  <in.tgbak>
 *
 * restore refuses a non-empty target, so it can never overwrite live data; copy files over by hand after checking.
 * Device tokens come back as sync-devices.json.restored, which the server does not read, so a device revoked after
 * the backup stays revoked (devices pair again, or rename the file after checking it). Keys and team members removed
 * after the backup date have to be removed again. Files are read one after another, so take the backup while nothing
 * is writing. The whole archive is built in memory: past roughly 380 MB of data, backup fails instead of writing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAGIC = Buffer.from('TGBAK1\n');
// lancedb stays in: nothing rebuilds the vector table after a restore.
const SKIP = new Set(['node_modules', '.git']);
const MIN_KEY_LENGTH = 16;
const DEVICE_STORE = 'sync-devices.json';

function keyFrom(env, salt) {
  const secret = String(env.THUMBGATE_BACKUP_KEY || '');
  if (secret.length < MIN_KEY_LENGTH) throw new Error(`THUMBGATE_BACKUP_KEY must be set (at least ${MIN_KEY_LENGTH} characters)`);
  return crypto.scryptSync(secret, salt, 32);
}

function collect(root, dir = root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(root, full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\0');

function isSqlite(file) {
  const head = Buffer.alloc(SQLITE_HEADER.length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  return head.equals(SQLITE_HEADER);
}

// Copying a live database and its write-ahead log one after the other can lose committed rows, so SQLite writes the
// snapshot itself. The plaintext copy lives in a private temporary folder only until it is read.
function snapshotSqlite(file) {
  const { Database } = require('./sqlite-driver');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgbak-db-'));
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    const copy = path.join(dir, 'snapshot.sqlite');
    db.prepare('VACUUM INTO ?').run(copy);
    return fs.readFileSync(copy);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function backup(dataDir, outFile, env = process.env) {
  const root = path.resolve(dataDir);
  // An archive inside the data directory would be packed into the next one, which then grows every run.
  if (path.resolve(outFile).startsWith(root + path.sep)) throw new Error('write the backup outside the data directory');
  const found = collect(root);
  const databases = new Set(found.filter(isSqlite));
  const sidecar = (file) => ['-wal', '-shm', '-journal'].some((end) => file.endsWith(end) && databases.has(file.slice(0, -end.length)));
  const files = found.filter((full) => !sidecar(full)).map((full) => {
    const data = databases.has(full) ? snapshotSqlite(full) : fs.readFileSync(full);
    return { path: path.relative(root, full), mode: fs.statSync(full).mode & 0o777, sha256: crypto.createHash('sha256').update(data).digest('hex'), data: data.toString('base64') };
  });
  const plain = Buffer.from(JSON.stringify({ createdAt: new Date().toISOString(), files }));
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(env, salt), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  // Written beside the target and renamed, so a failed write (full disk) leaves the previous backup whole.
  const partial = `${outFile}.${crypto.randomBytes(6).toString('hex')}.partial`;
  try {
    fs.writeFileSync(partial, Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]), { mode: 0o600, flag: 'wx' });
    fs.renameSync(partial, outFile);
  } finally {
    fs.rmSync(partial, { force: true });
  }
  return { files: files.length, bytes: fs.statSync(outFile).size };
}

function open(inFile, env = process.env) {
  const raw = fs.readFileSync(inFile);
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a ThumbGate backup file');
  let at = MAGIC.length;
  const salt = raw.subarray(at, at += 16);
  const iv = raw.subarray(at, at += 12);
  const tag = raw.subarray(at, at += 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFrom(env, salt), iv);
  decipher.setAuthTag(tag);
  let plain;
  try { plain = Buffer.concat([decipher.update(raw.subarray(at)), decipher.final()]); } catch { throw new Error('wrong key or damaged backup'); }
  const bundle = JSON.parse(plain.toString('utf8'));
  for (const f of bundle.files) {
    const data = Buffer.from(f.data, 'base64');
    if (crypto.createHash('sha256').update(data).digest('hex') !== f.sha256) throw new Error(`checksum mismatch: ${f.path}`);
  }
  return bundle;
}

function restore(inFile, targetDir, env = process.env) {
  const bundle = open(inFile, env);
  const target = path.resolve(targetDir);
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error('target directory is not empty; restore only into an empty directory');
  // The backup keeps file modes but not folder modes, so the restored plaintext goes into owner-only folders.
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.chmodSync(target, 0o700);
  for (const f of bundle.files) {
    const held = path.basename(f.path) === DEVICE_STORE ? '.restored' : '';
    const dest = path.resolve(target, f.path + held);
    if (!dest.startsWith(target + path.sep)) throw new Error(`unsafe path in backup: ${f.path}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, Buffer.from(f.data, 'base64'), { mode: f.mode || 0o600 });
  }
  return { files: bundle.files.length, createdAt: bundle.createdAt };
}

function main(argv, env = process.env) {
  const [cmd, a, b] = argv;
  if (cmd === 'backup' && a && b) return backup(a, b, env);
  if (cmd === 'restore' && a && b) return restore(a, b, env);
  if (cmd === 'verify' && a) { const bundle = open(a, env); return { files: bundle.files.length, createdAt: bundle.createdAt, ok: true }; }
  throw new Error('usage: server-data-backup.js backup <dataDir> <out> | restore <in> <emptyDir> | verify <in>');
}

if (require.main === module) {
  try { process.stdout.write(`${JSON.stringify(main(process.argv.slice(2)))}\n`); } catch (err) { process.stderr.write(`${err.message}\n`); process.exit(1); }
}

module.exports = { backup, restore, open, main };
