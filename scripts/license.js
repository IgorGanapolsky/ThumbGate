'use strict';
const fs = require('fs');
const path = require('path');
const {
  verifyLicense: verifySignedEntitlement,
  isEnforced: isEntitlementEnforced,
} = require('./entitlement');

const {
  readLicenseData,
  tokenForKey,
  isLegacyTokenForTag,
  tokenMatchesKey,
  writeLicenseFile,
} = require('./license-file');

const VALID_PREFIXES = ['tg_pro_', 'tg_'];
const LEGACY_COMPATIBLE_KEY = /^[a-z]{4,16}_[a-f0-9]{24,}$/i;
// Marker keys (new subscription keys) are never Pro by shape: they need a counted signed token.
const MARKER_PREFIX = 'tg_s_';
const MARKER_KEY = /^tg_s_[a-f0-9]{32}$/;
const MAX_TOKEN_LIFETIME_SECONDS = 691200; // 7-day TTL plus one day
const CLOCK_SKEW_SECONDS = 86400;
const LAST_GOOD_MS = 5 * 60 * 1000;

function isMarkerKey(key) {
  return typeof key === 'string' && MARKER_KEY.test(key.trim());
}

/** A value that must be verified (marker key or three-part signed token), never accepted by shape. */
function isVerifiedOnlyKey(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return isMarkerKey(v) || v.startsWith(MARKER_PREFIX) || v.split('.').length === 3;
}

function getLicensePath(homeDir = process.env.HOME || process.env.USERPROFILE || '.') {
  return path.join(homeDir, '.thumbgate', 'license.json');
}

function getSignedConfigLicensePath(homeDir = process.env.HOME || process.env.USERPROFILE || '.') {
  return path.join(homeDir, '.config', 'thumbgate', 'license.json');
}

const LICENSE_PATH = getLicensePath();

function isLegacyKeyFormat(key) {
  return Boolean(
    typeof key === 'string'
    && key
    && !key.trim().startsWith(MARKER_PREFIX)
    && (
      VALID_PREFIXES.some((p) => key.startsWith(p))
      || LEGACY_COMPATIBLE_KEY.test(key)
    )
  );
}

function verifySignedCandidate(token, options = {}) {
  if (typeof token !== 'string' || !token.includes('.')) {
    return { valid: false };
  }
  const verified = verifySignedEntitlement(token, {
    trustedKeys: options.trustedKeys,
    now: options.now,
  });
  if (!verified.valid || verified.tier === 'free') {
    return { valid: false, reason: verified.reason || 'free_tier' };
  }
  return verified;
}

function isValidKey(key, options = {}) {
  if (typeof key !== 'string' || !key) return false;
  if (verifySignedCandidate(key, options).valid) return true;
  const env = options.env || process.env;
  if (isEntitlementEnforced(env)) return false;
  return isLegacyKeyFormat(key);
}

/** Key may be saved by `pro --activate`: entitled by shape or signature, or a marker key. */
function isActivatableKey(key, options = {}) {
  return isValidKey(key, options) || isMarkerKey(key);
}

/**
 * Does `token` count for marker key `key`? It must verify against the shipped keys, carry exp and
 * iat, have exp - iat within the ceiling and exp - now within the ceiling plus one day of skew,
 * not be expired, and not be a free tier. Returns the verified result or null.
 */
function verifyCountedToken(key, token, options = {}) {
  if (!isMarkerKey(key) || typeof token !== 'string' || !token) return null;
  const now = options.now || Math.floor(Date.now() / 1000);
  const verified = verifySignedCandidate(token, { trustedKeys: options.trustedKeys, now });
  if (!verified.valid || !verified.exp || !verified.iat) return null;
  if (verified.exp <= now) return null;
  if (verified.exp - verified.iat > MAX_TOKEN_LIFETIME_SECONDS) return null;
  if (verified.exp - now > MAX_TOKEN_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) return null;
  return verified;
}

const lastFileMarker = new Map(); // license path -> { key, at }: lets a file-only marker key survive a brief read error
const countedMemo = new Map(); // memo key -> { result, exp, at }

