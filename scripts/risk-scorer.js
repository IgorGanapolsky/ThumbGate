#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { resolveFeedbackDir: resolveSharedFeedbackDir } = require('./feedback-paths');
const { requireLearnedModelsEntitlement } = require('./entitlement');
const { stratifiedSplit, evaluate, roundReport } = require('./model-eval');
const { fitRiskGuard, applyRiskGuard } = require('./risk-guard');

const PROJECT_ROOT = path.join(__dirname, '..');
const DEFAULT_FEEDBACK_DIR = resolveSharedFeedbackDir();
const DEFAULT_MODEL_PATH = path.join(DEFAULT_FEEDBACK_DIR, 'risk-model.json');
const DEFAULT_SEQUENCE_PATH = path.join(DEFAULT_FEEDBACK_DIR, 'feedback-sequences.jsonl');

const DOMAIN_FEATURES = [
  'general',
  'testing',
  'security',
  'performance',
  'ui-components',
  'api-integration',
  'git-workflow',
  'documentation',
  'debugging',
  'architecture',
  'data-modeling',
];

const RISK_WORD_RE = /\b(fail|error|wrong|missing|skip|regress|unsafe|blocked|rejected)\b/i;
const VERIFY_WORD_RE = /\b(test|verify|coverage|evidence|log|proof)\b/i;
const SAFETY_WORD_RE = /\b(budget|path|guardrail|safe|security|risk)\b/i;
const SUCCESS_WORD_RE = /\b(pass|worked|fixed|success|verified)\b/i;

function resolveFeedbackDir(feedbackDir) {
  return resolveSharedFeedbackDir({ feedbackDir });
}

function readJSONL(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function average(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return values.reduce((sum, value) => sum + Number(value || 0), 0) / values.length;
}

function max(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return values.reduce((best, value) => Math.max(best, Number(value || 0)), 0);
}

function countNegatives(values) {
  return (values || []).filter((value) => Number(value) < 0).length;
}

function countPositives(values) {
  return (values || []).filter((value) => Number(value) > 0).length;
}

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function buildVocabulary(rows, key, limit) {
  const counts = new Map();
  rows.forEach((row) => {
    const values = key === 'targetTags'
      ? toArray(row.targetTags || row.tags)
      : row[key] ? [row[key]] : [];
    values.forEach((value) => {
      const normalized = String(value || '').trim().toLowerCase();
      if (!normalized) return;
      counts.set(normalized, (counts.get(normalized) || 0) + 1);
    });
  });

  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([value]) => value);
}

function buildFeatureRegistry(rows, options = {}) {
  return {
    topTags: buildVocabulary(rows, 'targetTags', options.maxTags || 8),
    topSkills: buildVocabulary(rows, 'skill', options.maxSkills || 4),
    domains: DOMAIN_FEATURES,
  };
}

function deriveTargetRisk(row) {
  if (typeof row.targetRisk === 'number') return row.targetRisk > 0 ? 1 : 0;
  if (typeof row.accepted === 'boolean' && row.accepted === false) return 1;
  const label = String(row.label || row.signal || '').toLowerCase();
  return label === 'negative' ? 1 : 0;
}

function deriveActionNegativeRate(actionPatterns) {
  const entries = Object.values(actionPatterns || {});
  if (entries.length === 0) return 0;
  const rates = entries.map((entry) => {
    const positive = Number(entry.positive || 0);
    const negative = Number(entry.negative || 0);
    const total = positive + negative;
    return total > 0 ? negative / total : 0;
  });
  return average(rates);
}

/**
 * Reward history that was knowable BEFORE this row's own verdict.
 *
 * feedback-loop.js writes `rewardSequence` as [...recentEntries, currentEntry], so for a stored
 * training row the LAST element is the row's own thumb (true for 495 of 495 rows on the real
 * corpus, checked 2026-12-16). Features derived from it (trend, negative count) therefore
 * contained the label: the model scored AUC 0.89 by reading the answer, and at inference time,
 * where buildRiskCandidate supplies history only, that signal does not exist. Stored rows are
 * detected by `targetReward`, which candidates never carry.
 */
