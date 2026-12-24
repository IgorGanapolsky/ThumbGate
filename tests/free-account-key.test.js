'use strict';
// Hosted free-plan key: one key per install, small daily allowance, no Pro-only tools.
// The key must open the connector, keep that customer's lessons apart from every other
// customer's, and never grant an admin, operator or reviewer role. Keys here are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'free-account-key-')));
const legacy = path.join(fixture, 'store');
fs.mkdirSync(legacy, { recursive: true });
const admin = crypto.randomBytes(24).toString('hex');
Object.assign(process.env, {
  NODE_ENV: 'test', HOME: path.join(fixture, 'home'), THUMBGATE_FEEDBACK_DIR: legacy,
  THUMBGATE_STATE_DIR: path.join(legacy, 'state'), THUMBGATE_API_KEY: admin,
  THUMBGATE_DISABLE_TELEMETRY: '1', THUMBGATE_AGGREGATE_ROOTS: legacy,
  THUMBGATE_PRO_MODE: '1', THUMBGATE_PUBLIC_APP_ORIGIN: 'http://127.0.0.1',
  _TEST_API_KEYS_PATH: path.join(legacy, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(legacy, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(legacy, 'revenue-events.jsonl'),
  STRIPE_SECRET_KEY: '', STRIPE_PRICE_ID: '', RESEND_API_KEY: '', THUMBGATE_RESEND_API_KEY: '',
});
delete process.env.THUMBGATE_OPERATOR_KEY;
delete process.env.THUMBGATE_REVIEWER_KEY;
delete process.env.THUMBGATE_PROJECT_DIR;
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.INIT_CWD;

const billing = require('../scripts/billing');
const { startServer, __test__ } = require('../src/api/server');
const { getFeedbackPaths } = require('../scripts/feedback-paths');
const { waitForBackgroundSideEffects } = require('../scripts/feedback-loop');

const [keyA, keyB] = ['synthetic-mcp-a', 'synthetic-mcp-b'].map((id) => billing.provisionApiKey(id).key);
const tenantDir = (key) => __test__.partitionFeedbackPaths(
  getFeedbackPaths(), __test__.buildHostedTenantIdentity(billing.validateApiKey(key))
).FEEDBACK_DIR;
const readRows = (dir) => {
  const file = path.join(dir, 'feedback-log.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
};

const freeKey = require('../scripts/free-account-key');
const installA = 'install-aaaaaaaaaaaaaaaa';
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
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.0.0.${nextNet++}`, ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const rpc = (token, method, params) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${token}` });
const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });
const failed = (r) => Boolean(r.body.error || r.body.result?.isError);

test('an install gets one free key and a second request never hands it out again', async () => {
  const first = await post('/v1/keys/free', { installId: installA });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.match(first.body.key, /^tg_/);
  assert.equal(first.body.plan, 'free');
  const again = await post('/v1/keys/free', { installId: installA });
  assert.equal(again.status, 409, 'the install id is not a secret, so no second copy of the key');
  assert.equal(again.body.key, undefined);
  const other = await post('/v1/keys/free', { installId: 'install-bbbbbbbbbbbbbbbb' });
  assert.notEqual(other.body.key, first.body.key);
  assert.equal(billing.validateApiKey(first.body.key).metadata.plan, 'free');
});

test('a free key is not accepted by the REST routes, only a paid key is', async () => {
  const { body } = await post('/v1/keys/free', { installId: 'install-hhhhhhhhhhhhhhhh' });
  const asReq = (key) => ({ headers: { authorization: `Bearer ${key}` } });
  assert.equal(__test__.isAuthorized(asReq(body.key), 'server-level-secret'), false);
  assert.equal(__test__.isAuthorized(asReq(keyA), 'server-level-secret'), true);
});

test('a bad install id is refused and nothing is minted', async () => {
  const before = Object.keys(billing.loadKeyStore().keys).length;
  assert.equal((await post('/v1/keys/free', { installId: 'short' })).status, 400);
  assert.equal((await post('/v1/keys/free', {})).status, 400);
  assert.equal(Object.keys(billing.loadKeyStore().keys).length, before);
});

test('key requests from one network are rate limited', () => {
  const fake = { provisionApiKey: (id) => ({ key: `tg_${id}`, reused: false }) };
  const results = Array.from({ length: 7 }, (_, i) => freeKey.issueFreeKey({
    installId: `install-rate-${String(i).padStart(10, '0')}`, clientId: 'net-1', billing: fake, now: 1000 + i,
  }));
  assert.equal(results.filter((r) => r.ok).length, 5);
  assert.equal(results[5].status, 429);
});

