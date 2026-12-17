'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('home makes setup the primary action and keeps terminal instructions accessible', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf('<!-- WHAT IS THUMBGATE -->'));
  const install = home.slice(home.indexOf('<section id="install">'));
  assert.match(hero, /class="button-primary" href="\/install" data-cta-id="hero_install_guide">Install free/);
  assert.doesNotMatch(hero, /--marketplace|data-copy-plugin/);
  assert.match(install, /data-copy-plugin data-cta-id="hero_install_copy_primary">Copy Claude Code install/);
  assert.match(install, /href="\/install" data-cta-id="hero_other_apps">Choose another app/);
  assert.match(install, /It installs for all your projects/);
});

test('pricing gives direct choices and explains when Pro adds value', () => {
  const pricing = read('pricing.html');
  assert.match(pricing, /href="\/install" data-cta-id="pricing_hero_free"/);
  assert.match(pricing, /href="\/checkout\/pro"[^>]*data-cta-id="pricing_hero_pro"/);
  assert.match(pricing, /I need more than 3 active rules/);
  assert.match(pricing, /7-day local Pro trial, no card required/);
  const video = pricing.match(/<video id="gate-demo-video"[^>]*>/)[0];
  assert.match(video, /controls/);
  assert.match(video, /preload="none"/);
  assert.doesNotMatch(video, /autoplay/);
});

test('setup explains where other apps are and works without JavaScript', () => {
  const install = read('install.html');
  assert.match(install, /Codex, Cursor and manual setup are under Other ways to install/);
  const fallback = install.match(/<noscript>([\s\S]*?)<\/noscript>/)[1];
  assert.match(fallback, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(fallback, /claude plugin list/);
});
