const test = require('node:test');
const assert = require('node:assert/strict');

const {
  htmlToMarkdown, negotiateMarkdown, markdownAlternateHeaders, prefersMarkdown, resolveMarkdownPageFile,
} = require('../src/api/markdown-pages');

test('prefersMarkdown honours q-values and ignores plain browsers', () => {
  assert.equal(prefersMarkdown('text/markdown'), true);
  assert.equal(prefersMarkdown('text/markdown, text/html;q=0.5'), true);
  assert.equal(prefersMarkdown('text/html, text/markdown;q=0.5'), false);
  assert.equal(prefersMarkdown('text/html,application/xhtml+xml,*/*;q=0.8'), false);
  assert.equal(prefersMarkdown('text/markdown;q=0'), false);
  assert.equal(prefersMarkdown(undefined), false);
});

test('htmlToMarkdown keeps headings, links, lists and code, and drops scripts and nav', () => {
  const md = htmlToMarkdown(`<html><head><title>T &amp; Co</title><meta name="description" content="Desc"></head><body>
    <nav><a href="/x">Menu</a></nav><script>alert(1)</script>
    <h1>Head</h1><p>See <a href="/pricing">pricing</a> and <code>npx thumbgate init</code>.</p>
    <ul><li>one</li><li><strong>two</strong></li></ul><pre><code>a &lt; b</code></pre>
    <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>`, { canonical: 'https://thumbgate.ai/x' });
  assert.match(md, /^> Desc/m);
  assert.match(md, /^# Head$/m);
  assert.match(md, /\[pricing\]\(https:\/\/thumbgate\.ai\/pricing\)/);
  assert.match(md, /`npx thumbgate init`/);
  assert.match(md, /^- one$/m);
  assert.match(md, /^- \*\*two\*\*$/m);
  assert.match(md, /```\na < b\n```/);
  assert.match(md, /\| A \| B \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
  assert.doesNotMatch(md, /alert|Menu/);
});

test('only public marketing pages get a Markdown twin', () => {
  assert.ok(resolveMarkdownPageFile('/how-it-works.md'));
  assert.ok(resolveMarkdownPageFile('/'));
  assert.ok(resolveMarkdownPageFile('/index.md'));
  for (const hidden of ['/admin', '/dashboard.md', '/onboarding', '/../package.json', '/pilot', '/a/b/c']) {
    assert.equal(resolveMarkdownPageFile(hidden), null, hidden);
  }
});

test('negotiateMarkdown answers .md paths and Accept: text/markdown, and leaves browsers alone', () => {
  const byPath = negotiateMarkdown({ pathname: '/how-it-works.md', accept: '*/*' });
  assert.equal(byPath.statusCode, 200);
  assert.match(byPath.headers['Content-Type'], /^text\/markdown/);
  assert.equal(byPath.headers.Vary, 'Accept');
  assert.match(byPath.body, /^# /m);
  assert.ok(byPath.body.length < 60000);

  const byAccept = negotiateMarkdown({ pathname: '/how-it-works', accept: 'text/markdown, text/html;q=0.8' });
  assert.equal(byAccept.body, byPath.body);

  assert.equal(negotiateMarkdown({ pathname: '/how-it-works', accept: 'text/html' }), null);
  assert.equal(negotiateMarkdown({ pathname: '/llm-context.md', accept: '*/*' }), null);
  assert.equal(negotiateMarkdown({ pathname: '/admin', accept: 'text/markdown' }), null);
});

test('HTML pages advertise their Markdown twin', () => {
  const headers = markdownAlternateHeaders('/how-it-works');
  assert.match(headers.Link, /how-it-works\.md>; rel="alternate"; type="text\/markdown"/);
  assert.equal(markdownAlternateHeaders('/how-it-works.md'), null);
  assert.equal(markdownAlternateHeaders('/admin'), null);
});

test('server answers Markdown for agents and keeps HTML for browsers', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-md-pages-'));
  process.env.THUMBGATE_FEEDBACK_DIR = root;
  process.env._TEST_API_KEYS_PATH = path.join(root, 'api-keys.json');
  process.env._TEST_FUNNEL_LEDGER_PATH = path.join(root, 'funnel-events.jsonl');
  process.env._TEST_REVENUE_LEDGER_PATH = path.join(root, 'revenue-events.jsonl');
  process.env.THUMBGATE_API_KEY = 'md-pages-test-key';
  process.env.STRIPE_SECRET_KEY = '';
  const { createApiServer } = require('../src/api/server');
  const server = createApiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const md = await fetch(`${base}/how-it-works`, { headers: { Accept: 'text/markdown' } });
    assert.equal(md.status, 200);
    assert.match(md.headers.get('content-type'), /^text\/markdown/);
    assert.match(md.headers.get('vary'), /Accept/);
    assert.match(await md.text(), /^# How ThumbGate works/m);

    const twin = await fetch(`${base}/pricing.md`);
    assert.equal(twin.status, 200);
    assert.match(twin.headers.get('content-type'), /^text\/markdown/);

    const html = await fetch(`${base}/how-it-works`, { headers: { Accept: 'text/html' } });
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type'), /^text\/html/);
    assert.match(html.headers.get('link') || '', /how-it-works\.md>; rel="alternate"; type="text\/markdown"/);

    const hidden = await fetch(`${base}/admin.md`);
    assert.notEqual(hidden.headers.get('content-type') || '', 'text/markdown; charset=utf-8');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('htmlToMarkdown keeps escaped angle brackets in inline code and prose', () => {
  const md = htmlToMarkdown('<body><p>Run <code>npx thumbgate unblock &lt;gate-id&gt; --reason x</code> and see &lt;repo&gt;/docs.</p><li>team join <code>&lt;code&gt;</code></li></body>');
  assert.match(md, /`npx thumbgate unblock <gate-id> --reason x`/);
  assert.match(md, /<repo>\/docs/);
  assert.match(md, /- team join `<code>`/);
});

test('server renders template values before converting pricing to Markdown', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-md-pricing-'));
  process.env.THUMBGATE_FEEDBACK_DIR = root;
  process.env._TEST_API_KEYS_PATH = path.join(root, 'api-keys.json');
  process.env.THUMBGATE_API_KEY = 'md-pages-test-key';
  const { createApiServer } = require('../src/api/server');
  const server = createApiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/pricing.md`);
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.doesNotMatch(body, /__[A-Z_]+__/);
    assert.match(body, /\$19/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('htmlToMarkdown does not rebuild a tag or script from nested pieces', () => {
  const md = htmlToMarkdown('<body><h1>Hi</h1><p>a<scr<script>x</script>ipt>alert(1)</scr<script>y</script>ipt>b <<b>b>tail</p></body>');
  assert.doesNotMatch(md, /<\s*\/?\s*script/i);
  assert.doesNotMatch(md, /<[a-z/]/i);
  assert.match(md, /# Hi/);
});
