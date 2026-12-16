#!/usr/bin/env node
'use strict';

/**
 * risk-bench-export.js — freeze the evaluation splits so every model is scored on the SAME folds.
 *
 *   node scripts/risk-bench-export.js --corpus ~/.thumbgate/feedback-sequences.jsonl --out /private/dir/bench-input.json
 *
 * Writes (to a path OUTSIDE the repo; the corpus is private and raw rows are never committed):
 *   - per-row: id, timestamp, label, v2 feature map (scripts/risk-features.js), action text
 *   - folds: iid and novel test sets reproduced with the exact keys risk-scorer.js uses, plus
 *     five rolling-origin time folds (train on the past, test on the next 10%)
 *   - AdaBoost probe probabilities on every fold from risk-scorer.js as shipped (leak-free since
 *     #6458), so the incumbent is measured by its own JS code rather than a Python port.
 *
 * The Python benchmark (scripts/risk-bench/bench_risk_models.py) consumes this file offline.
 */

const fs = require('node:fs');
const riskScorer = require('./risk-scorer.js');
const { stratifiedSplit } = require('./model-eval.js');
const { featureMap, actionText } = require('./risk-features.js');

const ENTITLEMENT = { entitlement: { env: {}, silent: true } };

function arg(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

function novelKey(row) {
  return JSON.stringify([row.context, row.domain, row.skill, row.targetTags]);
}

function buildFolds(rows, resamples) {
  const registry = riskScorer.buildFeatureRegistry(rows);
  const examples = rows.map((row, index) => ({
    index,
    row,
    label: riskScorer.deriveTargetRisk(row) === 1 ? 1 : -1,
    features: riskScorer.extractFeatureMap(row, registry),
  }));
  const folds = { iid: [], novel: [], time: [] };
  for (let r = 0; r < resamples; r += 1) {
    const salt = 'resample-' + r;
    const iid = stratifiedSplit(examples, { testFraction: 0.25, keyFn: (e) => JSON.stringify([salt, e.features]) });
    const novel = stratifiedSplit(examples, { testFraction: 0.25, keyFn: (e) => JSON.stringify([salt, novelKey(e.row)]) });
    folds.iid.push(iid.test.map((e) => e.index));
    folds.novel.push(novel.test.map((e) => e.index));
  }
  const order = rows.map((row, index) => ({ index, t: Date.parse(row.timestamp || '') || 0 })).sort((a, b) => a.t - b.t || a.index - b.index);
  const n = order.length;
  for (let k = 0; k < 5; k += 1) {
    const start = Math.floor(n * (0.5 + 0.1 * k));
    const end = Math.floor(n * (0.6 + 0.1 * k));
    folds.time.push({ train: order.slice(0, start).map((o) => o.index), test: order.slice(start, end).map((o) => o.index) });
  }
  return folds;
}

/** Fit the incumbent on a train fold exactly as risk-scorer.js#holdoutEvaluation does. */
function adaboostProbe(rows, trainIdx, testIdx) {
  const trainRows = trainIdx.map((i) => rows[i]);
  const registry = riskScorer.buildFeatureRegistry(trainRows);
  const examples = trainRows.map((row) => ({
    row,
    label: riskScorer.deriveTargetRisk(row) === 1 ? 1 : -1,
    features: riskScorer.extractFeatureMap(row, registry),
  }));
  const probe = riskScorer.fitBoostedModel(examples, registry, { ...ENTITLEMENT });
  return testIdx.map((i) => riskScorer.predictRisk(probe, rows[i]).probability);
}

function complement(n, testIdx) {
  const inTest = new Set(testIdx);
  return Array.from({ length: n }, (_, i) => i).filter((i) => !inTest.has(i));
}

function main(argv) {
  const corpus = arg(argv, '--corpus', riskScorer.DEFAULT_SEQUENCE_PATH);
  const out = arg(argv, '--out', null);
  const resamples = Math.max(2, Number(arg(argv, '--resamples', 12)));
  if (!out) { process.stderr.write('risk-bench-export: --out <path outside the repo> is required\n'); return 2; }
  if (!fs.existsSync(corpus)) { process.stderr.write('risk-bench-export: no corpus at ' + corpus + '\n'); return 2; }
  const rows = riskScorer.readJSONL(corpus);
  if (rows.length < 40) { process.stderr.write('risk-bench-export: only ' + rows.length + ' rows\n'); return 2; }
  const folds = buildFolds(rows, resamples);
  const splits = {
    iid: folds.iid.map((test) => ({ train: complement(rows.length, test), test })),
    novel: folds.novel.map((test) => ({ train: complement(rows.length, test), test })),
    time: folds.time,
  };
  const adaboost = { incumbent: {} };
  for (const [name, list] of Object.entries(splits)) {
    adaboost.incumbent[name] = list.map((s) => adaboostProbe(rows, s.train, s.test));
  }
  const payload = {
    corpus,
    generatedAt: new Date().toISOString(),
    rowCount: rows.length,
    rows: rows.map((row, i) => ({
      id: row.id,
      timestamp: row.timestamp,
      label: riskScorer.deriveTargetRisk(row),
      group: novelKey(row),
      text: actionText(row),
      features: featureMap(row, { isLogged: true }),
      leakyLastReward: Array.isArray(row.features && row.features.rewardSequence) ? row.features.rewardSequence.slice(-1)[0] : null,
      index: i,
    })),
    splits,
    adaboost,
  };
  fs.writeFileSync(out, JSON.stringify(payload));
  process.stdout.write('wrote ' + out + ' (' + rows.length + ' rows; ' + resamples + ' iid/novel resamples; 5 time folds)\n');
  return 0;
}

module.exports = { buildFolds, adaboostProbe, main };

if (require.main && require.main.filename === module.filename) {
  process.exit(main(process.argv.slice(2)));
}
