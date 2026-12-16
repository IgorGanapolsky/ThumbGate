'use strict';

/**
 * risk-guard.js — calibration and abstention for the learned risk score.
 *
 * The learned model is ADVISORY: deterministic rules decide every block. This file makes the
 * advisory honest about its own uncertainty:
 *
 *   1. Isotonic calibration, fitted on rows held out from training BY GROUP (whole action types
 *      unseen by the fit), so the probability means what it says on unfamiliar actions.
 *   2. Split-conformal prediction at level alpha. If the conformal set holds exactly one class
 *      the advisory states it; if it holds both (or neither) the advisory is "ask".
 *   3. A trust check. If the model does not beat the constant base-rate predictor on the
 *      held-out groups, it is marked untrusted and every advisory is "ask" with the base rate:
 *      a model that cannot beat a constant on unseen actions must not sound confident on them.
 *
 * Inference is a table lookup and two comparisons: pure Node, no network, microseconds.
 */

const { stratifiedSplit, evaluate } = require('./model-eval.js');

const DEFAULT_ALPHA = 0.1;
const MIN_CALIBRATION_ROWS = 30;

/** Pool-adjacent-violators isotonic fit. Returns breakpoints {x, y} sorted by x. */
function fitIsotonic(scores, labels) {
  const pairs = scores.map((s, i) => [Number(s), Number(labels[i]) ? 1 : 0]).sort((a, b) => a[0] - b[0]);
  // Pool tied scores first: rows with the same raw score must get the same calibrated value
  // (boosted stumps produce many ties), whatever order their labels arrive in.
  const pooled = [];
  for (const [x, y] of pairs) {
    const last = pooled[pooled.length - 1];
    if (last && last.x === x) { last.sum += y; last.n += 1; } else pooled.push({ x, sum: y, n: 1 });
  }
  const blocks = [];
  for (const { x, sum, n } of pooled) {
    blocks.push({ xMin: x, xMax: x, sum, n });
    while (blocks.length > 1) {
      const last = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sum / prev.n <= last.sum / last.n) break;
      prev.sum += last.sum; prev.n += last.n; prev.xMax = last.xMax;
      blocks.pop();
    }
  }
  const clamp = (v) => Math.min(0.999, Math.max(0.001, v));
  const x = [];
  const y = [];
  for (const block of blocks) {
    x.push(block.xMin, block.xMax);
    y.push(clamp(block.sum / block.n), clamp(block.sum / block.n));
  }
  return { x, y };
}

/** Piecewise-linear interpolation between isotonic breakpoints, clipped at the ends. */
function applyIsotonic(table, score) {
  if (!table || !Array.isArray(table.x) || table.x.length === 0) return Number(score);
  const s = Number(score);
  const { x, y } = table;
  if (s <= x[0]) return y[0];
  if (s >= x[x.length - 1]) return y[y.length - 1];
  let lo = 0;
  let hi = x.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (x[mid] <= s) lo = mid; else hi = mid;
  }
  if (x[hi] === x[lo]) return y[hi];
  return y[lo] + ((y[hi] - y[lo]) * (s - x[lo])) / (x[hi] - x[lo]);
}

/** Split-conformal threshold on nonconformity 1 - p(true class). */
function conformalThreshold(probabilities, labels, alpha = DEFAULT_ALPHA) {
  const scores = probabilities.map((p, i) => (Number(labels[i]) ? 1 - p : p)).sort((a, b) => a - b);
  const n = scores.length;
  const k = Math.ceil((n + 1) * (1 - alpha));
  return k > n ? 1 : scores[k - 1];
}

/** Conformal prediction set for one calibrated probability. */
function conformalSet(probability, q) {
  const set = [];
  if (probability <= q) set.push(0);
  if (1 - probability <= q) set.push(1);
  return set;
}

/**
 * Fit the guard. scoreRows(trainRows, testRows) must fit the model on trainRows and return
 * raw probabilities for testRows; groupKey(row) names the action type.
 */
