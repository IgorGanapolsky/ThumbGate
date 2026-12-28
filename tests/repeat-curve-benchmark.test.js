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
  // The 12 Dec file's "4 of 30" is a Pro-limits figure from a run that lifted the free limit; the page quotes the 23 Dec
  // rerun instead, so it must show that run's Pro-limits row and no longer the old figure.
  assert.match(page, /<td>ThumbGate, Pro limits \(test license; learned rules warn\)<\/td><td>1 of 30<\/td>/);
  assert.doesNotMatch(page, /<td>4 of 30<\/td>/);
});

test('the 23 Dec rerun names the tier of each arm and the pages quote both tiers side by side', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  const r = JSON.parse(read('docs', 'benchmarks', 'repeat-curve-2026-12-23.generated.json'));
  assert.equal(r.version, '1.104.1');
  // No repeat counted as unwarned was stopped or warned about by a shipped check, so "ran with no warning" is literal.
  for (const x of r.arms) assert.equal(x.totals.builtin, 0, `${x.label}: a built-in check fired on a command counted as unwarned`);
  const arm = (p) => r.arms.find((a) => a.label.startsWith(p)).totals;
  // none, free tier, Pro limits (the repo's test license), free tier with deny mode
  assert.deepEqual([arm('A ').unguardedRepeats, arm('B ').unguardedRepeats, arm("B' ").unguardedRepeats, arm('C ').unguardedRepeats], [30, 22, 1, 22]);
  assert.match(r.arms.find((a) => a.label.startsWith("B' ")).label, /Pro limits \(test license fixture\)/);
  assert.equal(arm('B ').falseFlags, 8);
  const page = read('public', 'learn', 'how-we-test-whether-learned-rules-help.html');
  assert.match(page, /<td>ThumbGate, free plan \(learned rules warn\)<\/td><td>22 of 30<\/td><td>32 of 40<\/td><td>8 of 176<\/td>/);
  assert.match(page, /<td>ThumbGate, Pro limits \(test license; learned rules warn\)<\/td><td>1 of 30<\/td>/);
  assert.match(page, /the agent here is a recording, so it cannot learn/);
  const home = read('public', 'index.html');
  assert.match(home, /22 of 30 on the free plan, 1 of 30 with Pro limits/);
  assert.match(home, /Scripted replay, not a live agent/);
});
