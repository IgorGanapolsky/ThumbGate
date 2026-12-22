'use strict';
const crypto = require('crypto');
// Server-side signing of short-lived Pro tokens. Never logs or returns key material.
// Design: docs/designs/2026-12-22-signed-pro-keys-phase1.md.
const { issueLicense, verifyLicense } = require('./entitlement');

const LICENSE_TOKEN_TTL_SECONDS = 604800; // 7 days
const TTL_TEST_MIN = 60;
const TTL_TEST_MAX = 691200;
const PAID_TIERS = new Set(['pro', 'team', 'enterprise']);
const PROBE_CACHE_MS = 60000;

let probeCache = null; // { at, signature, ok }
let testTrustedKeys = null; // test-only override of the shipped public keys

/** Test seam: ignored unless NODE_ENV is "test". Pass null to clear. */
function setTrustedKeysForTests(keys) {
  if (process.env.NODE_ENV !== 'test') return;
  testTrustedKeys = keys && typeof keys === 'object' ? keys : null;
  probeCache = null;
}

function effectiveTrustedKeys(trustedKeys) {
  return trustedKeys || testTrustedKeys || undefined;
}

function readSigningConfig(env = process.env) {
  const raw = typeof env.THUMBGATE_ENTITLEMENT_PRIVATE_KEY === 'string'
    ? env.THUMBGATE_ENTITLEMENT_PRIVATE_KEY.trim()
    : '';
  const kid = typeof env.THUMBGATE_ENTITLEMENT_KID === 'string' ? env.THUMBGATE_ENTITLEMENT_KID.trim() : '';
  if (!raw || !kid) return null;
  const pem = raw.includes('BEGIN') ? raw.replace(/\\n/g, '\n') : Buffer.from(raw, 'base64').toString('utf8');
  if (!pem.includes('BEGIN')) return null;
  return { pem, kid };
}

/** TTL in seconds: the 7-day constant, or the test-only override when NODE_ENV is "test". */
function resolveTtlSeconds(env = process.env) {
  if (env.NODE_ENV === 'test' && env.THUMBGATE_LICENSE_TTL_SECONDS) {
    const n = Number(env.THUMBGATE_LICENSE_TTL_SECONDS);
    if (Number.isInteger(n) && n >= TTL_TEST_MIN && n <= TTL_TEST_MAX) return n;
  }
  return LICENSE_TOKEN_TTL_SECONDS;
}

function signAndVerify(config, claims, { trustedKeys: given, now }) {
  const trustedKeys = effectiveTrustedKeys(given);
  let token;
  try {
    token = issueLicense(config.pem, { ...claims, kid: config.kid });
  } catch {
    return null;
  }
  const checked = verifyLicense(token, { trustedKeys, now });
  if (!checked.valid || !checked.exp || checked.tier === 'free') return null;
  return { token, exp: checked.exp };
}

/** True when the server has a private key and kid whose probe token verifies against the shipped keys. */
function isSigningConfigured(env = process.env, { trustedKeys: given, nowMs = Date.now() } = {}) {
  const config = readSigningConfig(env);
  if (!config) return false;
  const trustedKeys = effectiveTrustedKeys(given);
  const keysetId = trustedKeys ? crypto.createHash('sha256').update(JSON.stringify(trustedKeys)).digest('hex').slice(0, 16) : 'shipped';
  const signature = `${config.kid}:${config.pem.length}:${keysetId}`;
  if (probeCache && probeCache.signature === signature && nowMs - probeCache.at < PROBE_CACHE_MS) {
    return probeCache.ok;
  }
  const now = Math.floor(nowMs / 1000);
  const ok = Boolean(signAndVerify(config, { tier: 'pro', customerId: 'probe', iat: now, exp: now + 60 }, { trustedKeys, now }));
  probeCache = { at: nowMs, signature, ok };
  return ok;
}

function resetProbeCache() {
  probeCache = null;
  testTrustedKeys = null;
}

/** Issue a token for a paid tier, or null (not configured, free or unknown tier, self-check failed). */
function issueProToken({ tier, customerId } = {}, { env = process.env, now, trustedKeys } = {}) {
  const config = readSigningConfig(env);
  if (!config) return null;
  const normalizedTier = String(tier || '').trim().toLowerCase();
  if (!PAID_TIERS.has(normalizedTier)) return null;
  const iat = now || Math.floor(Date.now() / 1000);
  const exp = iat + resolveTtlSeconds(env);
  const out = signAndVerify(config, { tier: normalizedTier, customerId, iat, exp }, { trustedKeys, now: iat });
  if (!out) return null;
  return { token: out.token, exp: out.exp };
}

module.exports = {
  LICENSE_TOKEN_TTL_SECONDS,
  issueProToken,
  isSigningConfigured,
  resolveTtlSeconds,
  resetProbeCache,
  setTrustedKeysForTests,
};
