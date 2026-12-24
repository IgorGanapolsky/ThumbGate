'use strict';

// Email and password accounts: a password is only ever set from an emailed single-use link, so a typed address alone
// signs nobody in, and an address nobody has proven cannot reach an existing Google or Apple account or its plan.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeEmail,
  passwordProblem,
  hashPassword,
  verifyPasswordHash,
  createPasswordStore,
  createAttemptLimiter,
} = require('../src/api/password-auth');

const OWNER = 'owner.person@example.test';
const PERSON = 'new.person@example.test';
const STRONG = 'correct horse battery';

test('addresses are normalised and junk is refused', () => {
  assert.equal(normalizeEmail('  New.Person@Example.TEST '), PERSON);
  for (const bad of ['', 'plain', 'a@b', 'a b@c.com', 'a@b.com, c@d.com', '<a@b.com>', 'a@@b.com', 'a@b..com', `${'x'.repeat(250)}@b.com`, 42, null]) {
    assert.equal(normalizeEmail(bad), '', String(bad));
  }
});

test('passwords need length and may not be the obvious ones', () => {
  assert.equal(passwordProblem(STRONG, PERSON), '');
  assert.match(passwordProblem('short1', PERSON), /at least 10/);
  assert.match(passwordProblem('password123', PERSON), /easy to guess/);
  assert.match(passwordProblem('aaaaaaaaaaaa', PERSON), /easy to guess/);
  assert.match(passwordProblem('new.person@example.test', PERSON), /email address/);
  assert.match(passwordProblem('x'.repeat(300), PERSON), /too long/);
});

test('a password is stored as a salted scrypt hash and checks in constant time', async () => {
  const one = await hashPassword(STRONG);
  const two = await hashPassword(STRONG);
  assert.notEqual(one, two, 'each hash has its own salt');
  assert.ok(one.startsWith('s1$32768$8$1$'));
  assert.ok(!one.includes(STRONG));
  assert.equal(await verifyPasswordHash(STRONG, one), true);
  assert.equal(await verifyPasswordHash(`${STRONG}!`, one), false);
  assert.equal(await verifyPasswordHash(STRONG, 'not-a-hash'), false);
  assert.equal(await verifyPasswordHash(STRONG, 's1$999999999$8$1$AAAA$AAAA'), false, 'an absurd cost is refused, not run');
});

test('links work once, expire, and never sit in the store in the clear', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pw-store-'));
  let clock = 1_000_000;
  const store = createPasswordStore({ dir, now: () => clock });
  const raw = store.issueToken('reset', PERSON, '/admin');
  assert.ok(!fs.readFileSync(path.join(dir, 'password-accounts.json'), 'utf8').includes(raw));
  assert.deepEqual(store.peekToken(raw), { purpose: 'reset', email: PERSON, next: '/admin' });
  assert.deepEqual(store.peekToken(raw), { purpose: 'reset', email: PERSON, next: '/admin' }, 'looking costs nothing');
  assert.equal(store.consumeToken(raw).email, PERSON);
  assert.equal(store.consumeToken(raw), null, 'second use');
  assert.equal(store.peekToken(raw), null);

  const late = store.issueToken('reset', PERSON);
  clock += 60 * 60 * 1000 + 1;
  assert.equal(store.peekToken(late), null, 'a reset link lasts an hour');
  const signup = store.issueToken('signup', PERSON);
  clock += 23 * 60 * 60 * 1000;
  assert.ok(store.peekToken(signup), 'a sign-up link lasts a day');
  clock += 2 * 60 * 60 * 1000;
  assert.equal(store.peekToken(signup), null);
  assert.equal(store.peekToken('x'), null);
  assert.equal(store.peekToken(undefined), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('using one link closes the others, and asking again does not cancel a link already sent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pw-store-'));
  let clock = 5_000;
  const store = createPasswordStore({ dir, now: () => clock });
  const first = store.issueToken('reset', PERSON);
  clock += 10;
  const second = store.issueToken('reset', PERSON);
  assert.ok(store.peekToken(first), 'the first link still works');
  clock += 10;
  store.issueToken('reset', PERSON);
  clock += 10;
  store.issueToken('reset', PERSON);
  assert.equal(store.peekToken(first), null, 'at most three stay open');
  assert.ok(store.peekToken(second));
  store.consumeToken(second);
  assert.equal(store.consumeToken(first), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the attempt limiter counts inside a window and starts over after it', () => {
  let clock = 0;
  const limiter = createAttemptLimiter({ now: () => clock });
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.hit('k', 3, 1000), true);
  assert.equal(limiter.hit('k', 3, 1000), false);
  assert.equal(limiter.isOver('k', 3), true);
  clock += 1001;
  assert.equal(limiter.isOver('k', 3), false);
  assert.equal(limiter.hit('k', 3, 1000), true);
  limiter.clear('k');
  assert.equal(limiter.isOver('k', 1), false);
});