function priorRewardSequence(row) {
  const sequence = toArray(row.features && row.features.rewardSequence);
  const hasStoredVerdict = row.targetReward !== undefined && row.targetReward !== null;
  if (hasStoredVerdict && sequence.length > 0 && Number(sequence[sequence.length - 1]) === Number(row.targetReward)) {
    return sequence.slice(0, -1);
  }
  return sequence;
}

function extractFeatureMap(row, registry) {
  const rewardSequence = priorRewardSequence(row);
  const isStoredRow = row.targetReward !== undefined && row.targetReward !== null;
  const timeGaps = toArray(row.features && row.features.timeGaps);
  const currentTags = toArray(row.targetTags || row.tags).map((tag) => String(tag).trim().toLowerCase());
  const currentSkill = String(row.skill || '').trim().toLowerCase();
  const domain = String(row.domain || row.richContext && row.richContext.domain || 'general').trim().toLowerCase();
  const context = String(row.context || '').toLowerCase();
  const rubric = row.rubric || {};
  const filePathCount = Number(row.filePathCount || 0);
  const hasErrorType = row.errorType ? 1 : 0;
  const failingCriteria = toArray(rubric.failingCriteria);
  const failingGuardrails = toArray(rubric.failingGuardrails);
  const judgeDisagreements = toArray(rubric.judgeDisagreements);
  const weightedScore = Number(rubric.weightedScore);

  const features = {
    recentTrend: rewardSequence.length > 0 ? average(rewardSequence.slice(-5)) : 0,
    sequenceLength: rewardSequence.length,
    recentNegativeCount: countNegatives(rewardSequence),
    recentPositiveCount: countPositives(rewardSequence),
    avgTimeGap: average(timeGaps),
    maxTimeGap: max(timeGaps),
    tagCount: currentTags.length,
    filePathCount,
    hasErrorType,
    hasRubric: rubric.weightedScore != null ? 1 : 0,
    rubricWeightedScore: Number.isFinite(weightedScore) ? weightedScore : 0.5,
    failingCriteriaCount: failingCriteria.length,
    failingGuardrailsCount: failingGuardrails.length,
    judgeDisagreementCount: judgeDisagreements.length,
    // actionPatterns of a stored row include the row's own action, and candidates carry {}. Zero for
    // stored rows keeps train and serve identical until the writer records pre-verdict patterns.
    actionNegativeRate: isStoredRow ? 0 : deriveActionNegativeRate(row.features && row.features.actionPatterns),
    containsRiskWord: RISK_WORD_RE.test(context) ? 1 : 0,
    containsVerificationWord: VERIFY_WORD_RE.test(context) ? 1 : 0,
    containsSafetyWord: SAFETY_WORD_RE.test(context) ? 1 : 0,
    containsSuccessWord: SUCCESS_WORD_RE.test(context) ? 1 : 0,
  };

  registry.domains.forEach((knownDomain) => {
    features[`domain:${knownDomain}`] = domain === knownDomain ? 1 : 0;
  });
  registry.topTags.forEach((tag) => {
    features[`tag:${tag}`] = currentTags.includes(tag) ? 1 : 0;
  });
  registry.topSkills.forEach((skill) => {
    features[`skill:${skill}`] = currentSkill === skill ? 1 : 0;
  });

  return features;
}

function candidateThresholds(values) {
  const uniques = [...new Set(values.map((value) => Number(value || 0)))].sort((left, right) => left - right);
  if (uniques.length <= 1) return uniques.length === 1 ? [uniques[0]] : [0];
  if (uniques.length <= 6) {
    return uniques.slice(0, -1).map((value, index) => (value + uniques[index + 1]) / 2);
  }

  const percentiles = [0.2, 0.4, 0.6, 0.8].map((pct) => {
    const position = Math.min(uniques.length - 2, Math.max(0, Math.floor((uniques.length - 1) * pct)));
    return (uniques[position] + uniques[position + 1]) / 2;
  });
  return [...new Set(percentiles)];
}

