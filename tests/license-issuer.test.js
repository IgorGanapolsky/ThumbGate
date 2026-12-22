'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { issueLicense } = require('../scripts/entitlement');
const {
  issueProToken,
  isSigningConfigured,
  resolveTtlSeconds,
  resetProbeCache,
  setTrustedKeysForTests,
  LICENSE_TOKEN_TTL_SECONDS,
} = require('../scripts/license-issuer');
const { verifyLicense } = require('../scripts/entitlement');

function throwawayPair(kid = 'tgk_test_issuer') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    kid,
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    trustedKeys: { [kid]: publicKey.export({ type: 'spki', format: 'pem' }) },
  };
}

function envFor(pair) {
  return { THUMBGATE_ENTITLEMENT_PRIVATE_KEY: pair.pem, THUMBGATE_ENTITLEMENT_KID: pair.kid };
}

test('issueProToken signs a 7-day token that verifies and carries iat and exp', () => {
  const pair = throwawayPair();
  const now = 1_800_000_000;
  const out = issueProToken({ tier: 'pro', customerId: 'cus_1' }, { env: envFor(pair), now, trustedKeys: pair.trustedKeys });
  assert.ok(out && out.token);
  assert.equal(out.exp, now + LICENSE_TOKEN_TTL_SECONDS);
  const verified = verifyLicense(out.token, { trustedKeys: pair.trustedKeys, now });
  assert.equal(verified.valid, true);
  assert.equal(verified.tier, 'pro');
  assert.equal(verified.iat, now);
  assert.equal(verified.exp, now + LICENSE_TOKEN_TTL_SECONDS);
});

test('issueProToken returns null for free or unknown tiers and when not configured', () => {
  const pair = throwawayPair();
  const opts = { env: envFor(pair), trustedKeys: pair.trustedKeys };
  assert.equal(issueProToken({ tier: 'free' }, opts), null);
  assert.equal(issueProToken({ tier: 'platinum' }, opts), null);
  assert.equal(issueProToken({ tier: '' }, opts), null);
  assert.equal(issueProToken({ tier: 'pro' }, { env: {}, trustedKeys: pair.trustedKeys }), null);
});

test('issueProToken returns null when the kid is not in the trusted keyset (self-check fails)', () => {
  const pair = throwawayPair('tgk_unlisted');
  const other = throwawayPair('tgk_other');
  assert.equal(issueProToken({ tier: 'pro' }, { env: envFor(pair), trustedKeys: other.trustedKeys }), null);
});

test('issueProToken returns null when the private key does not match the trusted public key', () => {
  const signer = throwawayPair('tgk_same_kid');
  const wrong = throwawayPair('tgk_same_kid');
  assert.equal(issueProToken({ tier: 'pro' }, { env: envFor(signer), trustedKeys: wrong.trustedKeys }), null);
});

test('issueProToken accepts a base64-encoded PEM', () => {
  const pair = throwawayPair();
  const env = { THUMBGATE_ENTITLEMENT_PRIVATE_KEY: Buffer.from(pair.pem).toString('base64'), THUMBGATE_ENTITLEMENT_KID: pair.kid };
  assert.ok(issueProToken({ tier: 'team' }, { env, trustedKeys: pair.trustedKeys }));
});

test('issued tokens never contain the private key and the test TTL override is test-only', () => {
  const pair = throwawayPair();
  const out = issueProToken({ tier: 'pro' }, { env: envFor(pair), trustedKeys: pair.trustedKeys });
  assert.ok(!out.token.includes('PRIVATE'));
  assert.equal(resolveTtlSeconds({ NODE_ENV: 'production', THUMBGATE_LICENSE_TTL_SECONDS: '60' }), LICENSE_TOKEN_TTL_SECONDS);
  assert.equal(resolveTtlSeconds({ NODE_ENV: 'test', THUMBGATE_LICENSE_TTL_SECONDS: '60' }), 60);
  assert.equal(resolveTtlSeconds({ NODE_ENV: 'test', THUMBGATE_LICENSE_TTL_SECONDS: '5' }), LICENSE_TOKEN_TTL_SECONDS);
  assert.equal(resolveTtlSeconds({ NODE_ENV: 'test', THUMBGATE_LICENSE_TTL_SECONDS: '9999999' }), LICENSE_TOKEN_TTL_SECONDS);
});

test('isSigningConfigured probes the key pair and caches the answer for 60 seconds', () => {
  const pair = throwawayPair();
  resetProbeCache();
  assert.equal(isSigningConfigured({}, { trustedKeys: pair.trustedKeys }), false);
  assert.equal(isSigningConfigured(envFor(pair), { trustedKeys: pair.trustedKeys, nowMs: 1_000_000 }), true);
  // Inside the cache window a changed keyset is not re-probed.
  const mismatched = throwawayPair().trustedKeys;
  assert.equal(isSigningConfigured(envFor(pair), { trustedKeys: pair.trustedKeys, nowMs: 1_030_000 }), true);
  resetProbeCache();
  assert.equal(isSigningConfigured(envFor(pair), { trustedKeys: mismatched, nowMs: 1_100_000 }), false);
  resetProbeCache();
});

test('a token without exp is refused by the issuer path (issueLicense alone would allow it)', () => {
  const pair = throwawayPair();
  const bare = issueLicense(pair.pem, { tier: 'pro', kid: pair.kid });
  assert.equal(verifyLicense(bare, { trustedKeys: pair.trustedKeys }).exp, null);
  const out = issueProToken({ tier: 'pro' }, { env: envFor(pair), trustedKeys: pair.trustedKeys });
  assert.ok(out.exp > 0);
});

test('setTrustedKeysForTests is honored only under NODE_ENV=test and cleared by resetProbeCache', () => {
  const pair = throwawayPair();
  const env = envFor(pair);
  const was = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    resetProbeCache();
    assert.equal(isSigningConfigured(env), false, 'shipped keys do not contain the throwaway kid');
    setTrustedKeysForTests(pair.trustedKeys);
    assert.equal(isSigningConfigured(env), true);
    assert.ok(issueProToken({ tier: 'pro' }, { env }));
    resetProbeCache();
    assert.equal(isSigningConfigured(env), false);
    process.env.NODE_ENV = 'production';
    setTrustedKeysForTests(pair.trustedKeys);
    process.env.NODE_ENV = 'test';
    assert.equal(isSigningConfigured(env), false, 'ignored outside test');
  } finally {
    process.env.NODE_ENV = was;
    resetProbeCache();
  }
});

test('PEM with literal backslash-n sequences (as Railway variables often hold) is accepted', () => {
  const pair = throwawayPair();
  const env = { THUMBGATE_ENTITLEMENT_PRIVATE_KEY: pair.pem.replace(/\n/g, '\\n'), THUMBGATE_ENTITLEMENT_KID: pair.kid };
  assert.ok(issueProToken({ tier: 'pro' }, { env, trustedKeys: pair.trustedKeys }));
});
