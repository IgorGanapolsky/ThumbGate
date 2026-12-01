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