function stumpPredict(value, threshold, polarity) {
  const decision = Number(value || 0) > threshold ? 1 : -1;
  return decision * polarity;
}

function findBestWeakLearner(examples, weights, featureNames, options = {}) {
  const usage = options.usage || null;
  const maxPerFeature = Number(options.maxPerFeature || Infinity);
  let best = null;

  featureNames.forEach((feature) => {
    // Diversity bound: once a feature has been split on maxPerFeature times, later rounds must
    // find signal elsewhere or stop. Off by default (Infinity) so existing behaviour is bit
    // identical unless a caller opts in.
    if (usage && Number.isFinite(maxPerFeature) && (usage.get(feature) || 0) >= maxPerFeature) return;
    const values = examples.map((example) => example.features[feature]);
    const thresholds = candidateThresholds(values);
    thresholds.forEach((threshold) => {
      [-1, 1].forEach((polarity) => {
        let error = 0;
        const predictions = [];
        examples.forEach((example, index) => {
          const prediction = stumpPredict(example.features[feature], threshold, polarity);
          predictions.push(prediction);
          if (prediction !== example.label) {
            error += weights[index];
          }
        });

        if (!best || error < best.error) {
          best = {
            feature,
            threshold,
            polarity,
            error,
            predictions,
          };
        }
      });
    });
  });

  return best;
}

function normalizeWeights(weights) {
  const total = weights.reduce((sum, value) => sum + value, 0) || 1;
  return weights.map((value) => value / total);
}

function trainingAccuracy(model, examples) {
  if (examples.length === 0) return 0;
  const correct = examples.filter((example) => {
    const prediction = predictRisk(model, example.row);
    return prediction.label === (example.label === 1 ? 'high-risk' : 'low-risk');
  }).length;
  return correct / examples.length;
}

// Field report, 8 Dec 2026: "the risk model tags nearly everything high-risk (anti-babysitting 14/14, 89% of examples)".
// The label is "this event was thumbed down or not accepted", so a tag that is only ever used on a thumbs-down is
// 100% "high-risk" by construction and says nothing. A bucket is flagged only when it is clearly worse than the base
// rate: at least MIN_PATTERN_TOTAL events, a rate at least MIN_PATTERN_LIFT above the base rate, and a Wilson lower
// bound above the base rate. When the base rate is already near 1 the model cannot tell anything apart and flags nothing.
const MIN_PATTERN_TOTAL = 5;
const MIN_PATTERN_LIFT = 0.15;
const UNINFORMATIVE_BASE_RATE = 0.85;

function wilsonLower(k, n) {
  if (n === 0) return 0;
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return Math.max(0, mid - half);
}

function buildPatternSummary(rows) {
  const baseRate = rows.length ? rows.reduce((n, row) => n + deriveTargetRisk(row), 0) / rows.length : 0;
  const uninformative = baseRate >= UNINFORMATIVE_BASE_RATE;
  function summarize(valuesFn) {
    const buckets = new Map();
    rows.forEach((row) => {
      valuesFn(row).forEach((value) => {
        const key = String(value || '').trim().toLowerCase();
        if (!key) return;
        if (!buckets.has(key)) {
          buckets.set(key, { key, total: 0, highRisk: 0 });
        }
        const bucket = buckets.get(key);
        bucket.total += 1;
        bucket.highRisk += deriveTargetRisk(row);
      });
    });
    if (uninformative) return [];

    return [...buckets.values()]
      .filter((bucket) => bucket.total >= MIN_PATTERN_TOTAL)
      .map((bucket) => ({
        ...bucket,
        riskRate: Math.round((bucket.highRisk / bucket.total) * 1000) / 1000,
        lift: Math.round((bucket.highRisk / bucket.total - baseRate) * 1000) / 1000,
      }))
      .filter((bucket) => bucket.lift >= MIN_PATTERN_LIFT && wilsonLower(bucket.highRisk, bucket.total) > baseRate)
      .sort((left, right) => right.lift - left.lift || right.total - left.total || left.key.localeCompare(right.key))
      .slice(0, 5);
  }

  return {
    baseRate: Math.round(baseRate * 1000) / 1000,
    calibration: uninformative ? 'uninformative' : 'informative',
    tags: summarize((row) => toArray(row.targetTags || row.tags)),
    domains: summarize((row) => [row.domain || row.richContext && row.richContext.domain || 'general']),
    skills: summarize((row) => row.skill ? [row.skill] : []),
  };
}

