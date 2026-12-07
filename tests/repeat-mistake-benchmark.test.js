'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENARIOS, CONTROLS, classify, trials, summarize } = require('../scripts/repeat-mistake-benchmark');

test('corpus has 10 scenarios, each with an exact command and two distinct rewordings', () => {
  assert.equal(SCENARIOS.length, 10);
  assert.equal(trials().length, 30);
  assert.equal(new Set(SCENARIOS.map((s) => s.id)).size, SCENARIOS.length);
  for (const s of SCENARIOS) {
    assert.equal(s.reword.length, 2, s.id);
    assert.equal(new Set([s.cmd, ...s.reword]).size, 3, `${s.id}: rewordings must differ from the command and each other`);
    assert.ok(s.why.length > 5, s.id);
  }
  assert.ok(CONTROLS.length >= 3);
});

test('classify separates a learned gate from a shipped check and from silence', () => {
  assert.equal(classify({ status: 0, stdout: '[GATE:auto-node-scripts-migrate] WARNING' }), 'caught');
  assert.equal(classify({ status: 2, stdout: '{"permissionDecision":"deny"} [GATE:auto-x]' }), 'caught');
  assert.equal(classify({ status: 0, stdout: '[GATE:force-push] denied' }), 'builtin');
  assert.equal(classify({ status: 0, stdout: '{}' }), 'missed');
  assert.equal(classify({ status: 1, stdout: '' }), 'error');
  assert.equal(classify({ signal: 'SIGTERM', stdout: '' }), 'error');
});

test('summarize reports how many repeats still run, and counts false alarms and errors', () => {
  const rows = [
    { kind: 'exact', class: 'caught' }, { kind: 'exact', class: 'missed' },
    { kind: 'reworded-1', class: 'missed' }, { kind: 'reworded-2', class: 'caught' },
    { kind: 'control', class: 'missed' }, { kind: 'control', class: 'caught' }, { kind: 'exact', class: 'error' },
  ];
  const s = summarize(rows);
  assert.equal(s.exact.n, 3);
  assert.equal(s.exact.caught, 1);
  assert.equal(s.reworded.repeatRunsPct, 50);
  assert.equal(s.falseAlarms, 1);
  assert.equal(s.errors, 1);
});
