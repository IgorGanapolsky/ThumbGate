'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  licenseFilePath,
  readLicenseData,
  tokenForKey,
  writeLicenseFile,
  claimAttempt,
} = require('../scripts/license-file');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-license-file-'));
}

test('writeLicenseFile merges, keeps unknown fields and returns the path', () => {
  const homeDir = tmpHome();
  const first = writeLicenseFile({ key: 'tg_abc', activatedAt: '2026-12-01T00:00:00.000Z', custom: 7 }, { homeDir });
  assert.equal(first, licenseFilePath(homeDir));
  writeLicenseFile({ savedAt: 'now' }, { homeDir });
  const data = readLicenseData(homeDir);
  assert.equal(data.key, 'tg_abc');
  assert.equal(data.activatedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(data.custom, 7);
  assert.equal(data.savedAt, 'now');
});

test('setting a different key drops the stored token fields; the same key keeps them', () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: 'tg_s_one', token: 'a.b.c', tokenExp: 5, tokenFor: tokenForKey('tg_s_one') }, { homeDir });
  writeLicenseFile({ key: 'tg_s_one' }, { homeDir });
  assert.equal(readLicenseData(homeDir).token, 'a.b.c');
  writeLicenseFile({ key: 'tg_s_two' }, { homeDir });
  const data = readLicenseData(homeDir);
  assert.equal(data.token, undefined);
  assert.equal(data.tokenFor, undefined);
  assert.equal(data.key, 'tg_s_two');
});

test('a null value deletes a field and a torn file is treated as empty', () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: 'tg_x', lastOutcome: 'ok' }, { homeDir });
  writeLicenseFile({ lastOutcome: null }, { homeDir });
  assert.equal(readLicenseData(homeDir).lastOutcome, undefined);
  fs.writeFileSync(licenseFilePath(homeDir), '{"key": "tg_x", "tok');
  assert.deepEqual(readLicenseData(homeDir), {});
  writeLicenseFile({ key: 'tg_y' }, { homeDir });
  assert.equal(readLicenseData(homeDir).key, 'tg_y');
});

test('the file is written with mode 0600 on POSIX', { skip: process.platform === 'win32' }, () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: 'tg_x' }, { homeDir });
  assert.equal(fs.statSync(licenseFilePath(homeDir)).mode & 0o777, 0o600);
});

test('a stale lock is taken over', () => {
  const homeDir = tmpHome();
  const target = licenseFilePath(homeDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const lock = `${target}.lock`;
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  writeLicenseFile({ key: 'tg_x' }, { homeDir });
  assert.equal(readLicenseData(homeDir).key, 'tg_x', 'stale lock is replaced');
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

test('claimAttempt allows one attempt per gap', () => {
  const homeDir = tmpHome();
  assert.equal(claimAttempt({ homeDir, gapSeconds: 21600, nowSeconds: 1_000_000 }), true);
  assert.equal(claimAttempt({ homeDir, gapSeconds: 21600, nowSeconds: 1_000_100 }), false);
  assert.equal(claimAttempt({ homeDir, gapSeconds: 21600, nowSeconds: 1_000_000 + 21600 }), true);
});

test('two sequential writers do not lose each other\'s fields', () => {
  const homeDir = tmpHome();
  writeLicenseFile({ token: 't', tokenExp: 1 }, { homeDir });
  writeLicenseFile({ lastTry: 9 }, { homeDir });
  const data = readLicenseData(homeDir);
  assert.equal(data.token, 't');
  assert.equal(data.lastTry, 9);
});

test('tokenForKey returns a deterministic versioned scrypt tag and trims whitespace', () => {
  const a = tokenForKey('tg_example_key');
  const b = tokenForKey('  tg_example_key  ');
  const c = tokenForKey('tg_other_key');
  assert.match(a, /^s1:[0-9a-f]{16}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