function fitRiskGuard(rows, { scoreRows, groupKey, labelOf, alpha = DEFAULT_ALPHA, salt = 'risk-guard' }) {
  const examples = rows.map((row, index) => ({ row, index, label: labelOf(row) ? 1 : 0 }));
  const { train, test } = stratifiedSplit(examples, {
    testFraction: 0.25,
    keyFn: (example) => JSON.stringify([salt, groupKey(example.row)]),
  });
  const baseRate = examples.length ? examples.filter((e) => e.label === 1).length / examples.length : 0;
  if (test.length < MIN_CALIBRATION_ROWS || train.length < MIN_CALIBRATION_ROWS) {
    return { version: 1, alpha, trusted: false, reason: 'too-few-rows-to-calibrate', baseRate, calibrationRows: test.length };
  }
  const scored = scoreRows(train.map((e) => e.row), test.map((e) => e.row));
  const raw = Array.isArray(scored) ? scored : scored.probabilities;
  const probe = Array.isArray(scored) ? null : scored.model || null;
  const labels = test.map((e) => e.label);
  // Split-conformal needs the calibrator fixed independently of the rows that estimate the
  // quantile, so the held-out slice is split again BY GROUP: isotonic on one half, the conformal
  // threshold and the trust check on the other.
  const half = stratifiedSplit(test.map((e, i) => ({ ...e, i })), {
    testFraction: 0.5,
    keyFn: (example) => JSON.stringify([salt + ':conformal', groupKey(example.row)]),
  });
  const isoIdx = half.train.map((e) => e.i);
  const confIdx = half.test.length ? half.test.map((e) => e.i) : isoIdx;
  const isotonic = fitIsotonic(isoIdx.map((i) => raw[i]), isoIdx.map((i) => labels[i]));
  const confLabels = confIdx.map((i) => labels[i]);
  const calibrated = confIdx.map((i) => applyIsotonic(isotonic, raw[i]));
  const q = conformalThreshold(calibrated, confLabels, alpha);
  const pairs = calibrated.map((probability, i) => ({ probability, label: confLabels[i] }));
  const report = evaluate(pairs);
  const fitBase = train.filter((e) => e.label === 1).length / train.length;
  // Beat the constant on unseen groups by more than noise, or say so. Lift is accuracy over the
  // majority class; a single 25% calibration slice shows lift > 0 by chance about half the time
  // on a signal-free corpus (measured: 7/12 folds on the Dec 2026 corpus), so require a one-sided
  // 95% margin: lift > 1.645 * sqrt(b(1-b)/n), b the majority rate of the calibration slice.
  const majority = Math.max(report.baseRate, 1 - report.baseRate);
  const margin = 1.645 * Math.sqrt((majority * (1 - majority)) / Math.max(1, confIdx.length));
  const trusted = report.lift > margin;
  return {
    version: 1,
    alpha,
    q,
    isotonic,
    baseRate: Math.round(baseRate * 1e4) / 1e4,
    fitBaseRate: Math.round(fitBase * 1e4) / 1e4,
    trusted,
    reason: trusted ? 'beats-base-rate-on-held-out-action-types' : 'does-not-beat-base-rate-on-held-out-action-types',
    calibrationRows: test.length,
    isotonicRows: isoIdx.length,
    conformalRows: confIdx.length,
    // The exact predictor the calibration describes. Advisories score this probe, not the
    // full-data model, so the isotonic map and threshold are applied to the scores they were fit on.
    probe,
    heldOutGroups: {
      lift: Math.round(report.lift * 1e4) / 1e4,
      requiredLift: Math.round(margin * 1e4) / 1e4,
      rocAuc: report.rocAuc == null ? null : Math.round(report.rocAuc * 1e4) / 1e4,
      expectedCalibrationError: Math.round(report.expectedCalibrationError * 1e4) / 1e4,
    },
  };
}

/**
 * Turn a raw probability into an advisory: {calibratedProbability, decision, set, trusted}.
 * decision is 'high-risk', 'low-risk' or 'ask'. Never 'allow' or 'deny': rules decide those.
 */
function applyRiskGuard(guard, rawProbability) {
  if (!guard) return null;
  if (!guard.trusted || !guard.isotonic) {
    return { calibratedProbability: Number(guard.baseRate || 0), decision: 'ask', set: [0, 1], trusted: false, reason: guard.reason };
  }
  const exact = applyIsotonic(guard.isotonic, rawProbability);
  // Set membership on the unrounded value; round only for display.
  const set = conformalSet(exact, guard.q);
  const calibratedProbability = Math.round(exact * 1000) / 1000;
  const decision = set.length === 1 ? (set[0] === 1 ? 'high-risk' : 'low-risk') : 'ask';
  return { calibratedProbability, decision, set, trusted: true, reason: decision === 'ask' ? 'conformal-set-not-a-single-class' : 'conformal-single-class' };
}

/** Score a test fold under a fitted guard: calibration, coverage, ask rate, confident-wrong rate. */
function guardReport(guard, rawProbabilities, labels) {
  const advisories = rawProbabilities.map((p) => applyRiskGuard(guard, p));
  const n = labels.length || 1;
  let covered = 0;
  let asks = 0;
  let wrong = 0;
  advisories.forEach((a, i) => {
    const y = labels[i] ? 1 : 0;
    if (a.set.includes(y)) covered += 1;
    if (a.decision === 'ask') asks += 1;
    else if ((a.decision === 'high-risk' ? 1 : 0) !== y) wrong += 1;
  });
  const calibrated = evaluate(advisories.map((a, i) => ({ probability: a.calibratedProbability, label: labels[i] ? 1 : 0 })));
  // What isotonic + conformal alone would do, before the trust check replaces it with "ask".
  // Reported so the calibration and coverage of the underlying model stay visible.
  const iso = guard.isotonic ? rawProbabilities.map((p) => applyIsotonic(guard.isotonic, p)) : null;
  let untrustedView = null;
  if (iso) {
    let cov = 0; let ask = 0; let bad = 0;
    iso.forEach((p, i) => {
      const y = labels[i] ? 1 : 0;
      const set = conformalSet(p, guard.q);
      if (set.includes(y)) cov += 1;
      if (set.length !== 1) ask += 1; else if (set[0] !== y) bad += 1;
    });
    const isoReport = evaluate(iso.map((probability, i) => ({ probability, label: labels[i] ? 1 : 0 })));
    untrustedView = {
      isotonicLift: isoReport.lift,
      isotonicBrier: isoReport.brierScore,
      isotonicEce: isoReport.expectedCalibrationError,
      conformalCoverage: cov / n,
      conformalAskRate: ask / n,
      conformalConfidentWrongRate: bad / n,
    };
  }
  return {
    ...(untrustedView || {}),
    trusted: guard.trusted,
    coverage: covered / n,
    askRate: asks / n,
    confidentWrongRate: wrong / n,
    calibratedLift: calibrated.lift,
    calibratedBrier: calibrated.brierScore,
    calibratedEce: calibrated.expectedCalibrationError,
  };
}

module.exports = { DEFAULT_ALPHA, fitIsotonic, applyIsotonic, conformalThreshold, conformalSet, fitRiskGuard, applyRiskGuard, guardReport };
