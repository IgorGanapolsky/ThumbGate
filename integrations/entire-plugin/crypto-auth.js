'use strict';

const crypto = require('node:crypto');

const TRUSTED_CORE_RE = /^https:\/\/[a-z0-9-]+\.auth\.entire\.(io|com)$/;
const TRUSTED_DELIVERY_ISSUERS = new Set([
  'https://us-east-2.entire-ci-webhooks.entire.io',
  'https://eu-central-1.entire-ci-webhooks.entire.io',
  'https://eu-west-2.entire-ci-webhooks.entire.io',
  'https://ap-south-1.entire-ci-webhooks.entire.io',
  'https://ap-southeast-1.entire-ci-webhooks.entire.io',
  'https://ap-southeast-2.entire-ci-webhooks.entire.io',
  'https://sa-east-1.entire-ci-webhooks.entire.io',
]);

const b64uEncode = (buf) => Buffer.from(buf).toString('base64url');
const b64uDecode = (str) => Buffer.from(str, 'base64url');
const sha256B64u = (rawBuf) => crypto.createHash('sha256').update(rawBuf).digest('base64url');

function constantTimeEqual(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isTrustedCoreOrigin(origin, extraAllowed) {
  if (typeof origin !== 'string') return false;
  return Boolean(extraAllowed && extraAllowed.has(origin)) || TRUSTED_CORE_RE.test(origin);
}

function generateKeyPair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwk = publicKey.export({ format: 'jwk' });
  const keyId = kid || crypto.createHash('sha256').update(publicKeyPem).digest('base64url').slice(0, 16);
  return { kid: keyId, publicKeyPem, privateKeyPem, jwk: { ...jwk, kid: keyId, alg: 'EdDSA', use: 'sig' } };
}

