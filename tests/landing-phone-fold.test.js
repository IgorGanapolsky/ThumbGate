'use strict';
// 28 Nov 2026 daily grade: on phones the consent banner covered both hero buttons,
// fine print sat above the fold, and the hero had no demo link.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const clarity = require('../scripts/clarity');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('hero offers setup and a quiet demo link, and the tester comes before the install steps', () => {
  const actions = html.indexOf('class="actions hero-core-actions"');
  const demo = html.indexOf('href="/demo" id="hero-play" data-cta-id="hero_try_preview"');
  const tester = html.indexOf('<section id="try">');
  const install = html.indexOf('<section id="install">');
  assert.ok(actions > 0 && demo > actions && demo < tester, 'demo link sits right under the hero buttons');
  assert.ok(tester < install, 'the command tester is the first thing after the hero');
  assert.match(html, /class="button-primary" href="\/install" data-cta-id="hero_install_guide"/, 'the main link opens the official install guide');
  assert.match(html, /id="hero-play" data-cta-id="hero_try_preview"/, 'the quiet demo link plays the captioned page video');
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
