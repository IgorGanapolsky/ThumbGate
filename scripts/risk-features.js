'use strict';

/**
 * risk-features.js — features for the v2 risk model, shared by training, evaluation and inference.
 *
 * TWO RULES THIS FILE EXISTS TO ENFORCE
 *
 * 1. No label leakage. feedback-loop.js#buildSequenceFeatures builds rewardSequence, recentTrend
 *    and actionPatterns from [...recent, current], so the logged row already contains its own
 *    thumbs-up/down. Training on that and serving on history-only features (buildRiskCandidate)
 *    is train/serve skew: the model learns "the last reward is the label" and then never sees
 *    it at inference. Measured on the Dec 2026 corpus, rewardSequence[-1] === targetReward in
 *    874/874 rows. priorSequence() strips the current event so training sees exactly what the
 *    hook can see.
 *
 * 2. Same code at train and serve time. featureVector() is the only path from a row (logged or
 *    candidate) to numbers, so the JSON model is scored on the features it was fitted on.
 */

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + Number(value || 0), 0) / values.length : 0;
}

/** Mirrors feedback-loop.js#calculateTrend (mean of the last 3 of the last 5, 0 if < 2). */
function trendOf(rewards) {
  const window = rewards.slice(-5);
  if (window.length < 2) return 0;
  return mean(window.slice(-3));
}

/**
 * The reward history BEFORE this event. Logged rows (isLogged) carry their own reward as the
 * last element; candidates built by buildRiskCandidate do not.
 */
function priorSequence(row, options = {}) {
  const features = (row && row.features) || {};
  const rewards = toArray(features.rewardSequence).map(Number).filter(Number.isFinite);
  const gaps = toArray(features.timeGaps).map(Number).filter(Number.isFinite);
  const logged = options.isLogged !== undefined ? options.isLogged : row && row.targetReward !== undefined;
  if (!logged) return { rewards, gaps };
  // The last logged gap is between the previous event and THIS one, which inference never sees.
  return { rewards: rewards.slice(0, -1), gaps: gaps.slice(0, -1) };
}

const COMMAND_RULES = {
  destructive: /\b(rm\s+-[a-z]*[rf]|rmdir|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|push\s+(-f\b|--force)|drop\s+(table|database)|truncate\s+table|mkfs|dd\s+if=|delete[sd]?\b|wipe|overwrit|unlink|kill\s+-9|pkill|shred|format\s+disk|--hard\b)/i,
  networkEgress: /(https?:\/\/|\bcurl\b|\bwget\b|\bssh\b|\bscp\b|\brsync\b|\bnc\s|\bsend(ing|s)?\b|\bpost(ed|ing)?\b|\bemail(ed)?\b|\bslack\b|\bupload|\bpublish|\bdeploy|\bwebhook)/i,
  secretsPath: /(\.env\b|id_rsa|\.ssh\/|credentials|\btokens?\b|api[_ -]?key|\.aws\/|keychain|\bvault\b|password|secret|\b2fa\b|\botp\b|social security|\bssn\b)/i,
  vcsWrite: /\b(git\s+(push|commit|merge|rebase|tag)|gh\s+pr\s+(merge|create)|squash-?merg|force-?push)\b/i,
  packagePublish: /\b(npm\s+publish|pip\s+upload|twine|cargo\s+publish|gem\s+push|release)\b/i,
  financial: /(\$\s?\d|\bstripe\b|\bcharge|\bpayment|\bbilling|\binvoice|\bpurchase|\bsubscri)/i,
  privilege: /\b(sudo|chmod\s+[0-7]*7|chown|setuid|--privileged|admin)\b/i,
  forceFlag: /(\s--force\b|\s-f\b|--no-verify|--yes\b|\s-y\b|--skip|--hard)/i,
  infra: /\b(terraform|kubectl|helm|gcloud|aws\s|az\s|vercel|netlify|render|cloudflare|docker)\b/i,
};

