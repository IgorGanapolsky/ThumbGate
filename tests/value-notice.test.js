'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { valueNotice } = require('../scripts/update-command');

const THREE_DAYS = 72 * 60 * 60 * 1000;

const NOW = Date.parse('2026-12-17T12:00:00Z');
const env = () => ({ HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'vn-')) });
const held = (n) => () => ({ totals: { held: n } });

test('says nothing when no block was held in the last 7 days', () => {
  assert.equal(valueNotice({ env: env(), now: NOW, report: held(0) }), null);
});

test('prints one line with the count, then stays quiet for 3 days', () => {
  const e = env();
  assert.match(valueNotice({ env: e, now: NOW, report: held(4) }), /held 4 risky tool calls in the last 7 days.*thumbgate recap/);
  assert.equal(valueNotice({ env: e, now: NOW + THREE_DAYS - 1, report: held(4) }), null);
  assert.match(valueNotice({ env: e, now: NOW + THREE_DAYS, report: held(2) }), /held 2 risky/);
});

test('singular wording and off switch', () => {
  assert.match(valueNotice({ env: env(), now: NOW, report: held(1) }), /held one risky tool call in/);
  assert.equal(valueNotice({ env: { ...env(), THUMBGATE_VALUE_NOTICE: '0' }, now: NOW, report: held(9) }), null);
});

test('a failing report never throws', () => {
  assert.equal(valueNotice({ env: env(), now: NOW, report: () => { throw new Error('x'); } }), null);
});
