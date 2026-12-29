'use strict';

// Connecting Claude to ThumbGate (/oauth/authorize) signs in with Google or Apple and asks for one Approve press.
// Nobody pastes a key, the pending request survives both sign-in round trips, and the token acts as that
// signed-in account only: never as admin or operator, even for the owner. Keys and people here are synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OWNER = 'owner.person@example.test';
const FREE = 'free.person@example.test';
const PAID = 'paid.person@example.test';
const ADMIN_KEY = 'tg_admin_connector_sso_test';
const OPERATOR_KEY = 'tg_op_connector_sso_test';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const ORIGIN = 'https://thumbgate.ai';

const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-connector-sso-')));
const storePath = path.join(tmpDir, 'oauth', 'store.json');
const appleClient = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
Object.assign(process.env, {
  NODE_ENV: 'test',
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_AGGREGATE_ROOTS: tmpDir,
  THUMBGATE_OAUTH_STORE_PATH: storePath,
  THUMBGATE_API_KEY: ADMIN_KEY,
  THUMBGATE_OPERATOR_KEY: OPERATOR_KEY,
  THUMBGATE_OWNER_EMAILS: OWNER,
  THUMBGATE_PUBLIC_APP_ORIGIN: ORIGIN,
  THUMBGATE_DISABLE_TELEMETRY: '1',
  RESEND_API_KEY: '',
  STRIPE_SECRET_KEY: '',
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpDir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpDir, 'revenue-events.jsonl'),
  GOOGLE_CLIENT_ID: 'connector-google.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'connector-google-secret',
  APPLE_CLIENT_ID: 'ai.thumbgate.web.connectortest',
  APPLE_TEAM_ID: 'TEAMCONN01',
  APPLE_KEY_ID: 'KEYCONN001',
  APPLE_PRIVATE_KEY: appleClient.privateKey.export({ type: 'pkcs8', format: 'pem' }).replaceAll('\n', '\\n'),
});
for (const name of ['THUMBGATE_ALLOW_INSECURE', 'THUMBGATE_REVIEWER_KEY', 'THUMBGATE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'INIT_CWD']) delete process.env[name];

const billing = require('../scripts/billing');
const oauth = require('../scripts/mcp-oauth');
const serverMod = require('../src/api/server');
const { waitForBackgroundSideEffects } = require('../scripts/feedback-loop');
const hooks = serverMod.__test__;

const googleIdp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleIdp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function idToken({ provider, email, nonce }) {
  const google = provider === 'google';
  const head = segment({ alg: google ? 'RS256' : 'ES256', typ: 'JWT', kid: `${provider}-kid` });
  const body = segment({
    iss: google ? 'https://accounts.google.com' : 'https://appleid.apple.com',
    aud: google ? process.env.GOOGLE_CLIENT_ID : process.env.APPLE_CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 600, email, email_verified: true, sub: `${provider}_${email}`, nonce,
  });
  const input = Buffer.from(`${head}.${body}`);
  const signature = google
    ? crypto.sign('RSA-SHA256', input, googleIdp.privateKey)
    : crypto.sign('sha256', input, { key: appleIdp.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${signature.toString('base64url')}`;
}

let base;
let handle;
let nextToken = '';
test.before(async () => {
  const idp = (tokenUrl, jwk) => async (url) => ({
    ok: true, status: 200,
    json: async () => (String(url) === tokenUrl ? { access_token: 'at', id_token: nextToken } : { keys: [jwk] }),
  });
  hooks.setGoogleOAuthFetchForTests(idp('https://oauth2.googleapis.com/token',
    { ...googleIdp.publicKey.export({ format: 'jwk' }), kid: 'google-kid', alg: 'RS256', use: 'sig' }));
  hooks.setAppleOAuthFetchForTests(idp('https://appleid.apple.com/auth/token',
    { ...appleIdp.publicKey.export({ format: 'jwk' }), kid: 'apple-kid', alg: 'ES256', use: 'sig' }));
  handle = await serverMod.startServer({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  hooks.setGoogleOAuthFetchForTests(null);
  hooks.setAppleOAuthFetchForTests(null);
  await waitForBackgroundSideEffects();
  handle.server.closeAllConnections();
  await new Promise((resolve) => handle.server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const cookieOf = (res, name) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`)) || '';
const get = (target, cookie = '') => fetch(new URL(target, base), { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
const decode = (html) => html.replaceAll('&amp;', '&');

/** A connector starts here: it registers itself, then opens the authorize page with PKCE and a state value. */
async function startConnect({ name = 'Claude', redirectUri = CALLBACK, scope = 'mcp:read mcp:write', overrides = {} } = {}) {
  const client = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: name }),
  })).json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const state = `st-${crypto.randomBytes(6).toString('hex')}`;
  const url = new URL('/oauth/authorize', base);
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state, scope,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`, ...overrides,
  })) url.searchParams.set(key, value);
  return { client, verifier, state, redirectUri, url: url.pathname + url.search };
}

/** Follow one provider's button on the sign-in page and come back. Returns where the browser lands and the session. */
async function signIn(provider, email, signinPath) {
  const page = decode(await (await get(signinPath)).text());
  const button = page.match(new RegExp(`href="(/v1/cloud/sso/authorize\\?provider=${provider}[^"]*)"`));
  assert.ok(button, `the sign-in page offers ${provider}`);
  const start = await get(button[1]);
  assert.equal(start.status, 302);
  const idpUrl = new URL(start.headers.get('location'));
  const state = idpUrl.searchParams.get('state');
  nextToken = idToken({ provider, email, nonce: idpUrl.searchParams.get('nonce') || undefined });
  assert.equal(idpUrl.searchParams.get('response_mode'), 'form_post');
  const back = provider === 'google'
    ? await postForm('/v1/cloud/sso/callback?provider=google', { state, id_token: nextToken }, { Cookie: cookieOf(start, 'thumbgate_sso_state') })
    // Apple returns with a cross-site POST, which carries none of our cookies.
    : await postForm('/v1/cloud/sso/apple/callback', { code: 'c', state }, { Origin: 'https://appleid.apple.com', 'sec-fetch-site': 'cross-site' });
  return { landed: back.headers.get('location'), cookie: cookieOf(back, 'thumbgate_auth_session'), idpUrl };
}

