'use strict';

// Signing in with Google or Apple proves an email address. A payment page does not. So a paid plan opens for a signed-in
// account once that account shows the plan's key. Keys and people here are synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ORIGIN = 'https://thumbgate.ai';
const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-link-')));
Object.assign(process.env, {
  NODE_ENV: 'test',
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_AGGREGATE_ROOTS: tmpDir,
  THUMBGATE_API_KEY: 'tg_admin_session_link_test',
  THUMBGATE_OPERATOR_KEY: 'tg_op_session_link_test',
  THUMBGATE_OWNER_EMAILS: 'owner.person@example.test',
  THUMBGATE_PUBLIC_APP_ORIGIN: ORIGIN,
  THUMBGATE_DISABLE_TELEMETRY: '1',
  RESEND_API_KEY: '',
  STRIPE_SECRET_KEY: '',
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpDir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpDir, 'revenue-events.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(tmpDir, 'local-checkout-sessions.json'),
  GOOGLE_CLIENT_ID: 'session-link.apps.googleusercontent.com',
});
for (const name of ['THUMBGATE_ALLOW_INSECURE', 'THUMBGATE_PRO_MODE', 'THUMBGATE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'INIT_CWD']) delete process.env[name];

const billing = require('../scripts/billing');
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
const person = (name) => `${name}.${crypto.randomBytes(4).toString('hex')}@example.test`;
const accountHash = (email) => hooks.hashDataIdentity('sso_free', email);
const buyKey = (email, extra = {}) => billing.provisionApiKey(`cus_${crypto.randomBytes(5).toString('hex')}`, {
  customerEmail: email, entitlementKind: 'subscription', source: 'stripe_webhook_checkout_completed', ...extra,
});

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
  assert.ok(cookie, 'signing in starts a session');
  return cookie;
}
const session = async (cookie) => (await fetch(`${base}/v1/auth/session`, { headers: { Cookie: cookie } })).json();
const stats = async (cookie) => (await fetch(`${base}/v1/feedback/stats`, { headers: { Cookie: cookie } })).status;
const post = (body, cookie = '', headers = {}) => fetch(`${base}/v1/auth/session`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body),
});
// As the dashboard's key box does: it names the account it shows.
const showKey = async (key, cookie, headers) => post({ apiKey: key, linkTo: cookie ? (await session(cookie)).ssoEmail : '' }, cookie, headers);

test('a plan bought with someone\'s email does not open for them, or take in their data, by itself', async () => {
  const email = person('named');
  buyKey(email);
  const cookie = await signIn(email);
  const seen = await session(cookie);
  assert.equal(seen.tier, 'Free');
  assert.equal(seen.ssoEmail, email);
  assert.equal(seen.unlinkedPlan, true, 'the dashboard can tell them a plan is waiting for its key');
  assert.equal(await stats(cookie), 401, 'the session does not carry the key');
  hooks.clearInMemoryAuthSessionsForTests();
  const restored = await session(cookie);
  assert.equal(restored.tier, 'Free', 'nor after a restart');
  assert.equal(restored.unlinkedPlan, true);
});

test('a buyer who signs in and shows the key once is in, and stays in on every later sign-in', async () => {
  const email = person('buyer');
  const { key } = buyKey(email);
  const first = await signIn(email);
  const shown = await showKey(key, first);
  assert.equal(shown.status, 200);
  const linked = cookieOf(shown, 'thumbgate_auth_session');
  const now = await session(linked);
  assert.deepEqual([now.tier, now.ssoEmail, now.ssoProvider, now.unlinkedPlan], ['Pro', email, 'google', false]);
  assert.equal(await stats(linked), 200);

  const later = await signIn(email);
  assert.equal((await session(later)).tier, 'Pro');
  assert.equal(await stats(later), 200);
  hooks.clearInMemoryAuthSessionsForTests();
  assert.equal((await session(later)).tier, 'Pro', 'and after a restart');
});

test('the receipt can name any email: the account that shows the key gets the plan, the named one does not', async () => {
  const buyer = person('buyer');
  const typed = person('typo');
  const { key } = buyKey(typed);
  const opened = await session(cookieOf(await showKey(key, await signIn(buyer)), 'thumbgate_auth_session'));
  assert.deepEqual([opened.tier, opened.ssoEmail], ['Pro', buyer]);
  assert.equal((await session(await signIn(buyer))).tier, 'Pro');
  assert.equal((await session(await signIn(typed))).tier, 'Free');
});

