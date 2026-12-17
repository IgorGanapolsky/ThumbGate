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
  const steps = [...guide.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(m => m[1].replace(/\s+/g, ' '));
  const commands = html => [...html.matchAll(/<code>(.*?)<\/code>/g)].map(m => m[1]);
  function withCommand(command) {
    const step = steps.find(s => commands(s).includes(command));
    assert.ok(step, 'missing upgrade step for ' + command);
    return step;
  }

  const npm = withCommand('thumbgate check-update');
  assert.match(npm, /npm only|only (?:checks? )?npm/i);
  assert.match(npm, /(?:avoid|never|do not|don’t|don't) <code>thumbgate self-update<\/code>/i);
  assert.match(npm, /downgrade|older version/i);
  const older = steps.find(s => s.includes('href="#github-tarball"'));
  assert.ok(older, 'include the GitHub migration path for older CLIs');
  assert.match(older, /without (?:a )?(?:version )?pin|unpinned/i);
  assert.match(older, /lack|missing|unavailable/i);
  assert.ok(commands(older).includes('thumbgate update'));

  const hooks = withCommand('~/.thumbgate/bin/thumbgate-hook version');
  assert.deepEqual(commands(hooks), [
    'THUMBGATE_NO_DELEGATE=1 THUMBGATE_NO_AUTO_UPDATE=1 thumbgate init --wire-hooks --agent claude-code',
    '~/.thumbgate/bin/thumbgate-hook version',
  ]);
  assert.match(hooks, /(?:old|legacy|outdated) launcher/i);
  assert.match(hooks, /no cached runtime|missing (?:runtime )?cache|empty cache/i);
  assert.match(hooks, /back ?up/i);
  assert.match(hooks, /disabled|turned off|opted out/i);
  assert.match(hooks, /stop|do not (?:continue|proceed)/i);

  const runtime = '~/.thumbgate/runtime/node_modules/.bin/thumbgate version';
  const alignment = withCommand(runtime);
  assert.ok(steps.indexOf(older) < steps.indexOf(hooks) && steps.indexOf(hooks) < steps.indexOf(alignment));
  assert.deepEqual(commands(alignment), [
    'THUMBGATE_NO_DELEGATE=1 thumbgate update --version X.Y.Z',
    'THUMBGATE_NO_DELEGATE=1 thumbgate version', runtime, 'thumbgate doctor',
  ]);
  assert.match(alignment, /global CLI/i);
  assert.match(alignment, /same version|match(?:ing)? version/i);
  assert.match(alignment, /latest|newest/i);
  assert.match(alignment, /older|earlier|previous/i);
  assert.doesNotMatch(older, /thumbgate self-update/);
  const installer = page.match(/<article[^>]*id="github-tarball"[^>]*>([\s\S]*?)<\/article>/)[1];
  const copied = installer.match(/<pre><code>(.*?)<\/code><\/pre>/)[1];
  assert.match(copied, /sh tg\.sh$/);
  assert.doesNotMatch(copied, /thumbgate init/);
  assert.ok(commands(installer).includes('thumbgate init'));
  assert.ok(commands(installer).includes('THUMBGATE_VERSION=X.Y.Z sh tg.sh'));
  assert.match(installer, /(?:new|fresh) project/i);
  assert.match(installer, /project (?:folder|directory|root)/i);
  assert.match(installer, /global CLI/i);
  assert.match(installer, /hook runtime/i);
  assert.match(installer, /separat|independent/i);
  assert.match(installer, /href="#keep-updated"/);
  assert.match(installer, /(?:latest|newest) installer/i);
  assert.match(installer, /(?:older|earlier|previous) version/i);
  assert.doesNotMatch(installer, /thumbgate update --version/);
  assert.match(guide, /THUMBGATE_NO_DELEGATE=1 thumbgate version[\s\S]*href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/latest"/);
  assert.ok(page.includes('id="github-tarball"'));
  assert.ok(steps.some(step => step.includes('<code>thumbgate update --check</code>') && step.includes('<code>thumbgate update</code>')));
});