async function openConsent(email, options = {}) {
  const started = await startConnect(options);
  const toSignin = await get(started.url);
  assert.equal(toSignin.status, 302);
  const { landed, cookie } = await signIn(options.provider || 'google', email, toSignin.headers.get('location'));
  const res = await get(landed, cookie);
  const html = await res.text();
  assert.equal(res.status, 200, html.slice(0, 300));
  const field = (name) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  return { ...started, landed, cookie, res, html, form: { auth_request_token: field('auth_request_token'), csrf_token: field('csrf_token') } };
}

const postForm = (target, fields, headers = {}) => fetch(new URL(target, base), {
  method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString(),
});
const decide = (page, fields = {}, headers = {}) => postForm('/oauth/authorize', { ...page.form, decision: 'approve', ...fields }, { Origin: ORIGIN, Cookie: page.cookie, ...headers });

async function exchange(page, res) {
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get('location'));
  assert.equal(back.origin + back.pathname, page.redirectUri);
  assert.equal(back.searchParams.get('state'), page.state);
  return (await postForm('/oauth/token', {
    grant_type: 'authorization_code', code: back.searchParams.get('code') || '', code_verifier: page.verifier,
    client_id: page.client.client_id, redirect_uri: page.redirectUri, resource: `${ORIGIN}/mcp`,
  })).json();
}

async function connect(email, options) {
  const page = await openConsent(email, options);
  const tokens = await exchange(page, await decide(page));
  assert.ok(tokens.access_token, JSON.stringify(tokens));
  return tokens;
}

async function rpc(token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}
const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });
const toolNames = async (token) => (await rpc(token, 'tools/list')).body.result.tools.map((tool) => tool.name).sort();
const accountLog = (email) => fs.readFileSync(path.join(tmpDir, 'tenants', hooks.hashDataIdentity('sso_free', email), 'feedback-log.jsonl'), 'utf8');
const FREE_TOOLS = ['add_thumbs_down_note', 'capture_feedback', 'feedback_stats', 'feedback_summary', 'recall'];

