'use strict';

// Complimentary Pro: an address the owner names in the server setting gets Pro on sign-in; nobody else does.
// Keys and people here are synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ORIGIN = 'https://thumbgate.ai';
const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-comp-pro-')));
const guest = `guest.${crypto.randomBytes(4).toString('hex')}@example.test`;
const stranger = `stranger.${crypto.randomBytes(4).toString('hex')}@example.test`;
Object.assign(process.env, {
  NODE_ENV: 'test',
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_AGGREGATE_ROOTS: tmpDir,
  THUMBGATE_API_KEY: 'tg_admin_comp_pro_test',
  THUMBGATE_OPERATOR_KEY: 'tg_op_comp_pro_test',
  THUMBGATE_OWNER_EMAILS: 'owner.person@example.test',
  THUMBGATE_COMPLIMENTARY_PRO_EMAILS: guest.toUpperCase(),
  THUMBGATE_PUBLIC_APP_ORIGIN: ORIGIN,
  THUMBGATE_DISABLE_TELEMETRY: '1',
  RESEND_API_KEY: '',
  STRIPE_SECRET_KEY: '',
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpDir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpDir, 'revenue-events.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(tmpDir, 'local-checkout-sessions.json'),
  GOOGLE_CLIENT_ID: 'comp-pro.apps.googleusercontent.com',
});
for (const name of ['THUMBGATE_ALLOW_INSECURE', 'THUMBGATE_PRO_MODE', 'THUMBGATE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'INIT_CWD']) delete process.env[name];

const billing = require('../scripts/billing');
const { parseComplimentaryEmails, complimentaryCustomerId } = require('../scripts/complimentary-pro');
const serverMod = require('../src/api/server');
const { waitForBackgroundSideEffects } = require('../scripts/feedback-loop');
const hooks = serverMod.__test__;

const idp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
let base;
let handle;
test.before(async () => {
  hooks.setGoogleOAuthFetchForTests(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ keys: [{ ...idp.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] }),
  }));
  handle = await serverMod.startServer({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  hooks.setGoogleOAuthFetchForTests(null);
  await waitForBackgroundSideEffects();
  handle.server.closeAllConnections();
  await new Promise((resolve) => handle.server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const cookieOf = (res, name) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`)) || '';
async function signIn(email) {
  const start = await fetch(`${base}/v1/cloud/sso/authorize?provider=google`, { redirect: 'manual' });
  const url = new URL(start.headers.get('location'));
  const input = `${segment({ alg: 'RS256', typ: 'JWT', kid: 'k' })}.${segment({
    iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600,
    email, email_verified: true, sub: `g_${email}`, nonce: url.searchParams.get('nonce') || undefined,
  })}`;
  const idToken = `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), idp.privateKey).toString('base64url')}`;
  const back = await fetch(`${base}/v1/cloud/sso/callback?provider=google`, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookieOf(start, 'thumbgate_sso_state') },
    body: new URLSearchParams({ state: url.searchParams.get('state'), id_token: idToken }),
  });
  const cookie = cookieOf(back, 'thumbgate_auth_session');
  assert.ok(cookie);
  return cookie;
}
const session = async (cookie) => (await fetch(`${base}/v1/auth/session`, { headers: { Cookie: cookie } })).json();
const stats = async (cookie) => (await fetch(`${base}/v1/feedback/stats`, { headers: { Cookie: cookie } })).status;

test('the setting is read case-insensitively and ignores junk', () => {
  const got = parseComplimentaryEmails({ THUMBGATE_COMPLIMENTARY_PRO_EMAILS: ' A@x.test, b@x.test;nonsense ' });
  assert.deepEqual([...got], ['a@x.test', 'b@x.test']);
  assert.equal(parseComplimentaryEmails({}).size, 0);
});

test('a named address is Pro on sign-in, with no Stripe record, and keeps one key', async () => {
  const first = await signIn(guest);
  const seen = await session(first);
  assert.deepEqual([seen.tier, seen.ssoEmail, seen.linkedPlan], ['Pro', guest, true]);
  assert.equal(await stats(first), 200);
  await signIn(guest);
  const mine = Object.values(billing.loadKeyStore().keys).filter((m) => m.customerId === complimentaryCustomerId(guest));
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].plan, mine[0].entitlementKind, mine[0].source, mine[0].active], ['pro', 'complimentary', 'complimentary_grant', true]);
  assert.equal(mine[0].subscriptionId, null);
});

test('any other signed-in address stays Free and gets no key', async () => {
  const cookie = await signIn(stranger);
  assert.equal((await session(cookie)).tier, 'Free');
  assert.equal(await stats(cookie), 401);
  assert.equal(Object.values(billing.loadKeyStore().keys).some((m) => String(m.customerEmail || '') === stranger), false);
});

test('ending the grant turns Pro off at once', async () => {
  const cookie = await signIn(guest);
  billing.disableCustomerKeys(complimentaryCustomerId(guest));
  assert.equal((await session(cookie)).tier, 'Free');
});

test('a Google sign-in whose email is not confirmed is refused and grants nothing', async () => {
  const before = Object.keys(billing.loadKeyStore().keys).length;
  const start = await fetch(`${base}/v1/cloud/sso/authorize?provider=google`, { redirect: 'manual' });
  const url = new URL(start.headers.get('location'));
  const input = `${segment({ alg: 'RS256', typ: 'JWT', kid: 'k' })}.${segment({
    iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600,
    email: guest, email_verified: false, sub: 'g_unconfirmed', nonce: url.searchParams.get('nonce') || undefined,
  })}`;
  const idToken = `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), idp.privateKey).toString('base64url')}`;
  const back = await fetch(`${base}/v1/cloud/sso/callback?provider=google`, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookieOf(start, 'thumbgate_sso_state') },
    body: new URLSearchParams({ state: url.searchParams.get('state'), id_token: idToken }),
  });
  assert.equal(cookieOf(back, 'thumbgate_auth_session'), '');
  assert.match(back.headers.get('location'), /sso_error=/);
  assert.equal(Object.keys(billing.loadKeyStore().keys).length, before);
});