test('a session that is already open follows the link: on, replaced, off', async () => {
  const email = person('open');
  const elsewhere = await signIn(email);
  const { key } = buyKey(email);
  await showKey(key, await signIn(email));
  assert.equal((await session(elsewhere)).tier, 'Pro', 'the other browser has it too, with no new sign-in');
  billing.rotateApiKey(key);
  const after = await session(elsewhere);
  assert.deepEqual([after.authenticated, after.tier, after.unlinkedPlan], [true, 'Free', true], 'still signed in, asked for the new key');
});

test('an account opens one plan, the last it linked, and never falls back to an earlier one', async () => {
  const email = person('several');
  const other = buyKey(person('colleague'), { plan: 'team', tier: 'Team' });
  const own = buyKey(email, { entitlementKind: 'credit_pack', credits: 1 });
  await showKey(other.key, await signIn(email));
  const cookie = cookieOf(await showKey(own.key, await signIn(email)), 'thumbgate_auth_session');
  assert.equal((await session(cookie)).tier, 'Pro');
  const [accountHash] = Object.keys(billing.loadKeyStore().keys[own.key].linkedAccounts);
  assert.equal(billing.linkKeyAccount('tg_no_such_key', accountHash), false);
  assert.equal((await session(cookie)).tier, 'Pro', 'a link that cannot be made leaves the earlier one');
  billing.recordUsage(own.key);
  assert.equal((await session(cookie)).tier, 'Free', 'the pack ran out: back to their own, not the colleague\'s Team store');
  assert.equal(await stats(cookie), 401);
});

test('a key shown outside the dashboard\'s key box opens one session and links nothing', async () => {
  const email = person('drawer');
  const { key } = buyKey(email);
  const opened = await post({ apiKey: key }, await signIn(email));
  assert.equal((await opened.json()).linked, false);
  assert.deepEqual([(await session(cookieOf(opened, 'thumbgate_auth_session'))).tier, (await session(await signIn(email))).tier], ['Pro', 'Free']);
});

test('a plan can be taken off the sign-in again; the key keeps working', async () => {
  const email = person('unlink');
  const { key } = buyKey(email);
  const cookie = cookieOf(await showKey(key, await signIn(email)), 'thumbgate_auth_session');
  assert.equal((await session(cookie)).linkedPlan, true);
  assert.equal((await post({ unlinkFrom: email }, cookie, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ unlinkFrom: person('othertab') }, cookie)).status, 409);
  assert.equal((await post({ unlinkFrom: email }, cookie)).status, 200);
  const after = await session(cookie);
  assert.deepEqual([after.tier, after.linkedPlan], ['Free', false]);
  assert.equal((await session(await signIn(email))).tier, 'Free');
  assert.equal(billing.validateApiKey(key).valid, true);
});

test('a key shown without signing in works as before and links nothing', async () => {
  const email = person('keyonly');
  const { key } = buyKey(email);
  const shown = await showKey(key);
  assert.equal((await session(cookieOf(shown, 'thumbgate_auth_session'))).tier, 'Pro');
  assert.equal((await session(await signIn(email))).tier, 'Free');
});

