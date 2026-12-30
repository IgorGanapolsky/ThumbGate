'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const landingPagePath = path.join(__dirname, '..', 'public', 'index.html');
const landingPage = fs.readFileSync(landingPagePath, 'utf8');

const HTML_ENTITY_REPLACEMENTS = new Map([
  ['&amp;', '&'],
  ['&quot;', '"'],
  ['&#39;', "'"],
  ['&apos;', "'"],
  ['&mdash;', '—'],
  ['&ndash;', '–'],
  ['&rsquo;', '’'],
  ['&ldquo;', '“'],
  ['&rdquo;', '”'],
]);

function normalizeHtmlText(value) {
  return String(value)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(amp|quot|#39|apos|mdash|ndash|rsquo|ldquo|rdquo);/g, (entity) => (
      HTML_ENTITY_REPLACEMENTS.get(entity)
    ))
    .replace(/\s+/g, ' ')
    .trim();
}

function visibleBodyText(html) {
  const body = (html.match(/<body\b[^>]*>([\s\S]*?)<\/body\b[^>]*>/i) || [])[1] || '';
  return normalizeHtmlText(body
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, ' '));
}

function parseJsonLd(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script\b[^>]*>/g)]
    .map((match) => JSON.parse(match[1]));
}

function visibleFaqAnswers(html) {
  const entries = [...html.matchAll(
    /<button class="faq-q"[^>]*>([\s\S]*?)<\/button>\s*<div class="faq-a">([\s\S]*?)<\/div>/g
  )];
  return new Map(entries.map(([, question, answer]) => [
    normalizeHtmlText(question),
    normalizeHtmlText(answer),
  ]));
}


// One table row by its label, so a verdict check never reads a later row.
function coverageRow(html, label) {
  const at = html.indexOf(label);
  assert.ok(at >= 0, `row "${label}" is on the page`);
  const start = html.lastIndexOf('<tr', at);
  const end = html.indexOf('</tr>', at);
  assert.ok(start >= 0 && end > at, `row "${label}" is inside a table row`);
  return html.slice(start, end + 5);
}

test('homepage exposes configured Pro checkout and the free installer', () => {
  assert.match(landingPage, /href="\/checkout\/pro"/);
  assert.match(landingPage, /__PRO_PRICE_DOLLARS__/);
  assert.match(landingPage, /__PRO_PRICE_LABEL__/);
  assert.match(landingPage, /href="#install"/);
  assert.doesNotMatch(visibleBodyText(landingPage), /\$499|Setup Sprint|Workflow Sprint/);
});

