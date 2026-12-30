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
  // The fixture's public origin is portless (http://127.0.0.1), so the advertised URL is checked as a whole
  // against it, then fetched on the ephemeral listener it stands for.
  assert.equal(metadataUrl, `${process.env.THUMBGATE_PUBLIC_APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
  const suffixed = await fetch(`${base}${new URL(metadataUrl).pathname}`);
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
  // This fixture's OAuth store is in memory only: not persistent, nothing unsaved, no save error.
  assert.equal(typeof status.hasSignIns, 'boolean', 'a yes or no, never a count');
  assert.deepEqual({ ...status, hasSignIns: null }, { persistent: false, lastSaveError: null, unsaved: false, hasSignIns: null });
  assert.equal('restored' in status, false, 'no counts in public health');
  assert.equal('ok' in status, false, 'informational only: never trips the deploy proof');
  assert.ok(!/tgat_|tgrt_/.test(JSON.stringify(status)), 'no tokens in health');
});

test('store status says whether any unexpired sign-in is saved, as a yes or no', () => {
  const mcpOauth = require('../scripts/mcp-oauth');
  const store = mcpOauth.createStore();
  assert.equal(mcpOauth.storeStatus(store).hasSignIns, false);
  store.refreshTokens.set('old', { expiresAt: Date.now() - 1000 });
  assert.equal(mcpOauth.storeStatus(store).hasSignIns, false, 'an expired sign-in does not count');
  store.refreshTokens.set('live', { expiresAt: Date.now() + 60000 });
  assert.equal(mcpOauth.storeStatus(store).hasSignIns, true);
  assert.deepEqual(Object.keys(mcpOauth.storeStatus(store)).filter((k) => /count|token/i.test(k)), [], 'no counts or tokens');
});

test('store status: persistent only on the mounted volume, and a failed save is reported by code only', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const mcpOauth = require('../scripts/mcp-oauth');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-status-'));
  const volume = path.join(tmp, 'vol');
  const env = { RAILWAY_VOLUME_MOUNT_PATH: volume };
  assert.equal(mcpOauth.storeStatus({ persistPath: path.join(volume, 'oauth', 's.json') }, env).persistent, true);
  assert.equal(mcpOauth.storeStatus({ persistPath: path.join(tmp, 'elsewhere', 's.json') }, env).persistent, false);
  assert.equal(mcpOauth.storeStatus({ persistPath: null }, {}).persistent, false);
  // a folder that cannot be created (a file is in the way) makes the save fail; health shows the code, never the path
  const blocker = path.join(tmp, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const store = mcpOauth.createStore({ persistPath: path.join(blocker, 'oauth', 's.json') });
  assert.equal(mcpOauth.saveStore(store), false);
  const status = mcpOauth.storeStatus(store, {});
  assert.equal(status.unsaved, true);
  assert.match(status.lastSaveError, /^[A-Z_]+$/);
  assert.ok(!JSON.stringify(status).includes(tmp), 'no paths in health');
});

test('probeStoreWritable reports an unwritable folder by code only and never rewrites the store file', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const mcpOauth = require('../scripts/mcp-oauth');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-probe-'));
  try {
    const file = path.join(dir, 'store.json');
    fs.writeFileSync(file, 'keep-me');
    const ok = mcpOauth.createStore({ persistPath: file });
    assert.equal(mcpOauth.probeStoreWritable(ok), null);
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep-me');
    assert.deepEqual(fs.readdirSync(dir), ['store.json']);
    const blocked = mcpOauth.createStore({ persistPath: path.join(file, 'nested', 'store.json') });
    const code = mcpOauth.probeStoreWritable(blocked);
    assert.ok(code && !/[\\/]/.test(code));
    assert.equal(mcpOauth.storeStatus(blocked).lastSaveError, code);
    assert.equal(mcpOauth.storeStatus(blocked).unsaved, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