test('another site cannot start a key session in a visitor\'s browser', async () => {
  const { key } = buyKey(person('attacker'));
  const refused = await showKey(key, '', { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('set-cookie'), null);
  assert.equal((await showKey(key, '', { Origin: ORIGIN })).status, 200);
});

test('replacing a key ends its links and the sessions it opened, also after a restart', async () => {
  const email = person('rotated');
  const { key } = buyKey(email);
  await showKey(key, await signIn(email));
  const keyOnly = cookieOf(await showKey(key), 'thumbgate_auth_session');
  assert.equal(await stats(keyOnly), 200);
  hooks.clearInMemoryAuthSessionsForTests();
  assert.equal(await stats(keyOnly), 200, 'a restart alone changes nothing');
  billing.rotateApiKey(key);
  assert.equal((await session(keyOnly)).authenticated, false);
  hooks.clearInMemoryAuthSessionsForTests();
  assert.equal(await stats(keyOnly), 401);
  assert.equal((await session(await signIn(email))).tier, 'Free');
});

test('a session saved before this rule, matched on email alone, comes back as the person\'s own', async () => {
  const email = person('older');
  const { customerId } = buyKey(email);
  const token = crypto.randomBytes(32).toString('hex');
  const file = path.join(tmpDir, 'auth-sessions.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  saved[crypto.createHash('sha256').update(token).digest('hex')] = {
    subjectType: 'customer', customerId, ssoProvider: 'google', ssoEmail: email, createdAt: Date.now(), expiresAt: Date.now() + 3600_000,
  };
  fs.writeFileSync(file, JSON.stringify(saved));
  const cookie = `thumbgate_auth_session=${token}`;
  assert.equal((await session(cookie)).tier, 'Free');
  assert.equal(await stats(cookie), 401);
});

test('a key-only session saved before sessions remembered their key asks for the key again', async () => {
  const { customerId } = buyKey(person('legacy'));
  const token = crypto.randomBytes(32).toString('hex');
  const file = path.join(tmpDir, 'auth-sessions.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved[crypto.createHash('sha256').update(token).digest('hex')] = { subjectType: 'customer', customerId, createdAt: Date.now(), expiresAt: Date.now() + 3600_000 };
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal((await session(`thumbgate_auth_session=${token}`)).authenticated, false);
});

test('a machine linked by an account syncs to the plan only while the account is linked to its key', async () => {
  const email = person('machine');
  const { key, customerId } = buyKey(email);
  const sync = require('../scripts/hosted-feedback-sync');
  const code = sync.createDeviceCode(tmpDir, { label: 'laptop' });
  const keyHash = crypto.createHash('sha256').update(key).digest('hex');
  sync.approveDeviceCode(tmpDir, code.userCode, { subjectType: 'customer', customerId, email, keyHash });
  const { token } = sync.exchangeDeviceCode(tmpDir, code.deviceCode);
  const status = async () => (await fetch(`${base}/v1/sync/status`, { headers: { Authorization: `Bearer ${token}` } })).status;
  const teamCode = sync.createDeviceCode(tmpDir, { label: 'laptop', scope: 'team' });
  sync.approveDeviceCode(tmpDir, teamCode.userCode, { subjectType: 'customer', customerId, email, keyHash });
  const teamToken = sync.exchangeDeviceCode(tmpDir, teamCode.deviceCode).token;
  const teamStatus = async () => (await fetch(`${base}/v1/team/status`, { headers: { Authorization: `Bearer ${teamToken}` } })).status;
  assert.deepEqual([await status(), await teamStatus()], [401, 401]);
  await showKey(key, await signIn(email));
  assert.deepEqual([await status(), await teamStatus()], [200, 200]);
  const oldCode = sync.createDeviceCode(tmpDir, { label: 'approved before this rule' });
  sync.approveDeviceCode(tmpDir, oldCode.userCode, { subjectType: 'customer', customerId, email });
  const old = sync.exchangeDeviceCode(tmpDir, oldCode.deviceCode).token;
  assert.equal((await fetch(`${base}/v1/sync/status`, { headers: { Authorization: `Bearer ${old}` } })).status, 401);
  billing.rotateApiKey(key);
  assert.deepEqual([await status(), await teamStatus()], [401, 401]);
});

test('a machine approved with a key alone works until that key is replaced', async () => {
  const { key } = buyKey(person('machinekey'));
  const cookie = cookieOf(await showKey(key), 'thumbgate_auth_session');
  const started = await (await fetch(`${base}/v1/sync/device/code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  await fetch(`${base}/v1/sync/device/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ userCode: started.userCode }) });
  const { token } = await (await fetch(`${base}/v1/sync/device/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceCode: started.deviceCode }) })).json();
  const status = async () => (await fetch(`${base}/v1/sync/status`, { headers: { Authorization: `Bearer ${token}` } })).status;
  assert.equal(await status(), 200);
  const upload = require('node:http').request(`${base}/v1/sync/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Expect: '100-continue' } });
  const answered = new Promise((resolve, reject) => upload.on('error', reject).on('response', (res) => resolve(res.resume().statusCode)));
  await new Promise((resolve) => { upload.on('continue', () => setTimeout(resolve, 200)); upload.flushHeaders(); });
  billing.rotateApiKey(key);
  assert.equal(await status(), 401);
  upload.end('{"kind":"feedback","rows":[]}');
  assert.equal(await answered, 401, 'an upload that was still arriving stops too');
});

