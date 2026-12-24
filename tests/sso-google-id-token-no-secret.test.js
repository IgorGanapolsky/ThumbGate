'use strict';

// Google sign-in without a client secret: the server sends the browser to Google for a signed ID token, takes it
// back by form POST, and checks signature, audience, issuer, expiry, nonce and the state cookie. Only the public
// client ID is configured.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MEMBER = 'member.person@example.test';
const CLIENT_ID = 'idtoken-google-client.apps.googleusercontent.com';
const ENV_KEYS = ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_API_KEY', 'THUMBGATE_OPERATOR_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY', '_TEST_API_KEYS_PATH'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sso-idtoken-'));

process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_API_KEY = 'tg_admin_sso_idtoken_test';
process.env.THUMBGATE_OPERATOR_KEY = 'tg_op_sso_idtoken_test';
process.env.RESEND_API_KEY = '';
process.env.STRIPE_SECRET_KEY = '';
process.env._TEST_API_KEYS_PATH = path.join(tmpDir, 'api-keys.json');
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;

const serverMod = require('../src/api/server');
const hooks = serverMod.__test__;

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const googleJwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'idt-kid', alg: 'RS256', use: 'sig' };

function sign(claims, key = rsa.privateKey) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'idt-kid' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 600,
    email: MEMBER,
    email_verified: true,
    sub: 'g_member',
    ...claims,
  })).toString('base64url');
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}

let handle;
let origin;
let tokenEndpointCalls = 0;
test.before(async () => {
  hooks.setGoogleOAuthFetchForTests(async (url) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') tokenEndpointCalls += 1;
    return { ok: true, status: 200, json: async () => ({ keys: [googleJwk] }) };
  });
  handle = await serverMod.startServer({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  hooks.setGoogleOAuthFetchForTests(null);
  if (handle?.server) await new Promise((resolve) => handle.server.close(resolve));
  for (const key of ENV_KEYS) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const cookieOf = (res, name) => (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']).map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '='));

async function start(next) {
  const query = next === undefined ? '' : '&next=' + encodeURIComponent(next);
  const res = await fetch(`${origin}/v1/cloud/sso/authorize?provider=google${query}`, { redirect: 'manual' });
  const url = new URL(res.headers.get('location'));
  return {
    res,
    url,
    state: url.searchParams.get('state'),
    nonce: url.searchParams.get('nonce'),
    stateCookie: cookieOf(res, 'thumbgate_sso_state'),
  };
}

async function postBack({ state, idToken, cookie, extra = {} }) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (cookie) headers.Cookie = cookie;
  return fetch(`${origin}/v1/cloud/sso/callback?provider=google`, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ state, id_token: idToken, ...extra }).toString(),
    redirect: 'manual',
  });
}

const failedWith = (res, reason) => {
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), new RegExp(reason));
  assert.equal(cookieOf(res, 'thumbgate_auth_session'), undefined, 'no session on failure');
};

test('with no client secret, sign-in asks Google for an id_token by form_post with a nonce and a cross-site state cookie', async () => {
  const s = await start();
  assert.equal(s.res.status, 302);
  assert.equal(s.url.origin + s.url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(s.url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(s.url.searchParams.get('response_type'), 'id_token');
  assert.equal(s.url.searchParams.get('response_mode'), 'form_post');
  assert.match(s.nonce, /^nc_[0-9a-f]{32}$/);
  assert.match(s.state, /^st_/);
  const raw = (s.res.headers.getSetCookie ? s.res.headers.getSetCookie() : [s.res.headers.get('set-cookie')]).join('\n');
  assert.match(raw, /SameSite=None/);
  assert.match(raw, /Secure/);
  assert.match(raw, /HttpOnly/);
});

test('a valid token signs the member in, lands on next, and never calls the token endpoint', async () => {
  const s = await start('/admin');
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }), cookie: s.stateCookie });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/admin');
  assert.ok(cookieOf(res, 'thumbgate_auth_session'), 'a session cookie was set');
  assert.equal(tokenEndpointCalls, 0);
});

test('a second member sign-in reaches the same account as the first (matched by verified email)', async () => {
  const a = await start();
  const first = await postBack({ state: a.state, idToken: sign({ nonce: a.nonce }), cookie: a.stateCookie });
  const b = await start();
  const second = await postBack({ state: b.state, idToken: sign({ nonce: b.nonce, sub: 'g_member_other_sub' }), cookie: b.stateCookie });
  assert.equal(first.status, 303);
  assert.equal(second.status, 303);
  assert.equal(first.headers.get('location'), second.headers.get('location'));
});

test('forged signature is refused', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }, other.privateKey), cookie: s.stateCookie });
  failedWith(res, 'invalid_signature');
});

test('expired token is refused', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce, exp: Math.floor(Date.now() / 1000) - 5 }), cookie: s.stateCookie });
  failedWith(res, 'expired_token');
});

test('wrong audience is refused', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce, aud: 'someone-else.apps.googleusercontent.com' }), cookie: s.stateCookie });
  failedWith(res, 'wrong_audience');
});

test('wrong issuer is refused', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce, iss: 'https://evil.example.test' }), cookie: s.stateCookie });
  failedWith(res, 'invalid_issuer');
});

