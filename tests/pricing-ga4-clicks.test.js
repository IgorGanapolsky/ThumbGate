'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('pricing offer clicks dispatch GA4 events', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'pricing.html'), 'utf8');
  assert.match(html, /sendGa4Event\('pricing_cta_click', props\)/);
  assert.match(html, /sendGa4Event\('checkout_start', props\)/);
  assert.match(html, /window\.gtag\('event', name, params \|\| \{\}\)/);
});
