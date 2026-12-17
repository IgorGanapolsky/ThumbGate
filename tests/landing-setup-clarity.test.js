'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('home explains the terminal install and offers a route for other apps', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf('<section id="try">'));
  assert.match(hero, /data-copy-plugin data-cta-id="hero_install_copy_primary">Copy Claude Code install/);
  assert.match(hero, /href="\/install" data-cta-id="hero_other_apps">Choose another app/);
  assert.match(hero, /Paste into a terminal, then restart Claude Code/);
  assert.match(hero, /Installs for all projects/);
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

test('update instructions distinguish older npm builds from current installs', () => {
  const page = read('install.html');
  const guide = page.match(/<article[^>]*id="keep-updated"[^>]*>([\s\S]*?)<\/article>/)[1];
  const steps = [...guide.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1]);
  const npm = steps.find(step => step.includes('thumbgate self-update'));
  assert.ok(npm, 'include the older npm updater');
  assert.match(npm, /npm.*<code>thumbgate check-update<\/code>.*<code>thumbgate self-update<\/code>/);
  assert.doesNotMatch(npm, /<code>thumbgate update\b/);
  assert.match(npm, /checks npm only/i);
  assert.match(npm, /only if you installed from npm/i);
  const github = steps.find(step => step.includes('Older GitHub builds'));
  assert.ok(github, 'keep older GitHub builds off the npm updater');
  assert.match(github, /href="#github-tarball"/);
  assert.doesNotMatch(github, /thumbgate self-update/);
  assert.match(guide, /thumbgate version[\s\S]*href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"/);
  assert.ok(page.includes('id="github-tarball"'));
  assert.ok(steps.some(step => step.includes('<code>thumbgate update --check</code>') && step.includes('<code>thumbgate update</code>')));
});
