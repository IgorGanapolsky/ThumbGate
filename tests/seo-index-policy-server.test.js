'use strict';

// The real server must send noindex on every kind of pruned page (compare, guides, learn, blog, root)
// and leave every pruned page out of /sitemap.xml.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPolicy } = require('../scripts/seo-index-policy');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-seo-noindex-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmp;
process.env.THUMBGATE_NO_TELEMETRY = '1';
process.env.THUMBGATE_NO_RATE_LIMIT = '1';
process.env.THUMBGATE_API_KEY = 'test-key-seo-noindex';
const { startServer } = require('../src/api/server');

let handle;
let origin;
test.before(async () => {
  handle = await startServer({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${handle.port}`;
});
test.after(async () => {
  if (handle && handle.server) await new Promise((resolve) => handle.server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('pruned pages of every kind carry noindex; kept pages do not', async () => {
  for (const page of ['/compare/arcade', '/guides/vllm-serving-guardrails', '/learn/mellum-instruct-no-thinking-routing', '/blog/inside-your-boundary', '/federal', '/gov', '/gaming', '/aias-registration-yt']) {
    const res = await fetch(`${origin}${page}`);
    assert.equal(res.status, 200, page);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, follow', page);
  }
  for (const page of ['/', '/pricing', '/compare/speclock', '/learn/stop-ai-agent-force-push', '/blog/no-llm-in-the-gate']) {
    const res = await fetch(`${origin}${page}`);
    assert.equal(res.status, 200, page);
    assert.doesNotMatch(String(res.headers.get('x-robots-tag') || ''), /noindex/, page);
  }
});

test('the sitemap lists no pruned page', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  for (const page of loadPolicy().keys()) {
    assert.ok(!sitemap.includes(`${page}</loc>`), `${page} is still in the sitemap`);
  }
  assert.match(sitemap, /\/guides\/claude-code-feedback<\/loc>/);
});

function rawRequest(method, pathAndQuery, host) {
  const http = require('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: handle.port, method, path: pathAndQuery, headers: { host } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

test('www.thumbgate.ai redirects to the bare domain, keeping path and query', async () => {
  const get = await rawRequest('GET', '/pricing?utm_source=x', 'www.thumbgate.ai');
  assert.equal(get.status, 301);
  assert.equal(get.location, 'https://thumbgate.ai/pricing?utm_source=x');
  const wwwPost = await rawRequest('POST', '/v1/feedback/capture', 'WWW.thumbgate.ai:443');
  const barePost = await rawRequest('POST', '/v1/feedback/capture', 'thumbgate.ai');
  assert.ok(wwwPost.status < 300 || wwwPost.status >= 400, `a POST to www is served, not redirected (got ${wwwPost.status})`);
  assert.equal(wwwPost.status, barePost.status, 'a POST is handled the same on www and the bare host');
  const doubleSlash = await rawRequest('GET', '//pricing?utm_source=x', 'www.thumbgate.ai');
  assert.equal(doubleSlash.location, 'https://thumbgate.ai//pricing?utm_source=x');
  const api = await rawRequest('GET', '/v1/billing/session?sessionId=x', 'www.thumbgate.ai');
  assert.ok(api.status < 300 || api.status >= 400, `API GETs on www are served, not redirected (got ${api.status})`);
  const bare = await rawRequest('GET', '/pricing', 'thumbgate.ai');
  assert.equal(bare.status, 200);
});

test('the old Railway host redirects pages to thumbgate.ai but still serves /health', async () => {
  const railway = 'thumbgate-production.up.railway.app';
  const page = await rawRequest('GET', '/pricing?utm_source=x', railway);
  assert.equal(page.status, 301);
  assert.equal(page.location, 'https://thumbgate.ai/pricing?utm_source=x');
  const health = await rawRequest('GET', '/health', railway);
  assert.equal(health.status, 200);
  const openapi = await rawRequest('GET', '/openapi.yaml', railway);
  assert.equal(openapi.status, 200, 'hosted imports of the OpenAPI file keep working on the legacy host');
  const learn = await rawRequest('GET', '/learn/claude-code-force-pushed-to-main', railway);
  assert.equal(learn.status, 301);
});