test('an open live-updates stream ends when its key is replaced, before anything more is sent', async () => {
  const { key, customerId } = buyKey(person('stream'));
  const cookie = cookieOf(await showKey(key), 'thumbgate_auth_session');
  const stream = await fetch(`${base}/v1/events`, { headers: { Cookie: cookie } });
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /connected/);
  const next = billing.rotateApiKey(key).key;
  assert.ok(customerId);
  const saved = await fetch(`${base}/v1/feedback/capture`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${next}` }, body: JSON.stringify({ signal: 'down', context: 'The deploy script ran migrations before the backup finished', whatWentWrong: 'Migrations ran before the backup was complete', whatToChange: 'Wait for the backup to finish before running migrations' }) });
  assert.ok(saved.status < 300, String(saved.status));
  let rest = '';
  for (let part = await reader.read(); !part.done; part = await reader.read()) rest += new TextDecoder().decode(part.value);
  assert.doesNotMatch(rest, /event: (?!connected)/);
});

test('the page after payment shows a key until it is replaced, and never its replacement', async () => {
  const order = { orderId: `cs_${crypto.randomBytes(6).toString('hex')}`, entitlementKind: 'subscription', customerEmail: person('order') };
  const customer = `cus_${order.orderId}`;
  const { key } = billing.provisionApiKey(customer, order);
  assert.equal(billing.provisionApiKey(customer, order).key, key);
  const replaced = billing.rotateApiKey(key);
  assert.equal(replaced.rotated, true);
  assert.equal(billing.provisionApiKey(customer, order).key, null);
  assert.equal(billing.validateApiKey(replaced.key).valid, true);
});

test('linking says no, and keeps the sign-in, when the page shows another account or the key has no paid plan', async () => {
  const email = person('tabs');
  const { key } = buyKey(email);
  const cookie = await signIn(email);
  const stale = await post({ apiKey: key, linkTo: person('othertab') }, cookie);
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get('set-cookie'), null);
  const free = billing.provisionApiKey('cus_free_tabs', { plan: 'free', tier: 'Free' });
  assert.equal((await showKey(free.key, cookie)).status, 409);
  assert.equal((await showKey('tg_unknown_key', cookie)).status, 401);
  assert.deepEqual([(await session(cookie)).ssoEmail, (await session(cookie)).tier], [email, 'Free']);
});

test('a key that names someone\'s email leaves that person\'s own records alone', async () => {
  const email = person('records');
  const mine = buyKey(email);
  const theirs = buyKey(email);
  const res = await fetch(`${base}/v1/activation/first-block`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${theirs.key}` }, body: JSON.stringify({ installId: 'someone-elses-machine' }),
  });
  assert.equal(res.status, 200);
  const record = billing.loadKeyStore().keys[mine.key];
  assert.deepEqual([record.firstBlockAt, record.installId], [null, null]);
});

test('unlinking with nothing linked, or an unreadable key store, never rewrites the store', async () => {
  const email = person('nothing');
  const cookie = await signIn(email);
  const file = process.env._TEST_API_KEYS_PATH;
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.slice(0, -5));
  try {
    assert.equal((await post({ unlinkFrom: email }, cookie)).status, 503, 'and never says it is done');
    assert.equal(fs.readFileSync(file, 'utf8'), good.slice(0, -5));
  } finally {
    fs.writeFileSync(file, good);
  }
  const again = await post({ unlinkFrom: email }, cookie);
  assert.deepEqual([again.status, (await again.json()).linked], [200, false]);
});

test('a used-up credit pack cannot approve a machine, and a code approved before its key was replaced signs nothing in', async () => {
  const json = (route, body, cookie = '') => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
  const pack = buyKey(person('usedup'), { entitlementKind: 'credit_pack', credits: 1 });
  const spent = cookieOf(await showKey(pack.key), 'thumbgate_auth_session');
  assert.equal((await session(spent)).authenticated, true);
  billing.recordUsage(pack.key);
  const first = await (await json('/v1/sync/device/code', {})).json();
  assert.equal((await json('/v1/sync/device/approve', { userCode: first.userCode }, spent)).status, 401);

  const { key } = buyKey(person('late'));
  const cookie = cookieOf(await showKey(key), 'thumbgate_auth_session');
  const second = await (await json('/v1/sync/device/code', {})).json();
  assert.equal((await json('/v1/sync/device/approve', { userCode: second.userCode }, cookie)).status, 200);
  billing.rotateApiKey(key);
  assert.deepEqual(await (await json('/v1/sync/device/token', { deviceCode: second.deviceCode })).json(), { status: 'expired' });
});