test('wrong or missing nonce is refused', async () => {
  const s = await start();
  failedWith(await postBack({ state: s.state, idToken: sign({ nonce: 'nc_not_mine' }), cookie: s.stateCookie }), 'invalid_nonce');
  const t = await start();
  failedWith(await postBack({ state: t.state, idToken: sign({}), cookie: t.stateCookie }), 'invalid_nonce');
});

test('unverified email is refused', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce, email_verified: false }), cookie: s.stateCookie });
  failedWith(res, 'unverified_email');
});

test('a replayed POST gets no second session', async () => {
  const s = await start();
  const body = { state: s.state, idToken: sign({ nonce: s.nonce }), cookie: s.stateCookie };
  const first = await postBack(body);
  assert.ok(cookieOf(first, 'thumbgate_auth_session'));
  failedWith(await postBack(body), 'invalid_state');
});

test('a token from a login the browser did not start (no or wrong state cookie) is refused', async () => {
  const s = await start();
  failedWith(await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }) }), 'invalid_state');
  const t = await start();
  failedWith(await postBack({ state: t.state, idToken: sign({ nonce: t.nonce }), cookie: 'thumbgate_sso_state=st_forged' }), 'invalid_state');
});

test('an error from Google ends sign-in without a session', async () => {
  const s = await start();
  const res = await postBack({ state: s.state, idToken: '', cookie: s.stateCookie, extra: { error: 'access_denied' } });
  failedWith(res, 'oauth_denied');
});

test('a failed sign-in started from the connector page returns to sign-in with that page as next', async () => {
  const s = await start('/oauth/connections');
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }, other.privateKey), cookie: s.stateCookie });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin?next=%2Foauth%2Fconnections&sso_error=invalid_signature');
});

test('next is never an off-site address', async () => {
  const s = await start('https://evil.example.test/x');
  const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }), cookie: s.stateCookie });
  assert.equal(res.headers.get('location'), '/dashboard');
});

test('a token with an unknown key id cannot make the server refetch Google keys more than once a minute', async () => {
  let keyFetches = 0;
  hooks.setGoogleOAuthFetchForTests(async () => { keyFetches += 1; return { ok: true, status: 200, json: async () => ({ keys: [googleJwk] }) }; });
  try {
    for (let i = 0; i < 5; i += 1) {
      const s = await start();
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: `unknown-${i}` })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT_ID, exp: 4102444800, nonce: s.nonce })).toString('base64url');
      failedWith(await postBack({ state: s.state, idToken: `${h}.${p}.AAAA`, cookie: s.stateCookie }), 'unknown_signing_key');
    }
    assert.ok(keyFetches <= 2, `expected at most 2 key fetches, saw ${keyFetches}`);
  } finally {
    hooks.setGoogleOAuthFetchForTests(async (url) => {
      if (String(url) === 'https://oauth2.googleapis.com/token') tokenEndpointCalls += 1;
      return { ok: true, status: 200, json: async () => ({ keys: [googleJwk] }) };
    });
  }
});

test('a leftover client secret in the environment does not switch sign-in off the ID-token flow', async () => {
  process.env.GOOGLE_CLIENT_SECRET = 'stale-secret-for-a-deleted-client';
  try {
    const s = await start();
    assert.equal(s.url.searchParams.get('response_type'), 'id_token');
    const res = await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }), cookie: s.stateCookie });
    assert.equal(res.headers.get('location'), '/dashboard');
    assert.ok(cookieOf(res, 'thumbgate_auth_session'));
  } finally {
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_SIGNIN_FLOW;
  }
});

test('the POST callback is refused when the code flow is opted into', async () => {
  const s = await start();
  process.env.GOOGLE_CLIENT_SECRET = 'configured-secret';
  process.env.GOOGLE_SIGNIN_FLOW = 'code';
  try {
    failedWith(await postBack({ state: s.state, idToken: sign({ nonce: s.nonce }), cookie: s.stateCookie }), 'invalid_state');
  } finally {
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_SIGNIN_FLOW;
  }
});

test('hosted owners come only from the THUMBGATE_OWNER_EMAILS setting', () => {
  const saved = process.env.THUMBGATE_OWNER_EMAILS;
  try {
    process.env.THUMBGATE_OWNER_EMAILS = 'Listed.Owner@example.test';
    assert.equal(hooks.isHostedOwnerEmail('listed.owner@example.test'), true);
    assert.equal(hooks.isHostedOwnerEmail('someone.else@example.test'), false);
    process.env.THUMBGATE_OWNER_EMAILS = '';
    assert.equal(hooks.isHostedOwnerEmail('listed.owner@example.test'), false, 'an empty setting gives nobody owner access');
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_OWNER_EMAILS; else process.env.THUMBGATE_OWNER_EMAILS = saved;
  }
});

test('with GOOGLE_SIGNIN_FLOW=code and a secret, the original authorization-code flow still runs', async () => {
  process.env.GOOGLE_CLIENT_SECRET = 'configured-secret';
  process.env.GOOGLE_SIGNIN_FLOW = 'code';
  try {
    const s = await start();
    assert.equal(s.url.searchParams.get('response_type'), 'code');
    assert.equal(s.url.searchParams.get('response_mode'), null);
    assert.match((s.res.headers.get('set-cookie') || ''), /SameSite=Lax/);
  } finally {
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_SIGNIN_FLOW;
  }
});