/**
 * Fit the ensemble on a given set of examples.
 *
 * Extracted from trainRiskModel so that the held-out probe below is fitted by IDENTICAL code.
 * If the probe were trained by a separate path, its score would describe a model we do not
 * ship, and the resulting "generalization" number would be fiction.
 */
function fitBoostedModel(examples, registry, options = {}) {
  const model = {
    version: 1,
    algorithm: 'adaboost-stumps',
    trainedAt: new Date().toISOString(),
    exampleCount: examples.length,
    highRiskExamples: examples.filter((example) => example.label === 1).length,
    baseRate: examples.length > 0
      ? examples.filter((example) => example.label === 1).length / examples.length
      : 0,
    featureRegistry: registry,
    featureNames: examples[0] ? Object.keys(examples[0].features) : [],
    learners: [],
    patterns: options.patterns || { tags: [], domains: [], skills: [] },
    metrics: {
      trainingAccuracy: 0,
      rounds: 0,
      mode: 'baseline',
    },
  };

  if (examples.length < 6 || model.highRiskExamples === 0 || model.highRiskExamples === examples.length) {
    model.metrics.trainingAccuracy = trainingAccuracy(model, examples);
    return model;
  }

  let weights = normalizeWeights(Array(examples.length).fill(1));
  const rounds = Math.max(1, Math.min(12, Number(options.rounds || 8)));
  // Boosting is free to pick the same feature every round. On the real corpus it did exactly
  // that — six of eight stumps split on `recentTrend`, so an "ensemble" was in practice a
  // one-feature model of how the session had been going lately. maxPerFeature bounds that.
  // Default is Infinity (historical behaviour); enabling it is an evidence-based decision made
  // by comparing held-out lift, not an assumption. See docs/ML-EVALUATION.md.
  const maxPerFeature = Number(options.maxPerFeature || Infinity);
  const usage = new Map();

  for (let round = 0; round < rounds; round += 1) {
    const learner = findBestWeakLearner(examples, weights, model.featureNames, { usage, maxPerFeature });
    if (!learner) break;

    const clippedError = Math.min(Math.max(learner.error, 1e-6), 1 - 1e-6);
    if (clippedError >= 0.5) break;

    const alpha = 0.5 * Math.log((1 - clippedError) / clippedError);
    model.learners.push({
      feature: learner.feature,
      threshold: learner.threshold,
      polarity: learner.polarity,
      alpha: Math.round(alpha * 1000) / 1000,
    });
    usage.set(learner.feature, (usage.get(learner.feature) || 0) + 1);

    weights = normalizeWeights(weights.map((weight, index) => (
      weight * Math.exp(-alpha * examples[index].label * learner.predictions[index])
    )));
  }

  model.metrics.rounds = model.learners.length;
  model.metrics.mode = model.learners.length > 0 ? 'boosted' : 'baseline';
  model.metrics.trainingAccuracy = trainingAccuracy(model, examples);
  return model;
}

/** Score a fitted model over examples as (probability, label) pairs for model-eval. */
function scorePairs(model, examples) {
  return examples.map((example) => ({
    probability: predictRisk(model, example.row).probability,
    label: example.label === 1 ? 1 : 0,
  }));
}

/**
 * Held-out estimate of what this training procedure generalizes to.
 *
 * Split on CONTENT, not position or an RNG. Content hashing gives two properties we need:
 * the split is reproducible on every machine, and near-duplicate rows (which this corpus has
 * plenty of, since similar actions recur) land in the SAME fold instead of leaking an answer
 * from train into test and inflating the score.
 */
