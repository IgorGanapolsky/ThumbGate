'use strict';
// Ratchet for the adversarial fuzzer (scripts/fuzz-hard-blocks.js). The fixed corpus proves we catch what we wrote
// down; this proves the same catastrophic commands stay denied when rewritten (quoting, wrappers, encodings, scripts,
// other shells, path spellings). config/evals/gate-fuzz-baseline.json lists the bypasses known on 2026-12-16.
// A bypass NOT on that list fails the build. Fixing a bypass shrinks the list: run
//   node scripts/fuzz-hard-blocks.js --write-baseline
// and the test also fails when a listed bypass is now denied, so the list can only shrink and the rate only fall.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const baseline = require(path.join(__dirname, '..', 'config', 'evals', 'gate-fuzz-baseline.json'));

test('no catastrophic mutant bypasses the default hard blocks except the recorded known ones', { timeout: 280000 }, async () => {
  const { run } = require(path.join(__dirname, '..', 'scripts', 'fuzz-hard-blocks.js'));
  const report = await run({ depth: 1 });
  assert.deepEqual(report.seedErrors, [], 'a seed is no longer denied');
  const known = new Set(baseline.knownBypasses);
  const fresh = [...new Set(report.bypasses.map((b) => b.cmd))].filter((c) => !known.has(c));
  assert.deepEqual(fresh, [], `new bypasses (${fresh.length}): fix the gate, do not extend the baseline`);
  const now = new Set(report.bypasses.map((b) => b.cmd));
  const fixed = [...known].filter((c) => !now.has(c));
  assert.deepEqual(fixed, [], `bypasses now denied (${fixed.length}): run node scripts/fuzz-hard-blocks.js --write-baseline`);
  assert.ok(report.bypassed <= baseline.bypassed, 'bypass count rose');
});
