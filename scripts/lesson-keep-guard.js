'use strict';

/**
 * lesson-keep-guard.js: keep the baseline unless a candidate lesson set beats it on holdout.
 *
 * Idea from Google Research's Model Specializer (2026-12): when tuning does not clearly
 * help, ship the untuned baseline instead of a degraded model. Here a candidate is a
 * lesson/rule set, a baseline is the set already in force, and both are scored on the
 * sealed holdout (see eval-holdout.js). The verdict is advisory and pure: callers decide
 * what to do with it.
 */

const DEFAULT_MIN_GAIN = 0.02;

function readScore(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const value = Number.isFinite(metrics.macroF1) ? metrics.macroF1 : metrics.f1;
  return Number.isFinite(value) ? value : null;
}

/**
 * @param {{baseline: object, candidate: object, minGain?: number}} input
 *   baseline/candidate: metrics from computeEffectivenessMetrics (macroF1 preferred).
 * @returns {{keep: 'baseline'|'candidate', gain: number|null, reason: string}}
 */
function decideLessonKeep({ baseline, candidate, minGain = DEFAULT_MIN_GAIN } = {}) {
  const base = readScore(baseline);
  const cand = readScore(candidate);
  if (base === null || cand === null) {
    return { keep: 'baseline', gain: null, reason: 'Missing holdout score: keeping baseline.' };
  }
  if (candidate.falsePositives > baseline.falsePositives) {
    return {
      keep: 'baseline',
      gain: Math.round((cand - base) * 100) / 100,
      reason: 'Candidate over-blocks more than baseline: keeping baseline.',
    };
  }
  const gain = Math.round((cand - base) * 100) / 100;
  if (gain >= minGain) {
    return { keep: 'candidate', gain, reason: `Candidate beats baseline by ${gain} on holdout.` };
  }
  return { keep: 'baseline', gain, reason: `Gain ${gain} is under ${minGain}: keeping baseline.` };
}

module.exports = { decideLessonKeep, DEFAULT_MIN_GAIN };
