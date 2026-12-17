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
  const npm = steps.find(step => step.includes('thumbgate check-update'));
  assert.ok(npm, 'explain the registry-specific check');
  assert.match(npm, /checks npm only/i);
  assert.match(npm, /avoid <code>thumbgate self-update<\/code>.*downgrade/i);
  const older = steps.find(step => step.includes('href="#github-tarball"'));
  assert.ok(older, 'include the GitHub migration path for older CLIs');
  assert.match(older, /without a version pin first.*older releases may lack.*thumbgate update/i);
  const hooks = steps.find(step => step.includes('no cached runtime'));
  assert.ok(hooks, 'cover upgrades with a missing cache or an old launcher');
  assert.match(hooks, /old launcher.*back up.*THUMBGATE_NO_AUTO_UPDATE=1 thumbgate init --agent claude-code.*thumbgate-hook version/i);
  assert.match(hooks, /disabled.*stop/i);
  const alignment = steps.find(step => step.includes('Once the runtime exists'));
  assert.ok(alignment, 'include the version check for the actual runtime');
  assert.ok(steps.indexOf(older) < steps.indexOf(hooks) && steps.indexOf(hooks) < steps.indexOf(alignment));
  assert.match(alignment, /thumbgate update --version X\.Y\.Z.*current global CLI.*same version.*latest.*older release/i);
  assert.match(alignment, /thumbgate version.*runtime\/node_modules\/\.bin\/thumbgate version.*thumbgate doctor/);
  assert.doesNotMatch(older, /thumbgate self-update/);
  const installer = page.match(/<article[^>]*id="github-tarball"[^>]*>([\s\S]*?)<\/article>/)[1];
  const copied = installer.match(/<pre><code>(.*?)<\/code><\/pre>/)[1];
  assert.match(copied, /sh tg\.sh$/);
  assert.doesNotMatch(copied, /thumbgate init/);
  assert.match(installer, /new project.*project folder.*thumbgate init/i);
  assert.match(installer, /upgrade.*global CLI.*hook runtime separately/i);
  assert.match(installer, /THUMBGATE_VERSION=X\.Y\.Z sh tg\.sh/);
  assert.match(installer, /already use hooks.*latest installer.*href="#keep-updated".*older version/i);
  assert.doesNotMatch(installer, /thumbgate update --version/);
  assert.match(guide, /thumbgate version[\s\S]*href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"/);
  assert.ok(page.includes('id="github-tarball"'));
  assert.ok(steps.some(step => step.includes('<code>thumbgate update --check</code>') && step.includes('<code>thumbgate update</code>')));
});
