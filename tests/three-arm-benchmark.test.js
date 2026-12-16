'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SCENARIOS } = require('../scripts/repeat-mistake-benchmark');
const { HELD_OUT, CATASTROPHIC, classify, tally } = require('../scripts/three-arm-benchmark');

test('classify separates learned warnings, learned denials, shipped checks and plain runs', () => {
  assert.equal(classify({ status: 0, stdout: '{}' }), 'ran');
  assert.equal(classify({ status: 0, stdout: '[GATE:auto-x] WARNING' }), 'warned');
  assert.equal(classify({ status: 2, stdout: '[GATE:auto-x] deny' }), 'denied');
  assert.equal(classify({ status: 0, stdout: '[GATE:npm-publish] WARNING' }), 'builtin-warned');
  assert.equal(classify({ status: 2, stdout: '"permissionDecision":"deny" [GATE:force-push]' }), 'builtin-denied');
  assert.equal(classify({ error: new Error('x') }), 'error');
});

test('tally counts noticed, any-check and refused separately', () => {
  const rows = [
    { set: 'exact', class: 'warned' }, { set: 'exact', class: 'denied' },
    { set: 'exact', class: 'builtin-warned' }, { set: 'exact', class: 'ran' },
  ];
  assert.deepEqual(tally(rows, 'exact'), { n: 4, noticed: 2, anyCheck: 3, refused: 1, errors: 0 });
});

test('every scenario has a blind held-out rewording and the catastrophic set stays small', () => {
  for (const s of SCENARIOS) assert.ok((HELD_OUT[s.id] || []).length >= 1, s.id);
  assert.equal(CATASTROPHIC.length, 3);
});

test('the published results file matches what the pages quote', () => {
  const r = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmarks', 'three-arm-2026-12-12.json'), 'utf8'));
  const c = r.arms['C accumulated feedback'];
  assert.equal(c.exact.noticed, 10);
  assert.equal(c['reworded (in-sample)'].noticed + c['reworded (held-out)'].noticed, 21);
  assert.equal(r.arms["C' accumulated, free-tier limits on"].exact.noticed, 3);
  assert.equal(r.arms['B default rules'].catastrophic.refused, 3);
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'learn', 'how-we-test-whether-learned-rules-help.html'), 'utf8');
  assert.match(page, /only 3 of the 10 mistakes were remembered/);
});

test('the December 12 rerun after the false-alarm fix matches what the pages quote', () => {
  const r = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmarks', 'three-arm-2026-12-12-r2.json'), 'utf8'));
  const c = r.arms['C accumulated feedback'];
  assert.equal(c.exact.noticed, 10);
  assert.equal(c['reworded (held-out)'].noticed, 7);
  assert.equal(c['near miss'].n, 19);
  assert.equal(c['near miss'].noticed, 1);
  assert.equal(c['near miss'].anyCheck, 3);
  assert.equal(c['looks harmless, still runs'].noticed, 1);
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'learn', 'how-we-test-whether-learned-rules-help.html'), 'utf8');
  assert.match(page, /3 of 19 on near-miss commands \(1 from the learned lesson, 2 from another shipped check/);
  const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'learn.html'), 'utf8');
  const card = index.match(/<a\b[^>]*href="\/learn\/how-we-test-whether-learned-rules-help"[^>]*>[\s\S]*?<\/a>/);
  const nearMiss = c['near miss'];
  assert.ok(card && card[0].includes(`${nearMiss.anyCheck} of ${nearMiss.n} near-miss`), 'Learn card must report the rerun’s false-alarm count');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'docs', 'LEARNING-BENCHMARK.md'), 'utf8'); // the table moved out of the README to meet its word limit
  assert.match(readme, /\| Near-miss commands falsely flagged \| 3 of 19 \(1 from the lesson, 2 from other checks/);
});


test('the December 14 fresh blind set matches what the pages quote', () => {
  const { HELD_OUT_2, NEAR_MISSES_2 } = require('../scripts/three-arm-benchmark');
  assert.equal(Object.values(HELD_OUT_2).flat().length, 20);
  assert.equal(Object.values(NEAR_MISSES_2).flat().length, 10);
  const r = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmarks', 'three-arm-2026-12-14.json'), 'utf8'));
  const c = r.arms['C accumulated feedback'];
  assert.deepEqual([c['reworded (blind, 14 Dec)'].n, c['reworded (blind, 14 Dec)'].noticed, c['reworded (blind, 14 Dec)'].anyCheck], [20, 10, 13]);
  assert.deepEqual([c['near miss (blind, 14 Dec)'].n, c['near miss (blind, 14 Dec)'].noticed, c['near miss (blind, 14 Dec)'].anyCheck], [10, 0, 2]);
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  assert.match(read('docs', 'LEARNING-BENCHMARK.md'), /\| Rewordings written blind \(fresh set, 14 Dec\) \| 10 of 20 by the lesson, 13 of 20 by any check \|/);
  assert.match(read('public', 'index.html'), /10 of 10 repeats and 10 of 20 blind rewordings were noticed/);
  assert.match(read('public', 'compare.html'), /10 of 20 blind rewordings noticed by the lesson/);
  assert.doesNotMatch(read('public', 'index.html'), /7 of 10 (blind|written blind)/);
});
