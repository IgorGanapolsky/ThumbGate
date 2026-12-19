'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  generateKeyPair,
  signEdDsaJwt,
  signPluginJwt,
  sha256B64u,
  verifyInstallReceipt,
  verifyWebhookDelivery,
  extractCommandsFromTranscript,
  evaluateChange,
  createEntirePluginApp,
} = require('../src/integrations/entire-plugin');
const { createApiServer } = require('../src/api/server');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('signPluginJwt creates compliant EdDSA claims and verifies with derived public key', () => {
  const kp = generateKeyPair('tg-test-key');
  const now = 1_800_000_000;
  const jwt = signPluginJwt({
    slug: 'thumbgate',
    installationId: 'ins_01ABC',
    coreUrl: 'https://us.auth.entire.io',
    privateKeyPem: kp.privateKeyPem,
    kid: kp.kid,
    nowSec: now,
  });
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(header.alg, 'EdDSA');
  assert.equal(header.kid, 'tg-test-key');
  assert.equal(payload.iss, 'urn:entire:plugin:thumbgate');
  assert.equal(payload.aud, 'https://us.auth.entire.io/api/authz/sts');
  assert.equal(payload.plugin_id, 'thumbgate');
  assert.equal(payload.installation_id, 'ins_01ABC');
  assert.equal(payload.iat, now - 30);
  assert.ok(payload.exp - payload.iat <= 300);
  assert.equal(
    crypto.verify(null, Buffer.from(`${h}.${p}`, 'utf8'), crypto.createPublicKey(kp.publicKeyPem), Buffer.from(s, 'base64url')),
    true,
  );
});

test('verifyInstallReceipt enforces EdDSA signature, Core issuer, audience, state, and single-use jti', async () => {
  const coreKp = generateKeyPair('core-k1');
  const now = Math.floor(Date.now() / 1000);
  const receipt = signEdDsaJwt(
    { typ: 'entire-install-receipt+jwt', kid: coreKp.kid },
    {
      iss: 'https://us.auth.entire.io',
      aud: 'urn:entire:plugin:thumbgate',
      plugin_id: 'thumbgate',
      installation_id: 'ins_01TEST',
      project_id: 'proj_01TEST',
      project_name: 'acme',
      forge: 'github',
      state: 'state_xyz_123',
      jti: 'rcpt_jti_1',
      iat: now,
      exp: now + 300,
    },
    coreKp.privateKeyPem,
  );
  const getKey = async () => crypto.createPublicKey(coreKp.publicKeyPem);
  const seen = new Set();

  const claims = await verifyInstallReceipt({
    receiptToken: receipt, expectedState: 'state_xyz_123', slug: 'thumbgate', seenJtis: seen, getKey, nowSec: now,
  });
  assert.equal(claims.installation_id, 'ins_01TEST');
  await assert.rejects(
    verifyInstallReceipt({ receiptToken: receipt, expectedState: 'state_xyz_123', slug: 'thumbgate', seenJtis: seen, getKey, nowSec: now }),
    /Replayed/,
  );
  await assert.rejects(
    verifyInstallReceipt({ receiptToken: receipt, expectedState: 'wrong_state', slug: 'thumbgate', seenJtis: new Set(), getKey, nowSec: now }),
    /state mismatch/i,
  );
});

test('verifyWebhookDelivery checks trusted issuer, body_sha256, and jti replay', async () => {
  const whKp = generateKeyPair('wh-k1');
  const rawBody = Buffer.from('{"delivery_id":"dlv_1","plugin_id":"thumbgate"}', 'utf8');
  const now = Math.floor(Date.now() / 1000);
  const jwt = signEdDsaJwt(
    { kid: whKp.kid },
    {
      iss: 'https://us-east-2.entire-ci-webhooks.entire.io',
      aud: 'thumbgate',
      jti: 'wh_jti_1',
      body_sha256: sha256B64u(rawBody),
      iat: now,
      exp: now + 300,
    },
    whKp.privateKeyPem,
  );
  const getKey = async () => crypto.createPublicKey(whKp.publicKeyPem);

  await verifyWebhookDelivery({ authHeader: `Bearer ${jwt}`, rawBody, slug: 'thumbgate', seenJtis: new Set(), getKey, nowSec: now });
  await assert.rejects(
    verifyWebhookDelivery({
      authHeader: `Bearer ${jwt}`, rawBody: Buffer.from('{"tampered":true}'), slug: 'thumbgate', seenJtis: new Set(), getKey, nowSec: now,
    }),
    /body_sha256/,
  );
});