// ---- the running server -------------------------------------------------------------------------------------------

const ENV_KEYS = ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_API_KEY', 'THUMBGATE_OPERATOR_KEY', 'THUMBGATE_OWNER_EMAILS', 'GOOGLE_CLIENT_ID', 'APPLE_CLIENT_ID', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'THUMBGATE_ALLOW_INSECURE', 'THUMBGATE_PUBLIC_APP_ORIGIN', '_TEST_API_KEYS_PATH'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-password-auth-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_API_KEY = 'tg_admin_password_auth_test';
process.env.THUMBGATE_OPERATOR_KEY = 'tg_op_password_auth_test';
process.env.THUMBGATE_OWNER_EMAILS = OWNER;
process.env.GOOGLE_CLIENT_ID = 'pw-google-client.apps.googleusercontent.com';
process.env.APPLE_CLIENT_ID = 'ai.thumbgate.web.pwtest';
process.env.RESEND_API_KEY = '';
process.env.STRIPE_SECRET_KEY = '';
process.env.THUMBGATE_ALLOW_INSECURE = 'true';
delete process.env.THUMBGATE_PUBLIC_APP_ORIGIN;
process.env._TEST_API_KEYS_PATH = path.join(tmpDir, 'api-keys.json');

const serverMod = require('../src/api/server');
const hooks = serverMod.__test__;

