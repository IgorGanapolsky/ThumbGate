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
