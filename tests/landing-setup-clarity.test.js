'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('home explains the terminal install and offers a route for other apps', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf('<section id="try">'));
  assert.match(hero, /data-cta-id="hero_install_copy_primary"[^>]*>Copy Claude plugin install/);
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
  assert.match(pricing, /7-day local Pro trial, no card required/);
  const video = pricing.match(/<video id="gate-demo-video"[^>]*>/)[0];
  assert.match(video, /controls/);
  assert.match(video, /preload="none"/);
  assert.doesNotMatch(video, /autoplay/);
});

test('setup explains where other apps are and works without JavaScript', () => {
  const install = read('install.html');
  assert.match(install, /Codex, Gemini CLI and manual setup are under Other ways to install/);
  const fallback = install.match(/<noscript>([\s\S]*?)<\/noscript>/)[1];
  assert.match(fallback, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(fallback, /claude plugin list/);
});

test('install is one labeled 3-step happy path, alternatives in a drawer', () => {
  const home = read('index.html');
  const install = home.slice(home.indexOf('<section id="install">'), home.indexOf('<section id="coverage">'));
  assert.ok(install.indexOf('Step 1 — TERMINAL') < install.indexOf('Check Claude Code 2.1.292+'));
  assert.match(install, /Step 2 — TERMINAL: smoke-test/);
  assert.match(install, /mkdir -p \/tmp\/tg-test/);
  assert.match(install, /Step 3 — CHAT: teach your first rule/);
  assert.match(install, /Using slash commands, curl, or an agent prompt\?/);
  assert.match(install, /CHAT ONLY — paste into Claude Code chat, never into your terminal/);
  assert.match(install, /older than 2\.1\.339[\s\S]{0,200}User<\/strong> scope/);
  assert.match(install, /\/reload-plugins --force/);
  assert.doesNotMatch(home, /thumbgate-install\.sh/);
  assert.doesNotMatch(home, /-o tg\.sh|sh tg\.sh|~\/tg-test/);
  for (const label of ['Claude Code', 'Grok Build', 'Kiro', 'Codex', 'Gemini CLI']) {
    assert.ok((home.match(new RegExp(label, 'g')) || []).length >= 2, label);
  }
  assert.match(install, /id="app-kiro"/);
  assert.match(install, /id="app-gemini"/);
  assert.doesNotMatch(install, /Desktop or terminal/);
  const kiro = install.slice(install.indexOf('id="apanel-kiro"'), install.indexOf('id="apanel-codex"'));
  assert.ok(kiro.indexOf('/tmp/tg.sh') < kiro.indexOf('thumbgate init --agent kiro'));
  assert.doesNotMatch(install, /could not run in time; that is also a block/);
});

test('install page uses /tmp installer and Kiro step 1', () => {
  const install = read('install.html');
  assert.doesNotMatch(install, /-o tg\.sh|sh tg\.sh|~\/tg-test/);
  assert.match(install, /id="kiro"[\s\S]{0,400}\/tmp\/tg\.sh[\s\S]{0,400}thumbgate init --agent kiro/);
  assert.match(install, /older than 2\.1\.339[\s\S]{0,160}User<\/strong>/);
});
