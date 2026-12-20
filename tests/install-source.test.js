'use strict';

// install-source-1: tell npm, clone and Bluesky-link installs apart without a hand-set label.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-install-source-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { installChannel, installSourceFields, INSTALL_SOURCE_PATH } = require('../scripts/cli-telemetry');

test('npm and clone installs are told apart, and the guess is never saved', () => {
  const clone = path.join(home, 'clone');
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
  const npm = path.join(home, 'app', 'node_modules', 'thumbgate');
  assert.equal(installChannel(clone), 'git-clone');
  assert.equal(installChannel(npm), 'npm');
  assert.equal(installChannel(path.join(home, 'unpacked')), '');
  assert.ok(INSTALL_SOURCE_PATH.startsWith(home), 'test must not touch the real home');
  assert.deepEqual(installSourceFields({}, npm), { source: 'npm', utmSource: 'npm' });
  assert.equal(fs.existsSync(INSTALL_SOURCE_PATH), false);
  assert.deepEqual(installSourceFields({ THUMBGATE_INSTALL_SOURCE: 'bluesky' }, npm), { source: 'bluesky', utmSource: 'bluesky' });
});

test('the homepage install command names its source with --ref, on every OS', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const block = html.match(/var BASE = 'curl -fsSL [^']*';[\s\S]*?(?=\n    function legacyCopy)/)[0];
  const run = (search) => {
    const code = { textContent: 'curl -fsSL https://thumbgate.ai/install.sh -o /tmp/thumbgate-install.sh && sh /tmp/thumbgate-install.sh && rm -f /tmp/thumbgate-install.sh && thumbgate init --agent claude' };
    const context = { URLSearchParams, location: { search }, document: { querySelectorAll: () => [code] } };
    vm.runInNewContext(`${block}\nresult = CMD;`, context);
    return [context.result, code.textContent];
  };
  const cmd = (ref) => `curl -fsSL https://thumbgate.ai/install.sh -o /tmp/thumbgate-install.sh && sh /tmp/thumbgate-install.sh && rm -f /tmp/thumbgate-install.sh && thumbgate init --agent claude --ref ${ref}`;
  const shown = 'curl -fsSL https://thumbgate.ai/install.sh -o /tmp/thumbgate-install.sh && sh /tmp/thumbgate-install.sh && rm -f /tmp/thumbgate-install.sh && thumbgate init --agent claude';
  // One command is displayed; only the copied text carries --ref.
  assert.deepEqual(run('?utm_source=bluesky'), [cmd('bluesky'), shown]);
  assert.deepEqual(run(''), [cmd('home'), shown]);
  assert.deepEqual(run('?utm_source=x%3Brm%20-rf'), [cmd('xrm-rf'), shown]);
  assert.match(html, /<code>curl -fsSL https:\/\/thumbgate\.ai\/install\.sh -o \/tmp\/thumbgate-install\.sh &amp;&amp; sh \/tmp\/thumbgate-install\.sh &amp;&amp; rm -f \/tmp\/thumbgate-install\.sh &amp;&amp; thumbgate init --agent claude<\/code>/);
});

test('init --ref is saved as the install source', () => {
  const { refToInstallSourceEnv } = require('../scripts/cli-telemetry');
  assert.equal(refToInstallSourceEnv({ ref: 'Home' }, {}), 'home');
  assert.equal(refToInstallSourceEnv({ ref: 'x;rm' }, {}), '');
  assert.equal(refToInstallSourceEnv({ ref: true }, {}), '');
  assert.equal(refToInstallSourceEnv({ ref: 'home' }, { THUMBGATE_INSTALL_SOURCE: 'udemy' }), 'udemy', 'an explicit variable wins');
});
