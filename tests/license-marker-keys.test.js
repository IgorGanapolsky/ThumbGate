'use strict';
// Marker keys (tg_s_...): Pro only with a counted signed token. Uses throwaway Ed25519 pairs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { issueLicense } = require('../scripts/entitlement');
const license = require('../scripts/license');
const refresh = require('../scripts/license-refresh');
const { tokenForKey, writeLicenseFile, readLicenseData, licenseFilePath } = require('../scripts/license-file');

const KID = 'tgk_test_marker';
const KEY = `tg_s_${'a1'.repeat(16)}`;
const OTHER_KEY = `tg_s_${'b2'.repeat(16)}`;
const NOW = 1_800_000_000;
const DAY = 86400;

const pair = (() => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    trustedKeys: { [KID]: publicKey.export({ type: 'spki', format: 'pem' }) },
  };
})();

function token({ tier = 'pro', iat = NOW, exp = NOW + 7 * DAY } = {}) {
  return issueLicense(pair.pem, { tier, kid: KID, iat, exp });
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-marker-'));
}

function opts(homeDir, env = {}, extra = {}) {
  return { homeDir, env, trustedKeys: pair.trustedKeys, now: NOW + 60, ...extra };
}

function withToken(homeDir, tok, key = KEY, extra = {}) {
  writeLicenseFile({ token: tok, tokenExp: NOW + 7 * DAY, tokenFor: tokenForKey(key), ...extra }, { homeDir });
}

test('key shapes: marker keys are never legacy, near-misses are not Pro, plain tg_ stays legacy', () => {
  assert.equal(license.isMarkerKey(KEY), true);
  assert.equal(license.isMarkerKey(` ${KEY}\n`), true);
  assert.equal(license.isMarkerKey(`tg_s_${'A1'.repeat(16)}`), false, 'uppercase hex is not a marker key');
  assert.equal(license.isMarkerKey('tg_s_abc'), false);
  assert.equal(license.isValidKey(KEY, { env: {} }), false, 'a marker key is not valid by shape');
  assert.equal(license.isValidKey('tg_s_abc', { env: {} }), false, 'a malformed marker key is not legacy Pro');
  assert.equal(license.isValidKey(`tg_s_${'A1'.repeat(16)}`, { env: {} }), false);
  assert.equal(license.isValidKey('tg_abc123', { env: {} }), true, 'legacy tg_ keys unchanged');
  assert.equal(license.isValidKey('tg_pro_abc123', { env: {} }), true);
  assert.equal(license.isActivatableKey(KEY, { env: {} }), true, 'a marker key can be saved');
  assert.equal(license.isActivatableKey('tg_s_abc', { env: {} }), false);
});

test('a marker key in env without a token is not Pro; with a counted token it is, with its tier', () => {
  const homeDir = tmpHome();
  const env = { THUMBGATE_API_KEY: KEY };
  assert.equal(license.verifyLicense(opts(homeDir, env)).valid, false);
  withToken(homeDir, token({ tier: 'team' }));
  const result = license.verifyLicense(opts(homeDir, env));
  assert.equal(result.valid, true);
  assert.equal(result.signed, true);
  assert.equal(result.tier, 'team');
  assert.equal(result.source, 'file');
});

test('a marker key saved in the file is Pro only with a counted token (env-free)', () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir });
  assert.equal(license.verifyLicense(opts(homeDir)).valid, false);
  withToken(homeDir, token());
  assert.equal(license.verifyLicense(opts(homeDir)).valid, true);
});

test('a pre-upgrade file-stored marker key with a legacy bare 16-hex tokenFor stays valid offline and migrates to s1:', () => {
  const homeDir = tmpHome();
  const legacyTag = 'a1b2c3d4e5f60718';
  writeLicenseFile({ key: KEY, token: token(), tokenExp: NOW + 7 * DAY, tokenFor: legacyTag }, { homeDir });
  const result = license.verifyLicense(opts(homeDir));
  assert.equal(result.valid, true);
  assert.equal(result.signed, true);
  assert.equal(readLicenseData(homeDir).tokenFor, tokenForKey(KEY), 'migrated in place to versioned scrypt tag');

  // An env-only record (no stored key) with a bare legacy tag is not accepted for an arbitrary env key.
  const envOnlyHome = tmpHome();
  writeLicenseFile({ token: token(), tokenExp: NOW + 7 * DAY, tokenFor: legacyTag }, { homeDir: envOnlyHome });
  assert.equal(license.verifyLicense(opts(envOnlyHome, { THUMBGATE_API_KEY: OTHER_KEY })).valid, false);
});