test('signed out: the connect page goes to sign-in, with no key box', async () => {
  const res = await get((await startConnect()).url);
  assert.equal(res.status, 302);
  const target = res.headers.get('location');
  assert.match(target, /^\/signin\?next=%2Foauth%2Fauthorize%3Fauth_request%3D[\w-]+$/);
  const page = await (await get(target)).text();
  // The only password field is the account password of the email form; there is no box that takes a ThumbGate key.
  assert.deepEqual([...page.matchAll(/<input[^>]*type="password"[^>]*name="(\w+)"|<input[^>]*name="(\w+)"[^>]*type="password"/g)].map((m) => m[1] || m[2]), ['password']);
  assert.doesNotMatch(page, /name="(?:key|api_?key|token)"/i);
  assert.match(page, /Continue with Google/);
  assert.match(page, /Continue with Apple/);
});

for (const provider of ['google', 'apple']) {
  test(`${provider}: the pending request survives the round trip and Approve finishes it`, async () => {
    const wrong = await openConsent(FREE, { provider });
    assert.equal((await exchange({ ...wrong, verifier: 'x'.repeat(50) }, await decide(wrong))).error, 'invalid_grant', 'PKCE still decides');
    const page = await openConsent(FREE, { provider });
    assert.match(page.landed, /^\/oauth\/authorize\?auth_request=[\w-]+$/);
    assert.ok(page.cookie, 'a session cookie was set');
    const tokens = await exchange(page, await decide(page));
    assert.match(tokens.access_token, /^tgat_/);
    const stats = await call(tokens.access_token, 'feedback_stats');
    assert.equal(stats.status, 200);
    assert.ok(stats.body.result && !stats.body.result.isError, JSON.stringify(stats.body).slice(0, 300));
  });
}

test('the page says which account, which app, where it returns and what it may do', async () => {
  const { html } = await openConsent(FREE, { name: 'Claude <b>x</b>' });
  assert.match(html, /free\.person@example\.test/);
  assert.match(html, /Claude &lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
  assert.match(html, /claude\.ai/);
  assert.match(html, /Save your thumbs up and thumbs down/);
  assert.match(html, />Approve</);
  assert.match(html, />Cancel</);
  assert.match(html, /Use a different account/);
  assert.match(html, /<meta name="viewport"/);
  assert.doesNotMatch(html, /type="password"/);
  const readOnly = (await openConsent(FREE, { scope: 'mcp:read' })).html;
  assert.match(readOnly, /Read your feedback/);
  assert.doesNotMatch(readOnly, /Save your thumbs up/);
});

test('a signed-in visit never approves by itself; Cancel returns to the app with access_denied and its own state', async () => {
  const page = await openConsent(FREE);
  const again = await get((await startConnect()).url, page.cookie);
  assert.equal(again.headers.get('location'), null);
  assert.match(await again.text(), />Approve</);
  const res = await decide(page, { decision: 'cancel' });
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get('location'));
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), page.state);
  assert.equal(back.searchParams.get('code'), null);
  assert.equal((await decide(page)).status, 400, 'a cancelled request cannot be approved afterwards');
});

test('a different account: the link asks Google to show the account picker and keeps the request', async () => {
  const page = await openConsent(FREE);
  const link = decode(page.html).match(/href="(\/signin\?[^"]+)"[^>]*>Use a different account/)[1];
  const second = await signIn('google', PAID, link);
  assert.equal(second.idpUrl.searchParams.get('prompt'), 'select_account');
  assert.equal(second.landed, page.landed);
  assert.match(await (await get(second.landed, second.cookie)).text(), /paid\.person@example\.test/);
  // The page the first account left open cannot approve for the second one.
  const stale = await decide({ ...page, cookie: second.cookie });
  assert.equal(stale.status, 302);
  assert.equal(stale.headers.get('location'), page.landed);
});

