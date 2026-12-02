'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { syncSignupToSendPulse, resetTokenCache, isConfigured } = require('../scripts/mailer/sendpulse-sync');

const ENV = {
  SENDPULSE_API_USER_ID: 'client-id',
  SENDPULSE_API_SECRET: 'client-secret',
  SENDPULSE_ADDRESS_BOOK_ID: '12345',
};

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
      text: async () => (typeof next.text === 'string' ? next.text : JSON.stringify(next.body)),
    };
  };
  fn.calls = calls;
  return fn;
}

test('does nothing when SendPulse env vars are missing', async () => {
  const fetchImpl = fakeFetch([]);
  const result = await syncSignupToSendPulse({ email: 'dev@acme.io', env: {}, fetchImpl });
  assert.deepEqual(result, { synced: false, reason: 'not_configured' });
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(isConfigured({}), false);
  assert.equal(isConfigured(ENV), true);
});

test('rejects a non-numeric address book id', () => {
  assert.equal(isConfigured({ ...ENV, SENDPULSE_ADDRESS_BOOK_ID: '12/../x' }), false);
});

test('adds the contact to the configured list with a bearer token', async () => {
  resetTokenCache();
  const fetchImpl = fakeFetch([
    { status: 200, body: { access_token: 'tok-1', expires_in: 3600 } },
    { status: 200, body: { result: true } },
  ]);
  const result = await syncSignupToSendPulse({ email: ' Dev@Acme.io ', source: 'newsletter', env: ENV, fetchImpl });
  assert.deepEqual(result, { synced: true, reason: null });
  assert.equal(fetchImpl.calls[0].url, 'https://api.sendpulse.com/oauth/access_token');
  const tokenBody = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(tokenBody.grant_type, 'client_credentials');
  assert.equal(fetchImpl.calls[1].url, 'https://api.sendpulse.com/addressbooks/12345/emails');
  assert.equal(fetchImpl.calls[1].init.headers.Authorization, 'Bearer tok-1');
  const body = JSON.parse(fetchImpl.calls[1].init.body);
  assert.deepEqual(body, { emails: [{ email: 'dev@acme.io', variables: { source: 'newsletter' } }] });
});

test('reuses the cached token for the next signup', async () => {
  resetTokenCache();
  const fetchImpl = fakeFetch([
    { status: 200, body: { access_token: 'tok-2', expires_in: 3600 } },
    { status: 200, body: { result: true } },
    { status: 200, body: { result: true } },
  ]);
  await syncSignupToSendPulse({ email: 'a@acme.io', env: ENV, fetchImpl });
  await syncSignupToSendPulse({ email: 'b@acme.io', env: ENV, fetchImpl });
  assert.equal(fetchImpl.calls.length, 3);
});

test('skips blocked and invalid recipients without calling the API', async () => {
  resetTokenCache();
  const fetchImpl = fakeFetch([]);
  const blocked = await syncSignupToSendPulse({ email: 'smoke@acme.io', env: ENV, fetchImpl, isBlocked: () => true });
  const invalid = await syncSignupToSendPulse({ email: 'not-an-email', env: ENV, fetchImpl });
  assert.equal(blocked.reason, 'blocked_recipient');
  assert.equal(invalid.reason, 'invalid_email');
  assert.equal(fetchImpl.calls.length, 0);
});