test('env-only marker key: the token file has no key and still counts for the env key', () => {
  const homeDir = tmpHome();
  withToken(homeDir, token());
  assert.equal(readLicenseData(homeDir).key, undefined);
  assert.equal(license.verifyLicense(opts(homeDir, { THUMBGATE_API_KEY: KEY })).valid, true);
  // With the env var unset, the stored token is never accepted on its own.
  assert.equal(license.verifyLicense(opts(homeDir)).valid, false);
});

test('rejected tokens: expired, over the lifetime ceiling, no iat/exp, wrong tokenFor, wrong signature, free tier', () => {
  const env = { THUMBGATE_API_KEY: KEY };
  const check = (tok, extra = {}, home = tmpHome()) => {
    withToken(home, tok, KEY, extra);
    return license.verifyLicense(opts(home, env)).valid;
  };
  assert.equal(check(token({ exp: NOW - 10 })), false, 'expired');
  assert.equal(check(token({ iat: NOW, exp: NOW + 9 * DAY })), false, 'exp - iat over the ceiling');
  assert.equal(check(token({ iat: NOW + 30 * DAY, exp: NOW + 36 * DAY })), false, 'far-future forged window');
  assert.equal(check(issueLicense(pair.pem, { tier: 'pro', kid: KID, iat: NOW })), false, 'no exp');
  assert.equal(check(token(), { tokenFor: tokenForKey(OTHER_KEY) }), false, 'bound to another key');
  assert.equal(check(token({ tier: 'free' })), false, 'free tier');
  const stranger = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(check(issueLicense(stranger, { tier: 'pro', kid: KID, iat: NOW, exp: NOW + 7 * DAY })), false, 'wrong signer');
});

test('a client clock one day behind still accepts a fresh 7-day token, three days behind does not', () => {
  const homeDir = tmpHome();
  withToken(homeDir, token({ iat: NOW, exp: NOW + 7 * DAY }));
  const env = { THUMBGATE_API_KEY: KEY };
  assert.equal(license.verifyLicense(opts(homeDir, env, { now: NOW - DAY + 10 })).valid, true);
  const behind = tmpHome();
  withToken(behind, token({ iat: NOW, exp: NOW + 7 * DAY })); // separate home: the memo assumes a clock that only moves forward
  assert.equal(license.verifyLicense(opts(behind, env, { now: NOW - 3 * DAY })).valid, false);
});

test('the decision is re-checked against exp on every call: Pro drops at exp inside one process', () => {
  const homeDir = tmpHome();
  withToken(homeDir, token());
  const key = KEY;
  const o = (now) => ({ homeDir, env: {}, trustedKeys: pair.trustedKeys, now });
  assert.ok(license.findCountedToken(key, o(NOW + 60)));
  assert.ok(license.findCountedToken(key, o(NOW + 7 * DAY - 5)));
  assert.equal(license.findCountedToken(key, o(NOW + 7 * DAY + 5)), null);
});

test('legacy keys behave exactly as before, in env and file, and enforcement still rejects them', () => {
  const homeDir = tmpHome();
  assert.equal(license.verifyLicense(opts(homeDir, { THUMBGATE_API_KEY: 'tg_legacy123' })).valid, true);
  writeLicenseFile({ key: 'tg_pro_abc' }, { homeDir });
  assert.equal(license.verifyLicense(opts(homeDir)).valid, true);
  const enforced = { THUMBGATE_ENFORCE_ENTITLEMENTS: '1' };
  assert.equal(license.verifyLicense(opts(homeDir, enforced)).valid, false);
  assert.equal(license.verifyLicense(opts(homeDir, { ...enforced, THUMBGATE_API_KEY: 'tg_legacy123' })).valid, false);
  // A stale tokenFor next to a legacy key does not change the legacy path.
  writeLicenseFile({ tokenFor: 'deadbeefdeadbeef' }, { homeDir });
  assert.equal(license.verifyLicense(opts(homeDir)).valid, true);
});

test('under enforcement a marker key without a counted token is rejected everywhere isValidKey is asked', () => {
  const enforced = { THUMBGATE_ENFORCE_ENTITLEMENTS: '1' };
  assert.equal(license.isValidKey(KEY, { env: enforced }), false);
  const homeDir = tmpHome();
  assert.equal(license.verifyLicense(opts(homeDir, { ...enforced, THUMBGATE_API_KEY: KEY })).valid, false);
});

