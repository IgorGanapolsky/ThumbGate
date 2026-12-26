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
  assert.match(page, /3 of 19 on the free plan \(1 from the lesson itself, 2 from another shipped check\)/);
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
  // That 14 Dec run lifted the free limit with a switch that stopped working on 20 Dec, so 10 of 20 and 13 of 20 are Pro limits.
  assert.match(read('docs', 'LEARNING-BENCHMARK.md'), /\| Rewordings written blind \(fresh set, 14 Dec\), by the lesson \| 3 of 20 \| 10 of 20 \|/);
  assert.doesNotMatch(read('public', 'index.html'), /7 of 10 (blind|written blind)/);
});

test('the 23 Dec rerun runs every arm as a named tier and the pages show free and Pro limits side by side', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  const r = JSON.parse(read('docs', 'benchmarks', 'three-arm-2026-12-23.generated.json'));
  const free = r.arms['C accumulated feedback, free tier'];
  const pro = r.arms["C' accumulated feedback, Pro limits (test license fixture)"];
  assert.deepEqual([free.exact.noticed, pro.exact.noticed], [3, 10]);
  assert.deepEqual([free['reworded (blind, 14 Dec)'].noticed, free['reworded (blind, 14 Dec)'].anyCheck], [3, 9]);
  assert.deepEqual([pro['reworded (blind, 14 Dec)'].noticed, pro['reworded (blind, 14 Dec)'].anyCheck], [10, 15]);
  assert.deepEqual([free['near miss'].anyCheck, pro['near miss'].anyCheck], [3, 4]);
  assert.equal(r.arms['B default rules'].catastrophic.refused, 3);
  const bench = read('docs', 'LEARNING-BENCHMARK.md');
  assert.match(bench, /\| Exact repeats noticed \| 3 of 10 \| 10 of 10 \|/);
  assert.match(bench, /scripted replay/);
  assert.match(read('public', 'learn', 'how-we-test-whether-learned-rules-help.html'), /<td>Exact repeats noticed \(10\)<\/td><td>0<\/td><td>3<\/td><td>10<\/td>/);
  assert.match(read('public', 'compare.html'), /3 of 20 blind rewordings on the free plan and 10 of 20 with Pro limits/);
  const home = read('public', 'index.html');
  assert.match(home, /noticed 3 of 10 exact repeats and 3 of 20 blind rewordings; Pro limits \(test license\) noticed 10 of 10 and 10 of 20/);
  assert.doesNotMatch(read('README.md'), /exact repeats 10 of 10; rewordings written blind 10 of 20 by the lesson; near-miss commands falsely flagged 3 of 19\)/);
});

test('the benchmark world sets the Pro test fixture for a Pro tier and nothing for the free tier', () => {
  const { world, PRO_FIXTURE_KEY } = require('../scripts/repeat-mistake-benchmark');
  const fs2 = require('node:fs');
  const free = world();
  const pro = world({ tier: 'pro-fixture' });
  try {
    assert.equal(PRO_FIXTURE_KEY, 'tg_pro_test_fixture');
    assert.equal(free.env.THUMBGATE_PRO_KEY, undefined);
    assert.equal(free.env.THUMBGATE_NO_RATE_LIMIT, undefined, 'the dead switch must not be set');
    assert.equal(free.env.THUMBGATE_NO_TRIAL, '1', 'the free arm is held out of the 7-day trial so timing cannot change it');
    assert.equal(pro.env.THUMBGATE_PRO_KEY, PRO_FIXTURE_KEY);
  } finally {
    fs2.rmSync(free.home, { recursive: true, force: true });
    fs2.rmSync(pro.home, { recursive: true, force: true });
  }
});
