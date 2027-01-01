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
  assert.match(boundaryPost, /14-day team pilot/i);
  assert.doesNotMatch(boundaryPost, /\$499|Setup Sprint/);
  assert.match(boundaryPost, /do not claim a full air-gapped/i);

  const computerPost = read('public', 'blog', 'a-10-dollar-vps-is-not-a-computer.html');
  assert.match(computerPost, /A \$10 VPS is not a Computer/);
  assert.match(computerPost, /Igor Ganapolsky · 7 min read/);
  assert.match(computerPost, /CHAT_COMPLETIONS_ONLY/);
  assert.match(computerPost, /POLICY_CUE_NOT_DRIVER/);
  assert.doesNotMatch(computerPost, /https?:\/\/thumbgate\.app/i);
  assert.match(computerPost, /href="\/install"/);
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

test('the long-form article template follows the blog style guide', () => {
  const guide = read('docs', 'BLOG_STYLE_GUIDE.md');
  assert.match(guide, /approaches only/i);
  assert.match(guide, /What this does not do/);
  const css = read('public', 'assets', 'blog-article.css');
  assert.match(css, /--measure: 40rem/);
  assert.match(css, /\.figure-wide/);
  // Borrow approaches, not branding: no third-party web fonts or another company's type names.
  assert.doesNotMatch(css, /@import|@font-face|anthropic/i);
  const js = read('public', 'assets', 'blog-article.js');
  assert.match(js, /requestAnimationFrame/);
});

test('no-llm-in-the-gate uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'no-llm-in-the-gate.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /0 of 67/);
  assert.match(post, /27 of 27/);
  // Force-push and rm -rf on home or root are default denies; never describe them as warn-only again.
  assert.doesNotMatch(post, /Warn \+ log<\/td><td><code>rm -rf/);
});

test('process-over-outcome-gates uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'process-over-outcome-gates.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /17 ways to fake a green run/);
});

test('the git-at-agent-scale benchmark runs and measures every operation it reports', () => {
  const { run } = require(path.join(root, 'evals', 'bench', 'git-at-agent-scale.bench.js'));
  const out = run();
  assert.equal(out.trackedFiles, 2000);
  assert.equal(out.sanity.isDirty, true);
  assert.deepEqual(out.sanity.stagedFiles, ['staged.js']);
  for (const key of ['subprocess', 'cacheHit', 'cacheMiss', 'rendezvous', 'hashAnchor']) {
    assert.ok(out.results[key].medianMs >= 0, key);
    assert.ok(out.results[key].p95Ms >= out.results[key].medianMs, key);
  }
});

test('git-at-agent-scale reports reproducible timings and states where each module is used', () => {
  const post = read('public', 'blog', 'git-at-agent-scale.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="table-wrap"/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /bench\/git-at-agent-scale\.bench\.js/);
  assert.match(post, /not in the default check/);
  // The Aug 19 table's unreproducible speedup claims stay gone.
  assert.doesNotMatch(post, /213x|312x|149x/);
  assert.doesNotMatch(post, /<style>/);
});

test('/onboarding includes Zeely-inspired 6-step Guardrail Blueprint funnel with fair matrix and zero npmjs commands', () => {
  const html = read('public', 'onboarding.html');
  assert.match(html, /id="zeely-guardrail-funnel"/);
  assert.match(html, /id="zf-seg-1"/);
  assert.match(html, /id="zf-seg-3"/);
  assert.match(html, /Which AI coding agent do you run most\?/);
  assert.match(html, /Natural-language coding guidance/);
  assert.match(html, /0% rule decay at 256K\+ tokens \/ KV compression/);
  assert.match(html, /npx skills add IgorGanapolsky\/ThumbGate/);
  assert.match(html, /brew install igorganapolsky\/tap\/thumbgate/);
  assert.doesNotMatch(html, /\bnpx\s+thumbgate\b/);
  assert.doesNotMatch(html, /"softwareVersion":\s*"1\.99\.0"/);
});

test('2027-01-01 Amodei + LastKV + Interpretability essay is linked on /blog and /compare/anthropic-containment with Read with your agent', () => {
  const slug = '2027-01-01-luck-is-not-a-firewall-kv-cache-amodei-interpretability';
  const post = read('public', 'blog', `${slug}.html`);
  const hub = read('public', 'blog.html');
  const compare = read('public', 'compare', 'anthropic-containment.html');

  assert.match(hub, new RegExp(`href="/blog/${slug}"`));
  assert.match(post, /Luck Is Not a Firewall/);
  assert.match(post, /Dario Amodei/);
  assert.match(post, /LastKV/);
  assert.match(post, /Assistant Axis/);
  assert.match(post, /What this does not do/);
  assert.match(post, /id="read-with-your-agent"/);
  assert.match(post, /https:\/\/chatgpt\.com\/\?q=/);
  assert.match(post, /https:\/\/claude\.ai\/new\?q=/);
  assert.match(post, /npx skills add IgorGanapolsky\/ThumbGate/);
  assert.doesNotMatch(post, /\bnpx\s+thumbgate\b/);

  assert.match(compare, /January 2027 update: luck is not a firewall/);
  assert.match(compare, /id="read-with-your-agent"/);
});