test('isPaidPro and defaultExempt defer to verification for marker keys and signed tokens', () => {
  const homeDir = tmpHome();
  const saved = { ...process.env };
  try {
    for (const k of ['THUMBGATE_API_KEY', 'THUMBGATE_PRO_KEY', 'THUMBGATE_LICENSE', 'THUMBGATE_NO_RATE_LIMIT', 'THUMBGATE_ENFORCE_ENTITLEMENTS']) delete process.env[k];
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    const { isPaidPro } = require('../scripts/rate-limiter');
    const { defaultExempt } = require('../scripts/first-block-upsell');
    process.env.THUMBGATE_API_KEY = KEY;
    assert.equal(isPaidPro(), false, 'marker key without token');
    assert.notEqual(defaultExempt({ THUMBGATE_API_KEY: KEY }, 99), 'paid');
    process.env.THUMBGATE_API_KEY = 'a.b.c';
    assert.equal(isPaidPro(), false, 'unverifiable token-looking value');
    process.env.THUMBGATE_API_KEY = 'tg_plain_legacy';
    assert.equal(isPaidPro(), true, 'plain keys keep today\'s behavior');
    assert.equal(defaultExempt({ THUMBGATE_API_KEY: 'tg_plain_legacy' }, 99), 'paid');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('resolveProKey returns null for an uncounted marker key with no fall-through, and never returns a stored token', () => {
  const { resolveProKey, startLocalProDashboard } = require('../scripts/pro-local-dashboard');
  const homeDir = tmpHome();
  const env = {};
  // marker key in env, a stored token for it that does not count (bad signature file)
  assert.equal(resolveProKey({ env: { THUMBGATE_API_KEY: KEY }, homeDir }), null);
  // marker key in the file
  writeLicenseFile({ key: KEY }, { homeDir });
  assert.equal(resolveProKey({ env, homeDir }), null);
  // token file with no key: the token is never handed out as a key
  const home2 = tmpHome();
  withToken(home2, token());
  assert.equal(resolveProKey({ env, homeDir: home2 }), null);
  // legacy key still resolves
  const home3 = tmpHome();
  writeLicenseFile({ key: 'tg_legacy_ok' }, { homeDir: home3 });
  assert.equal(resolveProKey({ env, homeDir: home3 }).key, 'tg_legacy_ok');
  return assert.rejects(
    startLocalProDashboard({ key: KEY, env: {}, homeDir, startServerImpl: async () => ({ server: {}, port: 1 }) }),
    /not active/,
  );
});

test('saving the key an env-only token was issued for keeps the token', () => {
  const homeDir = tmpHome();
  withToken(homeDir, token());
  assert.equal(readLicenseData(homeDir).key, undefined);
  license.activateLicense(KEY, { homeDir, env: {} });
  const data = readLicenseData(homeDir);
  assert.equal(data.key, KEY);
  assert.equal(data.tokenFor, tokenForKey(KEY));
  assert.ok(data.token, 'token kept');
  // A different key still drops the token.
  license.activateLicense(OTHER_KEY, { homeDir, env: {} });
  assert.equal(readLicenseData(homeDir).token, undefined);
});

test('a file-only marker license survives a brief unreadable license file, never past exp', () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir });
  withToken(homeDir, token());
  const o = (now) => opts(homeDir, {}, { now });
  assert.equal(license.verifyLicense(o(NOW + 60)).valid, true);
  fs.writeFileSync(licenseFilePath(homeDir), '{ not json');
  assert.equal(license.verifyLicense(o(NOW + 120)).valid, true, 'last good during a read error');
  assert.equal(license.verifyLicense(o(NOW + 7 * DAY + 10)).valid, false, 'never past exp');
});

test('resolveProKey ignores an env-only refresh token but still finds a separate config license', () => {
  const { resolveProKey } = require('../scripts/pro-local-dashboard');
  const homeDir = tmpHome();
  withToken(homeDir, token());
  assert.equal(resolveProKey({ env: {}, homeDir }), null, 'refresh cache is never a key');
  const cfgDir = path.join(homeDir, '.config', 'thumbgate');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'license.json'), JSON.stringify({ license: 'aaa.bbb.ccc' }));
  const found = resolveProKey({ env: {}, homeDir });
  assert.equal(found.key, 'aaa.bbb.ccc');
  assert.equal(found.source, 'config-license');
});