function fileStamp(licensePath) {
  try {
    const st = fs.statSync(licensePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * Counted token for a marker key from ~/.thumbgate/license.json: the stored token must verify, bind
 * to this key (tokenFor) and pass verifyCountedToken. Memoized by file stamp, key, home and
 * enforcement; every call re-checks now < exp, and a read error keeps the last good answer for at
 * most five minutes and never past exp.
 */
function findCountedToken(key, options = {}) {
  if (!isMarkerKey(key)) return null;
  const env = options.env || process.env;
  const now = options.now || Math.floor(Date.now() / 1000);
  const licensePath = getLicensePath(options.homeDir);
  const useMemo = true; // an injected keyset is memoized under its own key (see memoKey)
  const stamp = fileStamp(licensePath);
  const memoKey = [licensePath, tokenForKey(key), isEntitlementEnforced(env) ? '1' : '0', options.trustedKeys ? 'custom:' + JSON.stringify(options.trustedKeys) : 'shipped'].join('|');
  const prior = useMemo ? countedMemo.get(memoKey) : undefined;
  if (stamp === null) {
    if (prior && prior.result && now < prior.exp && Date.now() - prior.at < LAST_GOOD_MS) return prior.result;
    return null;
  }
  if (prior && prior.stamp === stamp) {
    if (!prior.result) return null;
    return now < prior.exp ? prior.result : null;
  }
  let result = null;
  try {
    const data = JSON.parse(fs.readFileSync(licensePath, 'utf8'));
    if (data && tokenMatchesKey(data, key)) {
      result = verifyCountedToken(key, data.token, { now, trustedKeys: options.trustedKeys });
      if (result && isLegacyTokenForTag(data.tokenFor)) {
        try {
          writeLicenseFile({ tokenFor: tokenForKey(key) }, {
            homeDir: options.homeDir,
            when: (cur) => cur.key === data.key && cur.token === data.token && cur.tokenFor === data.tokenFor,
          });
        } catch { /* read-only home or busy lock: keep using the verified token */ }
      }
    }
  } catch {
    if (prior && prior.result && now < prior.exp && Date.now() - prior.at < LAST_GOOD_MS) return prior.result;
    return null;
  }
  if (useMemo) countedMemo.set(memoKey, { stamp, result, exp: result ? result.exp : 0, at: Date.now() });
  return result;
}

function countedResult(verified, source, extra = {}) {
  return {
    valid: true,
    signed: true,
    tier: verified.tier,
    features: verified.features,
    source,
    ...extra,
  };
}

/** The key local Pro is judged on: ThumbGate env keys first, then the file's key. */
function getEffectiveKey(options = {}) {
  const env = options.env || process.env;
  for (const name of ['THUMBGATE_API_KEY', 'THUMBGATE_PRO_KEY']) {
    const v = typeof env[name] === 'string' ? env[name].trim() : '';
    if (v) return { key: v, source: 'env', envVar: name };
  }
  const data = readLicenseData(options.homeDir);
  const fileKey = typeof data.key === 'string' ? data.key.trim() : '';
  return fileKey ? { key: fileKey, source: 'file' } : { key: '', source: null };
}

function verifyLicense(options = {}) {
  const env = options.env || process.env;
  const enforced = isEntitlementEnforced(env);

  // 1. Check explicit signed Ed25519 license env (THUMBGATE_LICENSE) first.
  if (typeof env.THUMBGATE_LICENSE === 'string' && env.THUMBGATE_LICENSE.trim()) {
    const signed = verifySignedCandidate(env.THUMBGATE_LICENSE.trim(), options);
    if (signed.valid) {
      return {
        valid: true,
        signed: true,
        tier: signed.tier,
        features: signed.features,
        source: 'env',
        envVar: 'THUMBGATE_LICENSE',
      };
    }
  }

  // 2. Only ThumbGate's own env vars are license candidates — scanning foreign
  // *_API_KEY / *_PRO_KEY vars would treat another vendor's secret as a
  // license key. The result object never carries the raw key value.
  const envCandidates = [
    ['THUMBGATE_API_KEY', env.THUMBGATE_API_KEY],
    ['THUMBGATE_PRO_KEY', env.THUMBGATE_PRO_KEY],
    ...Object.entries(env)
      .filter(([name]) => name.startsWith('THUMBGATE_') && /(?:_API_KEY|_PRO_KEY)$/.test(name)),
  ];
  for (const [envVar, value] of envCandidates) {
    if (typeof value !== 'string' || !value) continue;
    if (isMarkerKey(value)) {
      // A marker key is Pro only with a counted token; it is never accepted by shape.
      const counted = findCountedToken(value.trim(), options);
      if (counted) return countedResult(counted, 'file', { envVar, path: getLicensePath(options.homeDir) });
      continue;
    }
    const signed = verifySignedCandidate(value, options);
    if (signed.valid) {
      return {
        valid: true,
        signed: true,
        tier: signed.tier,
        features: signed.features,
        source: 'env',
        envVar,
      };
    }
    if (!enforced && isLegacyKeyFormat(value)) {
      return { valid: true, source: 'env', envVar };
    }
  }

  // 3. Check ~/.config/thumbgate/license.json for signed Ed25519 tokens.
  const signedConfigPath = getSignedConfigLicensePath(options.homeDir);
  try {
    if (fs.existsSync(signedConfigPath)) {
      const data = JSON.parse(fs.readFileSync(signedConfigPath, 'utf8'));
      const token = data.license || data.token || data.key;
      const signed = verifySignedCandidate(token, options);
      if (signed.valid) {
        return {
          valid: true,
          signed: true,
          tier: signed.tier,
          features: signed.features,
          source: 'file',
          activatedAt: data.activatedAt,
          path: signedConfigPath,
        };
      }
    }
  } catch (_) {}

  // 4. Check ~/.thumbgate/license.json (signed token or, when not enforced, legacy key).
  const licensePath = getLicensePath(options.homeDir);
  try {
    if (fs.existsSync(licensePath)) {
      const data = JSON.parse(fs.readFileSync(licensePath, 'utf8'));
      const fileKey = typeof data.key === 'string' ? data.key.trim() : '';
      if (isMarkerKey(fileKey)) {
        const counted = findCountedToken(fileKey, options);
        if (counted) {
          lastFileMarker.set(licensePath, { key: fileKey, at: Date.now() });
          return countedResult(counted, 'file', { activatedAt: data.activatedAt, path: licensePath });
        }
        return { valid: false, source: null };
      }
      // A token written by the refresh flow (tokenFor present) with no usable key is never
      // accepted through the looser signed-token path below.
      const candidate = data.key || (data.tokenFor ? null : (data.license || data.token));
      const signed = verifySignedCandidate(candidate, options);
      if (signed.valid) {
        return {
          valid: true,
          signed: true,
          tier: signed.tier,
          features: signed.features,
          source: 'file',
          activatedAt: data.activatedAt,
          path: licensePath,
        };
      }
      if (!enforced && isLegacyKeyFormat(data.key)) {
        return {
          valid: true,
          source: 'file',
          activatedAt: data.activatedAt,
          path: licensePath,
        };
      }
    }
  } catch (_) {}

  // Transient read error on a file-only marker license: last good result, 5 minutes max, never past exp.
  const recent = lastFileMarker.get(licensePath);
  if (recent && Date.now() - recent.at < LAST_GOOD_MS) {
    const counted = findCountedToken(recent.key, options);
    if (counted) return countedResult(counted, 'file', { path: licensePath });
  }

  return {
    valid: false,
    source: null,
    ...(enforced ? { reason: 'signed_entitlement_required' } : {}),
  };
}

function isProLicensed(options) {
  return verifyLicense(options).valid;
}

function activateLicense(key, options = {}) {
  if (!isActivatableKey(key, options)) {
    const enforced = isEntitlementEnforced(options.env || process.env);
    return {
      success: false,
      error: enforced
        ? 'Invalid license token. Signed Ed25519 entitlement token required when THUMBGATE_ENFORCE_ENTITLEMENTS=1.'
        : 'Invalid key format. Expected signed Ed25519 token, tg_..., or tg_pro_...',
    };
  }

  const licensePath = writeLicenseFile({
    key: String(key).trim(),
    activatedAt: new Date().toISOString(),
    version: require('../package.json').version,
  }, { homeDir: options.homeDir });
  return { success: true, path: licensePath };
}

module.exports = {
  verifyLicense,
  isProLicensed,
  activateLicense,
  isValidKey,
  isActivatableKey,
  isMarkerKey,
  isVerifiedOnlyKey,
  verifyCountedToken,
  findCountedToken,
  getEffectiveKey,
  MAX_TOKEN_LIFETIME_SECONDS,
  VALID_PREFIXES,
  LICENSE_PATH,
  getLicensePath,
};
