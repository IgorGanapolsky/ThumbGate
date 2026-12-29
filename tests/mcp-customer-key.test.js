'use strict';
// Hosted /mcp connector: a paying customer signs in with the key from `npx thumbgate init`.
// The key must open the connector, keep that customer's lessons apart from every other
// customer's, and never grant an admin, operator or reviewer role. Keys here are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-customer-key-')));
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

const ACCOUNT_TOOLS = [
  'capture_feedback', 'feedback_stats', 'feedback_summary',
  'search_lessons', 'retrieve_lessons', 'recall', 'prevention_rules',
];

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

async function rpc(token, name, args = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return { status: res.status, body: await res.json() };
}
const textOf = (r) => JSON.stringify(r.body);

async function oauthToken(apiKey) {
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'Claude' }),
  })).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const resource = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()).resource;
  const url = new URL(`${base}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: challenge,
    code_challenge_method: 'S256', scope: 'mcp:read mcp:write', state: 's1', resource,
  })) url.searchParams.set(k, v);
  const html = await (await fetch(url)).text();
  const requestToken = html.match(/name="auth_request_token" value="([^"]+)"/)[1];
  const authRes = await fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ auth_request_token: requestToken, api_key: apiKey, approve: 'yes' }).toString(),
  });
  if (authRes.status !== 302) return { status: authRes.status };
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(`${base}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier,
      client_id: reg.client_id, redirect_uri: redirectUri, resource,
    }).toString(),
  })).json();
  assert.ok(tok.access_token, JSON.stringify(tok));
  return { status: 302, accessToken: tok.access_token };
}

// A tool-level failure comes back as HTTP 200 with result.isError, so check both.
function assertToolOk(r, label) {
  assert.equal(r.status, 200, `${label}: ${textOf(r)}`);
  assert.ok(!r.body.error && !r.body.result?.isError, `${label}: ${textOf(r)}`);
}

test('sign-in accepts a customer key and rejects an unknown one', async () => {
  const good = await oauthToken(keyA);
  assert.equal(good.status, 302, 'customer key must be accepted at the consent screen');
  assert.ok(good.accessToken, 'customer key yields an access token');
  const bad = await oauthToken('tg_not_a_real_customer_key');
  assert.equal(bad.status, 400);
});

test('customer key saves a thumbs up into that customer only', async () => {
  const before = readRows(legacy).length;
  const saved = await rpc(keyA, 'capture_feedback', {
    signal: 'up', context: 'synthetic customer A', whatWorked: 'Synthetic result for customer A only.',
  });
  assert.equal(saved.status, 200, textOf(saved));
  assert.ok(!saved.body.error && !saved.body.result?.isError, textOf(saved));
  await waitForBackgroundSideEffects();
  assert.equal(readRows(tenantDir(keyA)).length, 1, 'customer A store holds the thumb');
  assert.equal(readRows(tenantDir(keyB)).length, 0, 'customer B store is untouched');
  assert.equal(readRows(legacy).length, before, 'server-wide store is untouched');
  const statsB = await rpc(keyB, 'feedback_stats');
  assertToolOk(statsB, 'feedback_stats for B');
  assert.doesNotMatch(textOf(statsB), /synthetic customer A/);
});

test('customer key works through OAuth and stays in its own store', async () => {
  const { accessToken } = await oauthToken(keyB);
  const saved = await rpc(accessToken, 'capture_feedback', {
    signal: 'down', context: 'synthetic customer B', whatWentWrong: 'Synthetic failure for B.', whatToChange: 'Synthetic fix for B.',
  });
  assert.equal(saved.status, 200, textOf(saved));
  await waitForBackgroundSideEffects();
  assert.equal(readRows(tenantDir(keyB)).length, 1);
  assert.equal(readRows(tenantDir(keyA)).length, 1, 'customer A still has only its own thumb');
});

test('customer key never gets an admin, operator or reviewer role', async () => {
  for (const name of ['set_branch_governance', 'approve_protected_action', 'satisfy_gate', 'generate_operator_artifact']) {
    const r = await rpc(keyA, name, {});
    assert.equal(r.status, 200);
    assert.ok(r.body.error && /not available to account keys/i.test(r.body.error.message), `${name}: ${textOf(r)}`);
  }
});

test('missing or unknown bearer still gets 401', async () => {
  assert.equal((await rpc(null, 'feedback_stats')).status, 401);
  assert.equal((await rpc('tg_not_a_real_customer_key', 'feedback_stats')).status, 401);
});

test('the server admin key keeps working and is not tenant scoped', async () => {
  const r = await rpc(admin, 'feedback_stats');
  assert.equal(r.status, 200, textOf(r));
  assert.ok(!r.body.error);
});

test('an account key is offered only the tools it can call', async () => {
  const list = async (token) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    return (await res.json()).result.tools.map((tool) => tool.name);
  };
  const accountTools = await list(keyA);
  assert.deepEqual(accountTools.filter((name) => !ACCOUNT_TOOLS.includes(name)), [], 'no tool outside the account list');
  assert.ok(accountTools.includes('capture_feedback'));
  const { accessToken } = await oauthToken(keyA);
  // The token was registered by Claude, which alone is also offered the note tool.
  assert.deepEqual(await list(accessToken), ['add_thumbs_down_note', ...accountTools]);
  assert.ok((await list(null)).length > accountTools.length, 'anonymous discovery is unchanged');
});