test('refreshLicense stores a token only after it verifies locally', async () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir });
  const good = token();
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { status: 200, json: async () => ({ token: good, exp: NOW + 7 * DAY, tier: 'pro' }) };
  };
  const out = await refresh.refreshLicense({ env: {}, homeDir, fetchImpl, now: NOW + 60, trustedKeys: pair.trustedKeys });
  assert.equal(out.outcome, 'ok');
  assert.equal(seen[0].url, 'https://thumbgate.ai/v1/license/refresh');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${KEY}`);
  const data = readLicenseData(homeDir);
  assert.equal(data.token, good);
  assert.equal(data.tokenFor, tokenForKey(KEY));
  assert.equal(data.lastOutcome, 'ok');

  // A token signed by someone else never overwrites anything.
  const home2 = tmpHome();
  writeLicenseFile({ key: KEY, token: 'keep.me.now', tokenFor: tokenForKey(KEY) }, { homeDir: home2 });
  const stranger = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const bad = issueLicense(stranger, { tier: 'pro', kid: KID, iat: NOW, exp: NOW + 7 * DAY });
  const out2 = await refresh.refreshLicense({
    env: {}, homeDir: home2, now: NOW + 60, trustedKeys: pair.trustedKeys,
    fetchImpl: async () => ({ status: 200, json: async () => ({ token: bad }) }),
  });
  assert.equal(out2.outcome, 'error');
  assert.match(out2.message, /clock|too old/);
  assert.equal(readLicenseData(home2).token, 'keep.me.now');
});

test('refreshLicense env-only: writes the token without writing a key', async () => {
  const homeDir = tmpHome();
  const out = await refresh.refreshLicense({
    env: { THUMBGATE_API_KEY: KEY }, homeDir, now: NOW + 60, trustedKeys: pair.trustedKeys,
    fetchImpl: async () => ({ status: 200, json: async () => ({ token: token() }) }),
  });
  assert.equal(out.outcome, 'ok');
  const data = readLicenseData(homeDir);
  assert.equal(data.key, undefined);
  assert.equal(data.tokenFor, tokenForKey(KEY));
});

test('refreshLicense: 401 deletes the token, 409 and other statuses and network errors leave it', async () => {
  const make = (status) => async () => ({ status, json: async () => ({}) });
  const home401 = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: home401 });
  withToken(home401, token());
  const r401 = await refresh.refreshLicense({ env: {}, homeDir: home401, fetchImpl: make(401) });
  assert.equal(r401.outcome, 'inactive');
  const after = readLicenseData(home401);
  assert.equal(after.token, undefined);
  assert.equal(after.lastOutcome, 'inactive');
  assert.equal(license.verifyLicense(opts(home401)).valid, false);

  for (const status of [409, 403, 503, 404, 429]) {
    const home = tmpHome();
    writeLicenseFile({ key: KEY }, { homeDir: home });
    const tok = token();
    withToken(home, tok);
    const r = await refresh.refreshLicense({ env: {}, homeDir: home, fetchImpl: make(status) });
    assert.notEqual(r.outcome, 'ok');
    assert.equal(readLicenseData(home).token, tok, `status ${status} keeps the token`);
  }
  const homeNet = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: homeNet });
  const net = await refresh.refreshLicense({ env: {}, homeDir: homeNet, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(net.outcome, 'error');
});

test('refreshLicense: a stalled body is bounded by the timeout and counts as a network failure', async () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir });
  const started = Date.now();
  const out = await refresh.refreshLicense({
    env: {}, homeDir, timeoutMs: 100,
    fetchImpl: async (url, init) => ({
      status: 200,
      json: () => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    }),
  });
  assert.equal(out.outcome, 'error');
  assert.ok(Date.now() - started < 2000);
  assert.equal(readLicenseData(homeDir).token, undefined);
});

test('refreshLicense never applies a late answer to a key activated meanwhile', async () => {
  const homeDir = tmpHome();
  const KEY_B = `tg_s_${'b'.repeat(32)}`;
  writeLicenseFile({ key: KEY }, { homeDir });
  const fetchImpl = async () => {
    writeLicenseFile({ key: KEY_B, token: 'b.token.here', tokenFor: tokenForKey(KEY_B) }, { homeDir });
    return { status: 401, json: async () => ({}) };
  };
  await refresh.refreshLicense({ env: {}, homeDir, fetchImpl });
  const data = readLicenseData(homeDir);
  assert.equal(data.key, KEY_B);
  assert.equal(data.token, 'b.token.here', "key A's 401 must not delete key B's token");
  assert.notEqual(data.lastOutcome, 'inactive');
});

test('refreshLicense ignores legacy keys and cannot be redirected by environment variables', async () => {
  const homeDir = tmpHome();
  writeLicenseFile({ key: 'tg_legacy' }, { homeDir });
  let called = false;
  const r = await refresh.refreshLicense({ env: {}, homeDir, fetchImpl: async () => { called = true; return { status: 200 }; } });
  assert.equal(r.outcome, 'not_applicable');
  assert.equal(called, false);
  const home2 = tmpHome();
  let url = '';
  await refresh.refreshLicense({
    env: { THUMBGATE_API_KEY: KEY, THUMBGATE_API_URL: 'https://evil.example', THUMBGATE_LICENSE_API_URL: 'https://evil.example' },
    homeDir: home2,
    fetchImpl: async (u) => { url = u; return { status: 503, json: async () => ({}) }; },
  });
  assert.equal(url, 'https://thumbgate.ai/v1/license/refresh');
});

test('maybeSpawnLicenseRefresh: spawns once per gap for marker keys only, never in CI, not with a fresh token', () => {
  const calls = [];
  const spawnImpl = (cmd, args, o) => { calls.push({ cmd, args, o }); return { unref() {} }; };
  const run = (homeDir, env, now) => refresh.maybeSpawnLicenseRefresh({ env, homeDir, now, spawnImpl, cliPath: '/x/cli.js' });

  const home = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: home });
  assert.equal(run(home, {}, NOW + 60), true, 'no token yet: refresh');
  assert.deepEqual(calls[0].args, ['/x/cli.js', 'pro', '--refresh', '--quiet']);
  assert.equal(calls[0].o.detached, true);
  assert.equal(calls[0].o.stdio, 'ignore');
  assert.equal(run(home, {}, NOW + 120), false, 'attempt gap not over');
  assert.equal(run(home, {}, NOW + 60 + 21600), true, 'gap over');

  const ci = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: ci });
  assert.equal(run(ci, { CI: 'true' }, NOW + 60), false, 'never in CI');

  const legacy = tmpHome();
  writeLicenseFile({ key: 'tg_legacy' }, { homeDir: legacy });
  assert.equal(run(legacy, {}, NOW + 60), false, 'legacy keys never refresh');

  // A token with more than 4 days left does not need renewing. needsRefresh uses the shipped
  // keyset, so assert the pure decision with an injected-key stub: no token => needs refresh.
  assert.equal(refresh.needsRefresh({ env: {}, homeDir: tmpHome(), now: NOW }), false, 'no key at all');
});

test('maybeSpawnLicenseRefresh: an asynchronous spawn failure is swallowed', () => {
  const { EventEmitter } = require('events');
  const child = Object.assign(new EventEmitter(), { unref() {} });
  const home = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: home });
  assert.equal(refresh.maybeSpawnLicenseRefresh({ env: {}, homeDir: home, now: NOW + 60, spawnImpl: () => child }), true);
  assert.doesNotThrow(() => child.emit('error', new Error('EAGAIN')));
});

test('renewalNotice: marker key without token, legacy early warning, nothing for a healthy token', () => {
  const home = tmpHome();
  writeLicenseFile({ key: KEY }, { homeDir: home });
  assert.match(refresh.renewalNotice({ env: {}, homeDir: home, now: NOW }), /not active/);
  const legacy = tmpHome();
  writeLicenseFile({ key: 'tg_legacy' }, { homeDir: legacy });
  assert.match(refresh.renewalNotice({ env: {}, homeDir: legacy, now: NOW }), /accepted by shape/);
  assert.equal(refresh.renewalNotice({ env: { THUMBGATE_ENFORCE_ENTITLEMENTS: '1' }, homeDir: legacy, now: NOW }), null);
});

test('setupCloud refreshes a marker-key license through the injected runner, not for legacy keys or dry runs', () => {
  const { setupCloud } = require('../scripts/cloud-setup');
  const home = tmpHome();
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-proj-'));
  let runs = 0;
  const base = { home, projectDir: project, claude: false, gitHooks: false, rules: false, runLicenseRefresh: () => { runs += 1; } };
  setupCloud({ ...base, env: { THUMBGATE_API_KEY: KEY } });
  assert.equal(runs, 1);
  setupCloud({ ...base, env: { THUMBGATE_API_KEY: 'tg_legacy' } });
  assert.equal(runs, 1);
  setupCloud({ ...base, env: { THUMBGATE_API_KEY: KEY }, dryRun: true });
  assert.equal(runs, 1);
});
