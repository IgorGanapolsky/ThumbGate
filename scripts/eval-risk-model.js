#!/usr/bin/env node
'use strict';

/**
 * eval-risk-model.js — repeated-resampling evaluation of the learned risk model.
 *
 * WHY A HARNESS AND NOT A ONE-OFF SCRIPT
 *
 * The first held-out measurement of this model returned +0.022 lift. The second, on a
 * different split of the same corpus, returned -0.083. Both were "the" held-out number. A
 * single split of a few hundred rows has a standard deviation large enough to swamp the effect
 * being measured, so any decision made from one split is a coin flip wearing a lab coat.
 *
 * This runs N independent splits and reports mean ± sd, so a claim about model quality comes
 * with the spread that makes it checkable. It also reports the paired comparison between
 * configurations, because "config A scored higher once" is not evidence and a paired t over
 * shared splits is.
 *
 *   node scripts/eval-risk-model.js                     # evaluate the local corpus
 *   node scripts/eval-risk-model.js --resamples 20      # more splits, tighter intervals
 *   node scripts/eval-risk-model.js --json              # machine-readable
 *   node scripts/eval-risk-model.js --compare-caps      # is the diversity cap worth it?
 *
 * Exit codes: 0 evaluated, 2 no corpus / not enough data to evaluate.
 */

const fs = require('node:fs');
const riskScorer = require('./risk-scorer.js');
const { evaluate } = require('./model-eval.js');
const { fitRiskGuard, guardReport, DEFAULT_ALPHA } = require('./risk-guard.js');

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/** Population standard deviation — for describing a set of observed resample scores. */
function standardDeviation(values) {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}

/**
 * Sample standard deviation (n-1). The paired t statistic requires this, not the population
 * form: dividing by n understates the spread and inflates t, which can push a configuration
 * sitting near the significance boundary onto the wrong side of it.
 */
function sampleStandardDeviation(values) {
  if (values.length < 2) return 0;
  const average = mean(values);
  const sumSquares = values.reduce((sum, value) => sum + ((value - average) ** 2), 0);
  return Math.sqrt(sumSquares / (values.length - 1));
}

/**
 * Paired t statistic over shared splits.
 *
 * Paired, not independent: both configurations are measured on the SAME folds, so the
 * fold-to-fold variance (which is large) cancels and what remains is the difference we care
 * about. Comparing two unpaired means here would hide a real effect inside split noise.
 */
function pairedT(left, right) {
  const differences = left.map((value, index) => value - right[index]);
  const spread = sampleStandardDeviation(differences);
  if (spread === 0 || differences.length < 2) return { t: 0, meanDifference: mean(differences), n: differences.length };
  return {
    t: mean(differences) / (spread / Math.sqrt(differences.length)),
    meanDifference: mean(differences),
    n: differences.length,
  };
}

function loadCorpus(explicitPath) {
  const source = explicitPath || riskScorer.DEFAULT_SEQUENCE_PATH;
  if (!fs.existsSync(source)) return { source, rows: null };
  return { source, rows: riskScorer.readJSONL(source) };
}

function resample(rows, options, resamples) {
  const collected = { iid: [], novel: [] };
  for (let index = 0; index < resamples; index += 1) {
    const model = riskScorer.trainRiskModel(rows, { ...options, splitSalt: `resample-${index}` });
    for (const [key, report] of [['iid', model.metrics.holdout], ['novel', model.metrics.holdoutNovelContext]]) {
      if (report && report.available) collected[key].push(report);
    }
  }
  return collected;
}

function summarize(reports) {
  if (!reports.length) return { available: false };
  // null (e.g. AUC on a single-class window) is unmeasured, not zero.
  const pick = (field) => reports.map((report) => (report[field] == null ? NaN : Number(report[field]))).filter(Number.isFinite);
  const lift = pick('lift');
  return {
    available: true,
    resamples: reports.length,
    meanTestCount: Math.round(mean(pick('testCount'))),
    lift: { mean: mean(lift), sd: standardDeviation(lift), foldsBeatingBaseline: lift.filter((value) => value > 0).length },
    rocAuc: { mean: mean(pick('rocAuc')), sd: standardDeviation(pick('rocAuc')), folds: pick('rocAuc').length },
    mcc: { mean: mean(pick('mcc')), sd: standardDeviation(pick('mcc')) },
    brierScore: { mean: mean(pick('brierScore')) },
    expectedCalibrationError: { mean: mean(pick('expectedCalibrationError')) },
  };
}

