'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('home explains the terminal install and offers a route for other apps', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<section class="hero">'), home.indexOf('<section id="try">'));
  assert.match(hero, /id="heroInstallText">claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate<\/span><\/code>\s*<button[^>]*data-cta-id="hero_install_copy_primary">Copy<\/button>/);
  assert.match(home, /heroText\.textContent = cmd/, 'the inline command follows the agent picked in the setup card');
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
  assert.match(install, /Codex, Cursor and manual setup are under Other ways to install/);
  const fallback = install.match(/<noscript>([\s\S]*?)<\/noscript>/)[1];
  assert.match(fallback, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(fallback, /claude plugin list/);
});

function installSection(id) {
  const article = read('install.html').split('id="' + id + '"')[1];
  assert.ok(article, 'missing install section #' + id);
  return article.split('</article>')[0];
}

test('fresh install and project initialization are separate actions', () => {
  const installer = installSection('github-tarball');
  const copied = installer.match(/<pre><code>(.*?)<\/code><\/pre>/)[1];
  assert.match(copied, /sh tg\.sh$/);
  assert.doesNotMatch(copied, /thumbgate init/);
  assert.match(installer, /<code>thumbgate init<\/code>/);
  assert.match(installer, /<code>THUMBGATE_VERSION=X\.Y\.Z sh tg\.sh<\/code>/);
  assert.match(installer, /href="#keep-updated"/);
});

test('the upgrade path avoids hook rewrites, launcher side effects and rollback promises', () => {
  const guide = installSection('keep-updated');
  const cli = 'THUMBGATE_NO_DELEGATE=1 "$(npm prefix -g)/bin/thumbgate"';
  const commands = [...guide.matchAll(/<code>([^<]+)<\/code>/g)].map(m => m[1]);
  assert.match(guide, /href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"/);
  assert.match(guide, /href="#github-tarball"/);
  assert.match(guide, /avoid <code>thumbgate self-update<\/code>/i);
  assert.doesNotMatch(guide, /--wire-hooks|thumbgate init|thumbgate-hook version|update --version/);
  assert.match(guide, /check-update<\/code>[^<]*npm only[^<]*<a href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"/);
  const start = commands.indexOf(cli + ' version');
  assert.ok(start >= 0, 'The upgrade guide must include the CLI version check');
  assert.deepEqual(commands.slice(start - 2, start), ['npm prefix -g', 'bin/thumbgate']);
  const steps = commands.slice(start).filter(c => !['thumbgate check-update', 'thumbgate self-update'].includes(c));
  assert.deepEqual(steps, [
    cli + ' version',
    cli + ' update --check',
    cli + ' update',
    cli + ' update --channel stable',
    cli + ' version',
    '~/.thumbgate/runtime/node_modules/.bin/thumbgate version',
    cli + ' doctor',
  ]);
});
