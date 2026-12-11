'use strict';

// Buyer-facing copy checks: the landing page and /pricing footers keep to ThumbGate (2026-12-02: sister products removed).
// (The /diagnostic page sold the retired $499 Setup Sprint; it answers 410 and its HTML is gone.)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

for (const page of ['public/index.html', 'public/pricing.html']) {
  test(`${page} footer does not list other products (a security product reads as a focused vendor)`, () => {
    const html = read(page);
    const footer = html.slice(html.indexOf('<footer>'), html.indexOf('</footer>'));
    assert.doesNotMatch(footer, /Also by Igor|macyolosafeguards\.io|dayglass\.io/);
  });

  test(`${page} footer credits SendPulse with its logo under "Built with"`, () => {
    const html = read(page);
    const footer = html.slice(html.indexOf('<footer>'), html.indexOf('</footer>'));
    assert.match(footer, /<strong>Built with<\/strong>/);
    assert.match(footer, /<a href="https:\/\/sendpulse\.com\/\?utm_source=thumbgate[^"]*" rel="noopener"[^>]*><img src="\/assets\/partners\/sendpulse-logo\.svg" alt="SendPulse"/);
    assert.ok(fs.existsSync(path.join(ROOT, 'public/assets/partners/sendpulse-logo.svg')), 'logo file ships with the site');
  });
}

test('/pricing answers "does blocking need a cloud service?" with the README claim it rests on', () => {
  const section = read('public/pricing.html').split('<section id="free-vs-pro">')[1].split('</section>')[0];
  assert.match(section, /runs locally, with no cloud service needed for the enforcement path/);
  assert.match((read('README.md') + '\n' + read('docs/README-DETAILS.md')), /no cloud required for the enforcement path/, 'pricing claim must stay backed by the README');
});