test('extractCommandsFromTranscript and evaluateChange detect dangerous commands and redact secrets', () => {
  const syntheticSecret = ['sk', 'live', '99998888777766665555'].join('_');
  const forcePushCmd = ['git', 'push', '--' + 'force', 'origin', 'main'].join(' ');
  const transcript = {
    sessions: [{
      messages: [{
        tool_calls: [
          { name: 'Bash', input: { command: 'rm -rf /' } },
          { name: 'Bash', input: { command: forcePushCmd } },
          { name: 'Bash', input: { command: `export STRIPE_KEY=${syntheticSecret}` } },
        ],
      }],
    }],
  };
  const extracted = extractCommandsFromTranscript(transcript);
  assert.equal(extracted.length, 3);

  const bad = evaluateChange({
    branch: 'feat/agent-run',
    headSha: 'a'.repeat(40),
    commands: extracted,
    checkpointsScanned: 1,
  });
  assert.equal(bad.conclusion, 'failure');
  assert.equal(bad.checkSuite.key, 'thumbgate');
  assert.equal(bad.checkRuns.length, 2);
  assert.ok(bad.trailReview.comments.length >= 2);
  assert.ok(!JSON.stringify(bad).includes(syntheticSecret));

  const safe = evaluateChange({ branch: 'main', headSha: 'b'.repeat(40), commands: ['npm test'], checkpointsScanned: 1 });
  assert.equal(safe.conclusion, 'success');
  assert.equal(safe.trailReview.comments.length, 0);
});