test('never throws on API failure', async () => {
  resetTokenCache();
  const tokenFail = await syncSignupToSendPulse({
    email: 'dev@acme.io', env: ENV, fetchImpl: fakeFetch([{ status: 401, body: {} }]),
  });
  assert.deepEqual(tokenFail, { synced: false, reason: 'error:token_http_401' });
  resetTokenCache();
  const listFail = await syncSignupToSendPulse({
    email: 'dev@acme.io',
    env: ENV,
    fetchImpl: fakeFetch([
      { status: 200, body: { access_token: 'tok-3' } },
      { status: 500, body: {} },
    ]),
  });
  assert.deepEqual(listFail, { synced: false, reason: 'http_500' });
  const thrown = await syncSignupToSendPulse({
    email: 'dev@acme.io', env: ENV, fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(thrown.synced, false);
});

test('times out when the token response body stalls after headers arrive', async () => {
  resetTokenCache();
  let aborted = false;
  const fetchImpl = async (url, init) => {
    init.signal.addEventListener('abort', () => { aborted = true; });
    return { ok: true, status: 200, json: () => new Promise(() => {}) };
  };
  const started = Date.now();
  const result = await syncSignupToSendPulse({ email: 'dev@acme.io', env: ENV, fetchImpl, timeoutMs: 50 });
  assert.deepEqual(result, { synced: false, reason: 'error:timeout' });
  assert.equal(aborted, true, 'request is aborted');
  assert.ok(Date.now() - started < 2000);
});

test('form path stays off outside hosted deployments and under tests', () => {
  const { _getFormConfig } = require('../scripts/mailer/sendpulse-sync');
  assert.equal(_getFormConfig({}), null);
  assert.equal(_getFormConfig({ RAILWAY_ENVIRONMENT: 'production', NODE_TEST_CONTEXT: 'child' }), null);
  assert.equal(_getFormConfig({ RAILWAY_ENVIRONMENT: 'production' }).kind, 'embedded', 'hosted default is the embedded ThumbGate form');
  assert.equal(_getFormConfig({ RAILWAY_ENVIRONMENT: 'production', SENDPULSE_FORM_DISABLED: '1' }), null);
  assert.equal(_getFormConfig({ SENDPULSE_FORM_URL: 'https://evil.example/forms/x', SENDPULSE_FORM_SENDER: 'c2VuZGVy' }), null);
  assert.equal(_getFormConfig({ SENDPULSE_FORM_URL: 'https://login.sendpulse.com/forms/simple/u/abc' }), null, 'legacy form needs its sender');
  assert.equal(_getFormConfig({ SENDPULSE_FORM_HASH: 'not-a-hash' }), null);
  assert.equal(_getFormConfig({ SENDPULSE_FORM_HASH: 'ab'.repeat(32) }).hash, 'ab'.repeat(32));
});

test('without API keys, hosted signups go through the embedded ThumbGate form', async () => {
  const fetchImpl = fakeFetch([{ status: 200, text: 'tgSubmit({"status":"success","html":"<p>sent</p>"})' }]);
  const result = await syncSignupToSendPulse({
    email: 'Dev@Acme.io', env: { RAILWAY_ENVIRONMENT: 'production' }, fetchImpl,
  });
  assert.deepEqual(result, { synced: true, reason: null, via: 'form' });
  const call = fetchImpl.calls[0];
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, 'https://web.webformscr.com/members/forms/jsonp-submit');
  assert.equal(url.searchParams.get('sform[email]'), 'dev@acme.io');
  assert.match(url.searchParams.get('sform[hash]'), /^[a-f0-9]{64}$/);
  assert.equal(url.searchParams.get('sform[YXV0b1NpdGU=]'), 'thumbgate.ai');
  assert.equal(call.init.headers.Referer, 'https://thumbgate.ai/');
});

test('embedded form reports a non-success status and HTTP errors without throwing', async () => {
  const env = { RAILWAY_ENVIRONMENT: 'production' };
  const rejected = await syncSignupToSendPulse({
    email: 'dev@acme.io', env, fetchImpl: fakeFetch([{ status: 200, text: 'tgSubmit({"status":"error"})' }]),
  });
  assert.deepEqual(rejected, { synced: false, reason: 'form_status_error' });
  const forbidden = await syncSignupToSendPulse({
    email: 'dev@acme.io', env, fetchImpl: fakeFetch([{ status: 403, text: '' }]),
  });
  assert.deepEqual(forbidden, { synced: false, reason: 'form_http_403' });
});

test('legacy simple form still posts email and sender when SENDPULSE_FORM_URL is set', async () => {
  const fetchImpl = fakeFetch([{ status: 200, body: null }]);
  const result = await syncSignupToSendPulse({
    email: 'Dev@Acme.io',
    env: { SENDPULSE_FORM_URL: 'https://login.sendpulse.com/forms/simple/u/abc', SENDPULSE_FORM_SENDER: 'c2VuZGVy' },
    fetchImpl,
  });
  assert.deepEqual(result, { synced: true, reason: null, via: 'form' });
  const call = fetchImpl.calls[0];
  assert.match(call.url, /^https:\/\/login\.sendpulse\.com\/forms\/simple\/u\//);
  assert.equal(call.init.headers.Referer, 'https://thumbgate.ai/');
  const params = new URLSearchParams(call.init.body);
  assert.equal(params.get('email'), 'dev@acme.io');
  assert.equal(params.get('sender'), 'c2VuZGVy');
});

test('form path reports a rejected submit without throwing', async () => {
  const result = await syncSignupToSendPulse({
    email: 'dev@acme.io',
    env: { SENDPULSE_FORM_URL: 'https://login.sendpulse.com/forms/simple/u/abc', SENDPULSE_FORM_SENDER: 'c2VuZGVy' },
    fetchImpl: fakeFetch([{ status: 403, body: null }]),
  });
  assert.deepEqual(result, { synced: false, reason: 'form_http_403' });
});

test('API keys take precedence over the form path', async () => {
  resetTokenCache();
  const fetchImpl = fakeFetch([
    { status: 200, body: { access_token: 'tok-9' } },
    { status: 200, body: { result: true } },
  ]);
  const result = await syncSignupToSendPulse({
    email: 'dev@acme.io', env: { ...ENV, RAILWAY_ENVIRONMENT: 'production' }, fetchImpl,
  });
  assert.deepEqual(result, { synced: true, reason: null });
  assert.equal(fetchImpl.calls[0].url, 'https://api.sendpulse.com/oauth/access_token');
});

test('owner check only matches the owner Gmail alias, so +sendpulse is not a general bypass', () => {
  const prev = process.env.THUMBGATE_OWNER_EMAILS;
  const ownerLocal = ['site', 'owner'].join('.');
  process.env.THUMBGATE_OWNER_EMAILS = `${ownerLocal}@gmail.com`;
  try {
    const { isOwnerEmailRecipient } = require('../scripts/mailer/resend-mailer');
    assert.equal(isOwnerEmailRecipient(`siteowner+sendpulse-live@gmail.com`), true);
    assert.equal(isOwnerEmailRecipient('colleague+sendpulse@corp.example'), false);
    assert.equal(isOwnerEmailRecipient('test+sendpulse@acmedev.io'), false);
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_OWNER_EMAILS; else process.env.THUMBGATE_OWNER_EMAILS = prev;
  }
});