function signEdDsaJwt(header, payload, privateKeyPem) {
  const signingInput = `${b64uEncode(JSON.stringify({ alg: 'EdDSA', ...header }))}.${b64uEncode(JSON.stringify(payload))}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKeyPem);
  return `${signingInput}.${b64uEncode(sig)}`;
}

function signPluginJwt({ slug, installationId, coreUrl, privateKeyPem, kid, nowSec }) {
  if (!slug || !installationId || !coreUrl || !privateKeyPem) {
    throw new Error('slug, installationId, coreUrl, and privateKeyPem are required');
  }
  const coreOrigin = new URL(coreUrl).origin;
  const now = typeof nowSec === 'number' ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  // Entire Core requires iat = now - 30s (no clock skew) and exp <= iat + 300s.
  const iat = now - 30;
  const header = kid ? { alg: 'EdDSA', typ: 'JWT', kid } : { alg: 'EdDSA', typ: 'JWT' };
  return signEdDsaJwt(header, {
    iss: `urn:entire:plugin:${slug}`,
    aud: `${coreOrigin}/api/authz/sts`,
    plugin_id: slug,
    installation_id: installationId,
    iat,
    exp: iat + 300,
  }, privateKeyPem);
}

function parseJwt(token) {
  if (typeof token !== 'string') throw new Error('JWT must be a string');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed compact JWT');
  return {
    header: JSON.parse(b64uDecode(parts[0]).toString('utf8')),
    payload: JSON.parse(b64uDecode(parts[1]).toString('utf8')),
    signature: b64uDecode(parts[2]),
    signingInput: `${parts[0]}.${parts[1]}`,
  };
}

function createJwksFetcher(fetchImpl = globalThis.fetch) {
  const cache = new Map();
  const findKey = (keys, kid) => keys.find((k) => (!kid || k.kid === kid) && k.kty === 'OKP' && k.crv === 'Ed25519');
  return async function getKey(jwksUrl, kid) {
    const cached = cache.get(jwksUrl);
    if (cached && findKey(cached, kid)) return crypto.createPublicKey({ key: findKey(cached, kid), format: 'jwk' });
    const res = await fetchImpl(jwksUrl, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      const err = new Error(`JWKS fetch failed: HTTP ${res.status}`);
      err.code = 'JWKS_UNAVAILABLE';
      throw err;
    }
    const body = await res.json();
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    cache.set(jwksUrl, keys);
    const match = findKey(keys, kid);
    if (!match) throw new Error(`Unknown JWKS key id: ${kid || '(none)'}`);
    return crypto.createPublicKey({ key: match, format: 'jwk' });
  };
}

const audienceMatches = (aud, expected) => (Array.isArray(aud) ? aud.includes(expected) : aud === expected);

async function verifyInstallReceipt({ token, queryState, expectedState, slug, seenJtis, getKey, allowedCores, nowSec }) {
  if (!expectedState || !constantTimeEqual(queryState, expectedState)) throw new Error('Install state mismatch');
  const parsed = parseJwt(token);
  if (parsed.header.alg !== 'EdDSA' || parsed.header.typ !== 'entire-install-receipt+jwt') throw new Error('Unsupported receipt header');
  const { iss, aud, plugin_id: pluginId, state, jti, exp, iat } = parsed.payload;
  if (!isTrustedCoreOrigin(iss, allowedCores)) throw new Error('Untrusted receipt issuer');
  const pubKey = await getKey(`${iss}/.well-known/jwks.json`, parsed.header.kid);
  if (!crypto.verify(null, Buffer.from(parsed.signingInput, 'utf8'), pubKey, parsed.signature)) throw new Error('Invalid EdDSA signature');
  if (!audienceMatches(aud, `urn:entire:plugin:${slug}`) || pluginId !== slug) throw new Error('Receipt audience or plugin_id mismatch');
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof exp !== 'number' || now > exp + 60) throw new Error('Install receipt expired');
  if (typeof iat === 'number' && iat > now + 60) throw new Error('Install receipt issued in future');
  if (!constantTimeEqual(state, expectedState)) throw new Error('Receipt state claim mismatch');
  if (!jti || (seenJtis && seenJtis.has(jti))) throw new Error('Replayed or missing receipt jti');
  if (seenJtis) seenJtis.add(jti);
  return parsed.payload;
}

async function verifyWebhookDelivery({ authHeader, rawBody, slug, seenJtis, getKey, trustedIssuers = TRUSTED_DELIVERY_ISSUERS, nowSec }) {
  const m = typeof authHeader === 'string' && authHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!m) throw new Error('Missing Bearer delivery JWT');
  const parsed = parseJwt(m[1]);
  if (parsed.header.alg !== 'EdDSA') throw new Error('Delivery JWT alg must be EdDSA');
  const { iss, aud, exp, iat, jti, body_sha256: bodySha256 } = parsed.payload;
  if (!trustedIssuers.has(iss)) throw new Error('Untrusted webhook delivery issuer');
  const pubKey = await getKey(`${iss}/.well-known/jwks.json`, parsed.header.kid);
  if (!crypto.verify(null, Buffer.from(parsed.signingInput, 'utf8'), pubKey, parsed.signature)) throw new Error('Invalid EdDSA signature');
  if (!audienceMatches(aud, slug)) throw new Error('Delivery JWT audience mismatch');
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof exp !== 'number' || now > exp + 60) throw new Error('Delivery JWT expired');
  if (typeof iat === 'number' && iat > now + 60) throw new Error('Delivery JWT iat in future');
  if (!bodySha256 || !constantTimeEqual(bodySha256, sha256B64u(rawBody))) throw new Error('Delivery body_sha256 mismatch');
  if (!jti || (seenJtis && seenJtis.has(jti))) throw new Error('Replayed or missing delivery jti');
  if (seenJtis) seenJtis.add(jti);
  return parsed.payload;
}

module.exports = {
  TRUSTED_DELIVERY_ISSUERS,
  isTrustedCoreOrigin,
  generateKeyPair,
  signEdDsaJwt,
  signPluginJwt,
  sha256B64u,
  createJwksFetcher,
  verifyInstallReceipt,
  verifyWebhookDelivery,
};