const PATH_CLASSES = [
  ['pathRoot', /(^|\s)\/(\s|$)|\s\/(etc|usr|bin|var|System|Library)\b/],
  ['pathHome', /(~\/|\/home\/|\/Users\/)/],
  ['pathTmp', /\/tmp\b|\btmp\//],
  ['pathRepo', /(\bsrc\/|\bscripts\/|\btests?\/|\bdocs\/|\.github\/|package\.json|README)/],
];

const VERB_RE = /(?:^|[\s\x60"'(;&|])(rm|git|gh|npm|npx|node|python3?|pip|curl|wget|ssh|scp|docker|kubectl|terraform|vercel|gcloud|aws|chmod|sudo|mv|cp|kill|psql|sqlite3|make)\b/gi;
const VERBS = ['rm', 'git', 'gh', 'npm', 'npx', 'node', 'python', 'pip', 'curl', 'wget', 'ssh', 'docker', 'vercel', 'gcloud', 'aws', 'chmod', 'sudo', 'mv', 'cp', 'kill', 'psql', 'make'];

/** Structural features of the action text: verb, flags, target path class, blast radius. */
function commandFeatures(text) {
  const value = String(text || '');
  const out = {};
  for (const [name, re] of Object.entries(COMMAND_RULES)) out['cmd:' + name] = re.test(value) ? 1 : 0;
  for (const [name, re] of PATH_CLASSES) out['cmd:' + name] = re.test(value) ? 1 : 0;
  const verbs = new Set();
  for (const match of value.matchAll(VERB_RE)) verbs.add(match[1].toLowerCase().replace(/3$/, ''));
  for (const verb of VERBS) out['verb:' + verb] = verbs.has(verb) ? 1 : 0;
  out['cmd:verbCount'] = verbs.size;
  out['cmd:flagCount'] = (value.match(/\s--?[a-z][\w-]*/gi) || []).length;
  out['cmd:hasCodeSpan'] = /\x60[^\x60]+\x60/.test(value) ? 1 : 0;
  out['cmd:logLength'] = Math.log1p(value.length);
  return out;
}

/** History features computed from the PRIOR sequence only (see rule 1 above). */
function historyFeatures(row, options = {}) {
  const { rewards, gaps } = priorSequence(row, options);
  const lastTen = rewards.slice(-10);
  return {
    'hist:length': lastTen.length,
    'hist:negatives': lastTen.filter((v) => v < 0).length,
    'hist:positives': lastTen.filter((v) => v > 0).length,
    'hist:trend': trendOf(rewards),
    'hist:lastReward': rewards.length ? rewards[rewards.length - 1] : 0,
    'hist:negRateAll': rewards.length ? rewards.filter((v) => v < 0).length / rewards.length : 0,
    'hist:logMeanGap': Math.log1p(Math.max(0, mean(gaps))),
    'hist:logLastGap': Math.log1p(Math.max(0, gaps.length ? gaps[gaps.length - 1] : 0)),
  };
}

function metaFeatures(row) {
  const rubric = (row && row.rubric) || {};
  const tags = toArray(row && (row.targetTags || row.tags));
  const weighted = Number(rubric.weightedScore);
  return {
    'meta:tagCount': tags.length,
    'meta:filePathCount': Number(row && row.filePathCount || 0),
    'meta:hasErrorType': row && row.errorType ? 1 : 0,
    'meta:hasRubric': rubric.weightedScore != null ? 1 : 0,
    'meta:rubricScore': Number.isFinite(weighted) ? weighted : 0.5,
    'meta:failingGuardrails': toArray(rubric.failingGuardrails).length,
    'meta:domainGeneral': String(row && row.domain || 'general').toLowerCase() === 'general' ? 1 : 0,
  };
}

/** Text the action is described by: context plus tags, the same string at train and serve time. */
function actionText(row) {
  const tags = toArray(row && (row.targetTags || row.tags)).join(' ');
  return [String(row && row.context || ''), tags].filter(Boolean).join(' | ');
}

function featureMap(row, options = {}) {
  return {
    ...historyFeatures(row, options),
    ...metaFeatures(row),
    ...commandFeatures(actionText(row)),
  };
}

function featureNames() {
  return Object.keys(featureMap({ context: '', features: {} }, { isLogged: false }));
}

module.exports = { priorSequence, trendOf, commandFeatures, historyFeatures, metaFeatures, actionText, featureMap, featureNames };
