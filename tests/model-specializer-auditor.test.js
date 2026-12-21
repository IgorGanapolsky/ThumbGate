'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { groupSplit, selectMetric, keepBaseline, routeSpecialization, auditorVeto, auditRun } =
  require('../scripts/model-specializer-auditor');

test('group split: zero group leakage, duplicates removed', () => {
  const rows = [];
  for (let g = 0; g < 50; g++) for (let i = 0; i < 4; i++) rows.push({ group: `patient-${g}`, text: `r${i}` });
  rows.push(rows[0]);
  const s = groupSplit(rows);
  assert.equal(s.leakageSafe, true);
  assert.deepEqual(s.groupOverlap, []);
  assert.equal(s.duplicatesRemoved, 1);
  assert.ok(s.train.length > 0 && s.test.length > 0);
});

test('metric: accuracy rejected at 500:1 imbalance', () => {
  const m = selectMetric({ safe: 998, toxic: 2 });
  assert.equal(m.metric, 'macro-F1');
  assert.ok(m.rejected.includes('accuracy'));
});

test('baseline kept when tuning does not help', () => {
  assert.equal(keepBaseline({ baseline: 0.80, candidate: 0.79 }).keep, 'baseline');
  assert.equal(keepBaseline({ baseline: 0.80, candidate: 0.85 }).keep, 'candidate');
  assert.equal(keepBaseline({ baseline: 0.80 }).keep, 'baseline');
});

test('routing: APO freeform/conflict/few, SFT structured+data, ML tabular', () => {
  assert.equal(routeSpecialization({ taskType: 'summarization', freeform: true, labeledExamples: 5000 }).route, 'APO');
  assert.equal(routeSpecialization({ promptConflict: true, labeledExamples: 5000 }).route, 'APO');
  assert.equal(routeSpecialization({ labeledExamples: 50 }).route, 'APO');
  assert.equal(routeSpecialization({ taskType: 'extraction', strictFormat: true, labeledExamples: 2000 }).route, 'SFT');
  assert.equal(routeSpecialization({ tabular: true }).route, 'traditional-ml');
});

test('auditor veto: unreceipted claim or ignored hazard vetoes run', () => {
  assert.equal(auditorVeto({ claimed: { f1: 0.9 }, receipts: {} }).veto, true);
  assert.equal(auditorVeto({ claimed: { f1: 0.9 }, receipts: { f1: 0.8 } }).veto, true);
  assert.equal(auditorVeto({ hazards: ['leakage'], hazardsAddressed: [] }).veto, true);
  assert.equal(auditorVeto({ claimed: { f1: 0.9 }, receipts: { f1: 0.9 }, hazards: ['leakage'], hazardsAddressed: ['leakage'] }).veto, false);
});

test('auditRun composes all five steals', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ group: `claim-${i % 25}`, text: `t${i}` }));
  const r = auditRun({ rows, classCounts: { safe: 998, toxic: 2 }, requestedMetric: 'accuracy',
    task: { taskType: 'classification', labeledExamples: 1000, strictFormat: true },
    scores: { baseline: 0.7, candidate: 0.75 }, claimed: { macroF1: 0.75 }, receipts: { macroF1: 0.75 } });
  assert.equal(r.split.leakageSafe, true);
  assert.equal(r.metric.metric, 'macro-F1');
  assert.equal(r.routing.route, 'SFT');
  assert.equal(r.baseline.keep, 'candidate');
  assert.equal(r.auditor.veto, true); // accuracy-on-imbalance hazard unaddressed
});
