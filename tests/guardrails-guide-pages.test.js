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
