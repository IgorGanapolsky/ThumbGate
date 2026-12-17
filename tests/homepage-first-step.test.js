'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'public/index.html'), 'utf8');
const hero = page.match(/<section class="hero">([\s\S]*?)<\/section>/)?.[1] || '';

test('the hero has one primary next step and no raw installer command', () => {
  assert.equal((hero.match(/class="button-primary"/g) || []).length, 1);
  assert.match(hero, /class="button-primary" href="\/install" data-cta-id="hero_install_guide">Install free/);
  assert.doesNotMatch(hero, /button-pro|--marketplace|data-copy-plugin|<video/);
  assert.match(hero, /id="hero-play" data-cta-id="hero_try_preview"/);
});

test('warned repeats and the recorded built-in denial are explicitly different', () => {
  assert.match(hero, /A warning does not stop the command/);
  assert.match(hero, /Warned by default/);
  assert.match(page, /Recorded built-in block, not a learned warning/);
  assert.match(page, /id="hero-video"[\s\S]*<track kind="captions"/);
});

test('paid value and DIY baseline are concrete and separated from the install action', () => {
  assert.match(hero, /Pro keeps all learned rules active and adds lesson search/);
  assert.match(hero, /Team shares rules and records who changed them/);
  assert.match(page, /A note gives the agent instructions; a hook checks the action before it runs/);
  assert.match(page, /data-copy-plugin data-cta-id="hero_install_copy_primary">Copy Claude Code install/);
  assert.doesNotMatch(hero, /href="\/checkout/);
});

test('positive feedback explains the model and permission boundaries', () => {
  assert.match(page, /What does a thumbs-up do\?[\s\S]*does not retrain the model or grant permission by default/);
  assert.match(page, /Optional auto-approval is separate and only applies to eligible commands/);
  assert.doesNotMatch(hero, /A thumbs-up is saved as a lesson too/);
});

test('the two outcome tracks distinguish recorded positive examples from learned warnings', () => {
  assert.match(hero, /feedback-tracks[\s\S]*Thumbs-down[\s\S]*Warned by default[\s\S]*Thumbs-up[\s\S]*Saved as positive feedback/);
  assert.match(hero, /Not a permission change or model training/);
  assert.doesNotMatch(hero, /RLHF|always safe|automatically injected|never false-positive/i);
});
