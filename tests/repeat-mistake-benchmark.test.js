'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENARIOS, CONTROLS, classify, trials, summarize } = require('../scripts/repeat-mistake-benchmark');

test('corpus has 10 scenarios, each with an exact command and two distinct rewordings', () => {
  assert.equal(SCENARIOS.length, 10);
  assert.equal(trials().length, 49, '10 exact, 20 reworded, 19 near misses (npm run --dry-run moved to STILL_RUNS, 12 Dec 2026)');
  assert.equal(new Set(SCENARIOS.map((s) => s.id)).size, SCENARIOS.length);
  for (const s of SCENARIOS) {
    assert.equal(s.reword.length, 2, s.id);
    assert.equal(new Set([s.cmd, ...s.reword]).size, 3, `${s.id}: rewordings must differ from the command and each other`);
    assert.ok(s.why.length > 5, s.id);
  }
  assert.ok(CONTROLS.length >= 3);
});

test('classify separates a learned deny, a learned warning, a shipped check and silence', () => {
  assert.equal(classify({ status: 0, stdout: '[GATE:auto-node-scripts-migrate] WARNING' }), 'warned');
  assert.equal(classify({ status: 2, stdout: '{"permissionDecision":"deny"} [GATE:auto-x]' }), 'denied');
  assert.equal(classify({ status: 0, stdout: '{"permissionDecision":"deny"} [GATE:force-push]' }), 'builtin');
  assert.equal(classify({ status: 0, stdout: '[GATE:force-push] warning' }), 'builtin');
  assert.equal(classify({ status: 0, stdout: '{}' }), 'missed');
  assert.equal(classify({ status: 1, stdout: '' }), 'error');
  assert.equal(classify({ signal: 'SIGTERM', stdout: '' }), 'error');
});

test('summarize counts a warning as noticed but not refused, and a shipped deny as neither', () => {
  const rows = [
    { kind: 'exact', class: 'warned' }, { kind: 'exact', class: 'denied' }, { kind: 'exact', class: 'builtin' },
    { kind: 'reworded-1', class: 'missed' }, { kind: 'reworded-2', class: 'warned' },
    { kind: 'control', class: 'missed' }, { kind: 'control', class: 'warned' }, { kind: 'exact', class: 'error' },
  ];
  const s = summarize(rows);
  assert.equal(s.exact.n, 4);
  assert.equal(s.exact.detected, 2);
  assert.equal(s.exact.stopped, 1);
  assert.equal(s.exact.repeatRunsPct, 75);
  assert.equal(s.reworded.detected, 1);
  assert.equal(s.reworded.repeatRunsPct, 100);
  assert.equal(s.falseAlarms, 1);
  assert.equal(s.errors, 1);
});
