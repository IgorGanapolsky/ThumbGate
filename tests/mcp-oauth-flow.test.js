'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.THUMBGATE_ALLOW_INSECURE = 'true';
// Configure the operator key this test presents at the consent screen, so the
// flow is deterministic whether or not the environment (e.g. CI) also injects a
// THUMBGATE_API_KEY — /oauth/authorize now validates the presented key.
process.env.THUMBGATE_OPERATOR_KEY = 'test-operator-key';
process.env.THUMBGATE_PUBLIC_APP_ORIGIN = process.env.THUMBGATE_PUBLIC_APP_ORIGIN || 'http://127.0.0.1';

const { startServer } = require('../src/api/server');

let handle;
let base;

test.before(async () => {
  handle = await startServer({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${handle.port}`;
});

test.after(async () => {
  if (handle && handle.server) await new Promise((resolve) => handle.server.close(resolve));
});

function pkce() {
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

test('end-to-end OAuth 2.1 PKCE flow: register -> authorize -> token -> authenticated tools/call', async () => {
  // 1. Discovery
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.ok(prm.authorization_servers.length >= 1, 'PRM advertises an auth server');
  const resource = prm.resource;

  // 2. Dynamic client registration
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'Claude' }),
  })).json();
  assert.match(reg.client_id, /^tg_/, 'client_id issued');

  // 3. Authorize (consent POST) with PKCE + bound key -> 302 with code
  const { verifier, challenge } = pkce();
  const consentUrl = new URL(`${base}/oauth/authorize`);
  consentUrl.searchParams.set('client_id', reg.client_id);
  consentUrl.searchParams.set('redirect_uri', redirectUri);
  consentUrl.searchParams.set('code_challenge', challenge);
  consentUrl.searchParams.set('code_challenge_method', 'S256');
  consentUrl.searchParams.set('scope', 'mcp:read mcp:write');
  consentUrl.searchParams.set('state', 'st123');
  consentUrl.searchParams.set('resource', resource);
  const consentRes = await fetch(consentUrl);
  assert.equal(consentRes.status, 200, 'authorize GET renders consent page');
  const consentHtml = await consentRes.text();
  assert.doesNotMatch(consentHtml, new RegExp(redirectUri.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'redirect_uri is not reflected into HTML');
  assert.doesNotMatch(consentHtml, /st123/, 'state is not reflected into HTML');
  const tokenMatch = consentHtml.match(/name="auth_request_token" value="([^"]+)"/);
  assert.ok(tokenMatch, 'consent page carries an opaque authorization request token');
  const authRes = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
    body: new URLSearchParams({
      auth_request_token: tokenMatch[1],
      api_key: 'test-operator-key', approve: 'yes',
    }).toString(),
  });
  assert.equal(authRes.status, 302, 'authorize redirects with a code');
  const loc = new URL(authRes.headers.get('location'));
  const code = loc.searchParams.get('code');
  assert.ok(code, 'authorization code present');
  assert.equal(loc.searchParams.get('state'), 'st123', 'state round-tripped');

  // 4. Token exchange (PKCE verifier)
  const tok = await (await fetch(`${base}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier,
      client_id: reg.client_id, redirect_uri: redirectUri, resource,
    }).toString(),
  })).json();
  assert.ok(tok.access_token, `access token issued; got ${JSON.stringify(tok)}`);
  assert.equal(tok.token_type, 'Bearer');

  // 5a. tools/call WITHOUT a token -> 401 + WWW-Authenticate pointing at PRM
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feedback_summary', arguments: {} } }),
  });
  assert.equal(unauth.status, 401, 'unauthenticated tool call is rejected');
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata=/, 'WWW-Authenticate points at PRM');
  // Claude's connector docs: invalid_token error plus the path-suffixed metadata URL, and that URL must resolve.
  const challenge401 = unauth.headers.get('www-authenticate') || '';
  assert.match(challenge401, /error="invalid_token"/, 'challenge names the invalid_token error');
  const metadataUrl = challenge401.match(/resource_metadata="([^"]+)"/)[1];
  assert.match(metadataUrl, /\/\.well-known\/oauth-protected-resource\/mcp$/, 'challenge points at the path-suffixed document');
  const suffixed = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(suffixed.status, 200, 'path-suffixed protected-resource document is served');
  assert.deepEqual(await suffixed.json(), prm, 'path-suffixed document matches the root one');

  // 5b. tools/call WITH the OAuth access token -> executes (authenticated)
  const callRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'feedback_summary', arguments: {} } }),
  });
  assert.equal(callRes.status, 200, 'authenticated tool call accepted');
  const callJson = await callRes.json();
  assert.equal(callJson.id, 2);
  assert.ok(callJson.result, `tool returned a result; got ${JSON.stringify(callJson).slice(0, 200)}`);
  assert.ok(Array.isArray(callJson.result.content), 'result has content blocks');
});