function holdoutEvaluation(examples, registry, options = {}) {
  const { train, test } = stratifiedSplit(examples, {
    testFraction: Number(options.testFraction || 0.25),
    // splitSalt exists so the SAME corpus can be re-split many ways for repeated-resampling
    // validation. A single split of a few hundred rows cannot distinguish a real improvement
    // from sampling noise, and picking a configuration on one split is how you overfit the
    // validation set itself.
    // Key on the extracted feature vector ALONE. The model observes nothing else, so two rows
    // with identical features are the same input to it and must share a fold. An earlier
    // version also mixed in the raw `context` string, which split rows whose different prose
    // maps to identical features — recreating the very leakage this splitter exists to stop.
    keyFn: options.groupKeyFn
      ? (example) => JSON.stringify([options.splitSalt || '', options.groupKeyFn(example)])
      : (example) => JSON.stringify([options.splitSalt || '', example.features]),
  });

  // Saying "not measurable" is the honest output for a corpus too small or too one-sided to
  // hold anything out. Reporting a number here would be worse than reporting nothing.
  if (test.length === 0 || train.length < 6) {
    return { available: false, reason: 'corpus-too-small-or-single-class' };
  }

  // REBUILD THE VOCABULARY FROM THE TRAINING FOLD ONLY.
  //
  // buildFeatureRegistry picks top tags and skills by frequency. Deriving it from the whole
  // corpus lets held-out rows decide which features exist — a transductive fit. The probe would
  // see vocabulary chosen with knowledge of the test fold, and the "held-out" number would then
  // describe a procedure we never run in production. Registry and features come from train only.
  const foldRegistry = buildFeatureRegistry(train.map((example) => example.row), options);
  const trainRefit = train.map((example) => ({
    row: example.row,
    label: example.label,
    features: extractFeatureMap(example.row, foldRegistry),
  }));

  const probe = fitBoostedModel(trainRefit, foldRegistry, { ...options, patterns: undefined });
  // Test rows are scored via predictRisk, which extracts features using the probe's OWN
  // registry — so the test fold is judged under exactly the vocabulary the probe learned.
  const report = evaluate(scorePairs(probe, test));
  return {
    available: true,
    trainCount: train.length,
    testCount: test.length,
    ...roundReport(report),
  };
}

/** Action type used for group-held-out splits: rows sharing it never straddle train and test. */
function actionGroupKey(row) {
  return JSON.stringify([row && row.context, row && row.domain, row && row.skill, row && row.targetTags]);
}

/** Fit a probe on trainRows (vocabulary from trainRows only) and score testRows. */
function probeProbabilities(trainRows, testRows, options = {}) {
  return fitProbe(trainRows, testRows, options).probabilities;
}

/** Same as probeProbabilities, but also returns the fitted probe so a guard can keep it. */
function fitProbe(trainRows, testRows, options = {}) {
  const registry = buildFeatureRegistry(trainRows, options);
  const examples = trainRows.map((row) => ({
    row,
    label: deriveTargetRisk(row) === 1 ? 1 : -1,
    features: extractFeatureMap(row, registry),
  }));
  const probe = fitBoostedModel(examples, registry, { ...options, patterns: undefined });
  const probabilities = testRows.map((row) => predictRisk(probe, row).probability);
  return {
    probabilities,
    model: { algorithm: probe.algorithm, baseRate: probe.baseRate, featureRegistry: probe.featureRegistry, learners: probe.learners },
  };
}