test('the dashboard adds or removes a plan only when the server confirmed it, and otherwise says why', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  const source = html.slice(html.indexOf('async function changePlanLink'), html.indexOf('function disconnectKey')) + html.slice(html.indexOf('async function connect(options)'), html.indexOf('function resolveActiveGateCount'));
  const run = async (projectFetch) => {
    const status = { className: '', textContent: '', value: 'tg_made_up' };
    const seen = { status, reloads: 0, routes: [] };
    const page = { projectFetch: (route) => { seen.routes.push(route); return projectFetch(); }, SIGNED_IN_EMAIL: 'a@example.test', document: { getElementById: () => status }, window: { location: { reload: () => { seen.reloads += 1; } } } };
    require('node:vm').createContext(page);
    require('node:vm').runInContext(source, page);
    await page.unlinkPlan();
    seen.added = await page.changePlanLink({ apiKey: 'tg_made_up', linkTo: 'a@example.test' }, true);
    await page.connect();
    return seen;
  };
  const answers = (ok, body) => async () => ({ ok, json: async () => body });
  const linked = await run(answers(true, { linked: true }));
  assert.deepEqual([linked.added, linked.reloads], ['', 1]);
  assert.deepEqual([...new Set(linked.routes)], ['/v1/auth/session'], 'no call that costs a credit comes before the link');
  const done = await run(answers(true, { linked: false }));
  assert.equal(done.reloads, 1);
  assert.notEqual(done.added, '', 'a session without the link is not a success');
  const refused = await run(answers(false, { error: 'Reload the page: another account is signed in.' }));
  assert.deepEqual([refused.reloads, refused.status.className], [0, 'auth-status err']);
  assert.match(refused.status.textContent, /another account is signed in/);
  for (const broken of [async () => { throw new Error('offline'); }, async () => ({ ok: true, json: async () => { throw new Error('not JSON'); } })]) {
    const lost = await run(broken);
    assert.equal(lost.reloads, 0);
    assert.match(lost.status.textContent, /try again/i);
    assert.match(lost.added, /try again/i);
  }
});

test('two guest purchases that name the same email never share a key', async () => {
  const email = person('guest');
  const grant = (id) => billing._resolveStripeCustomerLedgerId({ id, customer: null }, email);
  assert.match(grant('cs_one'), /^guest_[a-f0-9]{24}$/);
  assert.equal(grant('cs_one'), grant('cs_one'), 'the page after payment and the webhook agree');
  assert.notEqual(grant('cs_one'), grant('cs_two'));
});

test('a Team buyer creates the team after showing the key once; before that the page says how', async () => {
  const email = person('teambuyer');
  const { key, customerId } = buyKey(email);
  billing.appendRevenueEvent({ provider: 'stripe', event: 'stripe_checkout_completed', status: 'paid', customerId, orderId: `cs_${customerId}`, metadata: { planId: 'team', seatCount: 2 } });
  const cookie = await signIn(email);
  const json = async (route, body, headers = {}) => (await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  const createTeam = async () => {
    const code = await (await json('/v1/sync/device/code', { scope: 'team' })).json();
    // As a signed-out person gets there: sent to the sign-in, and back to the address it names.
    const away = await fetch(`${base}/sync/link?scope=team&code=${code.userCode}`, { redirect: 'manual' });
    const back = new URL(away.headers.get('location'), base).searchParams.get('next');
    const page = await (await fetch(`${base}${back}`, { headers: { Cookie: cookie } })).text();
    assert.match(page, /id="approve"/);
    assert.equal((await json('/v1/sync/device/approve', { userCode: code.userCode }, { Cookie: cookie })).status, 200);
    const { token } = await (await json('/v1/sync/device/token', { deviceCode: code.deviceCode })).json();
    return { page, status: (await json('/v1/team/create', { name: 'Mine' }, { Authorization: `Bearer ${token}` })).status };
  };
  const before = await createTeam();
  assert.equal(before.status, 402);
  assert.match(before.page, /Bought the Team plan\? Paste its key on your <a href="\/dashboard">dashboard<\/a> first/);
  await showKey(key, cookie);
  const after = await createTeam();
  assert.equal(after.status, 200);
  assert.doesNotMatch(after.page, /Bought the Team plan/);
});