test('homepage navbar exposes paid-user Log in drawer and exchanges keys for an HttpOnly session cookie without browser storage', async () => {
  const os = require('node:os');
  const dashboardPage = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  assert.match(landingPage, /data-cta-id="nav_paid_login"[^>]*>Log in</);
  assert.match(landingPage, /id="paidLoginBar"/);
  assert.doesNotMatch(landingPage, /ProKey/);
  assert.doesNotMatch(dashboardPage, /ProKey/);
  assert.match(landingPage, /id="paidLoginKeyToggle"[^>]*>Have a Pro license key\?</);
  assert.match(landingPage, /id="paidLoginKeyPanel"\s+hidden\b/);
  assert.match(landingPage, /id="paidLoginKeyInput"/);
  assert.match(landingPage, /id="paidLoginSubmitBtn"/);
  assert.doesNotMatch(dashboardPage, /id="ssoGoogleBtn"/);
  assert.doesNotMatch(dashboardPage, /id="ssoAppleBtn"/);
  assert.doesNotMatch(dashboardPage, /Continue with Google SSO or Apple SSO/);
  assert.match(dashboardPage, /id="dashboardKeyToggle"[^>]*>Have a Pro license key\?</);
  assert.match(dashboardPage, /id="dashboardKeyPanel"\s+hidden\b/);
  assert.match(dashboardPage, /id="apiKey"/);
  assert.match(dashboardPage, /id="connectBtn"/);
  assert.match(dashboardPage, /id="getProBtn"[^>]*href="https:\/\/thumbgate\.ai\/pricing"/);
  assert.match(landingPage, /window\.tgSubmitPaidLogin/);
  assert.match(landingPage, /\/v1\/auth\/session/);
  assert.match(dashboardPage, /\/v1\/auth\/session/);
  // Only the non-sensitive "signed in" nav label may be stored; API keys never touch browser storage.
  assert.doesNotMatch(landingPage, /tg_paid_api_key|sessionStorage\.setItem/);
  assert.doesNotMatch(landingPage, /localStorage\.setItem\((?!AUTH_HINT_KEY,\s*label\))/);
  assert.match(landingPage, /AUTH_HINT_KEY\s*=\s*'tg_nav_auth_hint'/);
  assert.doesNotMatch(dashboardPage, /tg_paid_api_key|localStorage\.setItem\(['"]tg_paid|sessionStorage\.setItem\(['"]tg_paid/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-paid-auth-session-'));
  const savedEnv = {
    THUMBGATE_API_KEY: process.env.THUMBGATE_API_KEY,
    THUMBGATE_OPERATOR_KEY: process.env.THUMBGATE_OPERATOR_KEY,
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID,
    APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
    APPLE_KEY_ID: process.env.APPLE_KEY_ID,
    APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY,
  };
  process.env.THUMBGATE_API_KEY = 'tg_admin_test_secret_999';
  process.env.THUMBGATE_OPERATOR_KEY = 'tg_op_test_secret_888';
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  process.env.STRIPE_SECRET_KEY = '';
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.APPLE_CLIENT_ID;
  delete process.env.APPLE_TEAM_ID;
  delete process.env.APPLE_KEY_ID;
  delete process.env.APPLE_PRIVATE_KEY;

  const crypto = require('node:crypto');
  const { startServer, __test__: serverTestHooks } = require('../src/api/server');
  const handle = await startServer({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${handle.port}`;
  try {
    const initialRes = await fetch(`${origin}/v1/auth/session`);
    assert.equal(initialRes.status, 200);
    const initialBody = await initialRes.json();
    assert.equal(initialBody.authenticated, false);
    assert.deepEqual(initialBody.ssoProviders, { google: false, apple: false });

    // Unconfigured OAuth providers: buttons hidden on /dashboard and /, route returns 404 (never loopback 302 or cookie)
    const unconfiguredDashRes = await fetch(`${origin}/dashboard`);
    assert.equal(unconfiguredDashRes.status, 200);
    const unconfiguredDashHtml = await unconfiguredDashRes.text();
    assert.doesNotMatch(unconfiguredDashHtml, /ssoGoogleBtn|ssoAppleBtn/);
    assert.match(unconfiguredDashHtml, /id="apiKey"/);
    assert.match(unconfiguredDashHtml, /https:\/\/thumbgate\.ai\/pricing/);
    const dashAuthLinks = [...unconfiguredDashHtml.matchAll(/href="(\/[^"]*(?:auth|sso|oauth|login)[^"]*)"/gi)].map((m) => m[1]);
    for (const relHref of dashAuthLinks) {
      const linkProbe = await fetch(`${origin}${relHref}`, { redirect: 'manual' });
      const loc = linkProbe.headers.get('location') || '';
      assert.doesNotMatch(loc, /^\/dashboard\b/, `dashboard auth link ${relHref} must not redirect back to /dashboard`);
    }

    const unconfiguredHomeRes = await fetch(`${origin}/`);
    assert.equal(unconfiguredHomeRes.status, 200);
    const unconfiguredHomeHtml = await unconfiguredHomeRes.text();
    assert.doesNotMatch(unconfiguredHomeHtml, /googleCloudLoginLink|appleSsoLoginLink/);

    for (const p of ['google', 'apple', 'unsupported']) {
      const sso404 = await fetch(`${origin}/v1/cloud/sso/authorize?provider=${p}`, { redirect: 'manual' });
      assert.equal(sso404.status, 404);
      assert.equal(sso404.headers.get('location'), null);
      assert.equal(sso404.headers.get('set-cookie'), null);
    }

    // Configured Google + Apple OAuth providers: buttons shown only for configured IDs and redirect to real IdPs
    process.env.GOOGLE_CLIENT_ID = 'google-client-test.apps.googleusercontent.com';
    const googleOnlyDashHtml = await (await fetch(`${origin}/dashboard`)).text();
    assert.match(googleOnlyDashHtml, /id="ssoGoogleBtn"[\s\S]*?Continue with Google/);
    assert.doesNotMatch(googleOnlyDashHtml, /id="ssoAppleBtn"/);
    assert.ok(
      googleOnlyDashHtml.indexOf('id="ssoGoogleBtn"') < googleOnlyDashHtml.indexOf('id="dashboardKeyToggle"')
      && googleOnlyDashHtml.indexOf('id="dashboardKeyToggle"') < googleOnlyDashHtml.indexOf('id="apiKey"'),
      'dashboard Log in view must lead with Continue with Google before Have a Pro license key? and key input'
    );
    const googleOnlyHomeHtml = await (await fetch(`${origin}/`)).text();
    assert.match(googleOnlyHomeHtml, /id="googleCloudLoginLink"[\s\S]*?Continue with Google/);
    assert.doesNotMatch(googleOnlyHomeHtml, /id="appleSsoLoginLink"/);
    assert.ok(
      googleOnlyHomeHtml.indexOf('id="googleCloudLoginLink"') < googleOnlyHomeHtml.indexOf('id="paidLoginKeyToggle"')
      && googleOnlyHomeHtml.indexOf('id="paidLoginKeyToggle"') < googleOnlyHomeHtml.indexOf('id="paidLoginKeyInput"'),
      'home Log in bar must lead with Continue with Google before Have a Pro license key? and key input'
    );
    const google302 = await fetch(`${origin}/v1/cloud/sso/authorize?provider=google`, { redirect: 'manual' });
    assert.equal(google302.status, 302);
    assert.match(google302.headers.get('location') || '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    const googleJson = await (await fetch(`${origin}/v1/cloud/sso/authorize?provider=google&format=json`)).json();
    assert.equal(googleJson.mode, 'oauth_redirect');
    assert.equal((await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple`, { redirect: 'manual' })).status, 404);

    process.env.APPLE_CLIENT_ID = 'ai.thumbgate.web.test';
    const bothDashHtml = await (await fetch(`${origin}/dashboard`)).text();
    assert.match(bothDashHtml, /id="ssoGoogleBtn"[\s\S]*?Continue with Google/);
    assert.match(bothDashHtml, /id="ssoAppleBtn"[\s\S]*?Continue with Apple/);
    assert.ok(
      bothDashHtml.indexOf('id="ssoGoogleBtn"') < bothDashHtml.indexOf('id="ssoAppleBtn"')
      && bothDashHtml.indexOf('id="ssoAppleBtn"') < bothDashHtml.indexOf('id="dashboardKeyToggle"'),
      'dashboard must render Continue with Google first and Continue with Apple right after it'
    );
    const bothHomeHtml = await (await fetch(`${origin}/`)).text();
    assert.match(bothHomeHtml, /id="googleCloudLoginLink"[\s\S]*?Continue with Google/);
    assert.match(bothHomeHtml, /id="appleSsoLoginLink"[\s\S]*?Continue with Apple/);
    assert.ok(
      bothHomeHtml.indexOf('id="googleCloudLoginLink"') < bothHomeHtml.indexOf('id="appleSsoLoginLink"')
      && bothHomeHtml.indexOf('id="appleSsoLoginLink"') < bothHomeHtml.indexOf('id="paidLoginKeyToggle"'),
      'home Log in bar must render Continue with Google first and Continue with Apple right after it'
    );
    for (const relHref of [...bothDashHtml.matchAll(/href="(\/[^"]*(?:auth|sso|oauth|login)[^"]*)"/gi)].map((m) => m[1])) {
      const linkProbe = await fetch(`${origin}${relHref}`, { redirect: 'manual' });
      const loc = linkProbe.headers.get('location') || '';
      assert.doesNotMatch(loc, /^\/dashboard\b/, `configured dashboard auth link ${relHref} must not redirect back to /dashboard`);
    }
    const apple302 = await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple`, { redirect: 'manual' });
    assert.equal(apple302.status, 302);
    const appleAuthUrl = new URL(apple302.headers.get('location') || '');
    assert.equal(appleAuthUrl.origin, 'https://appleid.apple.com');
    assert.equal(appleAuthUrl.pathname, '/auth/authorize');
    assert.equal(appleAuthUrl.searchParams.get('response_mode'), 'form_post');
    assert.match(appleAuthUrl.searchParams.get('nonce') || '', /^nc_[a-f0-9]{32}$/);
    const appleRedirectUri = new URL(appleAuthUrl.searchParams.get('redirect_uri') || '');
    assert.equal(appleRedirectUri.protocol, 'https:');
    assert.equal(appleRedirectUri.pathname, '/v1/cloud/sso/apple/callback');
    assert.equal(appleRedirectUri.search, '');
    const appleJson = await (await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple&format=json`)).json();
    assert.equal(appleJson.mode, 'oauth_redirect');
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.APPLE_CLIENT_ID;

    // Google OIDC /v1/cloud/sso/callback end-to-end verification (bad state, missing code, token failure, wrong audience, expired/unverified, and happy path)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'google-test-kid-1', alg: 'RS256', use: 'sig' };
    const signTestIdToken = (claims, kid = 'google-test-kid-1') => {
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
      return `${h}.${p}.${sig}`;
    };
    process.env.GOOGLE_CLIENT_ID = 'google-client-test.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'google-secret-test-value';
    let lastGoogleSsoCookie = '';
    const issueFreshState = async () => {
      const authRes = await fetch(`${origin}/v1/cloud/sso/authorize?provider=google`, { redirect: 'manual' });
      lastGoogleSsoCookie = (authRes.headers.get('set-cookie') || '').split(';')[0];
      return new URL(authRes.headers.get('location')).searchParams.get('state');
    };
    const googleCbOpts = () => ({ redirect: 'manual', headers: lastGoogleSsoCookie ? { cookie: lastGoogleSsoCookie } : {} });

    // 1. Missing code -> 302 /dashboard?sso_error=missing_code (never 500)
    const missingCodeRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google`, { redirect: 'manual' });
    assert.equal(missingCodeRes.status, 302);
    assert.equal(missingCodeRes.headers.get('location'), '/dashboard?sso_error=missing_code');
    assert.equal(missingCodeRes.headers.get('set-cookie'), null);

    // 2. Bad state & upstream OAuth denial -> 302 /dashboard?sso_error=invalid_state / oauth_denied
    const badStateRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=auth_code_1&state=st_bad`, { redirect: 'manual' });
    assert.equal(badStateRes.status, 302);
    assert.equal(badStateRes.headers.get('location'), '/dashboard?sso_error=invalid_state');
    const deniedState = await issueFreshState();
    const deniedRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&error=access_denied&state=${deniedState}`, googleCbOpts());
    assert.equal(deniedRes.status, 302);
    assert.equal(deniedRes.headers.get('location'), '/dashboard?sso_error=oauth_denied');
    const unsupportedCb = await fetch(`${origin}/v1/cloud/sso/callback?provider=apple&code=x&state=y`, { redirect: 'manual' });
    assert.equal(unsupportedCb.headers.get('location'), '/dashboard?sso_error=unsupported_provider');

    // 3. Token exchange failure -> 302 /dashboard?sso_error=token_exchange_failed
    serverTestHooks.setGoogleOAuthFetchForTests(async (url) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      }
      return { ok: true, status: 200, json: async () => ({ keys: [publicJwk] }) };
    });
    const failState = await issueFreshState();
    const tokenFailRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=bad_code&state=${failState}`, googleCbOpts());
    assert.equal(tokenFailRes.status, 302);
    assert.equal(tokenFailRes.headers.get('location'), '/dashboard?sso_error=token_exchange_failed');
    // Replaying consumed state must fail closed
    const replayFailRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=bad_code&state=${failState}`, googleCbOpts());
    assert.equal(replayFailRes.headers.get('location'), '/dashboard?sso_error=invalid_state');

    // 4. Wrong audience, invalid issuer, expired token, and unverified email -> 302 /dashboard?sso_error=<reason>
    const nowSec = Math.floor(Date.now() / 1000);
    let capturedTokenPostBody = '';
    const mockGoogleJwt = (jwt) => serverTestHooks.setGoogleOAuthFetchForTests(async (url, opts) => (
      String(url) === 'https://oauth2.googleapis.com/token'
        ? (capturedTokenPostBody = String(opts?.body || ''), { ok: true, status: 200, json: async () => ({ access_token: 'ya29.test', id_token: jwt }) })
        : { ok: true, status: 200, json: async () => ({ keys: [publicJwk] }) }
    ));
    const invalidCases = [
      [{ iss: 'https://accounts.google.com', aud: 'other-app.apps.googleusercontent.com', exp: nowSec + 300, email: 'user@example.com', email_verified: true, sub: 'sub_1' }, 'wrong_audience'],
      [{ iss: 'https://evil.example.com', aud: 'google-client-test.apps.googleusercontent.com', exp: nowSec + 300, email: 'user@example.com', email_verified: true, sub: 'sub_1' }, 'invalid_issuer'],
      [{ iss: 'accounts.google.com', aud: 'google-client-test.apps.googleusercontent.com', exp: nowSec - 10, email: 'user@example.com', email_verified: true, sub: 'sub_1' }, 'expired_token'],
      [{ iss: 'accounts.google.com', aud: 'google-client-test.apps.googleusercontent.com', exp: nowSec + 300, email: 'user@example.com', email_verified: false, sub: 'sub_1' }, 'unverified_email'],
    ];
    for (const [claims, expected] of invalidCases) {
      mockGoogleJwt(signTestIdToken(claims));
      const st = await issueFreshState();
      const r = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=code_ok&state=${st}`, googleCbOpts());
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), `/dashboard?sso_error=${expected}`);
      assert.equal(r.headers.get('set-cookie'), null);
    }

    // 5a. Unsubscribed Google user -> authenticated: true, tier: 'Free' (never Pro!), /v1/feedback/stats denied
    const { provisionApiKey } = require('../scripts/billing');
    const makeUserJwt = (email, sub) => signTestIdToken({
      iss: 'https://accounts.google.com',
      aud: 'google-client-test.apps.googleusercontent.com',
      exp: nowSec + 600,
      email,
      email_verified: true,
      sub,
    });
    mockGoogleJwt(makeUserJwt('stranger@gmail.com', 'google_stranger_001'));
    const freeSt = await issueFreshState();
    const freeCbRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=valid_google_code&state=${freeSt}`, googleCbOpts());
    assert.equal(freeCbRes.status, 302);
    assert.equal(freeCbRes.headers.get('location'), '/dashboard');
    assert.match(capturedTokenPostBody, /code=valid_google_code/);
    assert.match(capturedTokenPostBody, /client_secret=google-secret-test-value/);
    const freeCookiePair = (freeCbRes.headers.get('set-cookie') || '').split(';')[0];
    const freeSessionCheck = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: freeCookiePair } })).json();
    assert.equal(freeSessionCheck.authenticated, true);
    assert.equal(freeSessionCheck.tier, 'Free');
    assert.equal(freeSessionCheck.ssoProvider, 'google');
    assert.equal(freeSessionCheck.ssoEmail, 'stranger@gmail.com');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: freeCookiePair } })).status, 401);

    // 5c. Owner email without paid entitlement stays Free via Google SSO alone
    mockGoogleJwt(makeUserJwt('iganapolsky@gmail.com', 'google_owner_unpaid'));
    const ownerSt = await issueFreshState();
    const ownerCbRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=owner_code&state=${ownerSt}`, googleCbOpts());
    const ownerSession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: (ownerCbRes.headers.get('set-cookie') || '').split(';')[0] } })).json();
    assert.equal(ownerSession.authenticated, true);
    assert.equal(ownerSession.tier, 'Free');

    // 5b. Subscribed Google user who has shown the key -> tier 'Pro' and survives redeploy
    const showedKey = (issued, email) => require('../scripts/billing').linkKeyAccount(issued.key, serverTestHooks.hashDataIdentity('sso_free', email));
    showedKey(provisionApiKey('cus_paid_subscriber_1', { customerEmail: 'subscriber@thumbgate.ai', entitlementKind: 'subscription', subscriptionId: 'sub_live_test_1', source: 'stripe_webhook_checkout_completed' }), 'subscriber@thumbgate.ai');
    mockGoogleJwt(makeUserJwt('subscriber@thumbgate.ai', 'google_uid_sub_1'));
    const goodState = await issueFreshState();
    const goodCbRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=sub_google_code&state=${goodState}`, googleCbOpts());
    assert.equal(goodCbRes.status, 302);
    assert.equal(goodCbRes.headers.get('location'), '/dashboard');
    const ssoCookieHeader = goodCbRes.headers.get('set-cookie') || '';
    assert.match(ssoCookieHeader, /^thumbgate_auth_session=[a-f0-9]{64};.*HttpOnly.*Secure/);
    const ssoCookiePair = ssoCookieHeader.split(';')[0];
    const ssoSessionCheck = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: ssoCookiePair } })).json();
    assert.equal(ssoSessionCheck.authenticated, true);
    assert.equal(ssoSessionCheck.tier, 'Pro');
    assert.equal(ssoSessionCheck.ssoEmail, 'subscriber@thumbgate.ai');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: ssoCookiePair } })).status, 200);
    serverTestHooks.clearInMemoryAuthSessionsForTests();
    const persistedSessionCheck = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: ssoCookiePair } })).json();
    assert.equal(persistedSessionCheck.tier, 'Pro');
    assert.equal((await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: freeCookiePair } })).json()).tier, 'Free');
    const rawSessionFile = fs.readFileSync(path.join(tmpDir, 'auth-sessions.json'), 'utf8');
    assert.doesNotMatch(rawSessionFile, /tg_|thumbgate_auth_session|google-secret-test-value/);
    for (const storedKey of Object.keys(JSON.parse(rawSessionFile))) assert.match(storedKey, /^[a-f0-9]{64}$/);
    const replayGoodState = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=sub_google_code&state=${goodState}`, googleCbOpts());
    assert.equal(replayGoodState.headers.get('location'), '/dashboard?sso_error=invalid_state');
    const unboundGoogleState = await issueFreshState();
    const unboundGoogleRes = await fetch(`${origin}/v1/cloud/sso/callback?provider=google&code=sub_google_code&state=${unboundGoogleState}`, { redirect: 'manual' });
    assert.equal(unboundGoogleRes.headers.get('location'), '/dashboard?sso_error=invalid_state');
    serverTestHooks.setGoogleOAuthFetchForTests(null);
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;

    // Apple Sign-In POST /v1/cloud/sso/apple/callback end-to-end verification (local EC key, ES256 client_secret, JWKS verify, 303 cookie, Free vs Pro, and error cases)
    const appleClientKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const applePrivatePemEscaped = appleClientKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');
    const appleIdpKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const wrongAppleIdpKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const appleIdpJwk = { ...appleIdpKeyPair.publicKey.export({ format: 'jwk' }), kid: 'apple-jwks-ec-1', alg: 'ES256', use: 'sig' };
    const signAppleIdToken = (claims, key = appleIdpKeyPair.privateKey, kid = 'apple-jwks-ec-1') => {
      const h = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid })).toString('base64url');
      const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const s = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return `${h}.${p}.${s}`;
    };
    const postAppleForm = (fields, extraHeaders = { origin: 'https://appleid.apple.com' }) => fetch(`${origin}/v1/cloud/sso/apple/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...extraHeaders },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    });
    assert.equal((await fetch(`${origin}/v1/cloud/sso/apple/callback`, { redirect: 'manual' })).status, 405);

    process.env.APPLE_CLIENT_ID = 'ai.thumbgate.web.test';
    const issueAppleAuth = async () => {
      const r = await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple`, { redirect: 'manual' });
      const u = new URL(r.headers.get('location'));
      return { state: u.searchParams.get('state'), nonce: u.searchParams.get('nonce'), redirectUri: u.searchParams.get('redirect_uri') };
    };

    // A1. Missing env (APPLE_TEAM_ID / APPLE_KEY_ID / APPLE_PRIVATE_KEY absent) -> 303 sso_not_configured
    const missingEnvAuth = await issueAppleAuth();
    const missingEnvRes = await postAppleForm({ code: 'apple_code_env', state: missingEnvAuth.state });
    assert.equal(missingEnvRes.status, 303);
    assert.equal(missingEnvRes.headers.get('location'), '/dashboard?sso_error=sso_not_configured');
    assert.equal(missingEnvRes.headers.get('set-cookie'), null);

    process.env.APPLE_TEAM_ID = 'TEAM99TEST';
    process.env.APPLE_KEY_ID = 'KEY88TEST1';
    process.env.APPLE_PRIVATE_KEY = applePrivatePemEscaped;

    // A2. Bad state, missing code, and oauth_denied -> 303 error redirects
    const appleBadStateRes = await postAppleForm({ code: 'apple_code_1', state: 'st_wrong_apple' });
    assert.equal(appleBadStateRes.status, 303);
    assert.equal(appleBadStateRes.headers.get('location'), '/dashboard?sso_error=invalid_state');
    const appleNoCode = await issueAppleAuth();
    assert.equal((await postAppleForm({ state: appleNoCode.state })).headers.get('location'), '/dashboard?sso_error=missing_code');
    const appleDenied = await issueAppleAuth();
    assert.equal((await postAppleForm({ error: 'user_cancelled_authorize', state: appleDenied.state })).headers.get('location'), '/dashboard?sso_error=oauth_denied');

    let nextAppleIdToken = '';
    let verifiedClientSecretClaims = null;
    let capturedAppleTokenParams = null;
    serverTestHooks.setAppleOAuthFetchForTests(async (url, opts) => {
      if (String(url) === 'https://appleid.apple.com/auth/token') {
        capturedAppleTokenParams = new URLSearchParams(String(opts?.body || ''));
        const csParts = (capturedAppleTokenParams.get('client_secret') || '').split('.');
        assert.equal(csParts.length, 3);
        const csHeader = JSON.parse(Buffer.from(csParts[0], 'base64url').toString('utf8'));
        const csPayload = JSON.parse(Buffer.from(csParts[1], 'base64url').toString('utf8'));
        assert.equal(csHeader.alg, 'ES256');
        assert.equal(csHeader.kid, 'KEY88TEST1');
        assert.equal(
          crypto.verify('sha256', Buffer.from(`${csParts[0]}.${csParts[1]}`), { key: appleClientKeyPair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(csParts[2], 'base64url')),
          true,
        );
        verifiedClientSecretClaims = csPayload;
        return { ok: true, status: 200, json: async () => ({ access_token: 'apple_at_1', id_token: nextAppleIdToken }) };
      }
      assert.equal(String(url), 'https://appleid.apple.com/auth/keys');
      return { ok: true, status: 200, json: async () => ({ keys: [appleIdpJwk] }) };
    });

    // A3. Bad signature, wrong aud, expired token, invalid issuer, and mismatched nonce -> 303 error redirects, no cookie
    const badSigAuth = await issueAppleAuth();
    nextAppleIdToken = signAppleIdToken({
      iss: 'https://appleid.apple.com',
      aud: 'ai.thumbgate.web.test',
      exp: nowSec + 600,
      nonce: badSigAuth.nonce,
      email: 'user@privaterelay.appleid.com',
      email_verified: 'true',
      sub: 'apple_sub_bad_sig',
    }, wrongAppleIdpKeyPair.privateKey);
    const badSigRes = await postAppleForm({ code: 'code_badsig', state: badSigAuth.state });
    assert.equal(badSigRes.status, 303);
    assert.equal(badSigRes.headers.get('location'), '/dashboard?sso_error=invalid_signature');
    assert.equal(badSigRes.headers.get('set-cookie'), null);

    const appleInvalidCases = [
      [(n) => ({ iss: 'https://appleid.apple.com', aud: 'com.other.service', exp: nowSec + 600, nonce: n, email: 'u@icloud.com', email_verified: 'true', sub: 's1' }), 'wrong_audience'],
      [(n) => ({ iss: 'https://appleid.apple.com', aud: 'ai.thumbgate.web.test', exp: nowSec - 30, nonce: n, email: 'u@icloud.com', email_verified: 'true', sub: 's1' }), 'expired_token'],
      [(n) => ({ iss: 'https://evil.example.com', aud: 'ai.thumbgate.web.test', exp: nowSec + 600, nonce: n, email: 'u@icloud.com', email_verified: 'true', sub: 's1' }), 'invalid_issuer'],
      [() => ({ iss: 'https://appleid.apple.com', aud: 'ai.thumbgate.web.test', exp: nowSec + 600, nonce: 'nc_tampered', email: 'u@icloud.com', email_verified: 'true', sub: 's1' }), 'invalid_nonce'],
    ];
    for (const [buildClaims, expectedErr] of appleInvalidCases) {
      const a = await issueAppleAuth();
      nextAppleIdToken = signAppleIdToken(buildClaims(a.nonce));
      const r = await postAppleForm({ code: 'code_invalid_claim', state: a.state });
      assert.equal(r.status, 303);
      assert.equal(r.headers.get('location'), `/dashboard?sso_error=${expectedErr}`);
      assert.equal(r.headers.get('set-cookie'), null);
    }

    // A4. Good sign-in: Free private-relay user on first sign-in (with `user` JSON) -> 303 + SameSite=Lax cookie + sso_free
    const freeAppleAuth = await issueAppleAuth();
    nextAppleIdToken = signAppleIdToken({
      iss: 'https://appleid.apple.com',
      aud: 'ai.thumbgate.web.test',
      exp: nowSec + 600,
      nonce: freeAppleAuth.nonce,
      email: 'relay-free-1@privaterelay.appleid.com',
      email_verified: 'true',
      is_private_email: 'true',
      sub: '001122.free_relay_user',
    });
    const freeAppleRes = await postAppleForm({
      code: 'valid_apple_code_free',
      state: freeAppleAuth.state,
      id_token: nextAppleIdToken,
      user: JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' }, email: 'subscriber@thumbgate.ai' }),
    });
    assert.equal(freeAppleRes.status, 303);
    assert.equal(freeAppleRes.headers.get('location'), '/dashboard');
    assert.equal(verifiedClientSecretClaims.iss, 'TEAM99TEST');
    assert.equal(verifiedClientSecretClaims.sub, 'ai.thumbgate.web.test');
    assert.equal(verifiedClientSecretClaims.aud, 'https://appleid.apple.com');
    assert.ok(verifiedClientSecretClaims.exp > verifiedClientSecretClaims.iat && (verifiedClientSecretClaims.exp - verifiedClientSecretClaims.iat) <= 180 * 86400);
    assert.equal(capturedAppleTokenParams.get('redirect_uri'), freeAppleAuth.redirectUri);
    const freeAppleCookieHeader = freeAppleRes.headers.get('set-cookie') || '';
    assert.match(freeAppleCookieHeader, /^thumbgate_auth_session=[a-f0-9]{64};.*SameSite=Lax.*HttpOnly.*Secure/);
    const freeAppleCookie = freeAppleCookieHeader.split(';')[0];
    const freeAppleSession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: freeAppleCookie } })).json();
    assert.equal(freeAppleSession.authenticated, true);
    assert.equal(freeAppleSession.tier, 'Free');
    assert.equal(freeAppleSession.ssoProvider, 'apple');
    assert.equal(freeAppleSession.ssoEmail, 'relay-free-1@privaterelay.appleid.com');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: freeAppleCookie } })).status, 401);

    // Replaying consumed Apple state must fail closed
    assert.equal((await postAppleForm({ code: 'valid_apple_code_free', state: freeAppleAuth.state })).headers.get('location'), '/dashboard?sso_error=invalid_state');

    // A5. Subscribed Apple private-relay user who has shown the key -> tier 'Pro' and survives redeploy
    showedKey(provisionApiKey('cus_paid_apple_relay_1', {
      customerEmail: 'relay-pro@privaterelay.appleid.com',
      entitlementKind: 'subscription',
      subscriptionId: 'sub_apple_live_1',
      source: 'stripe_webhook_checkout_completed',
    }), 'relay-pro@privaterelay.appleid.com');
    const proAppleAuth = await issueAppleAuth();
    nextAppleIdToken = signAppleIdToken({
      iss: 'https://appleid.apple.com',
      aud: 'ai.thumbgate.web.test',
      exp: nowSec + 600,
      nonce: proAppleAuth.nonce,
      email: 'relay-pro@privaterelay.appleid.com',
      email_verified: true,
      is_private_email: true,
      sub: '001122.pro_relay_user',
    });
    const proAppleRes = await postAppleForm({ code: 'valid_apple_code_pro', state: proAppleAuth.state });
    assert.equal(proAppleRes.status, 303);
    const proAppleCookie = (proAppleRes.headers.get('set-cookie') || '').split(';')[0];
    serverTestHooks.clearInMemoryAuthSessionsForTests();
    const proAppleSession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: proAppleCookie } })).json();
    assert.equal(proAppleSession.authenticated, true);
    assert.equal(proAppleSession.tier, 'Pro');
    assert.equal(proAppleSession.ssoProvider, 'apple');
    assert.equal(proAppleSession.ssoEmail, 'relay-pro@privaterelay.appleid.com');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: proAppleCookie } })).status, 200);

    // A6. Login CSRF protection: cross-site non-Apple Origin and missing Origin must fail closed with 303 invalid_origin
    const evilOriginAuth = await issueAppleAuth();
    const evilOriginRes = await postAppleForm({ code: 'attacker_code', state: evilOriginAuth.state }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    assert.equal(evilOriginRes.status, 303);
    assert.equal(evilOriginRes.headers.get('location'), '/dashboard?sso_error=invalid_origin');
    assert.equal(evilOriginRes.headers.get('set-cookie'), null);
    const noOriginAuth = await issueAppleAuth();
    const noOriginRes = await fetch(`${origin}/v1/cloud/sso/apple/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'attacker_code', state: noOriginAuth.state }).toString(),
      redirect: 'manual',
    });
    assert.equal(noOriginRes.status, 303);
    assert.equal(noOriginRes.headers.get('location'), '/dashboard?sso_error=invalid_origin');

    serverTestHooks.setAppleOAuthFetchForTests(null);
    delete process.env.APPLE_CLIENT_ID;
    delete process.env.APPLE_TEAM_ID;
    delete process.env.APPLE_KEY_ID;
    delete process.env.APPLE_PRIVATE_KEY;
    const badJsonRes = await fetch(`${origin}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    assert.equal(badJsonRes.status, 400);

    const methodNotAllowedRes = await fetch(`${origin}/v1/auth/session`, { method: 'PUT' });
    assert.equal(methodNotAllowedRes.status, 405);

    const invalidRes = await fetch(`${origin}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'wrong_key' }),
    });
    assert.equal(invalidRes.status, 401);
    assert.equal(invalidRes.headers.get('set-cookie'), null);

    const loginRes = await fetch(`${origin}/v1/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'tg_op_test_secret_888' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /^thumbgate_auth_session=[a-f0-9]{64};/);
    assert.match(setCookie, /\bHttpOnly\b/);
    assert.match(setCookie, /\bSecure\b/);
    assert.match(setCookie, /\bSameSite=Lax\b/);
    assert.ok(!setCookie.includes('tg_op_test_secret_888'), 'raw key must never appear in Set-Cookie');

    const cookiePair = setCookie.split(';')[0];
    const checkRes = await fetch(`${origin}/v1/auth/session`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(checkRes.status, 200);
    const checkBody = await checkRes.json();
    assert.equal(checkBody.authenticated, true);
    assert.equal(checkBody.tier, 'Enterprise');

    const statsRes = await fetch(`${origin}/v1/feedback/stats`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(statsRes.status, 200);

    const logoutRes = await fetch(`${origin}/v1/auth/session`, {
      method: 'DELETE',
      headers: { cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') || '', /\bMax-Age=0\b/);

    const afterLogoutRes = await fetch(`${origin}/v1/feedback/stats`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(afterLogoutRes.status, 401);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('visible text filtering consumes the complete script and style end tags', () => {
  const html = '<body>shown<script>hidden</script\t\n data-test>after<style>hidden</style extra>done</body>';
  assert.equal(visibleBodyText(html), 'shown after done');
});

test('homepage keeps conversion noise off while offering both paid paths', () => {
  assert.match(landingPage, /href="\/checkout\/pro"/);
  assert.doesNotMatch(landingPage, /Enterprise pilot|newsletter/i);
  assert.doesNotMatch(landingPage, /offer-router|sticky-cta|buyer-intent\.js|revenue-assist-panel/i);
  assert.match(landingPage, /<body data-revenue-assist="off">/);
});

test('homepage names the installers that ship', () => {
  const installPage = fs.readFileSync(path.join(__dirname, '..', 'public', 'install.html'), 'utf8');
  assert.match(landingPage, /aria-label="Install ThumbGate for other AI tools"/);
  assert.match(landingPage, /\/plugin marketplace add IgorGanapolsky\/ThumbGate/);
  assert.match(landingPage, /\/plugin install thumbgate@thumbgate-marketplace/);
  assert.match(landingPage, /thumbgate init --agent claude/);
  // One recommended path on the homepage (Igor's second review); every other agent's installer lives on /install.
  for (const agent of ['cursor', 'codex']) assert.match(installPage, new RegExp(`init --agent ${agent}`));
  assert.doesNotMatch(landingPage, /Cursor Marketplace listing is not live/);
  assert.doesNotMatch(landingPage, /thumbgate@1\.39\.0 init/);
  assert.doesNotMatch(landingPage, /Muse/);
  assert.match(installPage, /init --agent claude/);
  assert.doesNotMatch(installPage, /submission|Marketplace Plugin Not Found|PENDING|BLOCKED/, 'the install page carries no distribution-workflow notes');
  assert.match(installPage, /hermes-gate/);
  assert.match(installPage, /grok mcp add thumbgate/);
  assert.match(installPage, /id="grok"/);
  assert.match(installPage, /id="hermes"/);
});

test('homepage stays human-scannable instead of becoming a product monorepo', () => {
  const visibleText = visibleBodyText(landingPage);
  const words = visibleText.split(/\s+/).filter(Boolean);
  const h2Count = (landingPage.match(/<h2\b/g) || []).length;
  const h3Count = (landingPage.match(/<h3\b/g) || []).length;

  // 1450: the Claude-first rework adds the 3-step loop, the hooks comparison and Why Pro (16 Nov 2026).
  // 1520: catastrophic commands are denied by default, which the page now has to say (18 Nov 2026).
  // 1550: the coverage tables now say Cursor shell commands are denied, other Cursor tools advisory (24 Nov 2026).
  // 1640: the proof-before-claim section and its coverage row say what the deploy-proof Stop gate does and does not catch (25 Nov 2026).
  // 1645: the hero line says the enforcement path needs no cloud, matching the README and tests/enforcement-path-offline.test.js (25 Nov 2026).
  // 1745: the hero shows the real 1.45.1 thumbs-down hold transcript, and the deny list and coverage table add terraform destroy, kubectl delete, aws s3 rm and the hold row (25 Nov 2026).
  // 1775: the install block adds a one-paste setup prompt for Claude Code next to the command (26 Nov 2026).
  // 1810: one sentence says checks after the agent finishes find the damage late while ThumbGate decides before the command runs, with the limits kept (26 Nov 2026).
  // 1820: one line under the install block links the free video course (27 Nov 2026).
  // 2030: the compact "What stays under your control" table (what runs locally, what is sent, free and Pro, what is not protected); main was already at 1854 after the "You own the rules" line (27 Nov 2026).
  // 2170: the coverage table, agent note and the thumbs-down row is generated from config/product-facts.json; the next PR halves the page (1 Dec 2026).
  // 2500 (limits shown above each install action, 11 Dec 2026); 2450 (open-in-app install buttons for Claude and Grok Build, 11 Dec 2026); 2400 (Grok Build tab added 11 Dec 2026); 2340: three install tabs repeat their steps by design, and the fixes sit in a collapsed block (11 Dec 2026); 2340 adds the scope step and an honest desktop tab.
  // 2700: version checks and exact block-test commands (2600, 12 Dec 2026), then the three-session learning demo replaces the rm -rf demo (12 Dec 2026). 2800: the 45-second learning video block joined the three-session demo (12 Dec 2026); 2850: one measured-results line linking the benchmark (12 Dec 2026). 2950: five-step "How the system improves" list (12 Dec 2026). 2980: replay and rules-page links (12 Dec 2026). 3040: the static three-session cards became a clickable teach-it demo with its buttons, plus the real foresight output (12 Dec 2026).
  // 3280: the Security model section (deterministic enforcement outside the model, denied and warned lists, out of scope, Team policy, link to the public gap tracker), 15 Dec 2026.
  // 3080: the hero install box with the visible command, a check button and the overrides note (0da453b, 14 Dec 2026).
  // 3290: the Cursor and Codex tabs install from the GitHub release instead of npm, which still serves 1.93.0 (20 Dec 2026).
  // 3450: Why-not-CLAUDE.md comparison + blocked-first hero (20 Dec 2026 audit).
  // 21 Dec 2026: the hero's BLOCKED terminal is HTML text (was a video still), so it counts; the cap stays at 3450.
  // 3460: the hero adds a one-line Get Pro primary button (21 Dec 2026). 3480: a short phone-only subhead and a details link (22 Dec 2026). 3490: phone-only two-step thumbs-down to rule strip (22 Dec 2026). 3495: the free line names the supported agents. 3500: phone-only "Send this to my computer" button (22 Dec 2026). 3505: the hero agent picker replaces the single Claude command (24 Dec 2026). 3530: the labelled 22-second teaser under the setup card (24 Dec 2026).
  // 3700: five plain answers under the hero (where to type thumbs down, who sees the warning, which AI tools, cost, where it is kept) (24 Dec 2026).
  // 3900: compact Local Experiment 3/4 + 4/4 proof cards + measured hook latency on top of #6979/#6991 main (3882 words, 25 Dec 2026).
  // 4000: the Without/With labels, four proof tiles, three trust promises and Self-tested labels (AGENT-4456, 27 Dec 2026).
  // 4350: the example pills, legend, video steps and mid-page install band (AGENT-4460, 27 Dec 2026).
  assert.ok(words.length <= 4350,`visible homepage is ${words.length} words`);
  // Versions on the page must be the released one, so a hand-typed one cannot go stale. "New in X" says when a
  // feature arrived, so it is history, not the current version.
  const { version } = require('../package.json');
  const current = landingPage.replace(/New in \d+\.\d+\.\d+/g, 'New in');
  const shown = [...current.matchAll(/(?:thumbgate[ @-]v?|\bv|\bversion" content=")(\d+\.\d+\.\d+)/gi)].map((m) => m[1]);
  assert.ok(shown.length >= 2, 'the page still names the released version (meta and footer)');
  assert.deepEqual([...new Set(shown)], [version], `homepage names ${shown.join(', ')}; released is ${version}`);
  // 9 H2s: the Security model section joined the page on 15 Dec 2026.
  assert.ok(h2Count <= 10, `homepage has ${h2Count} H2 headings`);
  assert.ok(h3Count <= 10, `homepage has ${h3Count} H3 headings`);
  for (const jargon of ['Thompson Sampling', 'DPO', 'LanceDB', 'ContextFS', 'MemAlign', 'FTS5']) {
    // DPO may appear in Pro bullets intentionally — only ban heavy infra jargon
    if (jargon === 'DPO') continue;
    assert.doesNotMatch(visibleText, new RegExp(jargon, 'i'));
  }
});

test('homepage explains the product first and keeps demonstrations below the correction example', () => {
  const intro = landingPage.slice(
    landingPage.indexOf('<!-- HERO -->'),
    landingPage.indexOf('</section>', landingPage.indexOf('<!-- HERO -->'))
  );
  const aboveDeepDive = landingPage.slice(
    landingPage.indexOf('<!-- HERO -->'),
    landingPage.indexOf('id="deep-dive"')
  );
  const setupBlock = landingPage.slice(
    landingPage.indexOf('id="choose-assistant"'),
    landingPage.indexOf('<!-- QUICK SETUP -->')
  );
  assert.match(intro, /Safety brake for your AI assistant<\/p>/);
  assert.match(intro, /<h1>Know when your AI makes a mistake\. Know how to fix it\.<\/h1>/);
  assert.match(intro, /ThumbGate watches supported AI assistants on your computer/);
  assert.match(intro, /stops known destructive actions[\s\S]*remembers your corrections/);
  assert.match(intro, /hero-lede-short">Stops destructive AI actions/);
  assert.match(intro, /href="#choose-assistant" data-cta-id="hero_install_free">Install free/);
  assert.equal((intro.match(/<(a|button)\b/g) || []).length, 1);
  assert.doesNotMatch(intro, /href="\/(play|demo)"|every correction|one lunch|pays for a year|full coverage/i);
  assert.doesNotMatch(aboveDeepDive, /Claude Code|Grok Build|\bCodex\b|\bKiro\b|\bGemini\b|\bCursor\b|\bcoding\b/i, 'developer tool names and coding stay inside For Engineers');
  assert.match(setupBlock, /Free keeps your first 3 rules active[\s\S]*Pro \(\$__PRO_PRICE_DOLLARS__\/mo\)/);
  // Hank feedback regression guards: no game card, cartoon mascots, "sticky note", npm/npx, cursor-marketplace, or score-level motifs.
  assert.doesNotMatch(intro, /mr-thumbs\.jpg|hero_play_game|Play the 1-minute game|hero-story|sticky note|\bcoding\b/i);
  assert.doesNotMatch(visibleBodyText(landingPage).split("grok plugin install 'IgorGanapolsky/ThumbGate#plugins/cursor-marketplace' --trust").join(''), /\bnpm publish\b|\bnpx thumbgate\b|cursor-marketplace|not available today|\b3 \/ 4\b|\b4 \/ 4\b/i);
  assert.match(landingPage, /id="deep-dive"[\s\S]*For Engineers · Technical Deep Dive/);
  assert.match(landingPage, /href="\/play"[^>]*>Interactive demonstration</);
  assert.match(landingPage, /\.faq-q \{ color: var\(--green\); \}/);
  assert.equal((setupBlock.match(/class="button-primary"/g) || []).length, 1, 'one primary CTA in the setup block');
  assert.match(setupBlock, /class="button-primary" href="\/checkout\/pro" data-cta-id="hero_pro_checkout"/, 'the paid setup button leads to checkout');
  assert.match(intro, /data-cta-id="hero_install_free"/);
  const answers = landingPage.slice(landingPage.indexOf('<section id="answers"'), landingPage.indexOf('<section id="problems"'));
  assert.match(answers, /blocks the reset[\s\S]*Change only the menu[\s\S]*thumbs down[\s\S]*warns your assistant by default[\s\S]*action can still run[\s\S]*does not undo past changes[\s\S]*href="\/play"/);
  assert.match(answers, /Admin override[\s\S]*Turn off[\s\S]*Delete/);
  const demonstration = fs.readFileSync(path.join(__dirname, '..', 'public', 'play.html'), 'utf8');
  assert.match(demonstration, /Start demonstration/);
  assert.doesNotMatch(demonstration, /\bgame\b|play-og\.png|beat me|score|sharp-eyed boss/i);
  assert.match(answers, /It cannot see inside web-only chat windows/, 'the explanation states where it does not reach');
  assert.doesNotMatch(landingPage, /self-improving (?:product|ThumbGate) loop|self-improving firewall/i);
  assert.doesNotMatch(landingPage, /even reworded|most rewordings/i, 'the hero must not promise what the coverage table says is not caught');
  assert.doesNotMatch(landingPage, /Claude Code will not run it again/i);
  assert.doesNotMatch(intro, /THUMBGATE_[A-Z_]+|permissionDecision|additionalContext/);
  assert.match(landingPage, /id="vgAgentTabs"/);
  assert.match(landingPage, /id="vgCopyForAgent"/);
  assert.ok(landingPage.indexOf('id="quick-setup"') > landingPage.indexOf('id="deep-dive"'), 'the technical setup card sits under For Engineers');
  assert.match(landingPage, /Other checks warn by default and deny in strict mode/, 'the strict-mode caveat stays under the coverage table');
  const freePlan = landingPage.slice(landingPage.indexOf('<article id="free-plan"'), landingPage.indexOf('</article>', landingPage.indexOf('<article id="free-plan"')));
  assert.match(freePlan, /The first 3 are active/, 'the 3-rule limit stays in the Free pricing card');
  assert.match(landingPage, /Advisory means it does not guarantee a stop/i);
});

test('homepage explains the execution loop in four concise steps', () => {
  const how = landingPage.slice(landingPage.indexOf('<section id="how-it-works">'), landingPage.indexOf('<section id="install">'));
  assert.ok(how.length > 0, 'how-it-works sits between the tester and the install steps');
  for (const step of ['Capture feedback', 'Remember locally', 'Review the rule', 'Check the next command']) assert.match(how, new RegExp(step));
  // Count the written steps only: the video chapter list and install band beside them have their own test (AGENT-4460).
  const steps = how.slice(0, how.indexOf('</ol>'));
  assert.ok(normalizeHtmlText(steps).split(/\s+/).length < 110, 'four steps, not an essay');
});

test('paid plan describes self-serve Pro features truthfully', () => {
  assert.match(landingPage, /Pro is about memory/);
  assert.doesNotMatch(landingPage, /Pro adds recall, dashboard, adapters/);
  assert.doesNotMatch(landingPage, /Delivery within two business days|order is refunded|managed implementation/);
});

test('enforcement promise distinguishes default denies from strict-mode blocks', () => {
  const coverage = landingPage.slice(landingPage.indexOf('<section id="coverage">'), landingPage.indexOf('<section id="faq">'));
  assert.match(coverageRow(coverage, '<code>git push --force</code>'), /<td>Denied<\/td><td>Denied<\/td><\/tr>$/);
  // Verdict rows are generated from config/product-facts.json (scripts/product-facts.js); pin the ones buyers ask about.
  // Since 4 Dec 2026 a rule learned from one thumbs-down warns by default (the env switch denies); strict mode denies.
  assert.match(coverageRow(coverage, 'A command you gave a thumbs-down, right after and each time it runs again'), /<\/th><td>Warning\. [^<]*<\/td><td>Denied[^<]*<\/td><\/tr>$/);
  assert.doesNotMatch(coverage, /In 1\.63\.0|From the next release/);
  assert.match(coverageRow(coverage, '<code>terraform destroy</code>'), /<td>Denied<\/td><td>Denied<\/td><\/tr>$/);
  assert.match(coverageRow(coverage, 'Other flagged actions'), /<td>Warning<\/td><td>Denied<\/td><\/tr>$/);
  assert.match(coverage, /Warning for common rewordings of a delete/);
  const testerIndex = landingPage.indexOf('id="preview-app"');
  assert.ok(testerIndex !== -1 && testerIndex < landingPage.indexOf('<section id="coverage">'), 'the in-browser tester comes before the coverage table');
});

test('FAQPage JSON-LD matches the four visible buyer questions', () => {
  const jsonLd = parseJsonLd(landingPage);
  const faqSchema = jsonLd.find((document) => document['@type'] === 'FAQPage');
  const visibleFaq = visibleFaqAnswers(landingPage);

  assert.ok(jsonLd.some((document) => document['@type'] === 'SoftwareApplication'));
  assert.ok(!jsonLd.some((document) => document['@type'] === 'Service'));
  assert.ok(faqSchema);
  assert.equal(faqSchema.mainEntity.length, 4);
  assert.equal(visibleFaq.size, 4);
  for (const entity of faqSchema.mainEntity) {
    const question = normalizeHtmlText(entity.name);
    const answer = normalizeHtmlText(entity.acceptedAnswer.text);
    assert.equal(visibleFaq.get(question), answer, `FAQ drift: ${question}`);
  }
});

test('checkout intent keeps first-party, Plausible, and optional GA4 telemetry', () => {
  assert.match(landingPage, /function sendFirstPartyTelemetry/);
  assert.match(landingPage, /\/v1\/telemetry\/ping/);
  assert.doesNotMatch(landingPage, /\/v1\/telemetry\/event/);
  assert.match(landingPage, /window\.plausible\('checkout_start'/);
  // begin_checkout fires once on /checkout/pro (scripts/ga-tag.js); the landing click is its own event.
  assert.match(landingPage, /sendGa4Event\('checkout_cta_click'/);
  assert.match(landingPage, /sendFirstPartyTelemetry\('checkout_start'/);
  assert.match(landingPage, /planId: 'pro'/);
  assert.match(landingPage, /const serverTelemetryCaptured = '__SERVER_TELEMETRY_CAPTURED__' === 'true'/);
});

test('homepage preserves brand, version, repository, and deployment placeholders', () => {
  assert.match(landingPage, /class="nav-logo"[^>]*>[\s\S]*src="\/assets\/brand\/thumbgate-mark-inline-v3\.svg"/);
  assert.match(landingPage, /<span class="logo-text">ThumbGate<\/span>/);
  assert.match(landingPage, /<link rel="icon"[^>]*href="\/thumbgate-icon\.png"/);
  assert.match(landingPage, /<meta name="thumbgate-version" content="\d+\.\d+\.\d+">/);
  // The footer shows the site build's version; only the hero badge (read live from npm) may say "npm".
  assert.match(landingPage, /MIT License · v\d+\.\d+\.\d+/);
  assert.doesNotMatch(landingPage, /MIT License · npm v/);
  assert.match(landingPage, /https:\/\/github\.com\/IgorGanapolsky\/ThumbGate/);
  assert.match(landingPage, /__GOOGLE_SITE_VERIFICATION_META__/);
  assert.match(landingPage, /__GA_BOOTSTRAP__/);
  assert.doesNotMatch(landingPage, /Math\.random\(/);
});

test('homepage keeps one Pro checkout card and a plain problems section', () => {
  assert.match(landingPage, /only warn unless you turn on strict mode/);
  assert.match(landingPage, /data-cta-placement="offers"/);
  assert.match(landingPage, /data-plan-id="pro"/);
  assert.match(landingPage, /scroll-margin-top: 92px/);
  assert.doesNotMatch(landingPage, /0\.4ms/);
  const problems = landingPage.slice(landingPage.indexOf('<section id="problems"'), landingPage.indexOf('id="deep-dive"'));
  const answers = landingPage.slice(landingPage.indexOf('<section id="answers"'), landingPage.indexOf('<section id="problems"'));
  assert.match(answers, /There is no button\. In your supported AI assistant, type "thumbs down:"/);
  assert.match(answers, /See supported assistants in For Engineers below/);
  assert.match(answers, /href="#choose-assistant"[^>]*>Install free</);
  assert.match(problems, /Stop repeating the same correction/);
  assert.match(problems, /href="\/for-business"/);
  assert.doesNotMatch(problems, /not available today/i);
});

test('THUMBGATE_OWNER_EMAILS grants Enterprise tier on Google and Apple SSO while leaving other emails unchanged', async () => {
  // Owner SSO entitlement check
  const crypto = require('node:crypto');
  const os = require('node:os');
  const { startServer, __test__: serverTestHooks } = require('../src/api/server');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-owner-pro-'));
  const prevEnv = {
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    THUMBGATE_API_KEY: process.env.THUMBGATE_API_KEY,
    THUMBGATE_OPERATOR_KEY: process.env.THUMBGATE_OPERATOR_KEY,
    THUMBGATE_OWNER_EMAILS: process.env.THUMBGATE_OWNER_EMAILS,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    _TEST_API_KEYS_PATH: process.env._TEST_API_KEYS_PATH,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID,
    APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
    APPLE_KEY_ID: process.env.APPLE_KEY_ID,
    APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY,
  };

  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  process.env.THUMBGATE_API_KEY = 'tg_admin_owner_test_key_01';
  process.env.THUMBGATE_OPERATOR_KEY = 'tg_op_owner_test_key_01';
  process.env.THUMBGATE_OWNER_EMAILS = '  IGanapolsky@gmail.com , igor.ganapolsky@icloud.com ';
  process.env.STRIPE_SECRET_KEY = '';
  process.env._TEST_API_KEYS_PATH = path.join(tmpDir, 'api-keys.json');
  process.env.GOOGLE_CLIENT_ID = 'google-client-owner-test.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'google-secret-owner-test';
  const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const googleJwk = { ...rsaPub.export({ format: 'jwk' }), kid: 'owner-google-kid', alg: 'RS256', use: 'sig' };
  const appleIdKeyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appleIdJwk = { ...appleIdKeyPair.publicKey.export({ format: 'jwk' }), kid: 'owner-apple-kid', alg: 'RS256', use: 'sig' };
  const appleClientKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  process.env.APPLE_CLIENT_ID = 'com.iganapolsky.thumbgate.web';
  process.env.APPLE_TEAM_ID = 'TEAM123456';
  process.env.APPLE_KEY_ID = 'KEY1234567';
  process.env.APPLE_PRIVATE_KEY = appleClientKeyPair.privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .replace(/\n/g, '\\n');

  let nextGoogleEmail = '';
  let nextAppleEmail = '';
  let nextAppleNonce = '';

  const signJwt = (privKey, kid, payload) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), privKey).toString('base64url');
    return `${header}.${body}.${sig}`;
  };

  serverTestHooks.setGoogleOAuthFetchForTests(async (url) => {
    if (String(url).includes('certs')) {
      return { ok: true, status: 200, json: async () => ({ keys: [googleJwk] }) };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = signJwt(rsaPriv, 'owner-google-kid', {
      iss: 'https://accounts.google.com',
      aud: process.env.GOOGLE_CLIENT_ID,
      sub: `google_${nextGoogleEmail}`,
      email: nextGoogleEmail,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    return { ok: true, status: 200, json: async () => ({ id_token: idToken }) };
  });

  serverTestHooks.setAppleOAuthFetchForTests(async (url) => {
    if (String(url).includes('/auth/keys')) {
      return { ok: true, status: 200, json: async () => ({ keys: [appleIdJwk] }) };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = signJwt(appleIdKeyPair.privateKey, 'owner-apple-kid', {
      iss: 'https://appleid.apple.com',
      aud: process.env.APPLE_CLIENT_ID,
      sub: `apple_${nextAppleEmail}`,
      email: nextAppleEmail,
      email_verified: 'true',
      nonce: nextAppleNonce,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    return { ok: true, status: 200, json: async () => ({ id_token: idToken }) };
  });

  const started = await startServer({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${started.port}`;

  try {
    const googleStart = await fetch(`${origin}/v1/cloud/sso/authorize?provider=google`, { redirect: 'manual' });
    const googleStateCookie = (googleStart.headers.get('set-cookie') || '').split(';')[0];
    const googleState = new URL(googleStart.headers.get('location')).searchParams.get('state');
    nextGoogleEmail = 'iganapolsky@gmail.com';
    const googleCb = await fetch(
      `${origin}/v1/cloud/sso/callback?provider=google&code=ok_owner_google&state=${googleState}`,
      { redirect: 'manual', headers: { cookie: googleStateCookie } },
    );
    assert.equal(googleCb.status, 302);
    const ownerGoogleCookie = (googleCb.headers.get('set-cookie') || '').split(';')[0];
    const ownerGoogleSession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: ownerGoogleCookie } })).json();
    assert.equal(ownerGoogleSession.authenticated, true);
    assert.equal(ownerGoogleSession.tier, 'Enterprise');
    assert.equal(ownerGoogleSession.ssoProvider, 'google');
    assert.equal(ownerGoogleSession.ssoEmail, 'iganapolsky@gmail.com');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: ownerGoogleCookie } })).status, 200);
    assert.equal((await fetch(`${origin}/v1/lessons/search?limit=5`, { headers: { cookie: ownerGoogleCookie } })).status, 200);
    assert.equal((await fetch(`${origin}/v1/search?q=*&limit=40&source=feedback`, { headers: { cookie: ownerGoogleCookie } })).status, 200);
    assert.equal((await fetch(`${origin}/v1/dashboard`, { headers: { cookie: ownerGoogleCookie } })).status, 200);

    const appleStart = await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple`, { redirect: 'manual' });
    const appleRedirectUrl = new URL(appleStart.headers.get('location'));
    const appleState = appleRedirectUrl.searchParams.get('state');
    nextAppleNonce = appleRedirectUrl.searchParams.get('nonce');
    nextAppleEmail = 'Igor.Ganapolsky@icloud.com';
    const appleCb = await fetch(`${origin}/v1/cloud/sso/apple/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://appleid.apple.com',
      },
      body: new URLSearchParams({ code: 'ok_owner_apple', state: appleState }).toString(),
    });
    assert.equal(appleCb.status, 303);
    const ownerAppleCookie = (appleCb.headers.get('set-cookie') || '').split(';')[0];
    serverTestHooks.clearInMemoryAuthSessionsForTests();
    const ownerAppleSession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: ownerAppleCookie } })).json();
    assert.equal(ownerAppleSession.authenticated, true);
    assert.equal(ownerAppleSession.tier, 'Enterprise');
    assert.equal(ownerAppleSession.ssoProvider, 'apple');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: ownerAppleCookie } })).status, 200);

    const relayStart = await fetch(`${origin}/v1/cloud/sso/authorize?provider=apple`, { redirect: 'manual' });
    const relayUrl = new URL(relayStart.headers.get('location'));
    nextAppleNonce = relayUrl.searchParams.get('nonce');
    nextAppleEmail = 'anon123@privaterelay.appleid.com';
    const relayCb = await fetch(`${origin}/v1/cloud/sso/apple/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://appleid.apple.com',
      },
      body: new URLSearchParams({ code: 'ok_relay_apple', state: relayUrl.searchParams.get('state') }).toString(),
    });
    const relayCookie = (relayCb.headers.get('set-cookie') || '').split(';')[0];
    const relaySession = await (await fetch(`${origin}/v1/auth/session`, { headers: { cookie: relayCookie } })).json();
    assert.equal(relaySession.authenticated, true);
    assert.equal(relaySession.tier, 'Free');
    assert.equal((await fetch(`${origin}/v1/feedback/stats`, { headers: { cookie: relayCookie } })).status, 401);

    const lessonsHtml = await (await fetch(`${origin}/lessons`)).text();
    assert.match(lessonsHtml, /projectFetch\('\/v1\/auth\/session',\s*\{\s*credentials:\s*'include'\s*\}\)/);
    assert.match(lessonsHtml, /resolveLessonsTierName/);
    assert.doesNotMatch(lessonsHtml, />Landing Page</);
    assert.match(lessonsHtml, /<a href="\/" class="nav-logo"/);
    assert.match(lessonsHtml, /aria-label="GitHub"/);
    const dashboardHtml = await (await fetch(`${origin}/dashboard`)).text();
    assert.doesNotMatch(dashboardHtml, />Landing Page</);
    assert.doesNotMatch(dashboardHtml, /<span class="logo-text">ThumbGate Dashboard<\/span>/);
    assert.match(dashboardHtml, /<a href="\/" class="nav-logo"/);
    assert.match(dashboardHtml, /aria-label="GitHub"/);
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'server.js'), 'utf8');
    assert.doesNotMatch(serverSource, />Landing Page</);
  } finally {
    serverTestHooks.setGoogleOAuthFetchForTests(null);
    serverTestHooks.setAppleOAuthFetchForTests(null);
    await new Promise((resolve) => started.server.close(resolve));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('signed-in app nav removes Landing Page link, links logo to /, and shares one header across /dashboard, /lessons, and /lessons/:id', async (t) => {
  const os = require('node:os');
  const { startServer } = require('../src/api/server');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-top-nav-'));
  const prevFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const prevApiKey = process.env.THUMBGATE_API_KEY;
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  process.env.THUMBGATE_API_KEY = 'tg_test_nav_key_123';
  t.after(() => {
    if (prevFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prevFeedbackDir;
    if (prevApiKey === undefined) delete process.env.THUMBGATE_API_KEY;
    else process.env.THUMBGATE_API_KEY = prevApiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(tmpDir, 'memory-log.jsonl'),
    `${JSON.stringify({
      id: 'mem_nav_test_1',
      title: 'MISTAKE: Keep top nav clean',
      content: 'Never duplicate logo home links with a redundant home anchor.',
      signal: 'down',
      timestamp: '2026-11-12T22:00:00.000Z',
    })}\n`,
    'utf8',
  );

  const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${origin}/v1/auth/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'tg_test_nav_key_123' }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookiePair.startsWith('thumbgate_auth_session='));

  const landingRes = await fetch(`${origin}/`, {
    headers: { cookie: cookiePair },
    redirect: 'manual',
  });
  assert.equal(landingRes.status, 200);
  assert.match(await landingRes.text(), /<title>ThumbGate/i);

  const [dashboardRes, lessonsRes, detailRes] = await Promise.all([
    fetch(`${origin}/dashboard`, { headers: { cookie: cookiePair } }),
    fetch(`${origin}/lessons`, { headers: { cookie: cookiePair } }),
    fetch(`${origin}/lessons/mem_nav_test_1`, { headers: { cookie: cookiePair } }),
  ]);
  assert.equal(dashboardRes.status, 200);
  assert.equal(lessonsRes.status, 200);
  assert.equal(detailRes.status, 200);

  const [dashboardHtml, lessonsHtml, detailHtml] = await Promise.all([
    dashboardRes.text(),
    lessonsRes.text(),
    detailRes.text(),
  ]);

  for (const [routeName, html] of [
    ['/dashboard', dashboardHtml],
    ['/lessons', lessonsHtml],
    ['/lessons/:id', detailHtml],
  ]) {
    assert.doesNotMatch(html, /Landing Page/, `${routeName} must not contain a Landing Page link`);
    assert.match(html, /<nav class="app-top-nav" aria-label="Primary navigation">/, `${routeName} must render shared app-top-nav`);
    assert.match(html, /<a href="\/" class="nav-logo" aria-label="ThumbGate home">/, `${routeName} logo must link to /`);
    assert.match(html, /<span class="logo-text">ThumbGate<\/span>/, `${routeName} must show clean ThumbGate wordmark`);
    assert.match(html, /class="nav-github"[^>]*aria-label="GitHub"/, `${routeName} must render GitHub icon link`);
  }
  assert.match(dashboardHtml, /<a href="\/dashboard" class="nav-tab active" aria-current="page">Dashboard<\/a>/);
  assert.doesNotMatch(
    dashboardHtml,
    /querySelectorAll\([^)]*a\[href="\/"\]/,
    'preserveProjectQueryParams must not rewrite href="/" links with ?project=',
  );
  assert.match(lessonsHtml, /<a href="\/lessons" class="nav-tab active" aria-current="page">Lessons<\/a>/);
  assert.match(detailHtml, /<a href="\/lessons" class="nav-tab active" aria-current="page">Lessons<\/a>/);
  // End shared app-top-nav assertions
});

test('homepage has one install path with a check and a way to remove it', () => {
  const install = landingPage.slice(landingPage.indexOf('<section id="install">'), landingPage.indexOf('<section id="coverage">'));
  const cliCommands = [...install.matchAll(/<code>([^<]*thumbgate init --agent \w+)<\/code>/g)].map(m => m[1]);
  assert.deepEqual(cliCommands.map(s => s.split(' ').pop()), ['claude', 'kiro', 'codex', 'gemini']);
  for (const cmd of cliCommands) {
    assert.match(cmd, /mktemp -d \/tmp\/thumbgate\.X+/);
    assert.match(cmd, /-o "\$d\/thumbgate-install\.sh" &amp;&amp; sh "\$d\/thumbgate-install\.sh"/);
  }
  assert.match(install, /\/plugin marketplace add IgorGanapolsky\/ThumbGate/);
  assert.match(install, /Restart Claude Code/);
  assert.match(install, /<code>claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate<\/code>/, 'terminal command is the first action');
  assert.match(install, /class="step-note app-limit"><strong>For:<\/strong> Claude Code in a terminal/, 'limits sit above the action');
  assert.match(install, /ThumbGate · Free/);
  assert.match(install, /\| thumbgate gate-check<\/code>/);
  assert.doesNotMatch(install, /\| npx thumbgate gate-check/);
  assert.match(install, /\/plugin uninstall thumbgate@thumbgate-marketplace/);
  assert.match(install, /<code>\/plugin marketplace add IgorGanapolsky\/ThumbGate<\/code>[\s\S]*<code>\/plugin install thumbgate@thumbgate-marketplace<\/code>[\s\S]*<code>\/reload-plugins<\/code>/, 'the plugin commands are the visible route, in order');
  // Claude Code focus (Igor, Dec 11): the plugin tab opens first and is the recommended route.
  // Outside audit (Igor, 11 Dec 2026): terminal and desktop are separate tabs, each with its own check and removal,
  // one sentence lets the agent do the install, and the Grok Build panel shows no Claude commands.
  assert.match(install, /<input type="radio" name="itab" id="itab-terminal" checked>/, 'the terminal tab opens first');
  const terminal = install.slice(install.indexOf('id="ipanel-terminal"'), install.indexOf('id="apanel-grok"'));
  const grok = install.slice(install.indexOf('id="apanel-grok"'));
  assert.match(terminal, /<code>claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate<\/code>/);
  assert.match(terminal, /<code>claude plugin list<\/code>/, 'terminal tab has its own check');
  assert.match(terminal, /<code>claude plugin uninstall thumbgate@thumbgate-marketplace<\/code>/, 'terminal tab has its own removal');
  // Igor, 12 Dec 2026: nothing labelled unverified. The desktop route is off the first screen until a real desktop run proves it.
  assert.doesNotMatch(install, /unverified|not tested yet|not verified/i, 'no unproven route on the install section');
  assert.doesNotMatch(install, /itab-desktop|ipanel-desktop/, 'no desktop tab');
  assert.match(install, /<code>\[GATE:force-push\] Force push blocked\.<\/code>/, 'the exact denial text is shown');
  assert.doesNotMatch(grok, /claude plugin|\/plugin |thumbgate-marketplace/, 'the Grok Build panel shows no Claude commands');
  assert.match(grok, /grok plugin list/);
  assert.match(install, /class="agent-ask"[\s\S]*Do not edit my projects\./, 'one sentence the user pastes into their agent');
  // Review, 12 Dec 2026: one path on screen. The step list is the no-script fallback, hidden once the setup card renders,
  // and the slash commands and install script sit under one "Other ways to install".
  assert.doesNotMatch(install, /Step-by-step instructions/);
  assert.match(landingPage, /#install \[data-ready\] ~ \.install-fallback \{ display: none; \}/);
  // The fallback must be a later sibling of the setup host, or the ~ selector never hides it.
  const host = install.indexOf('<div data-setup-for="claude-code"></div>');
  const fallback = install.indexOf('<div class="install-tabs install-fallback"');
  assert.ok(host !== -1 && fallback > host, 'the fallback comes after the setup host');
  const between = install.slice(host + '<div data-setup-for="claude-code"></div>'.length, fallback);
  assert.equal((between.match(/<div\b/g) || []).length, (between.match(/<\/div>/g) || []).length, 'no wrapper opens between the host and the fallback');
  const other = install.slice(install.indexOf('<summary>Other ways to install</summary>'), install.indexOf('</details>', install.indexOf('<summary>Other ways to install</summary>')));
  assert.match(other, /\/plugin marketplace add IgorGanapolsky\/ThumbGate/);
  assert.match(other, /curl -fsSL https:\/\/thumbgate\.ai\/install\.sh/);
  assert.match(other, /href="\/grok"/, 'Grok Build stays one click away');
  assert.equal((install.match(/<summary>[^<]*(?:slash commands|install script)/gi) || []).length, 0, 'no separate folds per route');
  assert.doesNotMatch(install, /data-copy-all|Copy all three/, 'no copy-all next to paste-one-at-a-time');
  assert.match(install, /warning: may run/, 'the diagram shows all three outcomes');
  assert.match(install, /Not a desktop-app run\./, 'the screenshot says what it shows');
  assert.match(install, /"permissionDecision":"deny"/);
  assert.match(install, /<code>thumbgate uninstall<\/code>/);
  assert.match(install, /nodejs\.org[^>]*>nodejs\.org<\/a>/, 'install section names the Node requirement');
  assert.doesNotMatch(install, /npx thumbgate uninstall/, 'removal does not depend on npx');
  assert.doesNotMatch(install, /needs the terminal install/, 'the plugin runs the force-push check since PR 6085');
  assert.doesNotMatch(landingPage, /data-agent-prompt/, 'no second install route on the homepage');
  assert.match(landingPage, /navigator\.globalPrivacyControl === true/, 'first-party telemetry honours Global Privacy Control');
});

test('quick setup shows the release the Claude Code plugin installs, read live from /v1/version/release', () => {
  const hero = landingPage.slice(landingPage.indexOf('id="quick-setup"'), landingPage.indexOf('id="vgAgentTabs"'));
  assert.match(hero, /href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"[^>]*data-release-badge>Latest release<strong data-release-version><\/strong><span data-release-date><\/span><\/a>/);
  assert.match(landingPage, /fetch\('\/v1\/version\/release'/);
  assert.doesNotMatch(landingPage, /fetch\('\/v1\/version\/latest'/, 'not npm, which lags the plugin');
  assert.doesNotMatch(hero, /on npm/);
  assert.doesNotMatch(hero, /data-release-version>v\d/, 'no hard-coded version that can go stale');
});

test('homepage footer swaps the build version for the live release version', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<span data-footer-version>ThumbGate · MIT License · v\d+\.\d+\.\d+<\/span>/);
  assert.match(html, /querySelector\('\[data-footer-version\]'\)/);
});

test('homepage SoftwareApplication lists Free, Pro monthly and Pro yearly offers that match visible prices', () => {
  const app = parseJsonLd(landingPage).find((document) => document['@type'] === 'SoftwareApplication');
  assert.ok(app);
  assert.deepEqual(app.offers.map((offer) => offer.name), ['ThumbGate Free', 'ThumbGate Pro', 'ThumbGate Pro (yearly)']);
  assert.equal(app.offers[0].price, '0');
  assert.equal(app.offers[2].price, '149');
  assert.ok(!landingPage.includes('softwareVersion'), 'no hard-coded version in schema');
});

test('install surfaces: per-app undo, no copy-all, three outcomes, a copy button per command (audit, 11 Dec 2026)', () => {
  const installPage = fs.readFileSync(path.join(__dirname, '..', 'public', 'install.html'), 'utf8');
  const grokPanel = landingPage.slice(landingPage.indexOf('id="apanel-grok"'), landingPage.indexOf('<div id="you-own-the-rules">'));
  assert.doesNotMatch(grokPanel, /\/plugin (un)?install|thumbgate uninstall|Claude Code/, 'the Grok Build panel shows no Claude steps');
  assert.match(grokPanel, /How to undo/);
  assert.doesNotMatch(landingPage, /<button[^>]*data-copy-all|Copy all three/, 'one Copy per command; slash commands are pasted one at a time');
  const flowStart = landingPage.indexOf('<figure class="install-flow">');
  const flow = landingPage.slice(flowStart, landingPage.indexOf('</figure>', flowStart));
  for (const outcome of ['allowed: runs', 'warning: may run', 'denied: stopped']) assert.ok(flow.includes(outcome), `diagram shows ${outcome}`);
  const gridStart = installPage.indexOf('<div class="grid">');
  const grid = installPage.slice(gridStart, installPage.indexOf('</section>', gridStart));
  const pres = grid.match(/<\/code><\/pre>/g) || [];
  assert.ok(pres.length >= 8, `install page lists its commands (${pres.length})`);
  assert.match(installPage, /querySelectorAll\(["']\.card pre["']\)[\s\S]*?className\s*=\s*["']copy-btn["']/, 'a script adds one Copy button after every command block');
  assert.doesNotMatch(grid, /in the next card/, 'cross-card pointers are links, not positions');
});

test('homepage prevents iOS mobile horizontal layout overflow (Orion rec)', () => {
  assert.match(landingPage, /html\s*\{[^}]*overflow-x:\s*clip/);
  assert.match(landingPage, /body\s*\{[^}]*overflow-x:\s*clip/);
  assert.match(landingPage, /<div class="compare-wrap">[\s\S]*?<table class="compare">[\s\S]*?<\/table>[\s\S]*?<\/div>/);
});

test('GET /pricing honors THUMBGATE_PRO_TRIAL=0 rollback kill switch for Pro copy', async () => {
  const { createApiServer } = require('../src/api/server');
  async function fetchPricing(trialEnv) {
    const prev = process.env.THUMBGATE_PRO_TRIAL;
    const prevInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
    process.env.THUMBGATE_ALLOW_INSECURE = 'true';
    if (trialEnv === undefined) delete process.env.THUMBGATE_PRO_TRIAL;
    else process.env.THUMBGATE_PRO_TRIAL = trialEnv;
    const server = createApiServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const res = await fetch(`http://127.0.0.1:${port}/pricing`);
      assert.equal(res.status, 200);
      return await res.text();
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (prev === undefined) delete process.env.THUMBGATE_PRO_TRIAL;
      else process.env.THUMBGATE_PRO_TRIAL = prev;
      if (prevInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
      else process.env.THUMBGATE_ALLOW_INSECURE = prevInsecure;
    }
  }

  const trialOnHtml = await fetchPricing('1');
  assert.match(trialOnHtml, /Try Pro free for 14 days/);
  assert.match(trialOnHtml, /Pro: 14 days free, \$0 today/);
  assert.match(trialOnHtml, /Start 14-day free trial/);
  assert.match(trialOnHtml, /No card is charged during the 14-day trial\. To keep Pro after day 14 \(monthly or yearly\), add a card at <a href="\/portal">/);

  const trialOffHtml = await fetchPricing('0');
  assert.doesNotMatch(trialOffHtml, /Try Pro free for 14 days/);
  assert.doesNotMatch(trialOffHtml, /Pro: 14 days free, \$0 today/);
  assert.doesNotMatch(trialOffHtml, /Start 14-day free trial/);
  assert.doesNotMatch(trialOffHtml, /Try Pro yearly free for 14 days/);
  assert.doesNotMatch(trialOffHtml, /No card needed to start — add one by day 14 to keep Pro/);
  assert.doesNotMatch(trialOffHtml, /No card is charged during the 14-day trial/);
  assert.match(trialOffHtml, /Pro is \$19\/month\. Cancel anytime, 7-day full refund\./);
  assert.match(trialOffHtml, /Get Pro — \$19\/month/);
  assert.match(trialOffHtml, /Get Pro yearly \(\$149\/year\)/);
  assert.match(trialOffHtml, /Team is \$24\/user\/month after a 14-day free trial/);
});

test('homepage includes micro-trust proof, 3-state verdict legend, verified research/audit cards, and multi-surface local ownership', () => {
  assert.match(landingPage, /Free open-source · Runs 100% on your computer · No account or card · Remove anytime/);
  assert.match(landingPage, /class="verdict-strip"[\s\S]*Allowed[\s\S]*Warning[\s\S]*Stopped/);
  const expectedHrefs = [
    'https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/',
    'https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems',
    'https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/SECURITY-AUDIT-2026-12-15.md',
    '/learn/how-we-test-whether-learned-rules-help',
    'https://thedeclaration.ai/signatures/#igor-ganapolsky',
  ];
  const anchorHrefs = new Set(
    Array.from(landingPage.matchAll(/<a\b[^>]*\shref="([^"]+)"/g), (match) => match[1]),
  );
  for (const href of expectedHrefs) {
    assert.ok(anchorHrefs.has(href), `missing clickable anchor href="${href}"`);
  }
  assert.match(landingPage, /Local ownership &amp; multi-surface[\s\S]*Google Antigravity/);
});