const ENTITLEMENT = { entitlement: { env: {}, silent: true } };

/**
 * Every split, every fold: the incumbent's raw held-out metrics AND what the calibration +
 * conformal guard does on the same test rows. Adds a rolling-origin TIME split (train on the
 * past, test on the next 10%), which neither iid nor novel captures: drift.
 */
function foldReports(rows, resamples, alpha = DEFAULT_ALPHA) {
  const { buildFolds } = require('./risk-bench-export.js');
  const folds = buildFolds(rows, resamples);
  const rest = (n, test) => { const t = new Set(test); return Array.from({ length: n }, (_, i) => i).filter((i) => !t.has(i)); };
  const splits = {
    iid: folds.iid.map((test) => ({ train: rest(rows.length, test), test })),
    novel: folds.novel.map((test) => ({ train: rest(rows.length, test), test })),
    time: folds.time,
  };
  const out = {};
  for (const [name, list] of Object.entries(splits)) {
    out[name] = list.map((fold, index) => {
      const trainRows = fold.train.map((i) => rows[i]);
      const testRows = fold.test.map((i) => rows[i]);
      const labels = testRows.map((row) => riskScorer.deriveTargetRisk(row));
      // Unavailable, not failed: an empty test set or a single-class TRAIN set measures nothing,
      // so it is dropped (as resample() drops unavailable holdouts) instead of scoring coverage 0.
      // A single-class TEST window is kept: coverage, Brier and accuracy are still measurable
      // there (only AUC is undefined, reported as null), and that is exactly a class shift.
      if (testRows.length === 0 || trainRows.length < 6
        || new Set(trainRows.map((row) => riskScorer.deriveTargetRisk(row))).size < 2) return null;
      const raw = riskScorer.probeProbabilities(trainRows, testRows, ENTITLEMENT);
      const rawReport = evaluate(raw.map((probability, i) => ({ probability, label: labels[i] })));
      const guard = fitRiskGuard(trainRows, {
        scoreRows: (a, b) => riskScorer.fitProbe(a, b, ENTITLEMENT),
        groupKey: riskScorer.actionGroupKey,
        labelOf: (row) => riskScorer.deriveTargetRisk(row) === 1,
        alpha,
        salt: 'risk-guard:' + name + '-' + index,
      });
      // The guard is scored on its own probe's probabilities, exactly as predictRisk does.
      const guardRaw = guard.probe ? testRows.map((row) => riskScorer.predictRisk(guard.probe, row).probability) : raw;
      return { testCount: testRows.length, ...rawReport, guard: guardReport(guard, guardRaw, labels) };
    }).filter(Boolean);
  }
  return out;
}

function summarizeGuard(reports) {
  const pick = (field) => reports.map((r) => Number(r.guard[field])).filter(Number.isFinite);
  return {
    foldsTrusted: reports.filter((r) => r.guard.trusted).length,
    // Held-out lift of the guarded advisory itself, on the folds where it is trusted.
    trustedLift: { mean: mean(reports.filter((r) => r.guard.trusted).map((r) => Number(r.guard.calibratedLift)).filter(Number.isFinite)) },
    coverage: { mean: mean(pick('coverage')) },
    askRate: { mean: mean(pick('askRate')) },
    confidentWrongRate: { mean: mean(pick('confidentWrongRate')) },
    calibratedLift: { mean: mean(pick('calibratedLift')) },
    calibratedBrier: { mean: mean(pick('calibratedBrier')) },
    calibratedEce: { mean: mean(pick('calibratedEce')) },
    isotonicEce: { mean: mean(pick('isotonicEce')) },
    isotonicBrier: { mean: mean(pick('isotonicBrier')) },
    isotonicLift: { mean: mean(pick('isotonicLift')) },
    conformalCoverage: { mean: mean(pick('conformalCoverage')) },
    conformalAskRate: { mean: mean(pick('conformalAskRate')) },
    conformalConfidentWrongRate: { mean: mean(pick('conformalConfidentWrongRate')) },
  };
}

/**
 * Quality gate on the REAL corpus (run locally; the corpus is private so CI cannot). Fails when
 * the shipped advisory would overclaim: trusted on unseen action types without beating the base
 * rate there, conformal coverage below target, or confident-wrong advisories above alpha.
 */
