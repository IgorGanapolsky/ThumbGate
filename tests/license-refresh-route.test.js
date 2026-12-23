'use strict';
// Server slice of signed Pro keys: tg_s_ marker keys, loadKeyStoreChecked, getRefreshDecision,
// the per-IP limiter helpers and POST /v1/license/refresh.
// Design: docs/designs/2026-12-22-signed-pro-keys-server.md. Every key here is a throwaway.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-refresh-'));
const storePath = path.join(tmpDir, 'api-keys.json');
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env._TEST_API_KEYS_PATH = storePath;
process.env.THUMBGATE_API_KEY = 'test-api-key';
delete process.env.THUMBGATE_LICENSE_REFRESH;
delete process.env.RAILWAY_ENVIRONMENT_ID;
delete process.env.RAILWAY_PROJECT_ID;

const { startServer, __test__ } = require('../src/api/server');
const billing = require('../scripts/billing');
const issuer = require('../scripts/license-issuer');
const { verifyLicense } = require('../scripts/entitlement');

const pair = crypto.generateKeyPairSync('ed25519');
const KID = 'tgk_test_refresh';
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const TRUSTED = { [KID]: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
const SIGNING = { THUMBGATE_ENTITLEMENT_PRIVATE_KEY: PEM, THUMBGATE_ENTITLEMENT_KID: KID };

const marker = () => `tg_s_${crypto.randomBytes(16).toString('hex')}`;

function enableSigning() {
  Object.assign(process.env, SIGNING);
  issuer.resetProbeCache();
  issuer.setTrustedKeysForTests(TRUSTED);
}

function disableSigning() {
  delete process.env.THUMBGATE_ENTITLEMENT_PRIVATE_KEY;
  delete process.env.THUMBGATE_ENTITLEMENT_KID;
  issuer.resetProbeCache();
}

function writeStore(keys) {
  fs.writeFileSync(storePath, JSON.stringify({ keys, canceledSubscriptions: {}, customerRevocations: {} }));
}

function resetAll() {
  fs.rmSync(storePath, { force: true });
  __test__.resetLicenseRefreshState();
  enableSigning();
  delete process.env.THUMBGATE_LICENSE_REFRESH;
}

let handle;
let origin;
test.before(async () => {
  handle = await startServer({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  if (handle) await new Promise((resolve) => handle.server.close(resolve));
  disableSigning();
  issuer.resetProbeCache();
});

async function refresh(bearer, headers = {}) {
  const res = await fetch(`${origin}/v1/license/refresh`, {
    method: 'POST',
    headers: { ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }), ...headers },
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

// ---------------------------------------------------------------- helpers

test('getTrustedClientIp returns the raw address and honors X-Real-IP only behind Railway', () => {
  const req = (peer, realIp) => ({ socket: { remoteAddress: peer }, headers: realIp ? { 'x-real-ip': realIp } : {} });
  assert.equal(__test__.getTrustedClientIp(req('10.0.0.1', '203.0.113.9'), {}), '10.0.0.1');
  assert.equal(__test__.getTrustedClientIp(req('10.0.0.1', '203.0.113.9'), { RAILWAY_ENVIRONMENT_ID: 'x' }), '203.0.113.9');
  assert.equal(__test__.getTrustedClientIp(req('10.0.0.1', '203.0.113.9'), { RAILWAY_PROJECT_ID: 'x' }), '203.0.113.9');
  assert.equal(__test__.getTrustedClientIp(req('10.0.0.1', 'not an ip!'), { RAILWAY_ENVIRONMENT_ID: 'x' }), '10.0.0.1');
  assert.equal(__test__.getTrustedClientIp({ headers: {} }, {}), 'unknown');
  const viaEdge = req('10.0.0.1', '172.64.0.9');
  Object.assign(viaEdge.headers, { 'cf-connecting-ip': '203.0.113.7', 'x-thumbgate-edge-key': 'example-edge-key' });
  const hash = require('node:crypto').createHash('sha256').update('example-edge-key').digest('hex');
  assert.equal(__test__.getTrustedClientIp(viaEdge, { RAILWAY_PROJECT_ID: 'x', THUMBGATE_EDGE_KEY_SHA256: hash }), '203.0.113.7');
  assert.equal(__test__.getTrustedClientIp(viaEdge, { RAILWAY_PROJECT_ID: 'x' }), '172.64.0.9', 'ignored until the key is configured');
  // The intake alert key stays the hash of the same raw address.
  assert.equal(
    __test__.buildIntakeAlertRateLimitKey(req('10.0.0.1'), {}),
    crypto.createHash('sha256').update('10.0.0.1').digest('hex')
  );
});

test('limiterBucket groups IPv4, mapped IPv4 and IPv6 /64, and keeps unparsable input apart', () => {
  const { limiterBucket } = __test__;
  assert.equal(limiterBucket('203.0.113.9'), '203.0.113.9');
  assert.equal(limiterBucket('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(limiterBucket('2001:db8:aaaa:bbbb::1'), limiterBucket('2001:0db8:aaaa:bbbb:1:2:3:4'));
  assert.notEqual(limiterBucket('2001:db8:aaaa:bbbb::1'), limiterBucket('2001:db8:aaaa:cccc::1'));
  assert.equal(limiterBucket('::1'), limiterBucket('0:0:0:0:0:0:0:2'));
  assert.equal(limiterBucket('unknown'), 'unknown');
  assert.equal(limiterBucket('1::2::3'), '1::2::3');
  assert.equal(limiterBucket('zzzz::1'), 'zzzz::1');
});

test('takeLicenseRefreshSlot allows 120 a minute, rejects the 121st, resets on a new window and evicts the oldest', () => {
  __test__.resetLicenseRefreshState();
  const { takeLicenseRefreshSlot } = __test__;
  for (let i = 0; i < 120; i += 1) assert.equal(takeLicenseRefreshSlot('a', 1_000), true, `request ${i + 1}`);
  assert.equal(takeLicenseRefreshSlot('a', 1_000), false);
  assert.equal(takeLicenseRefreshSlot('b', 1_000), true, 'another address is unaffected');
  assert.equal(takeLicenseRefreshSlot('a', 61_000), true, 'a rolled window resets in place');
  for (let i = 0; i < 119; i += 1) takeLicenseRefreshSlot('a', 61_000);
  assert.equal(takeLicenseRefreshSlot('a', 61_000), false, 'a is spent again inside the new window');
  for (let i = 0; i < 10_001; i += 1) takeLicenseRefreshSlot(`fill${i}`, 61_500);
  assert.equal(takeLicenseRefreshSlot('a', 62_000), true, 'the oldest bucket was evicted and starts fresh');
  __test__.resetLicenseRefreshState();
});

// ---------------------------------------------------------------- billing

test('new subscription keys carry the marker prefix only when signing is configured', () => {
  resetAll();
  const signed = billing.provisionApiKey('cus_sub_signed', { entitlementKind: 'subscription', orderId: 'cs_1' });
  assert.match(signed.key, /^tg_s_[0-9a-f]{32}$/);
  const pack = billing.provisionApiKey('cus_pack', { entitlementKind: 'credit_pack', credits: 10, orderId: 'cs_2' });
  assert.match(pack.key, /^tg_[0-9a-f]{32}$/);
  process.env.THUMBGATE_LICENSE_REFRESH = 'off';
  const killed = billing.provisionApiKey('cus_sub_killed', { entitlementKind: 'subscription', orderId: 'cs_k' });
  assert.match(killed.key, /^tg_[0-9a-f]{32}$/, 'kill switch stops new marker keys');
  delete process.env.THUMBGATE_LICENSE_REFRESH;
  disableSigning();
  const unsigned = billing.provisionApiKey('cus_sub_unsigned', { entitlementKind: 'subscription', orderId: 'cs_3' });
  assert.match(unsigned.key, /^tg_[0-9a-f]{32}$/);
  resetAll();
});

test('reusing an existing key keeps its shape, and rotation keeps the marker only for a marker key', () => {
  resetAll();
  const first = billing.provisionApiKey('cus_reuse', { entitlementKind: 'subscription', orderId: 'cs_a' });
  const again = billing.provisionApiKey('cus_reuse', { entitlementKind: 'subscription', orderId: 'cs_b' });
  assert.equal(again.key, first.key);
  const rotated = billing.rotateApiKey(first.key);
  assert.match(rotated.key, /^tg_s_[0-9a-f]{32}$/);

  disableSigning();
  const legacy = billing.provisionApiKey('cus_legacy', { entitlementKind: 'subscription', orderId: 'cs_c' });
  assert.match(legacy.key, /^tg_[0-9a-f]{32}$/);
  enableSigning();
  const legacyRotated = billing.rotateApiKey(legacy.key);
  assert.match(legacyRotated.key, /^tg_[0-9a-f]{32}$/, 'a legacy key does not become a marker key');
  resetAll();
});

test('loadKeyStoreChecked reports health for missing, broken, array, null and good stores', () => {
  resetAll();
  assert.equal(billing.loadKeyStoreChecked().healthy, false, 'missing file');
  fs.writeFileSync(storePath, '{not json');
  assert.equal(billing.loadKeyStoreChecked().healthy, false, 'unparsable');
  fs.writeFileSync(storePath, JSON.stringify({ keys: [] }));
  assert.equal(billing.loadKeyStoreChecked().healthy, false, 'keys is an array');
  fs.writeFileSync(storePath, JSON.stringify({ keys: null }));
  assert.equal(billing.loadKeyStoreChecked().healthy, false, 'keys is null');
  const k = marker();
  writeStore({ [k]: { active: true } });
  const ok = billing.loadKeyStoreChecked();
  assert.equal(ok.healthy, true);
  assert.ok(ok.store.keys[k]);
  assert.equal(billing.loadKeyStoreChecked(), ok, 'unchanged file is served from the cache');
  writeStore({});
  assert.equal(Object.keys(billing.loadKeyStoreChecked().store.keys).length, 0, 'a changed file is re-read');
});

test('getRefreshDecision maps a record to the status table', () => {
  const d = billing.getRefreshDecision;
  assert.deepEqual(d({ active: false }, true), { status: 409, error: 'key_rotated', tier: null });
  assert.deepEqual(d({ active: false }, false), { status: 401, error: 'license_inactive', tier: null });
  assert.equal(d({ active: true, tier: 'free' }, false).error, 'not_paid');
  assert.equal(d({ active: true, tier: 'platinum' }, false).error, 'not_paid');
  assert.equal(d({ active: true, plan: 'team' }, false).tier, 'team');
  assert.equal(d({ active: true, tier: 'Enterprise', plan: 'pro' }, false).tier, 'enterprise', 'tier wins over plan');
  assert.equal(d({ active: true }, false).tier, 'pro', 'no tier or plan means pro');
  assert.deepEqual(d({ active: true, tier: 'pro', remainingCredits: 0 }, false), { status: 402, error: 'credits_exhausted', tier: 'pro' });
  assert.equal(d({ active: true, tier: 'pro', remainingCredits: 5 }, false).status, 200);
  assert.equal(d({ active: true, tier: 'pro', remainingCredits: null }, false).status, 200);
});

// ---------------------------------------------------------------- route

test('200: an active marker key gets a 7-day token that verifies against the trusted key', async () => {
  resetAll();
  const key = marker();
  writeStore({ [key]: { active: true, tier: 'pro', customerId: 'cus_ok', remainingCredits: null, entitlementKind: 'subscription' } });
  const res = await refresh(key);
  assert.equal(res.status, 200);
  assert.equal(res.body.tier, 'pro');
  const verified = verifyLicense(res.body.token, { trustedKeys: TRUSTED });
  assert.equal(verified.valid, true);
  assert.equal(verified.exp, res.body.exp);
  assert.ok(res.body.exp - verified.iat === 604800);
});

test('403 not_a_marker_key for a missing, legacy, malformed or oversized bearer', async () => {
  resetAll();
  for (const bearer of [undefined, '', 'tg_0123456789abcdef0123456789abcdef', 'tg_s_xyz', `tg_s_${'a'.repeat(200)}`, `tg_s_${'A'.repeat(32)}`]) {
    const res = await refresh(bearer);
    assert.equal(res.status, 403, String(bearer));
    assert.equal(res.body.error, 'not_a_marker_key');
  }
});

test('503 license_unavailable when signing is off, the kill switch is set, or the store is unhealthy', async () => {
  resetAll();
  const key = marker();
  writeStore({ [key]: { active: true, tier: 'pro' } });
  disableSigning();
  assert.equal((await refresh(key)).body.error, 'license_unavailable');
  enableSigning();
  assert.equal((await refresh(key)).status, 200);
  process.env.THUMBGATE_LICENSE_REFRESH = ' OFF ';
  assert.equal((await refresh(key)).status, 503);
  delete process.env.THUMBGATE_LICENSE_REFRESH;
  fs.rmSync(storePath, { force: true });
  assert.equal((await refresh(key)).status, 503, 'missing store');
  fs.writeFileSync(storePath, JSON.stringify({ keys: [] }));
  assert.equal((await refresh(key)).status, 503, 'array store');
});

test('404, 409, 401, 403 not_paid and 402 follow the key record', async () => {
  resetAll();
  const [unknown, rotatedOld, rotatedNew, canceled, free, spent] = [marker(), marker(), marker(), marker(), marker(), marker()];
  writeStore({
    [rotatedOld]: { active: false, customerId: 'cus_rot', tier: 'pro' },
    [rotatedNew]: { active: true, customerId: 'cus_rot', tier: 'pro' },
    [canceled]: { active: false, customerId: 'cus_gone', tier: 'pro' },
    [free]: { active: true, tier: 'free' },
    [spent]: { active: true, tier: 'pro', remainingCredits: 0 },
  });
  assert.deepEqual([(await refresh(unknown)).status, (await refresh(unknown)).body.error], [404, 'unknown_key']);
  assert.deepEqual([(await refresh(rotatedOld)).status, (await refresh(rotatedOld)).body.error], [409, 'key_rotated']);
  assert.deepEqual([(await refresh(canceled)).status, (await refresh(canceled)).body.error], [401, 'license_inactive']);
  assert.deepEqual([(await refresh(free)).status, (await refresh(free)).body.error], [403, 'not_paid']);
  assert.deepEqual([(await refresh(spent)).status, (await refresh(spent)).body.error], [402, 'credits_exhausted']);
});

test('429 with Retry-After once the per-address limit is spent, before any other check', async () => {
  resetAll();
  for (let i = 0; i < 120; i += 1) __test__.takeLicenseRefreshSlot('127.0.0.1');
  const res = await refresh('not-a-key');
  assert.equal(res.status, 429);
  assert.equal(res.body.error, 'rate_limited');
  assert.equal(res.headers.get('retry-after'), '60');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('a forged X-Real-IP does not change the limiter bucket outside Railway', async () => {
  resetAll();
  for (let i = 0; i < 120; i += 1) __test__.takeLicenseRefreshSlot('127.0.0.1');
  const res = await refresh('not-a-key', { 'x-real-ip': '198.51.100.77' });
  assert.equal(res.status, 429);
});

test('the route needs no operator or API key', async () => {
  resetAll();
  const res = await fetch(`${origin}/v1/license/refresh`, { method: 'POST' });
  assert.equal(res.status, 403);
});

test('metrics/real carries licenseRefresh counters and the legacy subscription key count', async () => {
  resetAll();
  const good = marker();
  const legacy = 'tg_0123456789abcdef0123456789abcdef';
  writeStore({
    [good]: { active: true, tier: 'pro', entitlementKind: 'subscription' },
    [legacy]: { active: true, tier: 'pro', entitlementKind: 'subscription' },
    tg_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { active: false, entitlementKind: 'subscription' },
    tg_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { active: true, entitlementKind: 'credit_pack' },
  });
  await refresh(good);
  await refresh('nope');
  await refresh(marker());
  const res = await fetch(`${origin}/v1/metrics/real`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.licenseRefresh.ok, 1);
  assert.equal(body.licenseRefresh.unauthorized, 1);
  assert.equal(body.licenseRefresh.unknown, 1);
  assert.equal(body.licenseRefresh.legacySubscriptionKeys, 1);
  fs.rmSync(storePath, { force: true });
  __test__.resetLicenseRefreshState();
  const broken = await (await fetch(`${origin}/v1/metrics/real`)).json();
  assert.equal(broken.licenseRefresh.legacySubscriptionKeys, null, 'null when the store is unhealthy');
});
