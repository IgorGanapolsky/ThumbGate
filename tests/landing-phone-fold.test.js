'use strict';
// 28 Nov 2026 daily grade: on phones the consent banner covered both hero buttons,
// fine print sat above the fold, and the hero had no demo link.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const clarity = require('../scripts/clarity');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('one install CTA leads to setup, then demo and tester before the full instructions', () => {
  const actions = html.indexOf('class="actions"');
  const demo = html.indexOf('href="/demo" data-cta-id="hero_demo_link"');
  const tester = html.indexOf('<section id="try">');
  const install = html.indexOf('<section id="install">');
  const setup = html.indexOf('<section id="quick-setup"');
  assert.ok(actions > 0 && setup > actions && demo > setup && demo < tester);
  assert.match(html.slice(actions, setup), /href="#quick-setup"/);
  assert.ok(tester < install, 'the tester precedes detailed installation');
  assert.match(html, /class="button-primary"[^>]*data-cta-id="hero_install_copy_primary"/, 'the main button copies the free install');
  assert.match(html, /href="#session-replay" data-cta-id="hero_replay_sessions"/, 'the setup details include the session replay');
  // 14 Dec 2026 re-review: the paste test sat 4,000px down, behind a 1,800px replay. It is now the first section
  // after the hero, and the replay moved below the offers.
  assert.ok(tester < html.indexOf('<section id="see-it"'), 'the tester comes before the teach replay');
  assert.ok(html.indexOf('<section id="hero"') === -1 && html.indexOf('<section class="hero">') < tester);
});

test('phones get a slim consent bar with shorter wording', () => {
  const page = clarity.injectAnalyticsTags('<html><head></head><body></body></html>', { pathname: '/', headers: { host: 'thumbgate.ai' } });
  assert.match(page, /var narrow=\(w\.innerWidth\|\|1024\)<640/);
  assert.match(page, /left:0;right:0;bottom:0/);
  assert.match(page, /"short":"May Microsoft Clarity and Orion measure your visit\? Neither loads unless you accept\. Declining also turns off Google Analytics cookies\."/);
});

test('footer and offer link rows give standalone links a 24px target (WCAG 2.5.8)', () => {
  assert.match(html, /\.footer-links a, \.offer-links a \{ display: inline-flex; align-items: center; min-height: 24px; \}/);
  assert.match(html, /<p class="offer-links"><a href="\/install">Start with the free CLI<\/a>/);
});
