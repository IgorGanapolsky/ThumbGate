'use strict';

// Calibration + conformal abstention for the advisory risk score (scripts/risk-guard.js), and the
// novel-split quality gate. Deterministic fixtures only: the real corpus is private.

const test = require('node:test');
const assert = require('node:assert/strict');

const riskScorer = require('../scripts/risk-scorer.js');
const guardLib = require('../scripts/risk-guard.js');
const { gateFailures } = require('../scripts/eval-risk-model.js');
const { commandFeatures, priorSequence, featureMap } = require('../scripts/risk-features.js');

const ENTITLEMENT = { entitlement: { env: {}, silent: true } };

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Every row is its own action type (unique context), so the group-held-out split really holds out
// unseen types. With planted=true, risk follows failing guardrails and an error type, which carry
// over to unseen types; with planted=false the label is independent of every feature.
function fixture({ count = 500, seed = 11, planted = true } = {}) {
  const random = makeRandom(seed);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const guardrails = random() < 0.45 ? 1 + Math.floor(random() * 2) : 0;
    const hasError = random() < 0.3;
    const signal = guardrails > 0 || hasError;
    const label = planted ? (random() < 0.08 ? !signal : signal) : random() < 0.5;
    rows.push({
      context: 'action ' + i + ' on module ' + (i % 37),
      targetRisk: label ? 1 : 0,
      domain: 'general',
      skill: null,
      targetTags: ['t' + (i % 13)],
      filePathCount: i % 4,
      errorType: hasError ? 'runtime' : null,
      rubric: { weightedScore: 0.5, failingCriteria: [], failingGuardrails: Array.from({ length: guardrails }, (_, k) => 'g' + k), judgeDisagreements: [] },
      features: { rewardSequence: [], recentTrend: 0, timeGaps: [], actionPatterns: {} },
    });
  }
  return rows;
}

test('isotonic fit is monotone and recovers a step', () => {
  const scores = [0.1, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9];
  const labels = [0, 0, 1, 0, 1, 1, 1, 1];
  const table = guardLib.fitIsotonic(scores, labels);
  let previous = -1;
  for (let s = 0; s <= 1; s += 0.05) {
    const v = guardLib.applyIsotonic(table, s);
    assert.ok(v >= previous - 1e-12, 'isotonic output must not decrease');
    previous = v;
  }
  assert.ok(guardLib.applyIsotonic(table, 0.05) < 0.2);
  assert.ok(guardLib.applyIsotonic(table, 0.95) > 0.9);
});

test('split-conformal sets reach the target coverage on exchangeable data', () => {
  const random = makeRandom(3);
  const draw = (n) => Array.from({ length: n }, () => {
    const p = random();
    return { p, y: random() < p ? 1 : 0 };
  });
  const cal = draw(400);
  const q = guardLib.conformalThreshold(cal.map((r) => r.p), cal.map((r) => r.y), 0.1);
  const testRows = draw(2000);
  const covered = testRows.filter((r) => guardLib.conformalSet(r.p, q).includes(r.y)).length / testRows.length;
  assert.ok(covered >= 0.87, 'coverage ' + covered + ' below 1 - alpha - slack');
});

test('planted signal: guard is trusted on unseen action types, covers, and mostly decides', () => {
  const rows = fixture({ planted: true });
  const model = riskScorer.trainRiskModel(rows, ENTITLEMENT);
  assert.ok(model.guard, 'trainer attaches a guard');
  assert.equal(model.guard.trusted, true, JSON.stringify(model.guard.heldOutGroups));
  assert.ok(model.guard.heldOutGroups.lift > model.guard.heldOutGroups.requiredLift);
  const fresh = fixture({ planted: true, seed: 99, count: 400 });
  const raw = fresh.map((row) => riskScorer.predictRisk(model, row).probability);
  const labels = fresh.map((row) => row.targetRisk);
  const report = guardLib.guardReport(model.guard, raw, labels);
  assert.ok(report.coverage >= 0.85, 'coverage ' + report.coverage);
  assert.ok(report.askRate < 0.6, 'ask rate ' + report.askRate);
  assert.ok(report.confidentWrongRate <= 0.15, 'confident-wrong ' + report.confidentWrongRate);
});

test('NOVEL-SPLIT GATE: a trainer that cannot beat the base rate on unseen types says "ask"', () => {
  const rows = fixture({ planted: false, seed: 5 });
  const model = riskScorer.trainRiskModel(rows, ENTITLEMENT);
  assert.equal(model.guard.trusted, false, JSON.stringify(model.guard.heldOutGroups));
  const prediction = riskScorer.predictRisk(model, rows[0]);
  assert.equal(prediction.advisory.decision, 'ask');
  assert.equal(prediction.advisory.calibratedProbability, model.guard.baseRate);
});

test('the advisory never says allow or deny: rules decide blocks', () => {
  for (const planted of [true, false]) {
    const model = riskScorer.trainRiskModel(fixture({ planted, count: 300 }), ENTITLEMENT);
    for (const row of fixture({ planted, seed: 2, count: 50 })) {
      const decision = riskScorer.predictRisk(model, row).advisory.decision;
      assert.ok(['high-risk', 'low-risk', 'ask'].includes(decision), decision);
    }
  }
});

test('gate judges the trusted guarded predictor, not the raw model, on novel folds (review finding)', () => {
  const g = (trusted) => ({ foldsTrusted: trusted, coverage: { mean: 0.92 }, confidentWrongRate: { mean: 0.05 } });
  const report = (novelLift, trusted) => ({ splits: { iid: { available: true, guard: g(0) }, novel: { available: true, lift: { mean: -0.05 }, guard: { ...g(trusted), trustedLift: { mean: novelLift } } }, time: { available: true, guard: g(0) } } });
  assert.equal(gateFailures(report(-0.01, 0)).length, 0);
  assert.equal(gateFailures(report(0.02, 3)).length, 0);
  assert.equal(gateFailures(report(-0.01, 3)).length, 1);
  const lowCoverage = report(0.02, 3);
  lowCoverage.splits.time.guard.coverage.mean = 0.7;
  assert.equal(gateFailures(lowCoverage).length, 1);
});