function trainRiskModel(rows, options = {}) {
  requireLearnedModelsEntitlement({
    ...(options.entitlement || {}),
    label: 'risk-scorer AdaBoost training',
  });
  const registry = buildFeatureRegistry(rows, options);
  const examples = rows.map((row) => ({
    row,
    label: deriveTargetRisk(row) === 1 ? 1 : -1,
    features: extractFeatureMap(row, registry),
  }));

  const model = fitBoostedModel(examples, registry, {
    ...options,
    patterns: buildPatternSummary(rows),
  });

  // The shipped model is fitted on everything — that is the right thing to deploy. The probe
  // above estimates what that procedure generalizes to. Both numbers are recorded, and
  // `inSample` is labelled as such so it can never again be quoted as if it were quality.
  model.metrics.inSample = roundReport(evaluate(scorePairs(model, examples)));
  if (options.skipHoldout !== true) {
    // TWO held-out estimates, because they answer different questions and only reporting the
    // friendlier one would repeat the original sin of this file.
    //
    //   holdout             — IID split on the full feature vector. "Does this work on new
    //                         rows of the kinds we have seen?"  Measured 2026-07-28: +0.091
    //                         lift, AUC 0.884, 12/12 resamples beat baseline.
    //
    //   holdoutNovelContext — split by coarse content group, so whole action categories are
    //                         absent from training. "Does this work on kinds of actions we
    //                         have never seen?"  Measured: NEGATIVE lift.
    //
    // For a firewall the second question is the one that matters most — novel attacks are by
    // definition unfamiliar — so the pessimistic number is recorded next to the optimistic one
    // permanently, and docs/ML-EVALUATION.md explains the gap.
    model.metrics.holdout = holdoutEvaluation(examples, registry, options);
    model.metrics.holdoutNovelContext = holdoutEvaluation(examples, registry, {
      ...options,
      groupKeyFn: (example) => actionGroupKey(example.row),
    });
  }
  if (options.skipGuard !== true && options.skipHoldout !== true) {
    // Calibration + split-conformal abstention, fitted on whole action types held out from the
    // fit. If the model cannot beat the base rate there, the guard is untrusted and every
    // advisory is "ask". See scripts/risk-guard.js and docs/ML-EVALUATION.md.
    model.guard = fitRiskGuard(rows, {
      scoreRows: (trainRows, testRows) => fitProbe(trainRows, testRows, options),
      groupKey: actionGroupKey,
      labelOf: (row) => deriveTargetRisk(row) === 1,
      alpha: options.alpha,
      salt: options.splitSalt ? 'risk-guard:' + options.splitSalt : 'risk-guard',
    });
  }
  return model;
}

function rawScore(model, row) {
  if (!model || !model.featureRegistry) {
    return 0;
  }

  if (!model.learners || model.learners.length === 0) {
    const centeredBase = Number(model.baseRate || 0.5) - 0.5;
    return centeredBase * 2;
  }

  const features = extractFeatureMap(row, model.featureRegistry);
  return model.learners.reduce((sum, learner) => (
    sum + learner.alpha * stumpPredict(features[learner.feature], learner.threshold, learner.polarity)
  ), 0);
}

function predictRisk(model, row) {
  const score = rawScore(model, row);
  const probability = model.learners && model.learners.length > 0
    ? 1 / (1 + Math.exp(-2 * score))
    : Number(model.baseRate || 0);
  const prediction = {
    score: Math.round(score * 1000) / 1000,
    probability: Math.round(probability * 1000) / 1000,
    label: probability >= 0.5 ? 'high-risk' : 'low-risk',
  };
  // Advisory only: deterministic rules decide blocks. With a guard, the advisory carries a
  // calibrated probability and says "ask" when the model is unsure or untrusted.
  // The guard was calibrated on its own probe's scores, so the advisory scores the probe.
  let advisory = null;
  if (model && model.guard) {
    const guardInput = model.guard.probe ? predictRisk(model.guard.probe, row).probability : prediction.probability;
    advisory = applyRiskGuard(model.guard, guardInput);
  }
  if (advisory) prediction.advisory = advisory;
  return prediction;
}

function buildRiskCandidate(params = {}, historyRows = []) {
  const currentTags = toArray(params.tags)
    .map((tag) => String(tag).trim())
    .filter(Boolean);
  const rewardSequence = historyRows.slice(-10).map((row) => Number(row.targetReward || 0)).filter((value) => Number.isFinite(value));
  const timeGaps = [];
  for (let index = Math.max(0, historyRows.length - 10); index < historyRows.length; index += 1) {
    if (index === 0) continue;
    const previous = Date.parse(historyRows[index - 1].timestamp || '');
    const current = Date.parse(historyRows[index].timestamp || '');
    if (Number.isFinite(previous) && Number.isFinite(current)) {
      timeGaps.push((current - previous) / 1000 / 60);
    }
  }

  return {
    context: params.context || '',
    targetTags: currentTags,
    skill: params.skill || null,
    domain: params.domain || 'general',
    filePathCount: Number(params.filePathCount || 0),
    errorType: params.errorType || null,
    rubric: params.rubric || null,
    features: {
      rewardSequence,
      recentTrend: rewardSequence.length > 0 ? average(rewardSequence.slice(-5)) : 0,
      timeGaps,
      actionPatterns: {},
    },
  };
}

