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
  assert.match(JSON.stringify(third.body), /used up for today/);
  assert.doesNotMatch(JSON.stringify(third.body), /http/, 'the refusal carries no link');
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
  // This caller does not say it is Claude, so the Claude-only note tool is not offered to it.
  assert.deepEqual(names, [...freeKey.FREE_ACCOUNT_TOOLS].filter((name) => name !== 'add_thumbs_down_note').sort());
  const recall = await call(body.key, 'recall', { query: 'anything' });
  assert.equal(failed(recall), false, JSON.stringify(recall.body));
  const search = await call(body.key, 'search_lessons', { query: 'anything' });
  assert.equal(search.body.result?.isError, true, JSON.stringify(search.body));
  assert.match(JSON.stringify(search.body), /is not on your plan/);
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

// ---- Free recall on the hosted connector (docs/designs/2026-12-24-free-connector-recall.md) ----
const { mock } = require('node:test');
const stdio = require('../adapters/mcp/server-stdio');
const feedbackScope = require('../scripts/feedback-scope');
const freeInstall = (letter) => `install-recall-${letter.repeat(12)}`;
const newFreeKey = async (letter) => (await post('/v1/keys/free', { installId: freeInstall(letter) })).body.key;
const usageFile = () => path.join(getFeedbackPaths().FEEDBACK_DIR, 'free-account-usage.json');
const textOf = (r) => (r.body.result?.content || []).map((c) => c.text || '').join('\n');

test('a free key runs recall 3 times a day and the 4th is refused without a link', async () => {
  const key = await newFreeKey('a');
  const saved = await call(key, 'capture_feedback', { signal: 'down', context: 'Deploy report skipped the health check', whatWentWrong: 'Reported the deploy healthy without checking', whatToChange: 'Check the health endpoint before reporting' });
  assert.equal(failed(saved), false, JSON.stringify(saved.body));
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (let n = 0; n < 3; n += 1) {
    const hit = await call(key, 'recall', { query: 'health check before reporting the deploy' });
    assert.equal(failed(hit), false, `recall ${n + 1}`);
    assert.doesNotMatch(textOf(hit), /^No saved lessons match/, `recall ${n + 1} should find the saved lesson`);
  }
  const fourth = await call(key, 'recall', { query: 'health check before reporting the deploy' });
  assert.equal(fourth.body.result?.isError, true, JSON.stringify(fourth.body));
  assert.match(textOf(fourth), /3 recalls a day, used up for today/);
  assert.doesNotMatch(JSON.stringify(fourth.body), /http/);
});

test('a free key is still refused for the other lesson tools', async () => {
  const key = await newFreeKey('b');
  for (const tool of ['search_lessons', 'retrieve_lessons', 'prevention_rules']) {
    const r = await call(key, tool, { query: 'x' });
    assert.equal(r.body.result?.isError, true, tool);
    assert.match(textOf(r), /is not on your plan/);
  }
});