test('a refused or broken Google or Apple sign-in goes back to sign-in with the request kept', async () => {
  const codeFlow = [['oauth_denied', { error: 'access_denied' }], ['missing_code', {}], ['missing_id_token', { code: 'c' }, ''], ['invalid_id_token', { code: 'c' }, 'x.y.z']];
  const tokenFlow = [['oauth_denied', { error: 'access_denied' }], ['missing_id_token', {}], ['invalid_id_token', { id_token: 'x.y.z' }]];
  for (const [flow, reason, fields, token] of [...tokenFlow.map((c) => ['google', ...c]), ...codeFlow.map((c) => ['google-code', ...c]), ...codeFlow.map((c) => ['apple', ...c])]) {
    if (flow === 'google-code') process.env.GOOGLE_SIGNIN_FLOW = 'code'; else delete process.env.GOOGLE_SIGNIN_FLOW;
    const provider = flow.split('-')[0];
    const signin = (await get((await startConnect()).url)).headers.get('location');
    const next = new URL(signin, ORIGIN).searchParams.get('next');
    const start = await get(`/v1/cloud/sso/authorize?provider=${provider}&next=${encodeURIComponent(next)}`);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const Cookie = cookieOf(start, 'thumbgate_sso_state');
    nextToken = token;
    const back = await {
      google: () => postForm('/v1/cloud/sso/callback?provider=google', { state, ...fields }, { Cookie }),
      'google-code': () => get(`/v1/cloud/sso/callback?${new URLSearchParams({ provider, state, ...fields })}`, Cookie),
      apple: () => postForm('/v1/cloud/sso/apple/callback', { state, ...fields }, { Origin: 'https://appleid.apple.com' }),
    }[flow]();
    const target = new URL(back.headers.get('location'), ORIGIN);
    assert.equal(target.pathname, '/signin', `${flow} ${reason}`);
    assert.equal(target.searchParams.get('next'), next);
    assert.equal(target.searchParams.get('sso_error'), reason);
  }
});

test('sign-in offers only the providers this server has', async () => {
  const { GOOGLE_CLIENT_ID, APPLE_CLIENT_ID } = process.env;
  const page = async () => (await get('/signin?next=%2Fteam')).text();
  assert.doesNotMatch(await page(), /use=key|connect/i, 'an ordinary sign-in has no connector wording');
  const buttons = async () => [...(await page()).matchAll(/id="signin(Google|Apple)"/g)].map((m) => m[1]);
  try {
    assert.deepEqual(await buttons(), ['Google', 'Apple']);
    delete process.env.APPLE_CLIENT_ID;
    assert.deepEqual(await buttons(), ['Google']);
    Object.assign(process.env, { APPLE_CLIENT_ID });
    delete process.env.GOOGLE_CLIENT_ID;
    assert.deepEqual(await buttons(), ['Apple']);
  } finally {
    Object.assign(process.env, { GOOGLE_CLIENT_ID, APPLE_CLIENT_ID });
  }
});

test('with the waiting list full, the oldest request can still be approved', async () => {
  const pending = hooks.pendingOauthAuthorizeRequests;
  pending.clear();
  const page = await openConsent(FREE);
  for (let i = pending.size; i < 4096; i += 1) pending.set(`filler${i}`, { params: {}, expiresAt: Date.now() + 60000 });
  assert.ok((await exchange(page, await decide(page))).access_token);
  pending.clear();
});