function gateFailures(report, alpha = DEFAULT_ALPHA) {
  const failures = [];
  const novel = report.splits.novel;
  if (novel && novel.available && novel.guard.foldsTrusted > 0) {
    // Judge the predictor actually trusted (probe + isotonic), not the raw full-fold model.
    const lift = novel.guard.trustedLift ? Number(novel.guard.trustedLift.mean) : NaN;
    if (!(lift > 0)) failures.push('guard trusted on ' + novel.guard.foldsTrusted + ' novel folds while its novel lift is ' + (Number.isFinite(lift) ? lift.toFixed(4) : 'unmeasured'));
  }
  for (const name of ['iid', 'novel', 'time']) {
    const split = report.splits[name];
    if (!split || !split.available) continue; // nothing measured is not a coverage failure
    const g = split.guard;
    if (g.coverage.mean < 1 - alpha - 0.05) failures.push(name + ' conformal coverage ' + g.coverage.mean.toFixed(3) + ' < ' + (1 - alpha - 0.05).toFixed(2));
    if (g.confidentWrongRate.mean > alpha + 0.05) failures.push(name + ' confident-wrong rate ' + g.confidentWrongRate.mean.toFixed(3) + ' > ' + (alpha + 0.05).toFixed(2));
  }
  return failures;
}

function formatBlock(title, summary) {
  if (!summary.available) return `${title}\n  not measurable on this corpus\n`;
  const sign = summary.lift.mean >= 0 ? '+' : '';
  return [
    title,
    `  held-out lift vs majority baseline : ${sign}${summary.lift.mean.toFixed(4)} ± ${summary.lift.sd.toFixed(4)}`
      + `   (${summary.lift.foldsBeatingBaseline}/${summary.resamples} folds beat it)`,
    `  ROC-AUC                            : ${summary.rocAuc.mean.toFixed(4)} ± ${summary.rocAuc.sd.toFixed(4)}`,
    `  MCC                                : ${summary.mcc.mean.toFixed(4)} ± ${summary.mcc.sd.toFixed(4)}`,
    `  Brier / ECE                        : ${summary.brierScore.mean.toFixed(4)} / ${summary.expectedCalibrationError.mean.toFixed(4)}`,
    `  mean test fold                     : ${summary.meanTestCount} rows`,
    '',
  ].join('\n');
}