let handle;
let origin;
const outbox = [];
test.before(async () => {
  hooks.setPasswordMailerForTests(async (message) => { outbox.push(message); return { sent: true, id: `mail_${outbox.length}` }; });
  handle = await serverMod.startServer({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  hooks.setPasswordMailerForTests(null);
  if (handle?.server) await new Promise((resolve) => handle.server.close(resolve));
  for (const key of ENV_KEYS) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Every test shares one network address, so each starts with the attempt counters empty.
test.beforeEach(() => hooks.resetPasswordLimitsForTests());

const form = (fields) => new URLSearchParams(fields).toString();
const post = (route, fields, headers = {}) => fetch(`${origin}${route}`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...headers },
  body: form(fields),
  redirect: 'manual',
});
const sessionCookie = (res) => (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''])
  .map((c) => c.split(';')[0]).find((c) => c.startsWith('thumbgate_auth_session=') && c.length > 'thumbgate_auth_session='.length);
const tokenFrom = (message) => new URL(message.link).searchParams.get('token');
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
async function whoAmI(cookie) {
  const res = await fetch(`${origin}/v1/auth/session`, { headers: cookie ? { Cookie: cookie } : {} });
  return res.json();
}

async function createAccount(email, password) {
  outbox.length = 0;
  const asked = await post('/signup', { email });
  assert.equal(asked.status, 303);
  await settle();
  assert.equal(outbox.length, 1);
  const done = await post('/signin/set-password', { token: tokenFrom(outbox[0]), password, confirm: password });
  assert.equal(done.status, 303);
  return sessionCookie(done);
}

test('the sign-in page offers the email form beside Google and Apple, with large readable fields', async () => {
  const html = await (await fetch(`${origin}/signin?next=%2Fadmin`)).text();
  assert.ok(html.includes('/v1/cloud/sso/authorize?provider=google'));
  assert.ok(html.includes('/v1/cloud/sso/authorize?provider=apple'));
  assert.match(html, /<form method="post" action="\/signin\/password"/);
  assert.match(html, /type="email"/);
  assert.match(html, /type="password"[^>]*autocomplete="current-password"/);
  assert.ok(html.includes('name="next" value="/admin"'));
  assert.match(html, /href="\/forgot-password\?next=%2Fadmin"/);
  assert.match(html, /href="\/signup\?next=%2Fadmin"/);
  assert.match(html, /font-size: 18px/);
  assert.match(html, /min-height: 52px/);
});

test('sign up, confirm, sign in, forget, reset and sign in again', async () => {
  outbox.length = 0;
  const asked = await post('/signup', { email: 'New.Person@Example.test', next: '/admin' });
  assert.equal(asked.status, 303);
  assert.equal(asked.headers.get('location'), '/signin/check-email');
  assert.equal(sessionCookie(asked), undefined, 'asking for a link signs nobody in');
  await settle();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, PERSON);
  assert.equal(outbox[0].kind, 'signup');
  assert.equal(outbox[0].expiresInText, '24 hours');
  assert.match(outbox[0].link, /^http:\/\/127\.0\.0\.1:\d+\/signin\/set-password\?token=[\w-]{40,}$/);

  // Before the link is used, the address has no account: the password form would not sign anyone in.
  const early = await post('/signin/password', { email: PERSON, password: STRONG, next: '/admin' });
  assert.match(early.headers.get('location'), /^\/signin\?next=%2Fadmin&pw_error=invalid$/);
  assert.equal(sessionCookie(early), undefined);

  const token = tokenFrom(outbox[0]);
  const opened = await fetch(outbox[0].link);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get('referrer-policy'), 'same-origin');
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  const openedHtml = await opened.text();
  assert.ok(openedHtml.includes(PERSON));
  assert.ok(!/google-analytics|googletagmanager|posthog|clarity/i.test(openedHtml), 'no trackers on the link page');
  assert.equal((await fetch(outbox[0].link)).status, 200, 'opening it twice (a mail scanner) does not use it up');

  const mismatch = await post('/signin/set-password', { token, password: STRONG, confirm: 'something else' });
  assert.equal(mismatch.status, 400);
  assert.match(await mismatch.text(), /not the same/);
  const weak = await post('/signin/set-password', { token, password: 'password123', confirm: 'password123' });
  assert.equal(weak.status, 400);
  assert.match(await weak.text(), /too easy to guess/);

  const done = await post('/signin/set-password', { token, password: STRONG, confirm: STRONG });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), '/admin');
  const firstSession = sessionCookie(done);
  assert.ok(firstSession);
  const me = await whoAmI(firstSession);
  assert.equal(me.authenticated, true);
  assert.equal(me.ssoProvider, 'password');
  assert.equal(me.ssoEmail, PERSON);

  const reuse = await post('/signin/set-password', { token, password: STRONG, confirm: STRONG });
  assert.equal(reuse.status, 410, 'the link worked once');

  // Sign in with the password.
  const wrong = await post('/signin/password', { email: PERSON, password: 'not the password' });
  assert.match(wrong.headers.get('location'), /pw_error=invalid/);
  const right = await post('/signin/password', { email: PERSON.toUpperCase(), password: STRONG, next: '/dashboard' });
  assert.equal(right.status, 303);
  assert.equal(right.headers.get('location'), '/dashboard');
  const secondSession = sessionCookie(right);
  assert.ok(secondSession);
  assert.equal((await whoAmI(secondSession)).authenticated, true);

  // Forget the password: the reply is the same, the email says reset, and the new password replaces the old one.
  outbox.length = 0;
  const forgot = await post('/forgot-password', { email: PERSON });
  assert.equal(forgot.headers.get('location'), '/signin/check-email');
  await settle();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].kind, 'reset');
  assert.equal(outbox[0].expiresInText, '1 hour');
  const NEW_PASSWORD = 'a brand new passphrase';
  const reset = await post('/signin/set-password', { token: tokenFrom(outbox[0]), password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(reset.status, 303);
  const thirdSession = sessionCookie(reset);
  assert.ok(thirdSession);

  assert.equal((await whoAmI(firstSession)).authenticated, false, 'older sessions are signed out by a reset');
  assert.equal((await whoAmI(secondSession)).authenticated, false);
  assert.equal((await whoAmI(thirdSession)).authenticated, true);
  assert.match((await post('/signin/password', { email: PERSON, password: STRONG })).headers.get('location'), /pw_error=invalid/, 'the old password no longer works');
  const again = await post('/signin/password', { email: PERSON, password: NEW_PASSWORD });
  assert.equal(again.headers.get('location'), '/dashboard');
  assert.ok(sessionCookie(again));

  const stored = fs.readFileSync(path.join(tmpDir, 'password-accounts.json'), 'utf8');
  assert.ok(!stored.includes(STRONG) && !stored.includes(NEW_PASSWORD), 'no password in the store');
  assert.ok(!stored.includes(token), 'no link in the store');
});