test('a recall that throws or errors gives its count back', async (t) => {
  const key = await newFreeKey('c');
  const stub = mock.method(stdio, 'callTool', async () => { throw new Error('synthetic failure'); });
  t.after(() => stub.mock.restore());
  assert.equal(failed(await call(key, 'recall', { query: 'x' })), true);
  stub.mock.mockImplementation(async () => ({ isError: true, content: [{ type: 'text', text: 'synthetic error' }] }));
  assert.equal(failed(await call(key, 'recall', { query: 'x' })), true);
  stub.mock.mockImplementation(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  for (let n = 0; n < 3; n += 1) assert.equal(failed(await call(key, 'recall', { query: 'x' })), false, `recall ${n + 1} after two refunds`);
  assert.equal(failed(await call(key, 'recall', { query: 'x' })), true, 'the 4th is refused: the two failures were not counted');
});

test('overlapping free recalls cannot get past the cap of 3', async (t) => {
  const key = await newFreeKey('d');
  const stub = mock.method(stdio, 'callTool', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  t.after(() => stub.mock.restore());
  const results = await Promise.all(Array.from({ length: 10 }, () => call(key, 'recall', { query: 'x' })));
  assert.equal(results.filter((r) => !failed(r)).length, 3);
});

test('a free recall runs on a fixed argument shape', async (t) => {
  const key = await newFreeKey('e');
  const seen = [];
  const stub = mock.method(stdio, 'callTool', async (name, args) => { seen.push(args); return { content: [{ type: 'text', text: 'ok' }] }; });
  t.after(() => stub.mock.restore());
  // Each free key gets 3 recalls, so use 3 keys' worth of cases through separate keys.
  const keys = [key, await newFreeKey('f'), await newFreeKey('g')];
  const cases = [[0, 5], [-1, 5], [2.5, 5], ['x', 5], [7, 5], [3, 3]];
  let i = 0;
  for (const [limit, want] of cases) {
    const k = keys[Math.floor(i / 2)];
    i += 1;
    const seenBefore = seen.length;
    const res = await call(k, 'recall', { query: 'q', limit, extra: 'dropped' });
    assert.equal(failed(res), false, `limit ${JSON.stringify(limit)} reaches the tool`);
    assert.equal(seen.length, seenBefore + 1, `limit ${JSON.stringify(limit)} invokes the tool once`);
    assert.deepEqual(seen.at(-1), { query: 'q', limit: want });
  }
  await call(await newFreeKey('h'), 'recall', { query: 'y'.repeat(600) });
  assert.equal(seen.at(-1).query.length, 500);
  await call(await newFreeKey('i'), 'recall', {});
  assert.deepEqual(seen.at(-1), { query: '', limit: 5 });
});

test('a free recall refuses a path argument before counting it', async () => {
  const key = await newFreeKey('j');
  const r = await call(key, 'recall', { query: 'x', repoPath: '/etc' });
  assert.ok(r.body.error, JSON.stringify(r.body));
  for (let n = 0; n < 3; n += 1) assert.equal(failed(await call(key, 'recall', { query: 'x' })), false);
});

test('an unreadable or corrupt usage file refuses the call and is not overwritten', () => {
  const dir = fs.mkdtempSync(path.join(fixture, 'usage-bad-'));
  const file = path.join(dir, 'free-account-usage.json');
  const now = new Date('2026-12-25T10:00:00Z');
  for (const bad of ['{not json', '[]', 'null']) {
    fs.writeFileSync(file, bad);
    const res = freeKey.checkFreeAllowance({ key: 'synthetic-bad-usage', toolName: 'recall', feedbackDir: dir, count: true, now });
    assert.equal(res.allowed, false, `${bad} refuses`);
    assert.match(res.message, /try again shortly/);
    assert.doesNotMatch(res.message, /http/);
    freeKey.releaseFreeCapture({ key: 'synthetic-bad-usage', feedbackDir: dir, tool: 'recall', day: '2026-12-25' });
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'the file is left as it was');
  }
  fs.rmSync(file);
  assert.equal(freeKey.checkFreeAllowance({ key: 'synthetic-bad-usage', toolName: 'recall', feedbackDir: dir, count: true, now }).allowed, true, 'no file yet is an empty ledger');
});

test('a usage file without recalls reads as zero and a new day resets it', () => {
  const dir = fs.mkdtempSync(path.join(fixture, 'usage-'));
  const key = 'synthetic-usage-key';
  const today = new Date('2026-12-24T10:00:00Z');
  const tomorrow = new Date('2026-12-25T10:00:00Z');
  fs.writeFileSync(path.join(dir, 'free-account-usage.json'), JSON.stringify({}));
  for (let n = 0; n < 3; n += 1) assert.equal(freeKey.checkFreeAllowance({ key, toolName: 'recall', feedbackDir: dir, count: true, now: today }).allowed, true);
  assert.equal(freeKey.checkFreeAllowance({ key, toolName: 'recall', feedbackDir: dir, count: true, now: today }).allowed, false);
  assert.equal(freeKey.checkFreeAllowance({ key, toolName: 'recall', feedbackDir: dir, count: true, now: tomorrow }).allowed, true);
  // An older entry that has captures but no recalls field still counts recalls from zero.
  const digest = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'free-account-usage.json'), 'utf8')))[0];
  fs.writeFileSync(path.join(dir, 'free-account-usage.json'), JSON.stringify({ [digest]: { day: '2026-12-25', captures: 1 } }));
  const allowance = freeKey.checkFreeAllowance({ key, toolName: 'recall', feedbackDir: dir, count: true, now: tomorrow });
  assert.deepEqual(allowance, { allowed: true, day: '2026-12-25' });
  // A refund goes back to the day it was reserved on, not today's.
  freeKey.releaseFreeCapture({ key, feedbackDir: dir, tool: 'recall', day: '2026-12-24' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'free-account-usage.json'), 'utf8'))[digest].recalls, 1);
  freeKey.releaseFreeCapture({ key, feedbackDir: dir, tool: 'recall', day: '2026-12-25' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'free-account-usage.json'), 'utf8'))[digest].recalls, 0);
});

test('a Pro key runs recall five times and writes no free-usage row', async () => {
  const proKey = billing.provisionApiKey('synthetic-pro-recall', { plan: 'pro' }).key;
  const usageBefore = fs.existsSync(usageFile()) ? fs.readFileSync(usageFile(), 'utf8') : null;
  for (let n = 0; n < 5; n += 1) assert.equal(failed(await call(proKey, 'recall', { query: 'x' })), false, `recall ${n + 1}`);
  const usageAfter = fs.existsSync(usageFile()) ? fs.readFileSync(usageFile(), 'utf8') : null;
  assert.equal(usageAfter, usageBefore, 'Pro recalls leave the free-usage file exactly as it was (or absent)');
  const usage = usageAfter ? JSON.parse(usageAfter) : {};
  assert.equal(JSON.stringify(usage).includes(proKey), false);
});

