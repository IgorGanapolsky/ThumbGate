'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PROOF_PATH = path.join(__dirname, 'proofs', 'gate-core', 'GateCore.lean');

test('GateCore.lean contains all required invariants with zero sorry or custom axioms', () => {
  const src = fs.readFileSync(PROOF_PATH, 'utf8');
  const codeOnly = src
    .replace(/\/-[\s\S]*?-\//g, '')
    .replace(/--.*$/gm, '');
  assert.doesNotMatch(codeOnly, /\bsorry\b/, 'Lean 4 proof code must not contain sorry');
  assert.doesNotMatch(codeOnly, /^\s*axiom\b/m, 'Lean 4 proof code must not declare custom axioms');
  assert.match(codeOnly, /theorem strip_wrap\b/);
  assert.match(codeOnly, /theorem strip_idempotent\b/);
  assert.match(codeOnly, /theorem deny_wrapper_invariant\b/);
  assert.match(codeOnly, /theorem deny_dominates_thumbs_up\b/);
});

test('GateCore.lean type-checks cleanly when lean is installed', (t) => {
  let leanPath = '';
  try {
    leanPath = execFileSync('which', ['lean'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('lean binary not installed in this environment');
    return;
  }
  assert.ok(leanPath.length > 0);
  const out = execFileSync(leanPath, [PROOF_PATH], { encoding: 'utf8' });
  assert.equal(out.trim(), '', 'Expected zero warnings/errors from lean type-checker');
});
