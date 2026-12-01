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
  for (const page of reasons.keys()) {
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
