'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const NEW_PAGES = [
  {
    file: 'public/compare/claude-md.html',
    canonical: 'https://thumbgate.ai/compare/claude-md',
    mustContain: ['CLAUDE.md', 'PreToolUse', 'Sent to ThumbGate cloud', 'Kept on your computer', '$149/yr', '3 active personal learned rules'],
  },
  {
    file: 'public/compare/dangerously-skip-permissions.html',
    canonical: 'https://thumbgate.ai/compare/dangerously-skip-permissions',
    mustContain: ['--dangerously-skip-permissions', 'onFailure: "block"', 'Rule #0001', 'Sent to ThumbGate cloud'],
  },
  {
    file: 'public/guides/import-claude-md-rules.html',
    canonical: 'https://thumbgate.ai/guides/import-claude-md-rules',
    mustContain: [
      'claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate',
      '/plugin install thumbgate@thumbgate-marketplace',
      '/reload-plugins',
      'read-only',
      'thumbgate init --agent kiro',
    ],
  },
];

test('Enjoy.dev-inspired comparison and import wedge pages ship with canonical metadata and honest pricing', () => {
  for (const page of NEW_PAGES) {
    const fullPath = path.join(ROOT, page.file);
    assert.ok(fs.existsSync(fullPath), `Missing page: ${page.file}`);
    const html = fs.readFileSync(fullPath, 'utf8');
    assert.ok(html.includes(`rel="canonical" href="${page.canonical}"`), `${page.file} missing canonical link`);
    assert.ok(!/\$99\s*\/?\s*seat/i.test(html), `${page.file} must not reference stale $99/seat pricing`);
    assert.ok(!/npx\s+thumbgate/i.test(html), `${page.file} must stay plugin-first and avoid npx thumbgate`);
    assert.ok(!/thumbgate@thumbgate(?![-a-z])/i.test(html), `${page.file} must use thumbgate@thumbgate-marketplace`);
    for (const phrase of page.mustContain) {
      assert.ok(html.includes(phrase), `${page.file} missing expected content: ${phrase}`);
    }
  }
});

test('public/compare.html links all three high-intent comparison and migration pages', () => {
  const compareHtml = fs.readFileSync(path.join(ROOT, 'public/compare.html'), 'utf8');
  for (const href of ['/compare/claude-md', '/compare/dangerously-skip-permissions', '/guides/import-claude-md-rules']) {
    assert.ok(compareHtml.includes(`href="${href}"`), `public/compare.html missing link to ${href}`);
  }
});