test('the reply is the same for an address with an account, without one, and with a bad shape', async () => {
  await createAccount('known.person@example.test', STRONG);
  outbox.length = 0;
  const known = await post('/forgot-password', { email: 'known.person@example.test' });
  const unknown = await post('/forgot-password', { email: 'nobody.at.all@example.test' });
  assert.equal(known.status, unknown.status);
  assert.equal(known.headers.get('location'), unknown.headers.get('location'));
  assert.equal(await known.text(), await unknown.text());
  await settle();
  assert.deepEqual(outbox.map((m) => m.kind), ['reset', 'signup'], 'each gets the mail that fits, only the inbox owner sees which');
  const bad = await post('/forgot-password', { email: 'not an address' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /full email address/);
});

test('owner addresses never use a password, and no mail is sent for them', async () => {
  outbox.length = 0;
  const asked = await post('/signup', { email: OWNER });
  assert.equal(asked.headers.get('location'), '/signin/check-email', 'same reply');
  await settle();
  assert.equal(outbox.length, 0);
  const tried = await post('/signin/password', { email: OWNER, password: STRONG });
  assert.match(tried.headers.get('location'), /pw_error=invalid/);
  assert.equal(sessionCookie(tried), undefined);
});

test('a typed address cannot reach a Google or Apple account: only the inbox owner can set a password', async () => {
  // Someone asks for a link for an address they do not own. Without the emailed link they have nothing.
  outbox.length = 0;
  await post('/signup', { email: 'victim.person@example.test' });
  await settle();
  assert.equal(outbox.length, 1);
  for (const password of [STRONG, 'attacker chosen phrase']) {
    const tried = await post('/signin/password', { email: 'victim.person@example.test', password });
    assert.equal(sessionCookie(tried), undefined);
    assert.match(tried.headers.get('location'), /pw_error=invalid/);
  }
  const forged = await post('/signin/set-password', { token: 'a'.repeat(43), password: STRONG, confirm: STRONG });
  assert.equal(forged.status, 410);
  assert.equal(sessionCookie(forged), undefined);
});

test('eight wrong tries lock that address for a while, and a reset opens it again', async () => {
  const email = 'locked.person@example.test';
  await createAccount(email, STRONG);
  for (let i = 0; i < 8; i += 1) {
    assert.match((await post('/signin/password', { email, password: `wrong guess number ${i}` })).headers.get('location'), /pw_error=invalid/);
  }
  const locked = await post('/signin/password', { email, password: STRONG });
  assert.match(locked.headers.get('location'), /pw_error=locked/, 'even the right password waits');
  assert.equal(sessionCookie(locked), undefined);
  outbox.length = 0;
  await post('/forgot-password', { email });
  await settle();
  const fresh = 'a fresh passphrase here';
  assert.equal((await post('/signin/set-password', { token: tokenFrom(outbox[0]), password: fresh, confirm: fresh })).status, 303);
  assert.ok(sessionCookie(await post('/signin/password', { email, password: fresh })));
});

test('asking for links is limited per address, and the reply does not change when the limit hits', async () => {
  const email = 'limited.person@example.test';
  outbox.length = 0;
  const replies = [];
  for (let i = 0; i < 5; i += 1) replies.push(await post('/signup', { email }));
  await settle();
  assert.equal(outbox.length, 3, 'three links an hour per address');
  assert.deepEqual([...new Set(replies.map((r) => r.headers.get('location')))], ['/signin/check-email']);
});

test('forms from another site are refused', async () => {
  outbox.length = 0;
  for (const route of ['/signup', '/forgot-password', '/signin/password', '/signin/set-password']) {
    const res = await post(route, { email: PERSON, password: STRONG, token: 'x'.repeat(30), confirm: STRONG }, { origin: 'https://evil.example' });
    assert.equal(res.status, 403, route);
    assert.equal(sessionCookie(res), undefined);
  }
  const crossSite = await post('/signup', { email: PERSON }, { origin: '', 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  const nullOriginCrossSite = await post('/signup', { email: PERSON }, { origin: 'null', 'sec-fetch-site': 'cross-site' });
  assert.equal(nullOriginCrossSite.status, 403, 'a sandboxed page from another site');
  const nullOriginSameSite = await post('/signup', { email: PERSON }, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  assert.equal(nullOriginSameSite.status, 303, 'the browser sends Origin null on some same-site posts');
  await settle();
  assert.equal(outbox.length, 1, 'only the allowed same-site post sent a link');
});

test('"next" survives the email path and never leaves the site', async () => {
  outbox.length = 0;
  await post('/signup', { email: 'redirect.person@example.test', next: 'https://evil.example/steal' });
  await settle();
  const done = await post('/signin/set-password', { token: tokenFrom(outbox[0]), password: STRONG, confirm: STRONG });
  assert.equal(done.headers.get('location'), '/dashboard');
});

test('the email link always points at ThumbGate, whatever Host header arrives', async () => {
  outbox.length = 0;
  await fetch(`${origin}/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' },
    body: form({ email: 'host.person@example.test' }),
    redirect: 'manual',
  });
  await settle();
  assert.equal(outbox.length, 1);
  assert.ok(!outbox[0].link.includes('evil.example'), outbox[0].link);
});