test('feedback_summary shows the account its own saved thumbs', async () => {
  // Hosted MCP calls count as the person's thumbs even without a local prompt hook, alongside hooked calls.
  const saved = await rpc(keyA, 'capture_feedback', {
    signal: 'up', context: 'synthetic person thumb A', whatWorked: 'Synthetic person thumb for A.',
    tags: ['user-prompt-thumbs'], reviewOrigin: 'human',
  });
  assert.equal(saved.status, 200, textOf(saved));
  await waitForBackgroundSideEffects();
  const summary = await rpc(keyA, 'feedback_summary');
  assert.equal(summary.status, 200, textOf(summary));
  assert.match(textOf(summary), /Positive: 2/, 'both hosted thumbs saved for A are counted');
  assert.doesNotMatch(textOf(summary), /No feedback recorded yet/);
  const other = await rpc(keyB, 'feedback_summary');
  assert.doesNotMatch(textOf(other), /Positive: [12]/, 'another account does not see A positive thumbs');
  assert.match(textOf(other), /Negative: 1/, 'customer B sees its own earlier hosted thumbs-down');
});

test('an account key cannot choose an output path or folder', async () => {
  const target = path.join(fixture, 'escaped.md');
  for (const [tool, args] of [
    ['prevention_rules', { outputPath: target }],
    ['feedback_summary', { cwd: fixture }],
    ['search_lessons', { filePath: target }],
    ['recall', { query: 'x', repoPath: fixture }],
  ]) {
    const r = await rpc(keyA, tool, args);
    assert.equal(r.status, 200);
    assert.ok(r.body.error && /not available to account keys/.test(r.body.error.message), `${tool}: ${textOf(r)}`);
  }
  assert.equal(fs.existsSync(target), false, 'nothing was written outside the account store');
});

test('account calls spend credits like the REST routes do', async () => {
  const key = billing.provisionApiKey('synthetic-mcp-credits', { credits: 3 }).key;
  const before = billing.validateApiKey(key);
  assert.equal(before.valid, true);
  const used = before.usageCount;
  const left = before.metadata.remainingCredits;
  assertToolOk(await rpc(key, 'feedback_stats'), 'metered call');
  const after = billing.validateApiKey(key);
  assert.equal(after.usageCount, used + 1);
  assert.equal(left, 3);
  assert.equal(after.metadata.remainingCredits, left - 1);
  // A key sent with stray spaces is the same key: it is metered, not a free pass.
  assertToolOk(await rpc(` ${key} `, 'feedback_stats'), 'padded key call');
  assert.equal(billing.validateApiKey(key).metadata.remainingCredits, left - 2);
});

test('a rotated key stops working even with a live OAuth token', async () => {
  const oldKey = billing.provisionApiKey('synthetic-mcp-rotate').key;
  const { accessToken } = await oauthToken(oldKey);
  assertToolOk(await rpc(accessToken, 'feedback_stats'), 'oauth call');
  assert.equal(billing.rotateApiKey(oldKey).rotated, true);
  assert.equal((await rpc(accessToken, 'feedback_stats')).status, 401);
  assert.equal((await rpc(oldKey, 'feedback_stats')).status, 401);
});

test('an account-key OAuth session survives a restart, and a revoked key does not', () => {
  const oauth = require('../scripts/mcp-oauth');
  const key = billing.provisionApiKey('synthetic-mcp-restart').key;
  assert.ok(__test__.listActiveStoreKeys().includes(key), 'active account keys are offered to the store');
  const persistPath = path.join(fixture, 'oauth-restart', 'store.json');
  const store = oauth.createStore({ persistPath });
  const client = oauth.registerClient(store, { redirect_uris: ['http://127.0.0.1/cb'] });
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code = oauth.createAuthorizationCode(store, {
    clientId: client.client_id, redirectUri: 'http://127.0.0.1/cb',
    codeChallenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    codeChallengeMethod: 'S256', scope: 'mcp:read mcp:write', boundKey: key,
    resource: 'http://127.0.0.1/mcp',
  }).code;
  const tok = oauth.exchangeCode(store, {
    code, codeVerifier: verifier, clientId: client.client_id, redirectUri: 'http://127.0.0.1/cb',
  });
  const restarted = oauth.createStore({ persistPath, knownKeys: __test__.listActiveStoreKeys() });
  assert.equal(oauth.resolveAccessToken(restarted, tok.access_token)?.boundKey, key);
  assert.equal(billing.rotateApiKey(key).rotated, true);
  const afterRotation = oauth.createStore({ persistPath, knownKeys: __test__.listActiveStoreKeys() });
  assert.equal(oauth.resolveAccessToken(afterRotation, tok.access_token), null);
});

test('hosted account tools/list hides blocked filesystem arguments and prevention_rules omits internal server paths', async () => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyA}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const tools = (await res.json()).result.tools;
  const blocked = new Set(['cwd', 'outputPath', 'output_path', 'repoPath', 'repo_path', 'filePath', 'file_path', 'path', 'projectDir', 'feedbackDir', 'rootDir', 'dir', 'directory']);
  for (const tool of tools) {
    const props = Object.keys(tool.inputSchema?.properties || {});
    const leaked = props.filter((k) => blocked.has(k));
    assert.deepEqual(leaked, [], `account tool "${tool.name}" must not advertise blocked args: ${leaked.join(', ')}`);
  }
  const rules = await rpc(keyA, 'prevention_rules', { minOccurrences: 2 });
  assertToolOk(rules, 'prevention_rules for account key');
  const parsed = JSON.parse(rules.body.result.content[0].text);
  assert.equal(parsed.path, undefined, 'hosted prevention_rules must not expose internal server folder path');
  assert.equal(typeof parsed.markdown, 'string');
});
