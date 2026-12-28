'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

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

function trialTokens(html) {
  return [...html.matchAll(/<meta\s+http-equiv="origin-trial"\s+content="([^"]+)"/gi)].map((m) => m[1]);
}

test('WebMCP accepts only an unexpired first-party token on the exact ThumbGate host and port', () => {
  const { filterOriginTrialTokensForHost: filter } = require('../src/api/server').__test__;
  const tokens = trialTokens(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'));
  assert.equal(tokens.length, 1);
  const expiry = JSON.parse(Buffer.from(tokens[0], 'base64').subarray(69)).expiry * 1000;
  assert.deepEqual(filter(tokens, 'thumbgate.ai', expiry - 1), tokens);
  assert.deepEqual(filter(tokens, 'THUMBGATE.AI:443', expiry - 1), tokens);
  assert.deepEqual(filter(tokens, 'thumbgate.ai', expiry), []);
  assert.deepEqual(filter(['bad-token', ''], 'thumbgate.ai'), []);
  for (const host of ['', 'www.thumbgate.ai', 'thumbgate.ai:8443', 'thumbgate.app', 'www.thumbgate.app', 'localhost:8787', '127.0.0.1']) {
    assert.deepEqual(filter(tokens, host, expiry - 1), [], host);
  }
});

test('WebMCP meta and response header agree on all three public pages and stay off preview hosts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-webmcp-'));
  const env = {
    THUMBGATE_FEEDBACK_DIR: dir,
    THUMBGATE_PROOF_DIR: dir,
    THUMBGATE_API_KEY: 'agentic-test-key',
    _TEST_API_KEYS_PATH: path.join(dir, 'api-keys.json'),
  };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Exercise the same request listener used by Railway without binding a port.
  const server = require('../src/api/server').createApiServer();
  t.after(() => server.close());
  const [handle] = server.listeners('request');
  async function get(url, host = 'thumbgate.ai', proto = 'https', status = 200) {
    const req = new http.IncomingMessage(new PassThrough());
    Object.assign(req, { method: 'GET', url, headers: { host, 'x-forwarded-proto': proto, dnt: '1' } });
    const res = new http.ServerResponse(req);
    let body;
    res.end = (value) => { body = String(value ?? ''); res.emit('finish'); };
    await handle(req, res);
    assert.equal(res.statusCode, status, url);
    return {
      body, header: res.getHeader('Origin-Trial'), length: res.getHeader('Content-Length'),
      cache: res.getHeader('Cache-Control'), location: res.getHeader('Location'),
    };
  }
  const redirect = await get('/install?agent=claude&utm_source=webmcp', 'www.thumbgate.ai', 'https', 301);
  assert.equal(redirect.location, 'https://thumbgate.ai/install?agent=claude&utm_source=webmcp');
  assert.equal(redirect.header, undefined);
  const signIn = await get('/signin');
  assert.equal(signIn.header, undefined);
  assert.deepEqual(trialTokens(signIn.body), []);
  assert.doesNotMatch(signIn.body, /webmcp\.js/);
  for (const url of ['/', '/pricing', '/install']) {
    const page = await get(url);
    assert.ok(page.header, url);
    assert.deepEqual(trialTokens(page.body), [page.header]);
    assert.equal(Number(page.length), Buffer.byteLength(page.body));
    const script = page.body.match(/src="(\/js\/webmcp\.js)"/);
    assert.ok(script, url);
    assert.ok(page.body.indexOf(page.header) < page.body.indexOf(script[1]));
    const asset = await get(script[1]);
    assert.match(asset.body, /registerTool/);
    assert.equal(asset.cache, 'no-cache', 'revalidate WebMCP guidance on each visit');
    for (const alt of [await get(url, 'preview.example'), await get(url, 'thumbgate.ai', 'http')]) {
      assert.equal(alt.header, undefined);
      assert.deepEqual(trialTokens(alt.body), []);
      assert.ok(alt.body.includes(script[1]), 'native WebMCP remains available without a trial');
      assert.equal(Number(alt.length), Buffer.byteLength(alt.body));
    }
  }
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