function main(argv) {
  const resamples = Math.max(2, Number(argv[argv.indexOf('--resamples') + 1]) || 12);
  const corpusFlag = argv.indexOf('--corpus');
  const optional = argv.includes('--corpus-optional');
  // --corpus-optional is the pre-push mode: use the machine's real history (~/.thumbgate), and
  // skip quietly where there is none (a fresh clone, CI) instead of failing the push.
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const defaultCorpus = optional && home ? require('node:path').join(home, '.thumbgate', 'feedback-sequences.jsonl') : null;
  const { source, rows } = loadCorpus(corpusFlag !== -1 ? argv[corpusFlag + 1] : defaultCorpus);
  if (optional && (!rows || rows.length < 40)) {
    process.stdout.write('eval-risk-model: no private corpus with 40+ rows at ' + source + '; risk gate skipped\n');
    return 0;
  }

  // NOTE ON WHICH CORPUS YOU GET: resolveFeedbackDir prefers a repo-local .thumbgate/ over the
  // global ~/.thumbgate. Inside a checkout that means the small test fixture, not the machine's
  // real feedback history — so both messages below name the path and how to override it, rather
  // than leaving someone to wonder why a 1,791-row corpus evaluated as 3 rows.
  if (!rows) {
    process.stderr.write(`eval-risk-model: no corpus at ${source}\n`
      + '  point it at one with: --corpus ~/.thumbgate/feedback-sequences.jsonl\n');
    return 2;
  }
  if (rows.length < 40) {
    process.stderr.write(`eval-risk-model: ${source} has only ${rows.length} rows — too few to hold anything out\n`
      + '  this is usually the repo-local fixture; for the real corpus use:\n'
      + '    node scripts/eval-risk-model.js --corpus ~/.thumbgate/feedback-sequences.jsonl\n');
    return 2;
  }

  const collected = resample(rows, { ...ENTITLEMENT, skipGuard: true }, resamples);
  const iid = summarize(collected.iid);
  const novel = summarize(collected.novel);
  const inSample = riskScorer.trainRiskModel(rows, { ...ENTITLEMENT, skipHoldout: true }).metrics.trainingAccuracy;
  const perFold = foldReports(rows, resamples);
  const splits = {};
  for (const [name, reports] of Object.entries(perFold)) {
    splits[name] = reports.length ? { ...summarize(reports), guard: summarizeGuard(reports) } : { available: false };
  }
  const times = rows.map((row) => Date.parse(row.timestamp || '')).filter(Number.isFinite).sort((a, b) => a - b);
  const dateRange = times.length ? [new Date(times[0]).toISOString(), new Date(times[times.length - 1]).toISOString()] : null;
  const report = { source, rows: rows.length, dateRange, resamples, alpha: DEFAULT_ALPHA, inSample, iid, novel, splits };

  if (argv.includes('--gate')) {
    const failures = gateFailures(report);
    if (failures.length) {
      process.stderr.write('risk-model gate FAILED:\n  ' + failures.join('\n  ') + '\n');
      return 1;
    }
    (argv.includes('--json') ? process.stderr : process.stdout).write(splits.novel.available
      ? 'risk-model gate passed: novel lift ' + splits.novel.lift.mean.toFixed(4)
        + ', guard trusted on ' + splits.novel.guard.foldsTrusted + '/' + splits.novel.resamples + ' novel folds, coverage '
        + splits.novel.guard.coverage.mean.toFixed(3) + '\n'
      : 'risk-model gate passed: no measurable novel folds on this corpus (nothing to gate)\n');
    if (!argv.includes('--json')) return 0;
  }

  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`Risk model evaluation — ${rows.length} rows from ${source}\n`);
  process.stdout.write(`${resamples} independent stratified, group-aware splits\n\n`);
  process.stdout.write(`in-sample accuracy: ${inSample.toFixed(4)}   <- NOT a quality number; kept only for comparison\n\n`);
  process.stdout.write(formatBlock('IID held-out (new rows, familiar kinds of action)', iid));
  process.stdout.write(formatBlock('Novel-context held-out (whole action types unseen in training)', novel));
  process.stdout.write(formatBlock('Time held-out (rolling origin: train on the past, test on the next 10%)', splits.time));
  for (const name of ['iid', 'novel', 'time']) {
    if (!splits[name].available) continue;
    const g = splits[name].guard;
    process.stdout.write('guard on ' + name + ': trusted ' + g.foldsTrusted + '/' + splits[name].resamples + ' folds, coverage '
      + g.coverage.mean.toFixed(3) + ' at alpha ' + DEFAULT_ALPHA + ', ask ' + g.askRate.mean.toFixed(3) + ', confident-wrong '
      + g.confidentWrongRate.mean.toFixed(3) + ', calibrated ECE ' + g.calibratedEce.mean.toFixed(4) + '\n'
      + '  before the trust check: isotonic ECE ' + g.isotonicEce.mean.toFixed(4) + ', conformal coverage '
      + g.conformalCoverage.mean.toFixed(3) + ', ask ' + g.conformalAskRate.mean.toFixed(3) + '\n');
  }
  process.stdout.write('\n');

  if (argv.includes('--compare-caps')) {
    // Answers a specific question that came up during design: boosting picked the same feature
    // six times out of eight, so does bounding that help? Measured, not assumed.
    process.stdout.write('Feature-diversity cap comparison (paired over identical splits)\n');
    const baseline = resample(rows, { ...ENTITLEMENT }, resamples).iid.map((report) => report.lift);
    for (const cap of [1, 2, 3]) {
      const capped = resample(rows, { ...ENTITLEMENT, maxPerFeature: cap }, resamples).iid.map((report) => report.lift);
      const { t, meanDifference } = pairedT(capped, baseline);
      const verdict = Math.abs(t) > 2.2 ? 'SIGNIFICANT at p<0.05' : 'not significant';
      process.stdout.write(`  cap=${cap}: mean lift difference ${meanDifference >= 0 ? '+' : ''}${meanDifference.toFixed(4)}`
        + `  paired t=${t.toFixed(2)}  -> ${verdict}\n`);
    }
    process.stdout.write('\n');
  }

  return 0;
}

module.exports = { mean, standardDeviation, sampleStandardDeviation, pairedT, summarize, summarizeGuard, foldReports, gateFailures, resample, main };

if (require.main && require.main.filename === module.filename) {
  process.exit(main(process.argv.slice(2)));
}
