'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('consent banner buttons and Privacy link are 44px tall tap targets', () => {
  const js = fs.readFileSync(path.join(root, 'scripts/clarity.js'), 'utf8');
  assert.match(js, /x\.style\.cssText='min-height:44px;/, 'Accept/Decline buttons');
  assert.match(js, /a\.href='\/privacy'[^\n]*min-height:44px/, 'Privacy link');
  assert.doesNotMatch(js, /min-height:36px/);
});

test('pricing footer links are 44px tall tap targets', () => {
  const html = fs.readFileSync(path.join(root, 'public/pricing.html'), 'utf8');
  assert.match(html, /\.footer-links a \{[^}]*min-height:\s*44px/);
});
