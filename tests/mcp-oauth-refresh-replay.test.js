'use strict';

// A refresh whose response is lost must not sign the user out
// (docs/designs/2026-12-24-oauth-refresh-lost-response.md).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const oauth = require('../scripts/mcp-oauth');

const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const RESOURCE = 'https://thumbgate.ai/mcp';

function pkce() {
  const verifier = crypto.randomBytes(40).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function connect(store, { boundKey = 'k1', accountEmail } = {}) {
  const client = oauth.registerClient(store, { redirect_uris: [REDIRECT_URI] });
  const { verifier, challenge } = pkce();
  const { code } = oauth.createAuthorizationCode(store, {
    clientId: client.client_id,
    redirectUri: REDIRECT_URI,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    scope: 'mcp:read mcp:write',
    boundKey: accountEmail ? '' : boundKey,
    accountEmail,
    resource: RESOURCE,
  });
  const tok = oauth.exchangeCode(store, { code, codeVerifier: verifier, clientId: client.client_id, redirectUri: REDIRECT_URI });
  assert.ok(tok.refresh_token, 'exchange gave a pair');
  return { client, tok };
}

function withClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return (ms) => t.mock.timers.tick(ms);
}

const refresh = (store, tok, client, extra = {}) => oauth.refreshAccessToken(store, { refreshToken: tok.refresh_token, clientId: client.client_id, ...extra });

test('a retry inside the window returns the identical pair', (t) => {
  const tick = withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  const first = refresh(store, tok, client);
  assert.equal(first.reason, 'rotated');
  tick(5000);
  const again = refresh(store, tok, client);
  assert.equal(again.reason, 'replay_served');
  assert.equal(again.delayS, 5);
  assert.equal(again.access_token, first.access_token);
  assert.equal(again.refresh_token, first.refresh_token);
  assert.equal(again.scope, first.scope);
  assert.ok(oauth.resolveAccessToken(store, again.access_token), 'replayed access token works');
  // The replayed refresh token is the live one and keeps working.
  assert.ok(refresh(store, first, client).access_token);
});

test('reason and delayS never reach the HTTP body', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  refresh(store, tok, client);
  const again = refresh(store, tok, client);
  assert.equal(again.reason, 'replay_served');
  assert.ok(!('reason' in JSON.parse(JSON.stringify(again))));
  assert.ok(!('delayS' in JSON.parse(JSON.stringify(again))));
});

test('replay window ends exactly at replayUntil', (t) => {
  const tick = withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  refresh(store, tok, client);
  tick(oauth.REFRESH_REPLAY_WINDOW_MS);
  assert.equal(refresh(store, tok, client).reason, 'replay_served', 'still served at the boundary');
  tick(1);
  const late = refresh(store, tok, client);
  assert.equal(late.error, 'invalid_grant');
  assert.equal(late.error_description, 'unknown refresh token');
  assert.equal(late.reason, 'reuse_would_revoke');
});

test('late reuse is logged but does not revoke the session unless reuseRevoke is on', (t) => {
  const tick = withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  const first = refresh(store, tok, client);
  tick(oauth.REFRESH_REPLAY_WINDOW_MS + 1000);
  assert.equal(refresh(store, tok, client).reason, 'reuse_would_revoke');
  assert.ok(oauth.resolveAccessToken(store, first.access_token), 'session alive');
  assert.ok(refresh(store, first, client).access_token, 'live refresh token still works');
});

test('with reuseRevoke the whole family is revoked on late reuse', (t) => {
  const tick = withClock(t);
  const store = oauth.createStore({ reuseRevoke: true });
  const { client, tok } = connect(store);
  const first = refresh(store, tok, client);
  tick(oauth.REFRESH_REPLAY_WINDOW_MS + 1000);
  assert.equal(refresh(store, tok, client).reason, 'reuse_family_revoked');
  assert.equal(oauth.resolveAccessToken(store, first.access_token), null);
  assert.equal(refresh(store, first, client).error, 'invalid_grant');
});

test('a different client never gets a replay and never revokes', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  const first = refresh(store, tok, client);
  const other = oauth.registerClient(store, { redirect_uris: [REDIRECT_URI] });
  const res = oauth.refreshAccessToken(store, { refreshToken: tok.refresh_token, clientId: other.client_id });
  assert.equal(res.error, 'invalid_grant');
  assert.equal(res.reason, 'client_mismatch');
  assert.ok(oauth.resolveAccessToken(store, first.access_token), 'real session untouched');
});

