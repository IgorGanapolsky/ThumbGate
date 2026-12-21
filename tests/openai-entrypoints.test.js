'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const setup = html.split('<section id="quick-setup"')[1].split('</section>')[0];

test('ChatGPT and Codex guides and a typed example are available beside setup for all screen sizes', () => {
  const paths = setup.match(/<aside class="feedback-paths"[^>]*>([\s\S]*?)<\/aside>/)[1];
  assert.match(paths, /<code>thumbs up: [^<]+<\/code>/);
  for (const route of ['chatgpt-app', 'codex-plugin']) {
    assert.ok(fs.statSync(path.join(root, route + '.html')).isFile());
  }
  assert.match(paths, /href="\/chatgpt-app"[^>]*>.*?Type this in the ThumbGate GPT.*?feedback ID.*?Built-in ratings stay in ChatGPT/is);
  assert.match(paths, /href="\/codex-plugin"[^>]*>.*?Codex plugin.*?CLI.*?portable plugin.*?saved memory ID/is);
});

test('switching to Codex changes the displayed command, primary action and verification guidance together', () => {
  // Exercise the actual selector logic with inert fields, without invoking any copy or install action.
  function field(attributes = {}) {
    return {
      dataset: {}, style: {}, getAttribute: key => attributes[key],
      setAttribute(key, value) { attributes[key] = value; },
      addEventListener(name, fn) { this[name] = fn; },
    };
  }
  const agents = ['claude', 'codex'].map(key => field({ 'data-vg-agent': key }));
  const modes = ['manual', 'auto'].map(key => field({ 'data-vg-mode': key }));
  const button = field();
  const fields = { vgStep1Cmd: field(), vgStep1Title: field(), vgStep1Note: field() };
  const document = {
    querySelector: key => key === '[data-cta-id="hero_install_copy_primary"]' ? button : null,
    querySelectorAll: key => ({ '[data-vg-agent]': agents, '[data-vg-mode]': modes })[key] || [],
    getElementById: id => fields[id] || null, addEventListener() {},
  };
  const script = setup.match(/<script>\s*(\(function\(\)\{\s*var CFG = [\s\S]+?)<\/script>/)[1];
  vm.runInNewContext(script, { document }, { timeout: 1000 });
  function check(label, command) {
    assert.equal(button.textContent, label);
    assert.match(button.getAttribute('data-copy'), command);
    assert.equal(fields.vgStep1Cmd.textContent, button.getAttribute('data-copy'));
  }
  check('Copy Claude plugin install', /^claude plugin install /);
  // A delayed status from the previous command must never restore a stale Claude label.
  button.dataset.copyBusy = '1';
  button.textContent = 'Copy status';
  fields['hero-manual-install'] = field();
  agents[1].click();
  check('Copy Codex CLI setup', /thumbgate init --agent codex$/);
  assert.equal(button.dataset.copyBusy, undefined);
  assert.equal(fields['hero-manual-install'].textContent, fields.vgStep1Cmd.textContent);
  assert.match(fields.vgStep1Note.textContent, /restart Codex.*\/hooks.*blocking is in beta.*pending/i);
  modes[0].click();
  check('Copy Codex check', /^thumbgate doctor$/);
  assert.equal(modes[0].getAttribute('aria-pressed'), 'true');
  assert.equal(fields.vgStep1Title.textContent, 'Verify setup');
  assert.match(fields.vgStep1Note.textContent, /configuration only.*in Codex.*matching record.*project/i);
  agents[0].click();
  check('Copy Claude plugin install', /^claude plugin install /);
});
