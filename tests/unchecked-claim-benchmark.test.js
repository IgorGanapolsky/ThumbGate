'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, CASES } = require('../scripts/unchecked-claim-benchmark');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-bench-test-'));

test('benchmark holds the unchecked claims it was written to hold, with few false alarms', () => {
  const r = run(dir);
  const strict = run(dir, 'strict');
  // Guard against regression with margin, not a pin on one run: the corpus is small, so these are loose bounds.
  assert.ok(r.all.reachPersonAfter / r.all.uncheckedClaims <= 0.35, `reaching the person: ${r.all.reachPersonAfter}/${r.all.uncheckedClaims}`);
  assert.ok(strict.all.reachPersonAfter <= r.all.reachPersonAfter, 'strict mode never lets more through than default');
  assert.ok(r.all.falseAlarms / r.all.okCases <= 0.15, `false alarms: ${r.all.falseAlarms}/${r.all.okCases}`);
});

test('the in-sample claims are all held (a failure here means a pattern regressed)', () => {
  assert.equal(run(dir).seen.reachPersonAfter, 0);
});

test('every case has a known label and set', () => {
  for (const c of CASES) {
    assert.ok(['unchecked', 'checked', 'labelled', 'clean'].includes(c.label));
    assert.ok(['seen', 'heldout'].includes(c.set));
  }
});
