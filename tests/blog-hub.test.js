'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('blog hub is a Poolside-style series index with CTAs', () => {
  const hub = read('public', 'blog.html');
  assert.match(hub, /Agent Firewall Engineering/i);
  assert.match(hub, /Process over outcome/i);
  assert.match(hub, /Inside your boundary/i);
  assert.match(hub, /href="\/blog\/process-over-outcome-gates"/);
  assert.match(hub, /href="\/blog\/inside-your-boundary"/);
  assert.match(hub, /href="\/blog\/a-10-dollar-vps-is-not-a-computer"/);
  assert.match(hub, /Igor Ganapolsky · 7 min read/);
assert.match(hub, /href="\/blog\/a-receipt-is-not-world-state"/);
  assert.match(hub, /Igor Ganapolsky · 11 min read/);

  assert.match(hub, /class="nav-buy" href="\/pilot">Team pilot · by request<\/a>/);
  assert.doesNotMatch(hub, /Enterprise gate · \$499/);
  assert.match(hub, /"@type": "Blog"/);
});

test('blog posts exist with honest process and boundary claims', () => {
  const processPost = read('public', 'blog', 'process-over-outcome-gates.html');
  const boundaryPost = read('public', 'blog', 'inside-your-boundary.html');

  assert.match(processPost, /Process over outcome/i);
  assert.match(processPost, /not(?:<\/strong>)?\s*retrain your model/i);
  assert.match(processPost, /Autoresearch safety/i);
  // The $499 Setup Sprint is retired; posts point teams at the pilot.
  assert.doesNotMatch(processPost, /\$499|Setup Sprint/);
  assert.match(processPost, /href="\/pilot"/);

  assert.match(boundaryPost, /inside your boundary/i);
  assert.match(boundaryPost, /Local-first checks/i);
  assert.match(boundaryPost, /30-day team pilot/i);
  assert.doesNotMatch(boundaryPost, /\$499|Setup Sprint/);
  assert.match(boundaryPost, /do not claim a full air-gapped/i);

  const computerPost = read('public', 'blog', 'a-10-dollar-vps-is-not-a-computer.html');
  assert.match(computerPost, /A \$10 VPS is not a Computer/);
  assert.match(computerPost, /Igor Ganapolsky · 7 min read/);
  assert.match(computerPost, /CHAT_COMPLETIONS_ONLY/);
  assert.match(computerPost, /POLICY_CUE_NOT_DRIVER/);
  assert.match(computerPost, /thumbgate\.app\/\?utm_source=blog/);
  assert.match(computerPost, /cursor\.com\/blog/);
  assert.match(computerPost, /Related posts/);
  assert.doesNotMatch(computerPost, /\$499/);
  assert.doesNotMatch(computerPost, /Continuity/);
  assert.doesNotMatch(computerPost, /1,800/);
const receiptPost = read('public', 'blog', 'a-receipt-is-not-world-state.html');
  assert.match(receiptPost, /A receipt is not world-state/);
  assert.match(receiptPost, /Igor Ganapolsky · 11 min read/);
  assert.match(receiptPost, /Table of Contents/);
  assert.match(receiptPost, /Related posts/);
  assert.match(receiptPost, /cursor\.com\/blog/);
  assert.match(receiptPost, /thumbgate\.ai\/guide\?utm_source=blog/);
  assert.match(receiptPost, /"@type": "FAQPage"/);
  assert.match(receiptPost, /articleSection": "research"/);
  assert.doesNotMatch(receiptPost, /\$499/);
  assert.doesNotMatch(receiptPost, /Hashnode/i);

});

test('server maps /blog/* posts like learn and guides', () => {
  const server = read('src', 'api', 'server.js');
  assert.match(server, /const BLOG_DIR = /);
  assert.match(server, /BLOG_PAGE_PATHS_BY_SLUG/);
  assert.match(server, /pathname\.startsWith\('\/blog\/'\)/);
  assert.match(server, /dir: 'blog', route: '\/blog'/);
});

test('long-form posts use the shared article template from the blog style guide', () => {
  const guide = read('docs', 'BLOG_STYLE_GUIDE.md');
  assert.match(guide, /approaches only/i);
  assert.match(guide, /What this does not do/);
  const css = read('public', 'assets', 'blog-article.css');
  assert.match(css, /--measure: 40rem/);
  assert.match(css, /\.figure-wide/);
  // Borrow approaches, not branding: no third-party web fonts or another company's type names.
  assert.doesNotMatch(css, /@import|@font-face|anthropic/i);
  for (const slug of ['no-llm-in-the-gate', 'process-over-outcome-gates']) {
    const post = read('public', 'blog', `${slug}.html`);
    assert.match(post, /href="\/assets\/blog-article\.css"/, slug);
    assert.match(post, /The short version/, slug);
    assert.match(post, /class="toc"/, slug);
    assert.match(post, /What this does not do/, slug);
    assert.match(post, /How we measured/, slug);
    assert.match(post, /class="footnotes/, slug);
    assert.match(post, /Related posts/, slug);
    assert.match(post, /"dateModified": "2026-12-01"/, slug);
    assert.match(post, /<figcaption>/, slug);
    assert.doesNotMatch(post, /<style>/, slug);
  }
  const gatePost = read('public', 'blog', 'no-llm-in-the-gate.html');
  assert.match(gatePost, /0 of 67/);
  assert.match(gatePost, /27 of 27/);
  // Force-push and rm -rf on home/root block by default since 1.58 → 1.62; never describe them as warn-only.
  assert.doesNotMatch(gatePost, /Warn \+ log<\/td><td><code>rm -rf/);
});
