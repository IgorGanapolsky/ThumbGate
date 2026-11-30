'use strict';

// Grok Bot flagged /udemy (no Plausible, no tg-analytics.js) and /install (no tg-analytics.js) for three days.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

test('/udemy loads Plausible and the shared tg-analytics helper', () => {
  const html = read('udemy.html');
  assert.match(html, /data-domain="thumbgate\.ai" src="https:\/\/plausible\.io\/js\/script\.tagged-events\.js"/);
  assert.match(html, /<script src="\/tg-analytics\.js"><\/script>/);
});

test('/install loads Plausible and the shared tg-analytics helper', () => {
  const html = read('install.html');
  assert.match(html, /data-domain="thumbgate\.ai"/);
  assert.match(html, /<script src="\/tg-analytics\.js"><\/script>/);
});