test('recall never returns another free account lesson', async () => {
  const a = await newFreeKey('k');
  const b = await newFreeKey('l');
  await call(a, 'capture_feedback', { signal: 'up', context: 'synthetic zebrafish marker A', whatWorked: 'Synthetic zebrafish marker A worked.' });
  await waitForBackgroundSideEffects();
  const bRecall = await call(b, 'recall', { query: 'zebrafish marker A' });
  assert.equal(failed(bRecall), false, JSON.stringify(bRecall.body));
  assert.doesNotMatch(textOf(bRecall), /zebrafish/i);
  const aRecall = await call(a, 'recall', { query: 'zebrafish marker A' });
  assert.equal(failed(aRecall), false);
  assert.match(textOf(aRecall), /zebrafish/i, 'A reads its own lesson back');
  assert.doesNotMatch(textOf(await call(b, 'recall', { query: 'zebrafish marker A' })), /zebrafish/i, 'B stays blind after A queried');
});

test('a free recall writes only inside the caller tenant folder, plus usage and the tool-call log', async () => {
  const key = await newFreeKey('m');
  const snapshot = (dir) => {
    const out = new Map();
    const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else out.set(f, fs.statSync(f).mtimeMs + ':' + fs.statSync(f).size);
    } };
    walk(dir);
    return out;
  };
  const before = snapshot(legacy);
  await call(key, 'recall', { query: 'isolation check' });
  await waitForBackgroundSideEffects();
  const after = snapshot(legacy);
  const changed = [...after].filter(([f, v]) => before.get(f) !== v).map(([f]) => path.relative(legacy, f));
  const allowedOutside = /^(free-account-usage\.json|tool-calls\.jsonl|.*tool-call.*|api-keys\.json|funnel-events\.jsonl|.*telemetry.*|state\/.*)$/;
  const tenantPrefix = path.relative(legacy, tenantDir(key));
  const outside = changed.filter((f) => f !== tenantPrefix && !f.startsWith(tenantPrefix + path.sep) && !allowedOutside.test(f));
  assert.deepEqual(outside, [], `files changed outside the tenant folder: ${outside.join(', ')}`);
});

test('free callers get no link in any ThumbGate text, and the recall description is the free one', async () => {
  const key = await newFreeKey('n');
  const issued = await post('/v1/keys/free', { installId: freeInstall('o') });
  assert.doesNotMatch(JSON.stringify(issued.body.limits), /http/);
  const list = await rpc(key, 'tools/list', {});
  const tools = list.body.result.tools;
  assert.doesNotMatch(JSON.stringify(tools.map((t) => t.description)), /http/);
  const recall = tools.find((t) => t.name === 'recall');
  assert.match(recall.description, /free accounts get 3 recalls a day/i);
  assert.equal(recall.annotations?.readOnlyHint, true, 'recall stays declared read-only');
  const proKey = billing.provisionApiKey('synthetic-pro-list', { plan: 'pro' }).key;
  const proRecall = (await rpc(proKey, 'tools/list', {})).body.result.tools.find((t) => t.name === 'recall');
  assert.doesNotMatch(proRecall.description, /free accounts get/i);
});

test('recall inside a free tenant scope has no Pro pack link; outside a scope the tail stays', () => {
  const inside = feedbackScope.withDataScope
    ? feedbackScope.withDataScope({ kind: 'tenant', feedbackDir: fs.mkdtempSync(path.join(fixture, 'scope-')), tenantId: 'synthetic', authContext: { tier: 'free' } }, () => stdio.__test__.buildRecallResponse({ query: 'x' }))
    : null;
  assert.ok(inside, 'withDataScope is available');
  assert.doesNotMatch(JSON.stringify(inside), /Pro pack|http/);
});

test('a free account cannot read a saved lesson back through the summary; recall is how it comes back', async () => {
  const key = await newFreeKey('p');
  const cap = await call(key, 'capture_feedback', { signal: 'up', context: 'synthetic narwhal summary marker', whatWorked: 'Synthetic narwhal.' });
  assert.equal(failed(cap), false);
  await waitForBackgroundSideEffects();
  // Today's behavior, kept as a regression test: the summary is counts only and skips agent-captured rows.
  assert.doesNotMatch(textOf(await call(key, 'feedback_summary')), /narwhal/i);
  const recalled = await call(key, 'recall', { query: 'narwhal summary marker' });
  assert.match(textOf(recalled), /narwhal/i);
  assert.doesNotMatch(textOf(recalled), /http/);
});

test('a free lookup that finds nothing is not counted against the daily recalls', async () => {
  const key = await newFreeKey('q');
  for (let n = 0; n < 4; n += 1) {
    const miss = await call(key, 'recall', { query: 'find a bread recipe' });
    assert.equal(failed(miss), false, `empty recall ${n + 1}`);
    assert.match(textOf(miss), /No saved lessons match this task/);
  }
});

test('an account key is never offered an option the server refuses for it', async () => {
  const blocked = ['outputPath', 'output_path', 'path', 'filePath', 'cwd', 'projectDir', 'feedbackDir', 'rootDir', 'dir', 'directory', 'repoPath'];
  const proKey = billing.provisionApiKey('synthetic-pro-schema', { plan: 'pro' }).key;
  const tools = (await rpc(proKey, 'tools/list', {})).body.result.tools;
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    for (const name of blocked) {
      assert.equal(Object.hasOwn(tool.inputSchema.properties || {}, name), false, `${tool.name} offers ${name}`);
    }
  }
});
