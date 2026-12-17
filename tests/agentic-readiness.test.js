'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function request(server, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: reqPath,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('llms.txt includes concrete when-to-use guidance for AI agents', () => {
  const llms = fs.readFileSync(path.join(ROOT, '.well-known', 'llms.txt'), 'utf8');
  assert.match(llms, /^## When to use ThumbGate/m);
  assert.match(llms, /gate_check/);
  assert.match(llms, /capture_feedback/);
  assert.match(llms, /\/openapi\.json/);
});

test('homepage links /docs and includes complete Organization contactPoint and address JSON-LD', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /href="\/docs"/);
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]));
  const org = blocks.find((b) => b['@type'] === 'Organization');
  assert.ok(org, 'Organization JSON-LD must exist');
  assert.equal(org.email, 'support@thumbgate.ai');
  assert.equal(org.contactPoint['@type'], 'ContactPoint');
  assert.equal(org.contactPoint.email, 'support@thumbgate.ai');
  assert.equal(org.address['@type'], 'PostalAddress');
  assert.equal(org.address.addressCountry, 'US');
});

test('filterOriginTrialTokensForHost scopes thumbgate.app WebMCP tokens away from thumbgate.ai', () => {
  const { __test__ } = require('../src/api/server');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const tokens = [...html.matchAll(/<meta\s+http-equiv="origin-trial"\s+content="([^"]+)"/gi)].map((m) => m[1]);
  assert.ok(tokens.length >= 2);
  assert.equal(__test__.filterOriginTrialTokensForHost(tokens, 'thumbgate.ai').length, 0);
  assert.equal(__test__.filterOriginTrialTokensForHost(tokens, 'www.thumbgate.ai').length, 0);
  assert.ok(__test__.filterOriginTrialTokensForHost(tokens, 'thumbgate.app').length >= 1);
  assert.ok(__test__.filterOriginTrialTokensForHost(tokens, 'www.thumbgate.app').length >= 1);
  assert.equal(__test__.filterOriginTrialTokensForHost(tokens, 'localhost:8787').length, tokens.length);
});

test('server returns Markdown 404, RFC RateLimit headers, and 100%-typed OpenAPI schema', async () => {
  if (process.env.CODEX_SANDBOX) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-agentic-'));
  const savedEnv = {
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    THUMBGATE_PROOF_DIR: process.env.THUMBGATE_PROOF_DIR,
    THUMBGATE_API_KEY: process.env.THUMBGATE_API_KEY,
    _TEST_API_KEYS_PATH: process.env._TEST_API_KEYS_PATH,
  };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_PROOF_DIR = dir;
  process.env.THUMBGATE_API_KEY = 'agentic-test-key';
  process.env._TEST_API_KEYS_PATH = path.join(dir, 'api-keys.json');
  const { startServer } = require('../src/api/server');
  const started = await startServer({ port: 0, host: '127.0.0.1' });
  const server = started.server || started;
  try {
    // 1. Markdown 404 when Accept: text/markdown
    const md404 = await request(server, '/__agentic-404-probe', { Accept: 'text/markdown' });
    assert.equal(md404.status, 404);
    assert.match(String(md404.headers['content-type']), /^text\/markdown/i);
    assert.match(String(md404.headers.vary || ''), /Accept/i);
    assert.ok(md404.body.length >= 40);
    assert.match(md404.body, /\/docs/);
    assert.match(md404.body, /\/llms\.txt/);

    // 2. HTML 404 when browser Accept
    const html404 = await request(server, '/__agentic-404-probe', { Accept: 'text/html' });
    assert.equal(html404.status, 404);
    assert.match(String(html404.headers['content-type']), /^text\/html/i);

    // 3. RFC RateLimit headers on /health and /openapi.json
    const health = await request(server, '/health');
    assert.equal(health.status, 200);
    assert.ok(health.headers['ratelimit-limit'], 'missing RateLimit-Limit');
    assert.ok(health.headers['ratelimit-remaining'], 'missing RateLimit-Remaining');
    assert.ok(health.headers['ratelimit-reset'], 'missing RateLimit-Reset');
    assert.ok(health.headers['ratelimit-policy'], 'missing RateLimit-Policy');

    // 4. OpenAPI JSON has 100% operation descriptions, typed 2xx schemas, RFC 9457 error model, and deprecation policy
    const openapiRes = await request(server, '/openapi.json');
    assert.equal(openapiRes.status, 200);
    const spec = JSON.parse(openapiRes.body);
    assert.match(spec.info.description, /Deprecation|Sunset/i);
    assert.ok(spec.components.schemas.ProblemDetail, 'ProblemDetail schema required');
    let opCount = 0;
    for (const [p, methods] of Object.entries(spec.paths || {})) {
      for (const [m, op] of Object.entries(methods)) {
        if (!['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(m)) continue;
        opCount++;
        assert.ok(op.summary && op.description, `${m.toUpperCase()} ${p} missing summary/description`);
        const resps = op.responses || {};
        assert.ok(
          Object.entries(resps).some(([c, r]) => /^2\d\d$/.test(c) && r && r.content && Object.values(r.content).some((v) => v && v.schema)),
          `${m.toUpperCase()} ${p} missing typed 2xx response schema`
        );
        assert.ok(resps['400'] && resps['429'] && resps['500'], `${m.toUpperCase()} ${p} missing typed 4xx/5xx error responses`);
      }
    }
    assert.ok(opCount >= 50, `expected >=50 operations, got ${opCount}`);
  } finally {
    server.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
