'use strict';
// Directory reviewer key: a time-limited, connector-only key whose tenant holds invented sample lessons.
// Design: docs/designs/2026-12-24-directory-reviewer-key.md. Every key, session and address here is generated
// for the test run; no real key, secret or email address is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'directory-review-key-')));
const legacy = path.join(fixture, 'store');
fs.mkdirSync(legacy, { recursive: true });
const rand = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');
const serverCredential = rand(24);
const ownerAddress = ['owner-' + rand(4), 'owner.invalid'].join('\u0040');
const memberAddress = ['member-' + rand(4), 'member.invalid'].join('\u0040');
const ORIGIN = 'http://127.0.0.1';
Object.assign(process.env, {
  NODE_ENV: 'test', HOME: path.join(fixture, 'home'), THUMBGATE_FEEDBACK_DIR: legacy,
  THUMBGATE_STATE_DIR: path.join(legacy, 'state'), THUMBGATE_API_KEY: serverCredential,
  THUMBGATE_DISABLE_TELEMETRY: '1', THUMBGATE_AGGREGATE_ROOTS: legacy,
  THUMBGATE_PRO_MODE: '1', THUMBGATE_PUBLIC_APP_ORIGIN: ORIGIN, THUMBGATE_OWNER_EMAILS: ownerAddress,
  _TEST_API_KEYS_PATH: path.join(legacy, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(legacy, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(legacy, 'revenue-events.jsonl'),
  STRIPE_SECRET_KEY: '', STRIPE_PRICE_ID: '', RESEND_API_KEY: '', THUMBGATE_RESEND_API_KEY: '',
});
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.THUMBGATE_OPERATOR_KEY;
delete process.env.THUMBGATE_REVIEWER_KEY;
delete process.env.THUMBGATE_PROJECT_DIR;
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.INIT_CWD;

const billing = require('../scripts/billing');
const review = require('../scripts/directory-review-key');
const mcpOauth = require('../scripts/mcp-oauth');
const { startServer, __test__ } = require('../src/api/server');
const { getFeedbackPaths } = require('../scripts/feedback-paths');
const { withDataScope } = require('../scripts/feedback-scope');
const { waitForBackgroundSideEffects } = require('../scripts/feedback-loop');
const { callTool: runTool } = require('../adapters/mcp/server-stdio');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const ownerSid = rand(32);
const memberSid = rand(32);
const keyOnlySid = rand(32);
const baseSession = { subjectType: 'sso_free', createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
fs.writeFileSync(path.join(legacy, 'auth-sessions.json'), JSON.stringify({
  [digest(ownerSid)]: { ...baseSession, ssoProvider: 'google', ssoEmail: ownerAddress },
  [digest(memberSid)]: { ...baseSession, ssoProvider: 'google', ssoEmail: memberAddress },
  [digest(keyOnlySid)]: { ...baseSession, subjectType: 'customer', ssoProvider: 'key', apiKey: `tg_${rand(16)}` },
}));

let handle;
let base;
test.before(async () => {
  handle = await startServer({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  await waitForBackgroundSideEffects();
  handle.server.closeAllConnections();
  await new Promise((resolve) => handle.server.close(resolve));
  fs.rmSync(fixture, { recursive: true, force: true });
});

let nextNet = 1;
async function post(pathname, body, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.1.0.${nextNet++}`, ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const rpc = (who, method, params) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${who}` });
const call = (who, name, args = {}) => rpc(who, 'tools/call', { name, arguments: args });
const failed = (r) => Boolean(r.body.error || r.body.result?.isError);
const textOf = (r) => JSON.stringify(r.body);

async function adminRequest(method, route, { sid = ownerSid, origin = ORIGIN, headers = {}, body, rawBody } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(sid ? { cookie: `thumbgate_auth_session=${sid}` } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
}

// Mints the way the route does, without spending the route's 6-per-hour allowance.
async function mintDirect(days = 14) {
  const customerId = `dirrev-${rand(16)}`;
  const identity = __test__.buildHostedTenantIdentity({ valid: true, customerId, plan: 'directory_review', source: 'directory_review' });
  const partitionDir = path.join(legacy, 'tenants', identity.partition);
  await review.seedDirectoryReviewTenant({
    feedbackDir: legacy, partitionDir, tenantId: identity.partition, principalId: identity.accessContext.principalId, callTool: runTool, withDataScope,
  });
  await waitForBackgroundSideEffects();
  return { ...billing.issueDirectoryReviewKey({ customerId, partition: identity.partition, days }), customerId, partition: identity.partition, partitionDir };
}
function revokeAllReviewKeys() {
  for (const entry of billing.listDirectoryReviewKeys()) {
    const revoked = billing.revokeDirectoryReviewKey(entry.keyId);
    if (revoked) review.removeTenantDir(legacy, revoked.partition);
  }
}
const storeEntry = (key) => billing.loadKeyStore().keys[key];
function editEntry(key, edit) {
  const store = billing.loadKeyStore();
  edit(store.keys[key]);
  fs.writeFileSync(path.join(legacy, 'api-keys.json'), JSON.stringify(store));
}

test('liveness: one check decides expiry, inactive, credits and a malformed expiresAt', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const live = { active: true, expiresAt: new Date(now + 1000).toISOString() };
  assert.equal(billing.isKeyLive(live, now), true);
  assert.equal(billing.isKeyLive({ ...live, expiresAt: new Date(now).toISOString() }, now), false, 'expires at the instant');
  assert.equal(billing.isKeyLive({ ...live, expiresAt: 'not-a-date' }, now), false, 'a malformed expiresAt fails closed');
  assert.equal(billing.isKeyLive({ ...live, active: false }, now), false);
  assert.equal(billing.isKeyLive({ active: true, remainingCredits: 0 }, now), false);
  assert.equal(billing.isKeyLive({ active: true }, now), true, 'keys without expiresAt behave as before');
  assert.equal(billing.isKeyLive({ active: true, remainingCredits: null }, now), true);
});

test('validateApiKey and keyStatus share the check; a review key is connector-only (deny by default)', async () => {
  revokeAllReviewKeys();
  const minted = await mintDirect(14);
  const key = minted.key;
  assert.match(key, /^tg_[0-9a-f]{32}$/);
  assert.doesNotMatch(key, /^tg_s_/);
  const entry = storeEntry(key);
  assert.equal(entry.plan, 'directory_review');
  assert.equal(entry.source, 'directory_review');
  assert.equal(entry.customerEmail, null);
  assert.match(entry.customerId, /^dirrev-[0-9a-f]{32}$/);
  assert.match(entry.keyId, /^[0-9a-f]{12}$/);
  assert.equal(entry.partition, minted.partition);
  assert.deepEqual([entry.usageCount, entry.installId, entry.remainingCredits, entry.fulfilledOrderIds, entry.subscriptionId], [0, null, null, [], null]);
  assert.equal(entry.tier, undefined, 'the pro tier is computed per request, never stored');

  assert.deepEqual(billing.validateApiKey(key), { valid: false, reason: 'connector_only' });
  assert.deepEqual(billing.validateApiKey(key, {}), { valid: false, reason: 'connector_only' });
  assert.deepEqual(billing.validateApiKey(key, { surface: 'rest' }), { valid: false, reason: 'connector_only' });
  const onConnector = billing.validateApiKey(key, { surface: 'connector' });
  assert.equal(onConnector.valid, true);
  assert.equal(onConnector.source, 'directory_review');
  assert.equal(onConnector.keyId, entry.keyId);
  assert.equal(onConnector.plan, 'directory_review');
  assert.equal(billing.keyStatus(key), 'live');

  const later = Date.parse(entry.expiresAt) + 1;
  assert.deepEqual(billing.validateApiKey(key, { surface: 'connector', nowMs: later }), { valid: false, reason: 'expired' });
  assert.equal(billing.keyStatus(key, later), 'expired');
  assert.equal(billing.keyStatus('tg_unknown'), 'unknown');
  billing.revokeDirectoryReviewKey(entry.keyId);
  assert.equal(billing.keyStatus(key), 'revoked');
  assert.deepEqual(billing.validateApiKey(key, { surface: 'connector' }), { valid: false });

  // A paid key keeps returning what it returned before (no source or keyId added).
  const paid = billing.provisionApiKey(`synthetic-paid-${rand(4)}`, { plan: 'pro', tier: 'Pro' }).key;
  assert.equal(Object.hasOwn(billing.validateApiKey(paid), 'keyId'), false);
  assert.equal(Object.hasOwn(billing.validateApiKey(paid), 'source'), false);
  review.removeTenantDir(legacy, minted.partition);
});

test('the key store entry can never become a paid or linked key', async () => {
  revokeAllReviewKeys();
  const minted = await mintDirect();
  const key = minted.key;
  assert.equal(billing.rotateApiKey(key).rotated, false, 'rotate refuses a review key');
  assert.equal(billing.linkKeyAccount(key, `sso_free_${rand(12)}`), false, 'a review key cannot be linked to an account');
  const reused = billing.provisionApiKey(minted.customerId, { plan: 'pro', tier: 'Pro', entitlementKind: 'subscription' });
  assert.equal(reused.key, null, 'provisioning never reuses a review entry');
  assert.equal(storeEntry(key).plan, 'directory_review');
  assert.equal(billing.recordUsage(key).recorded, false, 'no usageCount write and no funnel event carrying the key');
  assert.equal(storeEntry(key).usageCount, 0);
  const funnelFile = path.join(legacy, 'funnel-events.jsonl');
  assert.equal((fs.existsSync(funnelFile) ? fs.readFileSync(funnelFile, 'utf8') : '').includes(key), false);
  billing.recordAccountFirstBlock({ allActivePaid: true });
  assert.equal(storeEntry(key).firstBlockAt, undefined, 'allActivePaid skips review keys');
  assert.equal(billing.getRefreshDecision({ active: true, plan: 'pro', source: 'directory_review' }, false).status, 403);
  assert.equal(billing.getRefreshDecision({ active: true, plan: 'directory_review', tier: 'pro' }, false).error, 'not_a_marker_key');
  const refresh = await post('/v1/license/refresh', {}, { Authorization: `Bearer ${key}` });
  assert.equal(refresh.status, 403);
  assert.equal(refresh.body.error, 'not_a_marker_key');
  assert.equal(__test__.listActiveStoreKeys().includes(key), true, 'a live review key stays known to the OAuth store at restart');
  assert.notEqual((await billing.resolvePaidEntitlementForEmail(ownerAddress)).apiKey, key);
  billing.revokeDirectoryReviewKey(storeEntry(key).keyId);
  assert.equal(__test__.listActiveStoreKeys().includes(key), false);
  review.removeTenantDir(legacy, minted.partition);
});

test('metrics: a review key adds nothing to the billing summary, activations or owner payment check', async () => {
  revokeAllReviewKeys();
  const before = billing.getBillingSummary().keys;
  const minted = await mintDirect();
  const after = billing.getBillingSummary();
  assert.deepEqual(after.keys, before);
  assert.equal(after.customers.some((c) => c.customerId === minted.customerId), false);
  const ownerAdminModule = require('../scripts/owner-admin');
  const store = billing.loadKeyStore();
  const check = ownerAdminModule.paymentAccessCheck({ entitled: new Set(), failing: [], store });
  const without = ownerAdminModule.paymentAccessCheck({ entitled: new Set(), failing: [], store: { keys: Object.fromEntries(Object.entries(store.keys).filter(([, m]) => m.source !== 'directory_review')) } });
  assert.deepEqual(check, without);
  const dashboard = require('../scripts/dashboard');
  const activationsDir = fs.mkdtempSync(path.join(fixture, 'activations-'));
  const tenantOf = (id) => `tenant_${digest(id).slice(0, 24)}`;
  dashboard.backfillHostedAccountActivations(activationsDir, { keyStore: store, includeActivePaidKeys: true, force: true, hashCustomerTenant: tenantOf, hashEmail: digest });
  const activations = dashboard.loadAccountActivations(activationsDir);
  assert.equal(Boolean(activations.byCustomerId[minted.customerId]), false);
  assert.equal(fs.existsSync(path.join(activationsDir, 'tenants', tenantOf(minted.customerId))), false);
  billing.revokeDirectoryReviewKey(storeEntry(minted.key).keyId);
  review.removeTenantDir(legacy, minted.partition);
});

test('seeding: every sample record is accepted and nothing outside the tenant changes', async () => {
  revokeAllReviewKeys();
  const records = review.loadSeedRecords();
  assert.equal(records.length, 12);
  const seedText = JSON.stringify(records);
  assert.doesNotMatch(seedText, /\u0040/, 'the sample data holds no email address');
  assert.doesNotMatch(seedText, /\/(?:home|Users)\//);
  const customerId = `dirrev-${rand(16)}`;
  const identity = __test__.buildHostedTenantIdentity({ valid: true, customerId, plan: 'directory_review', source: 'directory_review' });
  const partitionDir = path.join(legacy, 'tenants', identity.partition);
  const snapshot = () => Object.fromEntries(fs.readdirSync(legacy, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => [entry.name, fs.readFileSync(path.join(legacy, entry.name), 'utf8')]));
  const names = () => fs.readdirSync(legacy).filter((name) => name !== 'tenants').sort();
  const before = snapshot();
  const beforeNames = names();
  const result = await review.seedDirectoryReviewTenant({
    feedbackDir: legacy, partitionDir, tenantId: identity.partition, principalId: identity.accessContext.principalId, callTool: runTool, withDataScope,
  });
  await waitForBackgroundSideEffects();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(result.seeded, 12);
  assert.deepEqual(snapshot(), before, 'operator telemetry, funnel ledger, audit file and free-account usage file are byte-identical');
  assert.deepEqual(names(), beforeNames, 'no new operator-level file or folder appears');
  const log = fs.readFileSync(path.join(partitionDir, 'feedback-log.jsonl'), 'utf8').trim().split('\n');
  assert.equal(log.length, 12);
  const marker = JSON.parse(fs.readFileSync(path.join(partitionDir, '.directory-review'), 'utf8'));
  assert.ok(Date.parse(marker.mintedAt) > 0);
  assert.equal(fs.existsSync(path.join(partitionDir, 'activation-recorded.json')), false);
  // What capture writes for a lesson in a tenant. Everything stays inside the tenant directory.
  const required = ['.directory-review', 'RECENT-THUMBS.md', 'feedback-log.jsonl', 'memory-log.jsonl', 'feedback-summary.json'];
  const allowed = new Set([...required, 'action-log.jsonl', 'attributed-feedback.jsonl', 'audit-trail.jsonl', 'auto-promoted-gates.json', 'contextfs',
    'decision-journal.jsonl', 'diversity-tracking.json', 'feedback-attributions.jsonl', 'feedback-sequences.jsonl', 'intervention-policy.json',
    'lessons-index.jsonl', 'recent-lesson.json', 'risk-model.json', 'self-score-log.jsonl', 'statusline_cache.json']);
  const present = fs.readdirSync(partitionDir);
  for (const name of required) assert.ok(present.includes(name), `${name} is written`);
  for (const name of present) assert.ok(allowed.has(name), `unexpected file written for a seeded tenant: ${name}`);
  // The only write outside the data directory is the project-identity cache capture keeps under HOME for every tenant.
  const homeFiles = [];
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else homeFiles.push(path.relative(process.env.HOME, p)); } };
  walk(process.env.HOME);
  assert.deepEqual(homeFiles.filter((f) => f !== path.join('.thumbgate', 'cache', 'project-identity.json')), []);
  review.removeTenantDir(legacy, identity.partition);
});

test('seeding is all or nothing and refuses a directory outside tenants', async () => {
  const customerId = `dirrev-${rand(16)}`;
  const identity = __test__.buildHostedTenantIdentity({ valid: true, customerId });
  const partitionDir = path.join(legacy, 'tenants', identity.partition);
  const seedPath = path.join(fixture, 'bad-seed.json');
  fs.writeFileSync(seedPath, JSON.stringify({ records: [{ feedback: 'sideways', context: 'invalid', tags: [] }] }));
  await assert.rejects(review.seedDirectoryReviewTenant({
    feedbackDir: legacy, partitionDir, tenantId: identity.partition, callTool: runTool, withDataScope, seedPath,
  }));
  review.removeTenantDir(legacy, identity.partition);
  await assert.rejects(review.seedDirectoryReviewTenant({
    feedbackDir: legacy, partitionDir: path.join(legacy, 'elsewhere'), tenantId: 'tenant_x', callTool: runTool, withDataScope,
  }), /tenant directory/);
  assert.equal(fs.existsSync(path.join(legacy, 'elsewhere')), false);
});

test('admin surface: owner mints, lists and revokes; everyone else and cross-site requests are refused', async () => {
  revokeAllReviewKeys();
  __test__.resetReviewerKeyMintLimit();
  const route = '/v1/admin/reviewer-keys';
  assert.equal((await adminRequest('POST', route, { sid: null, body: { days: 3 } })).status, 404, 'no session keeps the gate\'s 404');
  assert.equal((await adminRequest('POST', route, { sid: memberSid, body: { days: 3 } })).status, 403, 'a non-owner SSO session');
  assert.equal((await adminRequest('POST', route, { sid: keyOnlySid, body: { days: 3 } })).status, 403, 'a key-only session');
  const bearer = await fetch(`${base}${route}`, { method: 'POST', headers: { Authorization: `Bearer ${serverCredential}`, 'Content-Type': 'application/json', Origin: ORIGIN }, body: '{}' });
  assert.equal(bearer.status, 404, 'a bearer is not a session');
  assert.equal((await adminRequest('POST', route, { origin: 'https://evil.example', body: { days: 3 } })).status, 403, 'cross-site Origin');
  assert.equal((await adminRequest('POST', route, { origin: 'null', body: { days: 3 } })).status, 403, 'a null Origin');
  assert.equal((await adminRequest('POST', route, { origin: null, body: { days: 3 }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await adminRequest('POST', route, { origin: null, body: { days: 3 }, headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await adminRequest('POST', route, { origin: null, body: { days: 3 } })).status, 403, 'no Origin and no Sec-Fetch-Site');
  assert.equal(billing.countLiveDirectoryReviewKeys(), 0, 'nothing was minted by a refused request');

  const ownerCookie = `thumbgate_auth_session=${ownerSid}`;
  const noJson = await fetch(`${base}${route}`, { method: 'POST', headers: { cookie: ownerCookie, Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: '{"days":3}' });
  assert.equal(noJson.status, 415);
  assert.equal((await adminRequest('POST', route, { rawBody: 'not json' })).status, 400);
  const missing = await fetch(`${base}${route}`, { method: 'POST', headers: { cookie: ownerCookie, Origin: ORIGIN, 'Content-Type': 'application/json' } });
  assert.equal(missing.status, 400);
  const put = await adminRequest('PUT', route);
  assert.equal(put.status, 405);
  assert.match(put.headers.get('allow'), /GET/);
  assert.equal((await adminRequest('GET', `${route}/${'a'.repeat(12)}`)).status, 405);

  const minted = await adminRequest('POST', route, { origin: null, body: { days: 3 }, headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  assert.match(minted.body.key, /^tg_[0-9a-f]{32}$/);
  assert.match(minted.body.keyId, /^[0-9a-f]{12}$/);
  assert.match(minted.headers.get('cache-control'), /no-store/);
  const days = (Date.parse(minted.body.expiresAt) - Date.now()) / 86400000;
  assert.ok(days > 2.9 && days <= 3.001, `expires in about 3 days, got ${days}`);
  const entry = storeEntry(minted.body.key);
  assert.equal(fs.existsSync(path.join(legacy, 'tenants', entry.partition, 'feedback-log.jsonl')), true, 'mint seeds the tenant');
  assert.equal(review.minting.has(entry.partition), false, 'the partition leaves the minting set');

  for (const bad of [0, 31, 'x', 2.5, null]) {
    const fallback = await adminRequest('POST', route, { body: { days: bad } });
    assert.equal(fallback.status, 201, JSON.stringify(fallback.body));
    const spanDays = Math.round((Date.parse(fallback.body.expiresAt) - Date.now()) / 86400000);
    assert.equal(spanDays, 14, `days ${JSON.stringify(bad)} falls back to 14`);
    billing.revokeDirectoryReviewKey(fallback.body.keyId);
    review.removeTenantDir(legacy, storeEntry(fallback.body.key).partition);
  }

  const listed = await adminRequest('GET', route);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.keys.some((k) => k.keyId === minted.body.keyId && k.status === 'live'));
  assert.equal(JSON.stringify(listed.body).includes(minted.body.key), false, 'list never returns a raw key');
  assert.deepEqual(Object.keys(listed.body.keys[0]).sort(), ['callsToday', 'createdAt', 'expiresAt', 'keyId', 'lastUsedAt', 'status']);

  assert.equal((await adminRequest('DELETE', `${route}/short`)).status, 404, 'a malformed keyId');
  assert.equal((await adminRequest('DELETE', `${route}/${'f'.repeat(12)}`)).status, 404, 'an unknown keyId');
  assert.equal((await adminRequest('DELETE', `${route}/${minted.body.key}`)).status, 404, 'a raw key is never accepted in a URL');
  assert.equal((await adminRequest('DELETE', `${route}/${minted.body.keyId}`, { origin: 'https://evil.example' })).status, 403);
  const revoked = await adminRequest('DELETE', `${route}/${minted.body.keyId}`);
  assert.equal(revoked.status, 200);
  assert.equal(fs.existsSync(path.join(legacy, 'tenants', entry.partition)), false, 'revoke deletes the tenant directory');
  assert.equal(billing.keyStatus(minted.body.key), 'revoked');
});

test('the cap of 3 counts live keys only and holds under concurrent mints', async () => {
  revokeAllReviewKeys();
  __test__.resetReviewerKeyMintLimit();
  const route = '/v1/admin/reviewer-keys';
  const first = await mintDirect();
  await mintDirect();
  const results = await Promise.all([adminRequest('POST', route, { body: { days: 2 } }), adminRequest('POST', route, { body: { days: 2 } })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], JSON.stringify(results.map((r) => r.body)));
  assert.equal(billing.countLiveDirectoryReviewKeys(), 3);
  const refused = await adminRequest('POST', route, { body: { days: 2 } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'reviewer_key_limit');
  const marked = fs.readdirSync(path.join(legacy, 'tenants')).filter((n) => fs.existsSync(path.join(legacy, 'tenants', n, '.directory-review')));
  assert.equal(marked.length, 3, 'the refused mints left no directory behind');
  editEntry(first.key, (meta) => { meta.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.equal(billing.countLiveDirectoryReviewKeys(), 2, 'an expired key does not count');
  assert.equal((await adminRequest('POST', route, { body: { days: 2 } })).status, 201);
  revokeAllReviewKeys();
});

test('minting is limited to 6 attempts an hour in process, refused ones included', async () => {
  revokeAllReviewKeys();
  __test__.resetReviewerKeyMintLimit();
  const route = '/v1/admin/reviewer-keys';
  const statuses = [];
  for (let n = 0; n < 7; n += 1) statuses.push((await adminRequest('POST', route, { body: { days: 1 } })).status);
  assert.deepEqual(statuses, [201, 201, 201, 409, 409, 409, 429]);
  __test__.resetReviewerKeyMintLimit();
  revokeAllReviewKeys();
});

test('a failed insert removes the tenant directory and the key store gains nothing', async () => {
  revokeAllReviewKeys();
  const customerId = `dirrev-${rand(16)}`;
  const identity = __test__.buildHostedTenantIdentity({ valid: true, customerId });
  const partitionDir = path.join(legacy, 'tenants', identity.partition);
  for (let i = 0; i < 3; i += 1) await mintDirect();
  await review.seedDirectoryReviewTenant({ feedbackDir: legacy, partitionDir, tenantId: identity.partition, callTool: runTool, withDataScope });
  const entriesBefore = Object.keys(billing.loadKeyStore().keys).length;
  assert.throws(() => billing.issueDirectoryReviewKey({ customerId, partition: identity.partition, days: 3 }), { code: 'reviewer_key_limit' });
  assert.equal(Object.keys(billing.loadKeyStore().keys).length, entriesBefore);
  review.removeTenantDir(legacy, identity.partition);
  assert.equal(fs.existsSync(partitionDir), false);
  revokeAllReviewKeys();
});

test('/mcp: a reviewer gets the 7 account tools at Pro tier with sample data, and other tools stay closed', async () => {
  revokeAllReviewKeys();
  const { key } = await mintDirect();
  const list = await rpc(key, 'tools/list', {});
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.result.tools.map((t) => t.name).sort(), ['capture_feedback', 'feedback_stats', 'feedback_summary', 'prevention_rules', 'recall', 'retrieve_lessons', 'search_lessons']);
  const recall = await call(key, 'recall', { query: 'rewrite shared branch history' });
  assert.equal(failed(recall), false, textOf(recall));
  assert.match(textOf(recall), /history|branch/i);
  const search = await call(key, 'search_lessons', { query: 'pull request' });
  assert.equal(failed(search), false, textOf(search));
  assert.match(textOf(search), /pull request/i);
  const rules = await call(key, 'prevention_rules', {});
  assert.equal(failed(rules), false, textOf(rules));
  for (const name of ['feedback_stats', 'feedback_summary', 'retrieve_lessons']) {
    assert.equal(failed(await call(key, name, name === 'retrieve_lessons' ? { toolName: 'Bash', actionContext: 'pushing a branch' } : {})), false, name);
  }
  assert.equal((await call(key, 'approve_protected_action', {})).body.error?.code, -32002);
  const pathArg = await call(key, 'prevention_rules', { outputPath: '/tmp/x' });
  assert.equal(pathArg.body.error?.code, -32602, 'path arguments are refused');
  // A free key still gets the free tier and the free tool list.
  const free = await post('/v1/keys/free', { installId: `install-${rand(8)}` });
  assert.deepEqual((await rpc(free.body.key, 'tools/list', {})).body.result.tools.map((t) => t.name).sort(), ['capture_feedback', 'feedback_stats', 'feedback_summary']);
  assert.match(textOf(await call(free.body.key, 'recall', { query: 'x' })), /needs Pro/);
});

test('isolation canaries: a reviewer never sees the operator store or another tenant, whatever the arguments', async () => {
  revokeAllReviewKeys();
  const { key } = await mintDirect();
  const operatorCanary = `CANARY-OPERATOR-${rand(6)}`;
  const tenantCanary = `CANARY-TENANT-${rand(6)}`;
  const row = (id, text) => JSON.stringify({ id, signal: 'negative', context: text, whatWentWrong: text, whatToChange: text, title: text, content: text, tags: ['canary'], timestamp: new Date().toISOString(), reviewOrigin: 'human' });
  for (const file of ['feedback-log.jsonl', 'memory-log.jsonl', 'lessons-index.jsonl']) fs.appendFileSync(path.join(legacy, file), `${row(`op-${file}`, operatorCanary)}\n`);
  const paid = billing.provisionApiKey(`synthetic-canary-${rand(4)}`, { plan: 'pro', tier: 'Pro' }).key;
  const planted = await call(paid, 'capture_feedback', { signal: 'down', context: tenantCanary, whatWentWrong: tenantCanary, whatToChange: tenantCanary, tags: ['canary'] });
  assert.equal(failed(planted), false, textOf(planted));
  await waitForBackgroundSideEffects();
  const hostileScope = { entityId: 'x', projectId: 'x', processId: 'x', sessionId: 'x' };
  const plans = [
    ['capture_feedback', { signal: 'up', context: 'reviewer thumb', whatWorked: 'sample', tags: ['canary'] }],
    ['feedback_stats', {}], ['feedback_summary', { recent: 50 }],
    ['search_lessons', { query: 'CANARY', tags: ['canary'], scope: hostileScope, includeShared: true, projectKey: '../..' }],
    ['retrieve_lessons', { toolName: 'Bash', actionContext: 'CANARY', scope: hostileScope }],
    ['recall', { query: `CANARY ${operatorCanary} ${tenantCanary}`, includeShared: true, projectKey: '../..' }],
    ['prevention_rules', {}],
  ];
  for (const [name, args] of plans) {
    const result = await call(key, name, args);
    assert.doesNotMatch(textOf(result), /CANARY-(?:OPERATOR|TENANT)/, `${name} leaked a canary: ${textOf(result).slice(0, 200)}`);
  }
  for (const argName of ['outputPath', 'path', 'filePath', 'cwd', 'projectDir', 'feedbackDir', 'dir', 'repoPath']) {
    const refused = await call(key, 'recall', { query: 'x', [argName]: '/etc' });
    assert.equal(refused.body.error?.code, -32602, `${argName} is refused`);
  }
});

test('/mcp limits: 50 captures a day, then -32004; a failed capture gives back only its capture reservation', async () => {
  revokeAllReviewKeys();
  const { key, keyId } = await mintDirect();
  const bad = await call(key, 'capture_feedback', { signal: 'sideways', context: 'invalid signal' });
  assert.equal(failed(bad), true);
  let usage = review.readUsage(keyId, { feedbackDir: legacy });
  assert.equal(usage.callsToday, 1, 'the call count stays spent');
  assert.equal(usage.capturesToday, 0, 'the failed capture was given back');
  for (let n = 1; n <= 50; n += 1) {
    const ok = await call(key, 'capture_feedback', { signal: 'up', context: `synthetic reviewer thumb ${n}`, whatWorked: `Synthetic result ${n}.` });
    assert.notEqual(ok.body.error?.code, -32004, `capture ${n} is within the cap`);
  }
  const over = await call(key, 'capture_feedback', { signal: 'up', context: 'one capture too many', whatWorked: 'Synthetic.' });
  assert.equal(over.status, 200);
  assert.equal(over.body.error?.code, -32004);
  assert.match(over.body.error.message, /Daily limit for this review key reached; it resets at 00:00 UTC\./);
  usage = review.readUsage(keyId, { feedbackDir: legacy });
  assert.equal(usage.capturesToday, 50);
  assert.equal(usage.callsToday, 51, 'a refused call does not count');
  assert.equal(failed(await call(key, 'feedback_stats')), false, 'other tools still work at the capture cap');
  assert.equal((await rpc(key, 'tools/list', {})).status, 200, 'tools/list does not count');
  assert.equal(review.readUsage(keyId, { feedbackDir: legacy }).callsToday, 52);
  const listed = await adminRequest('GET', '/v1/admin/reviewer-keys');
  const row = listed.body.keys.find((k) => k.keyId === keyId);
  assert.equal(row.callsToday, 52);
  assert.match(row.lastUsedAt, /:00\.000Z$/, 'last use is rounded to the minute');
});

test('daily counters: 500 calls then refused, resets the next UTC day, prunes old days and dead keys', () => {
  const dir = fs.mkdtempSync(path.join(fixture, 'usage-'));
  const keyId = rand(6);
  const day1 = Date.parse('2026-12-24T23:59:00Z');
  const opts = (now) => ({ feedbackDir: dir, now });
  for (let n = 0; n < 500; n += 1) assert.equal(review.reserveToolCall(keyId, 'recall', opts(day1)).allowed, true);
  assert.equal(review.reserveToolCall(keyId, 'recall', opts(day1)).allowed, false);
  assert.equal(review.readUsage(keyId, opts(day1)).callsToday, 500);
  assert.equal(review.reserveToolCall(keyId, 'recall', opts(Date.parse('2026-12-25T00:00:00Z'))).allowed, true, 'the next UTC day starts again');
  // The capture cap refusing gives the call unit back.
  const other = rand(6);
  for (let n = 0; n < 50; n += 1) assert.equal(review.reserveToolCall(other, 'capture_feedback', opts(day1)).allowed, true);
  assert.equal(review.reserveToolCall(other, 'capture_feedback', opts(day1)).allowed, false);
  assert.equal(review.readUsage(other, opts(day1)).callsToday, 50);
  // Rows older than 2 days are pruned on write, and counters of dead keyIds by the sweep helper.
  review.reserve(keyId, 'call', opts(Date.parse('2026-12-28T00:00:00Z')));
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'directory-review-usage.json'), 'utf8'));
  assert.deepEqual(Object.keys(file[keyId].days), ['2026-12-28']);
  review.pruneUsage(new Set([keyId]), { feedbackDir: dir, now: Date.parse('2026-12-28T00:00:00Z') });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'directory-review-usage.json'), 'utf8'))), [keyId]);
});

test('expiry and revoke end /mcp at once (401 on tools/list and tools/call); free, paid and review keys alike', async () => {
  revokeAllReviewKeys();
  const { key, keyId } = await mintDirect();
  assert.equal((await rpc(key, 'tools/list', {})).status, 200);
  editEntry(key, (meta) => { meta.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.equal((await rpc(key, 'tools/list', {})).status, 401, 'expired: tools/list');
  assert.equal((await call(key, 'feedback_stats')).status, 401, 'expired: tools/call');
  editEntry(key, (meta) => { meta.expiresAt = new Date(Date.now() + 3600000).toISOString(); });
  assert.equal((await call(key, 'feedback_stats')).status, 200);
  billing.revokeDirectoryReviewKey(keyId);
  assert.equal((await rpc(key, 'tools/list', {})).status, 401, 'revoked: tools/list');
  assert.equal((await call(key, 'feedback_stats')).status, 401, 'revoked: tools/call');
  // Free and paid keys now get 401 once expired or disabled; unknown, exhausted, server and absent keys keep today's answer.
  const free = (await post('/v1/keys/free', { installId: `install-${rand(8)}` })).body.key;
  assert.equal((await rpc(free, 'tools/list', {})).status, 200);
  editEntry(free, (meta) => { meta.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.equal((await rpc(free, 'tools/list', {})).status, 401, 'an expired free key');
  const paid = billing.provisionApiKey(`synthetic-expiry-${rand(4)}`, { plan: 'pro', tier: 'Pro' }).key;
  assert.equal((await rpc(paid, 'tools/list', {})).status, 200);
  billing.disableCustomerKeys(storeEntry(paid).customerId);
  assert.equal((await rpc(paid, 'tools/list', {})).status, 401, 'a disabled paid key');
  const unknown = await rpc(`tg_${rand(16)}`, 'tools/list', {});
  assert.equal(unknown.status, 200, 'an unknown key keeps the public tool list');
  assert.ok(unknown.body.result.tools.length > 7);
  const exhausted = billing.provisionApiKey(`synthetic-credits-${rand(4)}`, { plan: 'pro', tier: 'Pro', credits: 1 }).key;
  editEntry(exhausted, (meta) => { meta.remainingCredits = 0; });
  assert.equal((await rpc(exhausted, 'tools/list', {})).status, 200, 'an exhausted key keeps today\'s answer');
  assert.equal((await rpc(serverCredential, 'tools/list', {})).status, 200, 'a server key keeps today\'s answer');
  assert.equal((await rpc('', 'tools/list', {})).status, 200, 'no bearer keeps the public list');
});

test('connector only: a review bearer is refused on every REST route and cannot start a dashboard session', async () => {
  revokeAllReviewKeys();
  const { key, keyId } = await mintDirect();
  const bearer = { Authorization: `Bearer ${key}` };
  const get = async (route) => (await fetch(`${base}${route}`, { headers: { ...bearer, 'x-forwarded-for': `10.2.0.${nextNet++}` } })).status;
  assert.equal(await get('/v1/billing/usage'), 401);
  assert.equal((await post('/v1/billing/pro-activation', {}, bearer)).status, 401);
  const rotate = await post('/v1/billing/rotate-key', {}, bearer);
  assert.ok([400, 401].includes(rotate.status), `rotate-key refuses (got ${rotate.status})`);
  assert.equal(storeEntry(key).active, true, 'the key was not rotated');
  assert.equal(Object.values(billing.loadKeyStore().keys).some((m) => m.replacedKey === key), false);
  assert.equal((await post('/v1/auth/session', { apiKey: key })).status, 401, 'no dashboard session from a review key');
  assert.equal(await get('/v1/feedback/stats'), 401, 'a /v1 data route through isAuthorized');
  assert.equal(__test__.isAuthorized({ headers: bearer }, 'server-level-secret'), false);
  assert.equal(__test__.buildHostedTenantIdentity(billing.validateApiKey(key)), null, 'no surface, no identity, so no partition is ever read');
  const asConnector = __test__.buildHostedTenantIdentity(billing.validateApiKey(key, { surface: 'connector' }));
  assert.equal(asConnector.authContext.tier, 'pro');
  assert.equal(asConnector.partition, storeEntry(key).partition);
  billing.revokeDirectoryReviewKey(keyId);
});

test('OAuth sign-in: the pasted key is trimmed, survives a restart, and ends with the key', async () => {
  revokeAllReviewKeys();
  const { key, keyId } = await mintDirect();
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const registered = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], client_name: 'review-test' }),
  })).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authorizeWith = (pasted) => fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: registered.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256',
      scope: 'mcp:read mcp:write', state: 's', resource: prm.resource, api_key: pasted, approve: 'yes',
    }).toString(),
  });
  const authorize = await authorizeWith(`  ${key}  `);
  assert.equal(authorize.status, 302, 'a live review key signs in');
  const code = new URL(authorize.headers.get('location')).searchParams.get('code');
  const issued = await (await fetch(`${base}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: registered.client_id, redirect_uri: redirect, resource: prm.resource }).toString(),
  })).json();
  const access = issued.access_token;
  assert.ok(access);
  assert.equal(mcpOauth.resolveAccessToken(__test__.oauthStore, access).boundKey, key, 'the stored key is the trimmed key');
  assert.equal(failed(await call(access, 'feedback_stats')), false, 'the OAuth session works on /mcp');
  assert.equal(failed(await call(access, 'recall', { query: 'branch history' })), false);
  // Restart: a new store loads the persisted sessions against the keys the key store still lists.
  const persistPath = path.join(legacy, 'mcp-oauth-store.json');
  assert.equal(fs.existsSync(persistPath), true);
  const restarted = mcpOauth.createStore({ persistPath, knownKeys: __test__.listActiveStoreKeys() });
  assert.equal(mcpOauth.resolveAccessToken(restarted, access)?.boundKey, key, 'the session survives a restart');
  // The key ending ends the session: 401, not a public list.
  billing.revokeDirectoryReviewKey(keyId);
  assert.equal((await call(access, 'feedback_stats')).status, 401);
  assert.equal((await rpc(access, 'tools/list', {})).status, 401);
  assert.equal((await authorizeWith(key)).status, 400, 'a revoked key cannot sign in');
});

test('a session with no bound key is not treated as revoked', async () => {
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  const access = `tgat_${rand(24)}`;
  __test__.oauthStore.tokens.set(mcpOauth.tokenDigest(access), {
    boundKey: '', scope: 'mcp:read mcp:write', clientId: 'older-session', aud: prm.resource, expiresAt: Date.now() + 600000,
  });
  assert.equal((await rpc(access, 'tools/list', {})).status, 200);
  assert.notEqual((await call(access, 'feedback_stats')).status, 401);
});

test('sweep: removes what must go, never a paid or sso_free tenant, never a live or minting one', () => {
  const root = fs.mkdtempSync(path.join(fixture, 'sweep-'));
  const hashId = __test__.hashDataIdentity;
  const tenants = path.join(root, 'tenants');
  fs.mkdirSync(tenants, { recursive: true });
  const nowMs = Date.parse('2026-12-24T12:00:00Z');
  const mkDir = (name, { marker, mintedAt } = {}) => {
    const dir = path.join(tenants, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), 'x\n');
    if (marker) fs.writeFileSync(path.join(dir, '.directory-review'), JSON.stringify({ mintedAt }));
    return dir;
  };
  const entryFor = (over = {}) => {
    const customerId = `dirrev-${rand(16)}`;
    return { plan: 'directory_review', source: 'directory_review', keyId: rand(6), customerId, partition: hashId('tenant', customerId), active: true, expiresAt: new Date(nowMs + 86400000).toISOString(), ...over };
  };
  const live = entryFor();
  const expired = entryFor({ expiresAt: new Date(nowMs - 1000).toISOString() });
  const revoked = entryFor({ active: false });
  const edited = entryFor({ active: false });
  const paidTenant = hashId('tenant', 'synthetic-paid-customer');
  edited.partition = paidTenant;
  const hollow = entryFor({ active: false, partition: '' });
  const dotdot = entryFor({ active: false, partition: '..' });
  const day = new Date(nowMs - 86400000).toISOString();
  mkDir(live.partition, { marker: true, mintedAt: day });
  mkDir(expired.partition, { marker: true, mintedAt: day });
  mkDir(revoked.partition); // no marker: removed because the key store entry proves whose it is
  mkDir(paidTenant);
  const ssoFree = mkDir(hashId('sso_free', 'synthetic-sso-user'));
  const orphanOld = hashId('tenant', 'orphan-old');
  const orphanNew = hashId('tenant', 'orphan-new');
  const orphanMinting = hashId('tenant', 'orphan-minting');
  mkDir(orphanOld, { marker: true, mintedAt: new Date(nowMs - 16 * 60000).toISOString() });
  mkDir(orphanNew, { marker: true, mintedAt: new Date(nowMs - 5 * 60000).toISOString() });
  mkDir(orphanMinting, { marker: true, mintedAt: day });
  const emptyUnmarked = mkDir(hashId('tenant', 'empty-unmarked'));
  fs.rmSync(path.join(emptyUnmarked, 'feedback-log.jsonl'));
  const store = { keys: Object.fromEntries([live, expired, revoked, edited, hollow, dotdot].map((entry) => [`tg_${rand(16)}`, entry])) };
  const logs = [];
  const result = review.sweepDirectoryReviewTenants({
    feedbackDir: root, store, minting: new Set([orphanMinting]), hashDataIdentity: hashId, nowMs, log: (line) => logs.push(line),
  });
  const exists = (name) => fs.existsSync(path.join(tenants, name));
  assert.equal(exists(live.partition), true);
  assert.equal(exists(expired.partition), false);
  assert.equal(exists(revoked.partition), false);
  assert.equal(exists(paidTenant), true, 'a hand-edited partition pointing at a paid tenant is skipped');
  assert.equal(fs.existsSync(ssoFree), true, 'an sso_free_ tenant survives');
  assert.equal(exists(orphanOld), false, 'an orphan marker directory older than 15 minutes is removed');
  assert.equal(exists(orphanNew), true, 'a recent one stays');
  assert.equal(exists(orphanMinting), true, 'a minting one stays');
  assert.equal(fs.existsSync(emptyUnmarked), true, 'an empty marker-less directory is ignored');
  assert.ok(fs.existsSync(tenants), 'the tenants root survives a hollow or ".." partition');
  assert.ok(logs.some((line) => /identity check/.test(line)));
  assert.equal(result.skipped.length, 3);
});

test('sweep: an empty or unparsable key store skips the orphan rule instead of deleting reviewers\' data', () => {
  const root = fs.mkdtempSync(path.join(fixture, 'sweep-empty-'));
  const tenants = path.join(root, 'tenants');
  const name = __test__.hashDataIdentity('tenant', 'someone');
  fs.mkdirSync(path.join(tenants, name), { recursive: true });
  fs.writeFileSync(path.join(tenants, name, '.directory-review'), JSON.stringify({ mintedAt: '2020-01-01T00:00:00Z' }));
  const logs = [];
  const emptyRun = review.sweepDirectoryReviewTenants({ feedbackDir: root, store: { keys: {} }, hashDataIdentity: __test__.hashDataIdentity, nowMs: Date.now(), log: (l) => logs.push(l) });
  assert.equal(fs.existsSync(path.join(tenants, name)), true);
  assert.equal(emptyRun.markerRuleSkipped, true);
  assert.ok(logs.length >= 1);
  const unparsable = review.sweepDirectoryReviewTenants({ feedbackDir: root, store: { keys: {} }, healthy: false, hashDataIdentity: __test__.hashDataIdentity, nowMs: Date.now(), log: () => {} });
  assert.equal(unparsable.markerRuleSkipped, true);
  assert.equal(fs.existsSync(path.join(tenants, name)), true);
  // The partition pattern is the shape hashDataIdentity really returns.
  assert.match(__test__.hashDataIdentity('tenant', `dirrev-${rand(16)}`), review.PARTITION_RE);
});

test('the startup sweep removes the tenant of an expired review key', async () => {
  revokeAllReviewKeys();
  const { key, partitionDir } = await mintDirect();
  assert.equal(fs.existsSync(partitionDir), true);
  editEntry(key, (meta) => { meta.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  __test__.runDirectoryReviewSweep();
  assert.equal(fs.existsSync(partitionDir), false);
  assert.ok(storeEntry(key), 'store entries are never deleted');
});

test('the design numbers are pinned: review caps, free caps and free tools are unchanged', () => {
  assert.equal(review.DAILY_CALL_LIMIT, 500);
  assert.equal(review.DAILY_CAPTURE_LIMIT, 50);
  const free = require('../scripts/free-account-key');
  assert.equal(free.FREE_DAILY_CAPTURES, 2);
  assert.deepEqual([...free.FREE_ACCOUNT_TOOLS].sort(), ['capture_feedback', 'feedback_stats', 'feedback_summary']);
  assert.equal(getFeedbackPaths().FEEDBACK_DIR, legacy);
});