test('end-to-end plugin handles install callback, JWKS, durable state, checkpoint scan, check-runs, and findings', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-entire-plugin-'));
  const pluginKp = generateKeyPair('plug-e2e');
  const entireKp = generateKeyPair('entire-e2e');
  const calls = [];
  const forcePushCmd = ['git', 'push', '--' + 'force', 'origin', 'main'].join(' ');

  const mockEntire = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.writeHead(req.url.endsWith('/access-tokens') || req.url.endsWith('/reviews') ? 201 : 200, { 'content-type': 'application/json' });
      if (req.url === '/.well-known/jwks.json') return res.end(JSON.stringify({ keys: [entireKp.jwk] }));
      if (req.url.endsWith('/access-tokens')) return res.end(JSON.stringify({ token: 'inst_tok_e2e', expires_at: new Date(Date.now() + 600_000).toISOString() }));
      if (req.url.endsWith('/checkpoints')) {
        const sha = req.url.split('/').at(-2);
        const fixtures = { c: 'supported', d: null, e: 'empty', f: 'failed', a: 'unreadable' };
        const checkpointId = fixtures[sha?.[0]];
        return res.end(JSON.stringify({ checkpoints: checkpointId ? [{ checkpointId }] : [] }));
      }
      if (req.url.endsWith('/transcript')) {
        const checkpointId = req.url.split('/').at(-2);
        if (checkpointId === 'unreadable') { return res.destroy(); }
        if (checkpointId === 'empty') return res.end(JSON.stringify({ status: 'complete', sessions: [{ messages: [{ toolCalls: [{ name: 'Bash', input: { command: ' ' } }] }] }] }));
        if (checkpointId === 'failed') return res.end(JSON.stringify({ status: 'failed', sessions: [{ messages: [{ toolCalls: [{ name: 'Bash', input: { command: 'npm test' } }] }] }] }));
        assert.equal(checkpointId, 'supported');
        return res.end(JSON.stringify({ status: 'complete', sessions: [{ messages: [{ toolCalls: [{ name: 'Bash', input: { command: forcePushCmd } }] }] }] }));
      }
      if (req.url.includes('/commits/') && !req.url.endsWith('/check-runs')) return res.end(JSON.stringify({ commit: { message: 'feat: agent update' } }));
      if (req.url.endsWith('/reviews')) return res.end(JSON.stringify({ review_id: 'rev_e2e' }));
      return res.end(JSON.stringify({ ok: true }));
    });
  });

  const mockUrl = await listen(mockEntire);
  const app = createEntirePluginApp({
    slug: 'thumbgate',
    appOrigin: 'http://127.0.0.1',
    privateKeyPem: pluginKp.privateKeyPem,
    kid: pluginKp.kid,
    trustedDeliveryIssuers: new Set([mockUrl]),
    allowedCores: new Set([mockUrl]),
    stateDir: tmpDir,
    awaitProcessing: true,
  });
  const pluginServer = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const handled = await app.handleRequest(req, res, parsed);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  const pluginUrl = await listen(pluginServer);

  try {
    // 1. JWKS & Status
    const jwksRes = await fetch(`${pluginUrl}/entire/.well-known/jwks.json`);
    assert.equal(jwksRes.status, 200);
    const jwks = await jwksRes.json();
    assert.equal(jwks.keys[0].kid, 'plug-e2e');

    const statusRes = await fetch(`${pluginUrl}/entire/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.configured, true);
    assert.equal(statusJson.plugin, 'thumbgate');

    // 2. Install -> Callback flow
    const installRes = await fetch(`${pluginUrl}/entire/install`, { redirect: 'manual' });
    assert.equal(installRes.status, 302);
    const loc = new URL(installRes.headers.get('location'));
    const stateVal = loc.searchParams.get('state');
    const setCookie = installRes.headers.get('set-cookie').split(';')[0];
    const now = Math.floor(Date.now() / 1000);
    const receiptJwt = signEdDsaJwt(
      { typ: 'entire-install-receipt+jwt', kid: entireKp.kid },
      { iss: mockUrl, aud: 'urn:entire:plugin:thumbgate', plugin_id: 'thumbgate', installation_id: 'ins_live_1', project_id: 'proj_1', project_name: 'demo', forge: 'github', state: stateVal, jti: 'rcpt_e2e_1', iat: now, exp: now + 300 },
      entireKp.privateKeyPem,
    );
    const cbRes = await fetch(`${pluginUrl}/entire/callback?receipt=${encodeURIComponent(receiptJwt)}&state=${encodeURIComponent(stateVal)}`, {
      headers: { cookie: setCookie },
    });
    assert.equal(cbRes.status, 200);
    assert.match(await cbRes.text(), /ThumbGate is connected to Entire/);
    assert.ok(fs.existsSync(path.join(tmpDir, 'state.json')));

    // 3. Verified Trail Webhook -> Checkpoint Transcript -> Check Runs + Trail Findings
    const delivery = {
      delivery_id: 'dlv_e2e_1', plugin_id: 'thumbgate', installation_id: 'ins_live_1', core_url: mockUrl, api_url: mockUrl,
      event: {
        id: 'evt_1', type: 'trail.change.opened', time: new Date().toISOString(),
        payload: {
          repository: { id: 'repo_01' },
          change: { number: 12, branch: 'feat/demo', head_sha: 'c'.repeat(40), state: 'open' },
        },
      },
    };
    const raw = Buffer.from(JSON.stringify(delivery), 'utf8');
    const whJwt = signEdDsaJwt(
      { kid: entireKp.kid },
      { iss: mockUrl, aud: 'thumbgate', jti: 'wh_e2e_1', body_sha256: sha256B64u(raw), iat: now, exp: now + 300 },
      entireKp.privateKeyPem,
    );
    const whRes = await fetch(`${pluginUrl}/entire/webhook`, {
      method: 'POST', headers: { authorization: `Bearer ${whJwt}`, 'content-type': 'application/json' }, body: raw,
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.evaluated, true);
    assert.equal(whJson.checkpointsScanned, 1);
    assert.equal(whJson.conclusion, 'failure');
    assert.ok(calls.some((c) => c.url.endsWith('/check-runs') && c.body.check_suite.key === 'thumbgate' && c.body.check_suite.conclusion === 'failure'));
    assert.ok(calls.some((c) => c.url.endsWith('/trails/12/reviews/rev_e2e/comments') && c.body.comments.length >= 1));

    // 4. Duplicate delivery_id returns 200 duplicate without re-running
    const whJwt2 = signEdDsaJwt(
      { kid: entireKp.kid },
      { iss: mockUrl, aud: 'thumbgate', jti: 'wh_e2e_2', body_sha256: sha256B64u(raw), iat: now, exp: now + 300 },
      entireKp.privateKeyPem,
    );
    const dupRes = await fetch(`${pluginUrl}/entire/webhook`, {
      method: 'POST', headers: { authorization: `Bearer ${whJwt2}`, 'content-type': 'application/json' }, body: raw,
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).duplicate, true);

    const reports = () => calls.filter((c) => /check-runs|\/reviews/.test(c.url)).length;
    const before = reports();
    for (const [index, [shaChar, checkpointsScanned]] of [['d', 0], ['e', 1], ['f', 0], ['a', 0]].entries()) {
      const headSha = shaChar.repeat(40);
      const event = {
        ...delivery, delivery_id: `dlv_no_evidence_${index}`,
        event: {
          id: `evt_no_evidence_${index}`, type: 'trail.change.updated', time: new Date().toISOString(),
          payload: {
            actor: { account: { id: 'fixture_account' } },
            change: { id: 'fixture_change', number: 12, base: 'main', branch: 'feat/demo', head_sha: headSha, title: 'Fixture' },
            commit: { author: { name: 'Fixture', email: 'fixture@example.invalid' }, subject: 'Fixture' },
            repository: { id: 'repo_01', path: 'gh/acme/widget' },
            trail: { id: 'fixture_trail', number: 12 },
            changed_fields: { head_sha: headSha },
          },
        },
      };
      const data = Buffer.from(JSON.stringify(event), 'utf8');
      const token = signEdDsaJwt({ kid: entireKp.kid }, {
        iss: mockUrl, aud: 'thumbgate', jti: `jti_no_evidence_${index}`,
        body_sha256: sha256B64u(data), iat: now, exp: now + 300,
      }, entireKp.privateKeyPem);
      const res = await fetch(`${pluginUrl}/entire/webhook`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: data,
      });
      assert.equal(res.status, 200);
      const result = await res.json();
      for (const [key, value] of Object.entries({ evaluated: false, conclusion: 'neutral', skipped: 'no-command-evidence', checkpointsScanned, commandsScanned: 0 })) {
        assert.equal(result[key], value, `evidence case ${shaChar}, field ${key}`);
      }
    }
    assert.equal(reports(), before);
  } finally {
    pluginServer.close();
    mockEntire.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('main API server serves /entire, /entire.md, /entire/status, /entire/.well-known/jwks.json, and launch blog', async () => {
  const prevInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  const server = createApiServer();
  const baseUrl = await listen(server);
  try {
    const pageRes = await fetch(`${baseUrl}/entire`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Pre-action firewall for every Entire Trail/);
    assert.match(html, /\/entire\/install/);

    const mdRes = await fetch(`${baseUrl}/entire.md`);
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.headers.get('content-type') || '', /text\/markdown/);

    const statusRes = await fetch(`${baseUrl}/entire/status`);
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).plugin, 'thumbgate-ai');

    const jwksRes = await fetch(`${baseUrl}/entire/.well-known/jwks.json`);
    assert.equal(jwksRes.status, 200);
    const jwks = await jwksRes.json();
    assert.ok(Array.isArray(jwks.keys));

    const blogRes = await fetch(`${baseUrl}/blog/2026-12-18-entire-self-serve-plugin`);
    assert.equal(blogRes.status, 200);
    assert.match(await blogRes.text(), /Introducing the ThumbGate Self-Serve Plugin for Entire/);
  } finally {
    server.close();
    if (prevInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
    else process.env.THUMBGATE_ALLOW_INSECURE = prevInsecure;
  }
});
