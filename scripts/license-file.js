'use strict';
// Single writer for ~/.thumbgate/license.json. Every code path that saves a key or a token goes
// through writeLicenseFile so concurrent writers (a refresh in the background, `pro --activate`)
// cannot lose each other's fields. Design: docs/designs/2026-12-22-signed-pro-keys-phase1.md.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const LOCK_POLL_MS = 25;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 30000;
const TOKEN_FIELDS = ['token', 'tokenExp', 'tokenFor'];
const TOKEN_FOR_KEY_PREFIX = 's1:';
const TOKEN_FOR_KEY_SALT = 'thumbgate-license-token-for-v1';
const TOKEN_FOR_KEY_CACHE_LIMIT = 256;
const LEGACY_TOKEN_FOR_RE = /^[0-9a-f]{16}$/;
const tokenForKeyCache = new Map();

function licenseFilePath(homeDir) {
  const home = homeDir || process.env.HOME || process.env.USERPROFILE || os.homedir() || '.';
  return path.join(home, '.thumbgate', 'license.json');
}

/**
 * Versioned deterministic consistency tag (`s1:<16-hex>`) binding a cached signed token
 * to its API key. Uses scrypt (matching src/api/server.js hashDataIdentity) so API keys
 * are never passed through a fast digest; bounded memoization keeps repeated lookups O(1).
 */
function tokenForKey(key) {
  const normalized = String(key || '').trim();
  const cached = tokenForKeyCache.get(normalized);
  if (cached) return cached;
  const derived = TOKEN_FOR_KEY_PREFIX + crypto.scryptSync(
    normalized,
    TOKEN_FOR_KEY_SALT,
    8,
    { N: 16384, r: 8, p: 1 },
  ).toString('hex');
  if (tokenForKeyCache.size >= TOKEN_FOR_KEY_CACHE_LIMIT) tokenForKeyCache.clear();
  tokenForKeyCache.set(normalized, derived);
  return derived;
}

/** Pre-scrypt tokenFor values were bare 16-character lowercase hex digests. */
function isLegacyTokenForTag(tag) {
  return typeof tag === 'string' && LEGACY_TOKEN_FOR_RE.test(tag);
}

/**
 * Does `data.tokenFor` bind `data.token` to `key`? Matches the current `s1:` scrypt tag
 * for any key, and preserves offline compatibility for pre-upgrade bare 16-hex tags when
 * the file stores the exact same key (writeLicenseFile always wipes token fields on key change).
 */
function tokenMatchesKey(data, key) {
  if (!data || typeof data !== 'object') return false;
  if (data.tokenFor === tokenForKey(key)) return true;
  const normalized = String(key || '').trim();
  return Boolean(
    normalized
    && isLegacyTokenForTag(data.tokenFor)
    && typeof data.key === 'string'
    && data.key.trim() === normalized,
  );
}

/** Opportunistically upgrade a pre-scrypt file-stored tokenFor tag in place (best-effort). */
function migrateLegacyTokenTag(data, key, homeDir) {
  if (!data || !isLegacyTokenForTag(data.tokenFor)) return;
  try {
    writeLicenseFile({ tokenFor: tokenForKey(key) }, {
      homeDir,
      when: (cur) => cur.key === data.key && cur.token === data.token && cur.tokenFor === data.tokenFor,
    });
  } catch { /* read-only home or busy lock: verified token still works */ }
}

function readLicenseData(homeDir) {
  try {
    const data = JSON.parse(fs.readFileSync(licenseFilePath(homeDir), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function tryLock(lockPath, nowMs) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const fd = fs.openSync(lockPath, 'wx');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return false;
    try {
      const age = nowMs - fs.statSync(lockPath).mtimeMs;
      if (age > LOCK_STALE_MS) {
        fs.unlinkSync(lockPath);
        const fd = fs.openSync(lockPath, 'wx');
        fs.closeSync(fd);
        return true;
      }
    } catch { /* lost the race; caller retries */ }
    return false;
  }
}

function releaseLock(lockPath) {
  try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
}

function applyPatch(existing, patch) {
  const next = { ...existing };
  const keyChanged = Object.prototype.hasOwnProperty.call(patch, 'key')
    && typeof patch.key === 'string'
    && patch.key !== existing.key
    // an env-only token (no stored key) stays when issued for the key being saved
    && !(existing.key === undefined && existing.tokenFor === tokenForKey(patch.key));
  if (keyChanged) {
    for (const f of TOKEN_FIELDS) delete next[f];
  }
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return next;
}

function writeAtomic(target, data) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Merge `patch` into the license file and return its path. A null value deletes a field. Setting a
 * different `key` drops token, tokenExp and tokenFor unless the patch supplies them. `when`, if given,
 * runs under the lock on the stored data; returning false skips the write (the result is null).
 */
function writeLicenseFile(patch, { homeDir, when } = {}) {
  const target = licenseFilePath(homeDir);
  const lockPath = `${target}.lock`;
  const started = Date.now();
  let locked = false;
  while (!(locked = tryLock(lockPath, Date.now()))) {
    if (Date.now() - started > LOCK_WAIT_MS) break;
    sleepMs(LOCK_POLL_MS);
  }
  if (!locked) throw new Error('license file is busy');
  try {
    const existing = readLicenseData(homeDir);
    if (typeof when === 'function' && !when(existing)) return null;
    writeAtomic(target, applyPatch(existing, patch || {}));
  } finally {
    releaseLock(lockPath);
  }
  return target;
}

/**
 * Claim a refresh attempt without waiting: true only when the lock was free and the previous
 * `lastTry` is older than gapSeconds. The claim itself writes `lastTry`.
 */
function claimAttempt({ homeDir, gapSeconds, nowSeconds }) {
  const target = licenseFilePath(homeDir);
  const lockPath = `${target}.lock`;
  if (!tryLock(lockPath, Date.now())) return false;
  try {
    const data = readLicenseData(homeDir);
    if (typeof data.lastTry === 'number' && nowSeconds - data.lastTry < gapSeconds) return false;
    writeAtomic(target, applyPatch(data, { lastTry: nowSeconds }));
    return true;
  } catch {
    return false;
  } finally {
    releaseLock(lockPath);
  }
}

module.exports = {
  licenseFilePath,
  readLicenseData,
  tokenForKey,
  isLegacyTokenForTag,
  tokenMatchesKey,
  migrateLegacyTokenTag,
  writeLicenseFile,
  claimAttempt,
  TOKEN_FIELDS,
};
