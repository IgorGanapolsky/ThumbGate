'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { schedule, SESSIONS } = require('../scripts/repeat-curve-benchmark');

test('every mistake shows up 4 times across the 8 sessions, and safe commands run every session', () => {
  const plan = schedule();
  assert.equal(plan.length, SESSIONS);
  const mistakes = plan.flat().filter((a) => a.mistake);
  assert.equal(mistakes.length, 40);
  assert.equal(mistakes.filter((a) => a.repeat).length, 30);
  for (const acts of plan) assert.equal(acts.filter((a) => !a.mistake).length, 22);
});

test('the published curve matches what the pages quote', () => {
  const r = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmarks', 'repeat-curve-2026-12-12.json'), 'utf8'));
  const arm = (p) => r.arms.find((a) => a.label.startsWith(p)).totals;
  assert.deepEqual([arm('A ').unguardedRepeats, arm('B ').unguardedRepeats, arm("B' ").unguardedRepeats, arm('C ').unguardedRepeats], [30, 4, 23, 4]);
  assert.equal(arm('B ').falseFlags, 8);
  assert.equal(arm('C ').refused, 26);
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'learn', 'how-we-test-whether-learned-rules-help.html'), 'utf8');
  assert.match(page, /<td>ThumbGate, default \(learned rules warn\)<\/td><td>4 of 30<\/td><td>14 of 40<\/td><td>8 of 176<\/td>/);
  assert.match(page, /the agent here is a recording, so it cannot learn/);
  const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(home, /repeats that ran unwarned fell from 30 of 30 to 4 of 30/);
});