test('a bad scope or resource is refused without burning a live token', () => {
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  const wide = refresh(store, tok, client, { scope: 'mcp:admin' });
  assert.equal(wide.error, 'invalid_scope');
  assert.equal(wide.reason, 'validation_failed');
  const wrong = refresh(store, tok, client, { resource: 'https://evil.example/mcp' });
  assert.equal(wrong.error, 'invalid_target');
  assert.equal(refresh(store, tok, client).reason, 'rotated', 'the token was not burned');
});

test('a replay with a different scope or resource is refused', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  refresh(store, tok, client);
  const scope = refresh(store, tok, client, { scope: 'mcp:read' });
  assert.equal(scope.error, 'invalid_scope');
  assert.equal(scope.error_description, 'scope differs from the original request');
  const res = refresh(store, tok, client, { resource: 'https://evil.example/mcp' });
  assert.equal(res.error, 'invalid_target');
  assert.equal(refresh(store, tok, client, { scope: 'mcp:write mcp:read' }).reason, 'replay_served', 'same scope set in another order is fine');
});

test('replay is unavailable once the successor was rotated again', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  const first = refresh(store, tok, client);
  refresh(store, first, client); // the client already moved on
  const res = refresh(store, tok, client);
  assert.equal(res.error, 'invalid_grant');
  assert.equal(res.reason, 'replay_unavailable');
});

test('an unknown token has no reason of consequence and no replay', () => {
  const store = oauth.createStore({});
  const { client } = connect(store);
  const res = oauth.refreshAccessToken(store, { refreshToken: 'tgrt_nope', clientId: client.client_id });
  assert.equal(res.error, 'invalid_grant');
  assert.equal(res.reason, 'unknown');
  assert.equal(oauth.refreshAccessToken(store, { refreshToken: '', clientId: client.client_id }).reason, 'unknown');
});

test('the replay survives a restart and the store file holds no raw token', (t) => {
  const tick = withClock(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refresh-replay-'));
  const persistPath = path.join(dir, 'store.json');
  const store = oauth.createStore({ persistPath, knownKeys: ['k1'] });
  const { client, tok } = connect(store, { boundKey: 'k1' });
  const first = refresh(store, tok, client);
  const onDisk = fs.readFileSync(persistPath, 'utf8');
  for (const secret of [tok.refresh_token, first.refresh_token, first.access_token, '"k1"']) {
    assert.ok(!onDisk.includes(secret), 'no raw secret in the store file');
  }
  const restarted = oauth.createStore({ persistPath, knownKeys: ['k1'] });
  tick(3000);
  const again = refresh(restarted, tok, client);
  assert.equal(again.reason, 'replay_served');
  assert.equal(again.access_token, first.access_token);
  assert.equal(again.refresh_token, first.refresh_token);
});

test('a store file from before this change still loads and rotates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refresh-legacy-'));
  const persistPath = path.join(dir, 'store.json');
  const store = oauth.createStore({ persistPath, knownKeys: ['k1'] });
  const { client, tok } = connect(store, { boundKey: 'k1' });
  const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
  delete raw.consumedRefresh;
  for (const row of [...raw.tokens, ...raw.refreshTokens]) delete row.familyId;
  fs.writeFileSync(persistPath, JSON.stringify(raw));
  const restarted = oauth.createStore({ persistPath, knownKeys: ['k1'] });
  assert.equal(refresh(restarted, tok, client).reason, 'rotated');
  assert.equal(refresh(restarted, tok, client).reason, 'replay_served');
});

test('consumed rows are capped per family', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store);
  let current = tok;
  for (let i = 0; i < oauth.MAX_CONSUMED_PER_FAMILY + 3; i += 1) current = refresh(store, current, client);
  assert.ok(store.consumedRefresh.size <= oauth.MAX_CONSUMED_PER_FAMILY);
});

test('disconnecting an account removes its consumed rows', (t) => {
  withClock(t);
  const store = oauth.createStore({});
  const { client, tok } = connect(store, { accountEmail: 'throwaway@example.test' });
  refresh(store, tok, client);
  assert.equal(store.consumedRefresh.size, 1);
  oauth.disconnectAccount(store, 'throwaway@example.test');
  assert.equal(store.consumedRefresh.size, 0);
  assert.equal(refresh(store, tok, client).error, 'invalid_grant');
});
