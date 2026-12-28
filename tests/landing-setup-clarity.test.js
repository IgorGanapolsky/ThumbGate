'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('home explains the terminal install and offers a route for other apps', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf('<section id="try">'));
  // 24 Dec 2026: no single agent's command is the centrepiece; the command appears after the visitor picks an agent.
  assert.match(hero, /id="heroInstall" hidden>[\s\S]*id="heroInstallText"><\/span><\/code>\s*<button[^>]*data-cta-id="hero_install_copy_primary">Copy<\/button>/);
  assert.match(home, /heroText\.textContent = heroPicked \? cmd : ''/, 'the inline command follows the agent picked in the setup card');
  assert.match(hero, /id="vgAgentTabs"/);
  assert.match(hero, /thumbgate init --agent claude/);
  assert.doesNotMatch(hero, /npx thumbgate init/);
  assert.match(hero, /id="vgCopyForAgent"/);
});

test('pricing gives direct choices and explains when Pro adds value', () => {
  const pricing = read('pricing.html');
  assert.match(pricing, /href="\/install" data-cta-id="pricing_hero_free"/);
  assert.match(pricing, /href="\/checkout\/pro"[^>]*data-cta-id="pricing_hero_pro"/);
  assert.match(pricing, /I need more than 3 active rules/);
  assert.match(pricing, /7 days of full Pro on your machine, no card/);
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
