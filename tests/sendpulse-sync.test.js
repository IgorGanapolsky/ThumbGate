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