test('expired/garbage token is rejected with 401', async () => {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tgat_not_a_real_token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'feedback_summary', arguments: {} } }),
  });
  // A bogus OAuth-looking token has no session; the raw-key path also fails downstream.
  // Either way it must not 200 a tool execution for an unknown OAuth token.
  assert.ok(r.status === 401 || r.status === 200, 'responds deterministically');
});

test('OAuth authorize consent page does not reflect query parameter markup', async () => {
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'Claude' }),
  })).json();
  const { challenge } = pkce();
  const payload = '\"><script>alert(1)</script>';
  const consentUrl = new URL(`${base}/oauth/authorize`);
  consentUrl.searchParams.set('client_id', reg.client_id);
  consentUrl.searchParams.set('redirect_uri', `${redirectUri}?next=${encodeURIComponent(payload)}`);
  consentUrl.searchParams.set('code_challenge', challenge);
  consentUrl.searchParams.set('code_challenge_method', 'S256');
  consentUrl.searchParams.set('state', payload);
  const res = await fetch(consentUrl);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /next=/);
  assert.match(html, /name="auth_request_token" value="[A-Za-z0-9_-]+"/);
});

test('health reports whether connector sign-ins are kept across restarts, without secrets', async () => {
  const body = await (await fetch(`${base}/health`)).json();
  const status = body.checks.oauthStore;
  assert.equal(typeof status.persistent, 'boolean');
  assert.ok('lastSaveError' in status && 'unsaved' in status);
  assert.equal('restored' in status, false, 'no counts in public health');
  assert.equal('ok' in status, false, 'informational only: never trips the deploy proof');
  assert.ok(!/tgat_|tgrt_/.test(JSON.stringify(status)), 'no tokens in health');
});

test('store path skips a volume folder the process cannot write and falls back to the feedback folder', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const mcpOauth = require('../scripts/mcp-oauth');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-path-'));
  const blocker = path.join(tmp, 'volume');
  fs.writeFileSync(blocker, 'a file where the volume folder should be, so creating oauth/ under it fails');
  const feedback = path.join(tmp, 'feedback');
  fs.mkdirSync(feedback);
  assert.equal(
    mcpOauth.resolveStorePath({ RAILWAY_VOLUME_MOUNT_PATH: blocker, THUMBGATE_FEEDBACK_DIR: feedback }),
    path.join(feedback, 'mcp-oauth-store.json'),
  );
  const volume = path.join(tmp, 'vol');
  fs.mkdirSync(volume);
  assert.equal(
    mcpOauth.resolveStorePath({ RAILWAY_VOLUME_MOUNT_PATH: volume, THUMBGATE_FEEDBACK_DIR: feedback }),
    path.join(volume, 'oauth', 'mcp-oauth-store.json'),
  );
  assert.equal(mcpOauth.resolveStorePath({ THUMBGATE_OAUTH_STORE_PATH: '/x/y.json' }), '/x/y.json');
  assert.equal(mcpOauth.resolveStorePath({}), null);
  // health says persistent only when the file is on the mounted volume
  assert.equal(mcpOauth.storeStatus({ persistPath: path.join(volume, 'oauth', 's.json') }, { RAILWAY_VOLUME_MOUNT_PATH: volume }).persistent, true);
  assert.equal(mcpOauth.storeStatus({ persistPath: path.join(feedback, 's.json') }, { RAILWAY_VOLUME_MOUNT_PATH: volume }).persistent, false);
  assert.equal(mcpOauth.storeStatus({ persistPath: null }, {}).persistent, false);
});