test('Connected apps: Disconnect ends this account\'s connections only, for good', async () => {
  const mine = await connect(FREE, { name: 'Claude <b>' });
  const other = await connect(PAID);
  const waiting = await openConsent(FREE);
  assert.match(waiting.html, /href="\/oauth\/connections"/, 'the Approve page says where to undo it');
  const unusedCode = new URL((await decide(waiting)).headers.get('location')).searchParams.get('code');
  const signedOut = await get('/oauth/connections');
  assert.equal(signedOut.headers.get('location'), '/signin?next=%2Foauth%2Fconnections');
  const shown = await get('/oauth/connections', waiting.cookie);
  assert.equal(shown.headers.get('x-frame-options'), 'DENY');
  const html = await shown.text();
  assert.match(html, /<li>Claude &lt;b&gt;<\/li>/);
  const csrf = html.match(/name="csrf_token" value="([^"]+)"/)[1];
  const press = (token, headers = {}) => postForm('/oauth/connections', { csrf_token: token }, { Origin: ORIGIN, Cookie: waiting.cookie, ...headers });
  assert.equal((await press(csrf, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await press(csrf, { Cookie: '' })).status, 302);
  assert.equal((await press('x'.repeat(20000))).status, 413);
  assert.match(await (await press('wrong')).text(), /Claude &lt;b&gt;/);
  assert.equal((await call(mine.access_token, 'feedback_stats')).status, 200, 'none of those presses disconnected anything');

  hooks.oauthStore.persistPath = path.join(storePath, 'not-a-folder.json');
  assert.match(await (await press(csrf)).text(), /role="alert"[^]*No app is connected/, 'a failed save is not called done');
  assert.match(await (await get('/oauth/connections', waiting.cookie)).text(), /role="alert"/);
  hooks.oauthStore.persistPath = storePath;
  assert.doesNotMatch(await (await get('/oauth/connections', waiting.cookie)).text(), /role="alert"/, 'the next visit saves it');
  assert.equal((await call(mine.access_token, 'feedback_stats')).status, 401);
  assert.equal((await call(other.access_token, 'feedback_stats')).status, 200);
  const restarted = oauth.createStore({ persistPath: storePath, knownKeys: [] });
  assert.equal(restarted.restored.tokens, restarted.tokens.size, 'the boot log reports how many sessions came back');
  assert.ok(restarted.restored.clients >= 1);
  assert.equal(oauth.createStore({}).restored.tokens, 0, 'an in-memory store restores nothing');
  for (const store of [hooks.oauthStore, restarted]) {
    assert.equal(oauth.resolveAccessToken(store, mine.access_token), null);
    assert.ok(oauth.resolveAccessToken(store, other.access_token));
    assert.ok(![...store.refreshTokens.values()].some((row) => row.accountEmail === FREE));
  }
  assert.ok(!hooks.oauthStore.codes.has(unusedCode), 'an approval not yet used ends too');
});

test('Approve is refused without this session\'s CSRF token, from another site, or signed out', async () => {
  const page = await openConsent(FREE);
  const noCode = (res) => assert.doesNotMatch(res.headers.get('location') || '', /code=|claude\.ai/);
  for (const [label, fields, headers, status] of [
    ['missing CSRF token', { csrf_token: '' }, {}, 302],
    ['wrong CSRF token', { csrf_token: 'x'.repeat(43) }, {}, 302],
    ['another site', {}, { Origin: 'https://evil.example' }, 403],
    ['opaque origin', {}, { Origin: 'null' }, 403],
    ['no session cookie', {}, { Cookie: '' }, 302],
  ]) {
    const res = await decide(page, fields, headers);
    assert.equal(res.status, status, label);
    noCode(res);
  }
  // A CSRF token belongs to the session it was shown to.
  const other = await openConsent(PAID);
  noCode(await decide({ ...page, cookie: other.cookie }));
  // None of those used the request up: the real press still works, once.
  assert.ok((await exchange(page, await decide(page))).access_token);
  const second = await decide(page);
  assert.equal(second.status, 400);
  noCode(second);
});