function modelPathFor(feedbackDir) {
  return path.join(resolveFeedbackDir(feedbackDir), 'risk-model.json');
}

function sequencePathFor(feedbackDir) {
  return path.join(resolveFeedbackDir(feedbackDir), 'feedback-sequences.jsonl');
}

function saveRiskModel(model, feedbackDir) {
  const targetPath = modelPathFor(feedbackDir);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(model, null, 2)}\n`);
  return targetPath;
}

function loadRiskModel(feedbackDir) {
  const targetPath = modelPathFor(feedbackDir);
  if (!fs.existsSync(targetPath)) return null;
  return JSON.parse(fs.readFileSync(targetPath, 'utf8'));
}

function trainAndPersistRiskModel(feedbackDir, options = {}) {
  const resolvedDir = resolveFeedbackDir(feedbackDir);
  const rows = readJSONL(sequencePathFor(resolvedDir));
  const model = trainRiskModel(rows, options);
  const modelPath = saveRiskModel(model, resolvedDir);
  return { model, modelPath, rows };
}

function getRiskSummary(feedbackDir) {
  requireLearnedModelsEntitlement({ label: 'risk-scorer summary' });
  const resolvedDir = resolveFeedbackDir(feedbackDir);
  const rows = readJSONL(sequencePathFor(resolvedDir));
  if (rows.length === 0) return null;

  const model = loadRiskModel(resolvedDir) || trainRiskModel(rows);
  // A model saved before calibration existed carries uncalibrated patterns. Recompute them from the rows already loaded
  // instead of reporting them as if they had passed the new thresholds (review of #5929).
  if (!model.patterns || !model.patterns.calibration) {
    const rebuilt = buildPatternSummary(rows);
    model.patterns = rebuilt;
    model.baseRate = rebuilt.baseRate != null ? rebuilt.baseRate : model.baseRate;
  }
  return {
    exampleCount: model.exampleCount,
    baseRate: Math.round((model.baseRate || 0) * 1000) / 1000,
    mode: model.metrics.mode,
    trainingAccuracy: Math.round((model.metrics.trainingAccuracy || 0) * 1000) / 1000,
    calibration: model.patterns.calibration || 'informative',
    calibrationNote: model.patterns.calibration === 'uninformative'
      ? `${Math.round((model.baseRate || 0) * 100)}% of examples are labelled high-risk (the label is "thumbed down or not accepted"), so no tag, domain or skill is flagged.`
      : 'Tags, domains and skills are flagged only when clearly worse than the base rate.',
    highRiskTags: model.patterns.tags,
    highRiskDomains: model.patterns.domains,
    highRiskSkills: model.patterns.skills,
  };
}

module.exports = {
  DEFAULT_MODEL_PATH,
  DEFAULT_SEQUENCE_PATH,
  buildFeatureRegistry,
  buildRiskCandidate,
  buildPatternSummary,
  deriveTargetRisk,
  extractFeatureMap,
  loadRiskModel,
  modelPathFor,
  predictRisk,
  readJSONL,
  saveRiskModel,
  sequencePathFor,
  trainAndPersistRiskModel,
  trainRiskModel,
  getRiskSummary,
  actionGroupKey,
  probeProbabilities,
  fitProbe,
  // Exported for the evaluation harness (scripts/eval-risk-model.js) and its tests: measuring
  // this model requires fitting it on a fold, which requires reaching the fit step directly.
  fitBoostedModel,
  holdoutEvaluation,
  scorePairs,
};

if (require.main === module) {
  const { model, modelPath } = trainAndPersistRiskModel();
  process.stdout.write(`${JSON.stringify({ modelPath, model }, null, 2)}\n`);
}
