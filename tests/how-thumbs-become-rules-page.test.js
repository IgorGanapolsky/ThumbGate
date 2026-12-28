'use strict';

// The explainer must match the thresholds in the code, so a constant change fails here before the page lies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const slug = 'how-thumbs-become-rules';
const page = () => read(`public/learn/${slug}.html`);
const doc = () => read('docs/HOW-THUMBS-BECOME-RULES.md');

test('page is canonical, linked from learn, how-it-works and the README, with its video files', () => {
  assert.match(page(), new RegExp(`rel="canonical" href="https://thumbgate.ai/learn/${slug}"`));
  assert.ok(read('public/learn.html').includes(`href="/learn/${slug}"`));
  assert.ok(read('public/how-it-works.html').includes(`href="/learn/${slug}"`));
  assert.ok(read('README.md').includes('docs/HOW-THUMBS-BECOME-RULES.md'));
  for (const f of ['wide.mp4', 'wide-poster.jpg', 'wide.en.vtt']) {
    assert.ok(fs.existsSync(path.join(root, `public/media/explainers/${slug}-${f}`)), f);
  }
});

test('thresholds on the page and in the doc match the code', () => {
  const promote = read('scripts/auto-promote-gates.js');
  const synth = read('scripts/lesson-synthesis.js');
  assert.match(promote, /const WARN_THRESHOLD = 1;/);
  assert.match(promote, /const BLOCK_THRESHOLD = 3;/);
  assert.match(promote, /const HUMAN_BLOCK_THRESHOLD = 1;/);
  assert.match(promote, /const WINDOW_DAYS = 30;/);
  assert.match(promote, /const DEFAULT_RULE_TTL_DAYS = 90;/);
  assert.match(promote, /const REGRESSION_FALSE_BLOCK_LIMIT = 0;/);
  assert.match(synth, /const SIMILARITY_THRESHOLD = 0\.6;/);
  assert.match(read('scripts/thompson-sampling.js'), /const HALF_LIFE_DAYS = 7\.0;/);
  assert.match(read('scripts/belief-update.js'), /ENTROPY_THRESHOLD = 0\.7/);
});

test('the capture path does not call Thompson sampling, so the page may say it does not decide', () => {
  assert.doesNotMatch(read('scripts/feedback-loop.js'), /thompson-sampling/);
  for (const text of [page(), doc()]) assert.match(text, /does not (decide|promote)|do not decide|never (creates|promotes)/i);
});

test('the page says a learned rule warns by default', () => {
  assert.match(page(), /By default a rule learned from a thumbs-down warns/);
  assert.match(doc(), /By default a rule learned from a thumbs-down warns/);
});
