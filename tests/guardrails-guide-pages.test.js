'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const slugs = ['ai-agent-guardrails', 'should-your-ai-warn-or-stop-you'];

test('guide pages are canonical, listed in the learn hub and every internal link resolves', () => {
  for (const slug of slugs) {
    const html = read(`public/learn/${slug}.html`);
    assert.match(html, new RegExp(`rel="canonical" href="https://thumbgate.ai/learn/${slug}"`));
    assert.ok(read('public/learn.html').includes(`href="/learn/${slug}"`), slug);
    for (const [, href] of html.matchAll(/href="(\/(?:learn|guides)\/[a-z0-9-]+)"/g)) {
      assert.ok(fs.existsSync(path.join(root, 'public', `${href}.html`)), `${slug} links ${href}`);
    }
  }
});

test('pages say a thumbs-down warns by default and blocking is a setting', () => {
  const html = read('public/learn/should-your-ai-warn-or-stop-you.html');
  assert.match(html, /By default a rule learned from a thumbs-down warns/);
  assert.match(html, /THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
  assert.match(read('scripts/feedback-loop.js'), /THUMBGATE_THUMBS_DOWN_BLOCKS/);
});

test('guide quotes the two survey figures with their real meaning and sources', () => {
  const html = read('public/learn/ai-agent-guardrails.html');
  assert.match(html, /54%/);
  assert.match(html, /107 companies/);
  assert.match(html, /18% a confirmed incident and 36% a near-miss/);
  assert.match(html, /21%/);
  assert.match(html, /3,235/);
  assert.match(html, /planning to use AI agents within two years/);
  assert.doesNotMatch(html, /33-point|33-percentage|Gartner/);
});