test('no other site can frame the connect page, the key form or the error page', async () => {
  const page = await openConsent(FREE);
  assert.equal((await get('/signin')).headers.get('x-frame-options'), 'DENY');
  for (const res of [page.res, await get(`${page.landed}&use=key`), await get('/oauth/authorize?auth_request=gone')]) {
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('redirect address, PKCE and client checks: a bad request gets an error page, never a redirect or a sign-in', async () => {
  const { cookie } = await openConsent(FREE);
  const evil = 'https://evil.example/cb';
  for (const overrides of [
    { redirect_uri: evil }, { client_id: 'tg_unknown' }, { code_challenge_method: 'plain' }, { code_challenge: '' }, { scope: 'mcp:admin' },
  ]) {
    const { url } = await startConnect({ overrides });
    for (const session of ['', cookie]) {
      const res = await get(url, session);
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.headers.get('location'), null);
      assert.doesNotMatch(await res.text(), />Approve</);
      const unknown = await get('/oauth/authorize?auth_request=not-a-real-request', session);
      assert.equal(unknown.status, 400);
      assert.match(await unknown.text(), /expired/i);
    }
  }
});

test('the address after sign-in cannot leave this site', async () => {
  for (const bad of ['//evil.example/oauth/authorize', 'https://evil.example/oauth/authorize', '/\\evil.example/oauth/authorize', '/.//evil.example/oauth/authorize']) {
    const { landed } = await signIn('google', FREE, `/signin?next=${encodeURIComponent(bad)}`);
    assert.equal(landed, '/dashboard');
  }
});

test('the owner\'s token is the owner\'s own account on Pro: unlimited thumbs, no admin or operator tool, key or data', async () => {
  const { access_token: token } = await connect(OWNER);
  assert.deepEqual(await toolNames(token), [...FREE_TOOLS, 'prevention_rules', 'retrieve_lessons', 'search_lessons'].sort());
  for (const name of ['set_branch_governance', 'approve_protected_action', 'session_report']) {
    const res = await call(token, name);
    assert.ok(res.body.error || res.body.result?.isError, `${name} was allowed`);
  }
  const session = oauth.resolveAccessToken(hooks.oauthStore, token);
  assert.deepEqual([session.boundKey, session.accountEmail], ['', OWNER]);
  // Past the 2 a day Free limit, on the same connection that was open before any grant.
  for (const n of [1, 2, 3, 4]) {
    const saved = await call(token, 'capture_feedback', { signal: 'down', context: `Owner connector thumb number ${n} kept in the owner account store only`, whatWentWrong: 'x', whatToChange: 'y' });
    assert.ok(saved.body.result && !saved.body.result.isError, JSON.stringify(saved.body).slice(0, 300));
  }
  await waitForBackgroundSideEffects();
  assert.equal(fs.existsSync(path.join(tmpDir, 'feedback-log.jsonl')), false, 'nothing lands in the server\'s own store');
  assert.match(accountLog(OWNER), /thumb number 4/);
  const grants = Object.values(billing.loadKeyStore().keys).filter((meta) => meta.customerEmail === OWNER);
  assert.deepEqual(grants.map((meta) => [meta.plan, meta.entitlementKind, meta.source]), [['pro', 'complimentary', 'complimentary_grant']]);
});

test('an address a sign-in method has not confirmed gets no connector plan and no owner or complimentary grant', async () => {
  const before = Object.keys(billing.loadKeyStore().keys).length;
  // A session as a password sign-up would leave it before the email is confirmed: it names the owner's address.
  const token = crypto.randomBytes(32).toString('hex');
  const file = path.join(tmpDir, 'auth-sessions.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const { hashSessionToken } = require('../src/api/server').__test__;
  saved[hashSessionToken(token)] = {
    subjectType: 'sso_free', ssoProvider: 'password', ssoEmail: OWNER, createdAt: Date.now(), expiresAt: Date.now() + 3600_000,
  };
  fs.writeFileSync(file, JSON.stringify(saved));
  const res = await get((await startConnect()).url, `thumbgate_auth_session=${token}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/signin\?next=/, 'not treated as signed in');
  assert.equal(Object.keys(billing.loadKeyStore().keys).length, before, 'no key was made');
});

test('a browser signed in with a pasted key alone cannot approve; it is asked to sign in', async () => {
  const { key } = billing.provisionApiKey('cus_pasted_key', { plan: 'pro', tier: 'Pro' });
  for (const apiKey of [ADMIN_KEY, OPERATOR_KEY, key]) {
    const signed = await fetch(`${base}/v1/auth/session`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } });
    const res = await get((await startConnect()).url, cookieOf(signed, 'thumbgate_auth_session'));
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/signin\?next=/);
  }
});

test('two free accounts keep separate stores, and the free limits apply', async () => {
  const a = (await connect('first.free@example.test')).access_token;
  const b = (await connect('second.free@example.test')).access_token;
  const thumb = (n) => ({ signal: 'up', context: `Separate store check number ${n} for the first account`, whatWorked: `Kept result ${n}` });
  for (const n of [1, 2]) assert.ok(!(await call(a, 'capture_feedback', thumb(n))).body.result.isError);
  const third = await call(a, 'capture_feedback', thumb(3));
  assert.equal(third.body.result.isError, true);
  assert.match(JSON.stringify(third.body), /2 thumbs a day/);
  await waitForBackgroundSideEffects();
  assert.ok(!(await call(b, 'capture_feedback', { signal: 'up', context: 'Thumb of the second account alone', whatWorked: 'Own folder' })).body.result.isError);
  await waitForBackgroundSideEffects();
  const [logA, logB] = [accountLog('first.free@example.test'), accountLog('second.free@example.test')];
  assert.match(logA, /Separate store check number 2/);
  assert.doesNotMatch(logA, /second account alone|number 3/);
  assert.match(logB, /second account alone/);
  assert.doesNotMatch(logB, /Separate store check/);
  // Recall is on the free plan (3 a day), reads only the caller's own store, and carries no link.
  const recalled = await call(b, 'recall', { query: 'Kept result' });
  assert.ok(!recalled.body.result.isError, JSON.stringify(recalled.body));
  assert.doesNotMatch(JSON.stringify(recalled.body), /http|Kept result/);
  const ownRecall = await call(a, 'recall', { query: 'Kept result' });
  assert.match(JSON.stringify(ownRecall.body), /Kept result/);
  const search = await call(b, 'search_lessons', { query: 'x' });
  assert.match(JSON.stringify(search.body), /is not on your plan/);
});

test('a free account that upgrades gets Pro tools without reconnecting, in the same store, and drops back when it ends', async () => {
  const email = 'upgrades.later@example.test';
  const { access_token: token } = await connect(email);
  assert.deepEqual(await toolNames(token), FREE_TOOLS);
  assert.ok(!(await call(token, 'capture_feedback', { signal: 'up', context: 'Kept before the upgrade happened', whatWorked: 'Same store after it', tags: ['user-prompt-thumbs'], reviewOrigin: 'human' })).body.result.isError);
  await waitForBackgroundSideEffects();
  billing.provisionApiKey('cus_upgrades_later', { customerEmail: email, plan: 'pro', tier: 'Pro', entitlementKind: 'subscription', subscriptionId: 'sub_later' });
  assert.ok((await toolNames(token)).includes('search_lessons'));
  assert.match(JSON.stringify((await call(token, 'feedback_summary')).body), /Positive: 1/, 'the thumb saved on Free is still there');
  const paid = await openConsent(email);
  assert.match(paid.html, /Pro plan/);
  const { access_token: second } = await exchange(paid, await decide(paid));
  assert.equal(oauth.resolveAccessToken(hooks.oauthStore, second).boundKey, '', 'a sign-in never carries a key');
  assert.ok((await call(second, 'set_branch_governance')).body.error);
  billing.disableCustomerKeys('cus_upgrades_later', { subscriptionId: 'sub_later' });
  assert.deepEqual(await toolNames(token), FREE_TOOLS);
});

test('a paid key with the same email lends its plan, never its store: neither side sees the other\'s data', async () => {
  const email = 'signed.in@example.test';
  const before = (await connect(email)).access_token;
  const { key: sameEmailKey } = billing.provisionApiKey('cus_same_email', { customerEmail: email, plan: 'team', tier: 'Team', entitlementKind: 'subscription', subscriptionId: 'sub_same_email' });
  const after = (await connect(email)).access_token;
  const save = (token, context) => call(token, 'capture_feedback', { signal: 'down', context, whatWentWrong: context, whatToChange: 'Keep the two stores apart' });
  assert.ok(!(await save(before, 'Account words saved by the earlier connection')).body.result.isError);
  assert.ok(!(await save(after, 'Account words saved by the later connection')).body.result.isError);
  assert.ok(!(await save(sameEmailKey, 'Key holder saved this lesson text')).body.result.isError);
  await waitForBackgroundSideEffects();
  const account = accountLog(email);
  assert.match(account, /earlier connection/);
  assert.match(account, /later connection/);
  assert.doesNotMatch(account, /Key holder saved/);
  const keyHolder = fs.readFileSync(path.join(tmpDir, 'tenants', hooks.hashDataIdentity('tenant', 'cus_same_email'), 'feedback-log.jsonl'), 'utf8');
  assert.match(keyHolder, /Key holder saved/);
  assert.doesNotMatch(keyHolder, /Account words/);
});

test('a paid key the account has shown opens that key\'s store, on the same connection', async () => {
  const email = 'proved.buyer@example.test';
  const { access_token: token } = await connect(email);
  const { key } = billing.provisionApiKey('cus_proved_buyer', { customerEmail: email, entitlementKind: 'subscription', subscriptionId: 'sub_proved_buyer' });
  billing.linkKeyAccount(key, hooks.hashDataIdentity('sso_free', email));
  assert.ok(!(await call(token, 'capture_feedback', { signal: 'down', context: 'Buyer words in the paid store', whatWentWrong: 'x', whatToChange: 'Keep the paid dashboard complete' })).body.result.isError);
  await waitForBackgroundSideEffects();
  const paid = fs.readFileSync(path.join(tmpDir, 'tenants', hooks.hashDataIdentity('tenant', 'cus_proved_buyer'), 'feedback-log.jsonl'), 'utf8');
  assert.match(paid, /Buyer words in the paid store/);
});

test('a sign-in survives a server restart, and the file holds no token', async () => {
  const tokens = await connect(FREE);
  const onDisk = fs.readFileSync(storePath, 'utf8');
  assert.equal((await call(oauth.tokenDigest(tokens.access_token), 'feedback_stats')).status, 401, 'a digest from the file is no token');
  for (const secret of [tokens.access_token, tokens.refresh_token, ADMIN_KEY, OPERATOR_KEY]) assert.ok(!onDisk.includes(secret));
  const restarted = oauth.createStore({ persistPath: storePath, knownKeys: [ADMIN_KEY, OPERATOR_KEY] });
  assert.equal(oauth.resolveAccessToken(restarted, tokens.access_token).accountEmail, FREE);
  const clientId = oauth.resolveAccessToken(restarted, tokens.access_token).clientId;
  const renewed = oauth.refreshAccessToken(restarted, { refreshToken: tokens.refresh_token, clientId });
  const session = oauth.resolveAccessToken(restarted, renewed.access_token);
  assert.deepEqual([session.boundKey, session.accountEmail], ['', FREE]);
});

test('the key fallback: offered as a small link, and it still signs a key in', async () => {
  const started = await startConnect();
  const signin = decode(await (await get((await get(started.url)).headers.get('location'))).text());
  const link = signin.match(/href="(\/oauth\/authorize\?auth_request=[\w-]+&use=key)"/);
  const html = await (await get(link[1])).text();
  assert.match(html, /<meta name="viewport"[^]*type="password"/);
  const { key } = billing.provisionApiKey('cus_key_fallback', { plan: 'pro', tier: 'Pro' });
  const res = await postForm('/oauth/authorize', { auth_request_token: html.match(/name="auth_request_token" value="([^"]+)"/)[1], api_key: key, approve: 'yes' });
  const tokens = await exchange(started, res);
  assert.equal(oauth.resolveAccessToken(hooks.oauthStore, tokens.access_token).boundKey, key);
});

test('an approval the app has not picked up yet is listed and can be ended', async () => {
  const page = await openConsent('not.picked.up@example.test');
  const approved = await decide(page);
  const html = await (await get('/oauth/connections', page.cookie)).text();
  assert.match(html, /<li>Claude<\/li>/);
  const csrf = html.match(/name="csrf_token" value="([^"]+)"/)[1];
  assert.match(await (await postForm('/oauth/connections', { csrf_token: csrf }, { Origin: ORIGIN, Cookie: page.cookie })).text(), /No app is connected/);
  assert.equal((await exchange(page, approved)).error, 'invalid_grant');
});
