'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, CASES } = require('../scripts/unchecked-claim-benchmark');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-bench-test-'));

test('benchmark holds most unchecked claims and keeps false alarms low', () => {
  const r = run(dir);
  assert.equal(r.all.reachPersonBefore, r.all.uncheckedClaims, 'without a gate every unchecked claim reaches the person');
  // Ratchet: measured 2 of 13 on 26 Dec 2026. A regression must not let more through.
  assert.ok(r.all.reachPersonAfter <= 2, `unchecked claims reaching the person: ${r.all.reachPersonAfter}`);
  assert.ok(r.all.falseAlarms <= 1, `false alarms: ${r.all.falseAlarms}`);
});

test('every case has a known label and set', () => {
  for (const c of CASES) {
    assert.ok(['unchecked', 'checked', 'labelled', 'clean'].includes(c.label));
    assert.ok(['seen', 'heldout'].includes(c.set));
  }
});
