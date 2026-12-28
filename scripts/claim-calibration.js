#!/usr/bin/env node
'use strict';

/**
 * claim-calibration.js - reliability report for agent claims.
 *
 * Each row: { agent, model, confidence (0-1), outcome (true = claim held), groundTruth }
 * groundTruth must be 'human-thumb' to count. Self-grades ('self', 'model', anything else)
 * are listed as excluded and never enter a score, so a self-grade cannot become the gate
 * signal without the person's thumb behind it.
 */

const HUMAN = 'human-thumb';

function bucketOf(confidence, buckets) {
  return Math.min(buckets - 1, Math.max(0, Math.floor(confidence * buckets)));
}

function summarize(rows, options = {}) {
  const buckets = Number(options.buckets || 5);
  const maxError = Number(options.maxError ?? 0.02);
  const all = Array.isArray(rows) ? rows : [];
  const valid = all.filter((r) => r && Number.isFinite(r.confidence) && r.confidence >= 0 && r.confidence <= 1 && typeof r.outcome === 'boolean');
  const used = valid.filter((r) => r.groundTruth === HUMAN);
  const excluded = all.length - used.length;
  const bins = Array.from({ length: buckets }, () => ({ n: 0, conf: 0, right: 0 }));
  let brier = 0;
  for (const r of used) {
    const b = bins[bucketOf(r.confidence, buckets)];
    b.n += 1; b.conf += r.confidence; b.right += r.outcome ? 1 : 0;
    brier += (r.confidence - (r.outcome ? 1 : 0)) ** 2;
  }
  const n = used.length;
  const reliability = bins.map((b, i) => ({
    range: [i / buckets, (i + 1) / buckets], n: b.n,
    meanConfidence: b.n ? b.conf / b.n : null,
    accuracy: b.n ? b.right / b.n : null,
  }));
  const ece = n ? bins.reduce((s, b) => s + (b.n ? (b.n / n) * Math.abs(b.conf / b.n - b.right / b.n) : 0), 0) : null;
  // coverage at a fixed error rate: largest share of claims answerable (highest confidence first)
  // while the error rate among those stays at or below maxError. Only whole equal-confidence
  // groups count, so the result never depends on input order within a tie.
  const ranked = [...used].sort((a, b) => b.confidence - a.confidence);
  let wrong = 0; let covered = 0;
  ranked.forEach((r, i) => {
    if (!r.outcome) wrong += 1;
    const endOfTie = i === ranked.length - 1 || ranked[i + 1].confidence !== r.confidence;
    if (endOfTie && wrong / (i + 1) <= maxError) covered = i + 1;
  });
  return {
    sampleSize: n, excludedNotHumanThumb: excluded,
    ece, brier: n ? brier / n : null, reliability,
    coverageAtMaxError: { maxError, coverage: n ? covered / n : null },
    caveat: n < 30 ? 'fewer than 30 human-thumbed rows: treat every figure as anecdotal' : 'in-sample; recheck on new rows',
  };
}

function byAgentModel(rows, options) {
  const groups = new Map();
  for (const r of rows || []) {
    const key = `${r.agent || 'unknown'}/${r.model || 'unknown'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return Object.fromEntries([...groups].map(([k, v]) => [k, summarize(v, options)]));
}

module.exports = { summarize, byAgentModel, HUMAN };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/claim-calibration.js rows.json'); process.exit(2); }
  const rows = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  console.log(JSON.stringify(byAgentModel(rows), null, 2));
}
