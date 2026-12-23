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
  const back = provider === 'google'
    ? await get(`/v1/cloud/sso/callback?provider=google&code=c&state=${encodeURIComponent(state)}`, cookieOf(start, 'thumbgate_sso_state'))
    : await fetch(`${base}/v1/cloud/sso/apple/callback`, {
      // Apple returns with a cross-site POST, which carries none of our cookies.
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://appleid.apple.com', 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ code: 'c', state }).toString(),
    });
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

function decide(page, fields = {}, headers = {}) {
  return fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, Cookie: page.cookie, ...headers },
    body: new URLSearchParams({ ...page.form, decision: 'approve', ...fields }).toString(),
  });
}

async function exchange(page, res) {
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get('location'));
  assert.equal(back.origin + back.pathname, page.redirectUri);
  assert.equal(back.searchParams.get('state'), page.state);
  return (await fetch(`${base}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: back.searchParams.get('code') || '', code_verifier: page.verifier,
      client_id: page.client.client_id, redirect_uri: page.redirectUri, resource: `${ORIGIN}/mcp`,
    }).toString(),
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
const FREE_TOOLS = ['capture_feedback', 'feedback_stats', 'feedback_summary'];

test('signed out: the connect page goes to sign-in, with no key box', async () => {
  const res = await get((await startConnect()).url);
  assert.equal(res.status, 302);
  const target = res.headers.get('location');
  assert.match(target, /^\/signin\?next=%2Foauth%2Fauthorize%3Fauth_request%3D[\w-]+$/);
  const page = await (await get(target)).text();
  assert.doesNotMatch(page, /type="password"/);
  assert.match(page, /Continue with Google/);
  assert.match(page, /Continue with Apple/);
});

for (const provider of ['google', 'apple']) {
  test(`${provider}: the pending request survives the round trip and Approve finishes it`, async () => {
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
});

test('a read-only request does not claim it can save', async () => {
  const { html } = await openConsent(FREE, { scope: 'mcp:read' });
  assert.doesNotMatch(html, /Save your thumbs up/);
  assert.match(html, /Read your feedback/);
});

test('opening the page while signed in never approves by itself', async () => {
  const page = await openConsent(FREE);
  const again = await get((await startConnect()).url, page.cookie);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('location'), null);
  assert.match(await again.text(), />Approve</);
});

test('Cancel returns to the app with access_denied and its own state, and ends the request', async () => {
  const page = await openConsent(FREE);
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

test('saying no at Google or Apple goes back to sign-in with the request kept', async () => {
  for (const provider of ['google', 'apple']) {
    const signin = (await get((await startConnect()).url)).headers.get('location');
    const next = new URL(signin, ORIGIN).searchParams.get('next');
    const start = await get(`/v1/cloud/sso/authorize?provider=${provider}&next=${encodeURIComponent(next)}`);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const back = provider === 'google'
      ? await get(`/v1/cloud/sso/callback?provider=google&error=access_denied&state=${state}`)
      : await fetch(`${base}/v1/cloud/sso/apple/callback`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://appleid.apple.com' },
        body: new URLSearchParams({ error: 'user_cancelled_authorize', state }).toString(),
      });
    const target = new URL(back.headers.get('location'), ORIGIN);
    assert.equal(target.pathname, '/signin');
    assert.equal(target.searchParams.get('next'), next);
    assert.equal(target.searchParams.get('sso_error'), 'oauth_denied');
  }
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
  // None of those used the request up: the real press still works.
  assert.ok((await exchange(page, await decide(page))).access_token);
});

test('a request is approved once', async () => {
  const page = await openConsent(FREE);
  assert.equal((await decide(page)).status, 302);
  const second = await decide(page);
  assert.equal(second.status, 400);
  assert.equal(second.headers.get('location'), null);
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
    }
  }
});

test('a registered return address that cannot be used gets the error page, not a crash', async () => {
  const { cookie } = await openConsent(FREE);
  for (const redirectUri of ['https://', 'https://app.example/cb\nSet-Cookie: x=1']) {
    const res = await get((await startConnect({ redirectUri })).url, cookie);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('location'), null);
  }
  assert.equal((await get('/signin')).status, 200, 'the server is still up');
});

test('PKCE still decides: the wrong verifier gets no token for an approved request', async () => {
  const page = await openConsent(FREE);
  const tok = await exchange({ ...page, verifier: crypto.randomBytes(40).toString('base64url') }, await decide(page));
  assert.equal(tok.error, 'invalid_grant');
});

test('an expired or unknown request says so and does not loop', async () => {
  const { cookie } = await openConsent(FREE);
  for (const session of ['', cookie]) {
    const res = await get('/oauth/authorize?auth_request=not-a-real-request', session);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /expired/i);
  }
});

test('the address after sign-in cannot leave this site', async () => {
  for (const bad of ['//evil.example/oauth/authorize', 'https://evil.example/oauth/authorize', '/\\evil.example/oauth/authorize', '/.//evil.example/oauth/authorize']) {
    const { landed } = await signIn('google', FREE, `/signin?next=${encodeURIComponent(bad)}`);
    assert.equal(landed, '/dashboard');
  }
});

test('the owner\'s token is an ordinary account: no admin or operator tool, key or data', async () => {
  const { access_token: token } = await connect(OWNER);
  assert.deepEqual(await toolNames(token), FREE_TOOLS);
  for (const name of ['set_branch_governance', 'approve_protected_action', 'session_report', 'search_lessons']) {
    const res = await call(token, name);
    assert.ok(res.body.error || res.body.result?.isError, `${name} was allowed`);
  }
  const session = oauth.resolveAccessToken(hooks.oauthStore, token);
  assert.equal(session.boundKey, '');
  assert.equal(session.accountEmail, OWNER);
  const saved = await call(token, 'capture_feedback', { signal: 'up', context: 'Owner connector thumb kept in the owner account store only', whatWorked: 'Checked the tenant folder' });
  assert.ok(saved.body.result && !saved.body.result.isError, JSON.stringify(saved.body).slice(0, 300));
  await waitForBackgroundSideEffects();
  assert.equal(fs.existsSync(path.join(tmpDir, 'feedback-log.jsonl')), false, 'nothing lands in the server\'s own store');
  assert.ok(fs.existsSync(path.join(tmpDir, 'tenants', hooks.hashDataIdentity('sso_free', OWNER), 'feedback-log.jsonl')));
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
  assert.match(JSON.stringify((await call(b, 'recall', { query: 'x' })).body), /needs Pro/);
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

test('a stored token digest does not work as a token', async () => {
  const { access_token: token } = await connect(FREE);
  assert.equal((await call(token, 'feedback_stats')).status, 200);
  assert.equal((await call(oauth.tokenDigest(token), 'feedback_stats')).status, 401);
});

test('a sign-in survives a server restart, and the file holds no token', async () => {
  const tokens = await connect(FREE);
  const onDisk = fs.readFileSync(storePath, 'utf8');
  for (const secret of [tokens.access_token, tokens.refresh_token, ADMIN_KEY, OPERATOR_KEY]) assert.ok(!onDisk.includes(secret));
  const restarted = oauth.createStore({ persistPath: storePath, knownKeys: [ADMIN_KEY, OPERATOR_KEY] });
  assert.equal(oauth.resolveAccessToken(restarted, tokens.access_token).accountEmail, FREE);
  const clientId = oauth.resolveAccessToken(restarted, tokens.access_token).clientId;
  const renewed = oauth.refreshAccessToken(restarted, { refreshToken: tokens.refresh_token, clientId });
  const session = oauth.resolveAccessToken(restarted, renewed.access_token);
  assert.equal(session.accountEmail, FREE);
  assert.equal(session.boundKey, '');
});

test('the key fallback: offered as a small link, and it still signs a key in', async () => {
  const started = await startConnect();
  const signin = decode(await (await get((await get(started.url)).headers.get('location'))).text());
  const link = signin.match(/href="(\/oauth\/authorize\?auth_request=[\w-]+&use=key)"/);
  assert.ok(link, 'the sign-in page links to the key form');
  const html = await (await get(link[1])).text();
  assert.match(html, /type="password"/);
  assert.match(html, /<meta name="viewport"/);
  const { key } = billing.provisionApiKey('cus_key_fallback', { plan: 'pro', tier: 'Pro' });
  const res = await fetch(`${base}/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ auth_request_token: html.match(/name="auth_request_token" value="([^"]+)"/)[1], api_key: key, approve: 'yes' }).toString(),
  });
  const tokens = await exchange(started, res);
  assert.equal(oauth.resolveAccessToken(hooks.oauthStore, tokens.access_token).boundKey, key);
});

test('an ordinary sign-in page has no connector wording', async () => {
  const html = await (await get('/signin?next=%2Fteam')).text();
  assert.doesNotMatch(html, /use=key|connect/i);
});
