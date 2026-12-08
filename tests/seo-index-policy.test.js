'use strict';

// config/seo-index-policy.json prunes pages from search indexes (Igor's site review, 2026-12-01).
// Every listed path must be a real page, and the pages buyers land on must never be pruned.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPolicy, normalizePagePath, isNoindexPath } = require('../scripts/seo-index-policy');
const { THUMBGATE_SEO_SITEMAP_ENTRIES } = require('../scripts/seo-gsd');

const ROOT = path.join(__dirname, '..');
const generated = new Set(THUMBGATE_SEO_SITEMAP_ENTRIES.map((entry) => entry.path));

test('every pruned path is a page the site serves', () => {
  const reasons = loadPolicy();
  assert.ok(reasons.size > 50);
  for (const [page, reason] of reasons) {
    if (/\(alias of /.test(reason)) continue;
    const file = path.join(ROOT, 'public', `${page}.html`);
    assert.ok(fs.existsSync(file) || generated.has(page), `${page} is neither a public/*.html file nor a seo-gsd page`);
  }
});

test('the pages a Claude Code developer lands on stay indexed', () => {
  for (const page of [
    '/', '/pricing', '/guide', '/demo', '/install',
    '/guides/claude-code-feedback', '/guides/claude-code-hooks', '/guides/claude-code-pretooluse-hook',
    '/guides/stop-repeated-ai-agent-mistakes', '/guides/stop-claude-code-deleting-files', '/guides/pre-action-checks',
    '/compare/claude-code-hooks', '/compare/speclock', '/learn/stop-ai-agent-force-push', '/learn/enforcement-matrix',
  ]) {
    assert.equal(isNoindexPath(page), false, `${page} must stay indexed`);
  }
});

test('path matching ignores a trailing slash, .html and case', () => {
  assert.equal(normalizePagePath('/Compare/Arcade.html'), '/compare/arcade');
  assert.equal(normalizePagePath('/compare/arcade/'), '/compare/arcade');
  assert.equal(isNoindexPath('/compare/arcade.html'), true);
  assert.equal(normalizePagePath('/'), '/');
});

test('aliases of a pruned page carry the same noindex', () => {
  for (const alias of ['/gov', '/government', '/gaming', '/industry-playbook/gaming', '/aias-registration-yt']) {
    assert.equal(isNoindexPath(alias), true, alias);
  }
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'seo-index-policy.json'), 'utf8'));
  for (const [alias, target] of Object.entries(policy.aliases)) {
    if (alias.startsWith('$')) continue;
    assert.equal(isNoindexPath(target), true, `${alias} points at ${target}, which must be pruned`);
  }
});

test('the honest comparison page names each alternative, its price and what ThumbGate does not do', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'compare', 'claude-code-correction-tools.html'), 'utf8');
  for (const name of ['Dippy', 'claude-smart', 'Claude Toolkit', 'Pushary', 'withHuman', 'Claude Code memory']) {
    assert.ok(html.includes(name), `${name} is compared`);
  }
  assert.match(html, /\$19\.99\/year/);
  assert.match(html, /From \$9\.99\/month/);
  assert.match(html, /\$20\/user\/month/);
  assert.match(html, /\$19\/month or \$149\/year/);
  assert.match(html, /<h2>When Claude Code alone is enough<\/h2>/);
  assert.match(html, /<h2>What ThumbGate does not do<\/h2>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/thumbgate\.ai\/compare\/claude-code-correction-tools" \/>/);
  // uninstall ships after npm 1.64.0, so the page must not offer it as available today
  assert.match(html, /from the next npm release, remove it with <code>npx thumbgate uninstall<\/code>/);
  assert.equal(isNoindexPath('/compare/claude-code-correction-tools'), false);
});

test('Q&A page answers the buyer questions from the product facts, in markup and on the page', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'guides', 'thumbgate-questions-answered.html'), 'utf8');
  const jsonLd = JSON.parse(page.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/)[1]);
  const asked = jsonLd.mainEntity.map((q) => q.name);
  for (const q of ['What does ThumbGate deny on a fresh install?', 'What only warns?', 'Which agents does ThumbGate enforce in?', 'What is free and what does Pro add?', 'What leaves my machine?', 'Can my team share rules?']) {
    assert.ok(asked.includes(q), `markup asks: ${q}`);
    assert.ok(page.includes(`<h3>${q.replace(/'/g, '&#39;')}</h3>`) || page.includes(`<h3>${q}</h3>`), `page shows: ${q}`);
  }
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  for (const entry of jsonLd.mainEntity) {
    const text = entry.acceptedAnswer && entry.acceptedAnswer.text;
    assert.ok(text && text.length > 20, `markup answers: ${entry.name}`);
    assert.ok(page.includes(`<h3>${esc(entry.name)}</h3>\n<p>${esc(text)}</p>`), `visible answer matches markup: ${entry.name}`);
  }
  assert.match(jsonLd.mainEntity.find((q) => q.name === 'Can my team share rules?').acceptedAnswer.text, /^Yes, for teams on a Team plan or pilot\./);
  assert.match(jsonLd.mainEntity.find((q) => q.name === 'What does ThumbGate deny on a fresh install?').acceptedAnswer.text, /git push origin main/);
  assert.doesNotMatch(page, /__PRO_PRICE/, 'static guide has real prices, not server placeholders');
  assert.match(page, /<link rel="canonical" href="https:\/\/thumbgate\.ai\/guides\/thumbgate-questions-answered"/);
});

test('the /lessons app page is noindex', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'lessons.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex">/);
});