test('behind Cloudflare each visitor has their own key limit, not one shared by the proxy address', async (t) => {
  const edgeKey = 'synthetic-edge-key';
  process.env.THUMBGATE_EDGE_KEY_SHA256 = crypto.createHash('sha256').update(edgeKey).digest('hex');
  t.after(() => { delete process.env.THUMBGATE_EDGE_KEY_SHA256; });
  const ask = async (n, visitor) => (await post('/v1/keys/free', { installId: `install-edge-${String(n).padStart(10, '0')}` }, {
    'x-forwarded-for': '172.64.0.9', 'x-thumbgate-edge-key': edgeKey, 'cf-connecting-ip': visitor,
  })).status;
  const visitors = [];
  for (let n = 0; n < 7; n += 1) visitors.push(await ask(n, `203.0.113.${n + 1}`));
  assert.deepEqual(visitors, Array(7).fill(200));
  const oneVisitor = [];
  for (let n = 10; n < 16; n += 1) oneVisitor.push(await ask(n, '203.0.113.99'));
  assert.deepEqual(oneVisitor, [200, 200, 200, 200, 200, 429]);
});

test('a free key allows 2 thumbs a day and then says how to upgrade', async () => {
  const { body } = await post('/v1/keys/free', { installId: 'install-cccccccccccccccc' });
  const thumb = (n) => call(body.key, 'capture_feedback', {
    signal: 'up', context: `synthetic free thumb ${n}`, whatWorked: `Synthetic result ${n}.`,
  });
  assert.equal(failed(await thumb(1)), false);
  assert.equal(failed(await thumb(2)), false);
  const third = await thumb(3);
  assert.equal(third.body.result?.isError, true, JSON.stringify(third.body));
  assert.match(JSON.stringify(third.body), /thumbgate\.ai\/pricing/);
  assert.match(JSON.stringify(third.body), /This feedback was not saved/);
  const stats = await call(body.key, 'feedback_stats');
  assert.equal(failed(stats), false, 'reading stats is still allowed');
});

test('overlapping captures cannot get past the daily cap', async () => {
  const { body } = await post('/v1/keys/free', { installId: 'install-iiiiiiiiiiiiiiii' });
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => call(body.key, 'capture_feedback', {
    signal: 'up', context: `synthetic parallel thumb ${n}`, whatWorked: `Synthetic parallel ${n}.`,
  })));
  assert.equal(results.filter((r) => !failed(r)).length, freeKey.FREE_DAILY_CAPTURES);
});

test('a free key sees and may call only the free tools', async () => {
  const { body } = await post('/v1/keys/free', { installId: 'install-dddddddddddddddd' });
  const list = await rpc(body.key, 'tools/list', {});
  const names = list.body.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...freeKey.FREE_ACCOUNT_TOOLS].sort());
  const recall = await call(body.key, 'recall', { query: 'anything' });
  assert.equal(recall.body.result?.isError, true, JSON.stringify(recall.body));
  assert.match(JSON.stringify(recall.body), /needs Pro/);
});

test('a free key never gets a server role and each free account keeps its own store', async () => {
  const a = (await post('/v1/keys/free', { installId: 'install-eeeeeeeeeeeeeeee' })).body.key;
  const b = (await post('/v1/keys/free', { installId: 'install-ffffffffffffffff' })).body.key;
  assert.ok((await call(a, 'approve_protected_action', {})).body.error, 'admin tools stay closed');
  await call(a, 'capture_feedback', { signal: 'up', context: 'synthetic only-A thumb', whatWorked: 'Synthetic.' });
  await waitForBackgroundSideEffects();
  assert.doesNotMatch(JSON.stringify((await call(b, 'feedback_summary')).body), /only-A thumb/);
});

test('thumbgate connect saves the key to an owner-only file and tells the user where to paste it', async () => {
  const home = fs.mkdtempSync(path.join(fixture, 'home-'));
  const lines = [];
  const code = await freeKey.connectCommand({
    baseUrl: base, installId: 'install-gggggggggggggggg', home, log: (l) => lines.push(l),
    fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '10.9.9.1' } }),
  });
  assert.equal(code, 0, lines.join('\n'));
  const file = path.join(home, '.thumbgate', 'hosted-key');
  const saved = fs.readFileSync(file, 'utf8').trim();
  assert.equal(billing.validateApiKey(saved).metadata.plan, 'free');
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'key file is owner-only');
  assert.match(lines.join('\n'), /paste this key/);
  const bad = await freeKey.connectCommand({
    baseUrl: base, installId: 'x', home: fs.mkdtempSync(path.join(fixture, 'home-')), log: () => {},
    fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '10.9.9.2' } }),
  });
  assert.equal(bad, 1);
});