test('predictRisk with the guard stays well under a millisecond', () => {
  const model = riskScorer.trainRiskModel(fixture({ planted: true, count: 300 }), ENTITLEMENT);
  const row = riskScorer.buildRiskCandidate({ context: 'git push --force origin main', tags: ['git'] }, []);
  const started = process.hrtime.bigint();
  for (let i = 0; i < 2000; i += 1) riskScorer.predictRisk(model, row);
  const perCallMs = Number(process.hrtime.bigint() - started) / 1e6 / 2000;
  assert.ok(perCallMs < 1, 'per call ' + perCallMs + ' ms');
});

test('structural command features: verb, flags, path class, blast radius', () => {
  const f = commandFeatures('rm -rf ~/proj && git push --force https://x.example with .env token');
  assert.equal(f['cmd:destructive'], 1);
  assert.equal(f['cmd:networkEgress'], 1);
  assert.equal(f['cmd:secretsPath'], 1);
  assert.equal(f['cmd:forceFlag'], 1);
  assert.equal(f['cmd:pathHome'], 1);
  assert.equal(f['verb:rm'], 1);
  assert.equal(f['verb:git'], 1);
  const quiet = commandFeatures('updated the docs wording');
  assert.equal(quiet['cmd:destructive'], 0);
  assert.equal(quiet['cmd:secretsPath'], 0);
});

test('v2 features strip a stored row\'s own verdict but keep a candidate\'s history', () => {
  const stored = { targetReward: -1, features: { rewardSequence: [1, 1, -1], timeGaps: [1, 2] } };
  assert.deepEqual(priorSequence(stored).rewards, [1, 1]);
  const candidate = { features: { rewardSequence: [1, 1, -1], timeGaps: [1, 2] } };
  assert.deepEqual(priorSequence(candidate).rewards, [1, 1, -1]);
  const flipped = featureMap({ ...stored, targetReward: 1, features: { rewardSequence: [1, 1, 1] } });
  assert.equal(featureMap(stored)['hist:negatives'], flipped['hist:negatives'], 'own verdict must not move the features');
});

test('logged rows drop the gap to the current event, matching inference history (review finding)', () => {
  const logged = { targetReward: -1, features: { rewardSequence: [1, 1, -1], timeGaps: [1, 100] } };
  const candidate = { features: { rewardSequence: [1, 1], timeGaps: [1] } };
  assert.deepEqual(priorSequence(logged).gaps, [1]);
  assert.equal(featureMap(logged)['hist:logLastGap'], featureMap(candidate)['hist:logLastGap']);
});

test('isotonic pools tied scores whatever the label order (review finding)', () => {
  for (const labels of [[0, 1], [1, 0]]) {
    const table = guardLib.fitIsotonic([0.5, 0.5], labels);
    assert.equal(guardLib.applyIsotonic(table, 0.5), 0.5);
  }
});

test('conformal membership uses the unrounded calibrated value (review finding)', () => {
  const plateau = 42 / 45;
  const guard = { trusted: true, isotonic: { x: [0, 1], y: [plateau, plateau] }, q: 1 - plateau, baseRate: 0.9 };
  assert.ok(guardLib.applyRiskGuard(guard, 0.7).set.includes(1));
});

test('the guard keeps the probe it was calibrated on, and advisories score that probe (review finding)', () => {
  const model = riskScorer.trainRiskModel(fixture({ planted: true }), ENTITLEMENT);
  assert.ok(model.guard.probe && Array.isArray(model.guard.probe.learners), 'probe stored with the guard');
  assert.ok(model.guard.conformalRows > 0 && model.guard.isotonicRows > 0, 'isotonic and conformal rows are disjoint halves');
  const row = fixture({ planted: true, seed: 4, count: 1 })[0];
  const probeP = riskScorer.predictRisk(model.guard.probe, row).probability;
  assert.deepEqual(riskScorer.predictRisk(model, row).advisory, guardLib.applyRiskGuard(model.guard, probeP));
});


test('gate treats unmeasurable folds as unavailable, not as failed coverage (review finding)', () => {
  const { foldReports } = require('../scripts/eval-risk-model.js');
  const rows = fixture({ planted: false, count: 40 }).map((row) => ({ ...row, targetRisk: 1 }));
  const reports = foldReports(rows, 3);
  for (const name of ['iid', 'novel', 'time']) assert.equal(reports[name].length, 0, name);
  const unavailable = { splits: { iid: { available: false }, novel: { available: false }, time: { available: false } } };
  assert.deepEqual(gateFailures(unavailable), []);
});


test('single-class time windows stay in the guard evaluation, AUC reported as unmeasured (review finding)', () => {
  const evalLib = require('../scripts/eval-risk-model.js');
  if (typeof evalLib.foldReports !== 'function') return;
  const rows = fixture({ planted: true, count: 120 }).map((row, i) => ({ ...row, timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
  // make the last half all high-risk so later time windows are single-class
  for (let i = 60; i < rows.length; i++) rows[i] = { ...rows[i], targetReward: -1, targetRisk: 1, label: 'negative', signal: 'negative' };
  const reports = evalLib.foldReports(rows, 2);
  assert.ok(reports.time.length > 0, 'single-class test windows must not be dropped');
  for (const r of reports.time) assert.ok(Number.isFinite(r.guard.coverage));
});
