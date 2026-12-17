#!/usr/bin/env node
'use strict';

// Report local learning signals. Only applied cycles own a change to the learned gate store.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseTimestamp } = require('./feedback-schema');
const {
  getEffectiveSetting,
} = require('./evolution-state');
const selfImprove = require('./self-improve');
const autoApprove = require('./thumbs-up-auto-approve');
const thumbsUpEffects = require('./thumbs-up-effects');
const observedFailure = require('./observed-failure-learner');

const HISTORY_FILE = 'evolution-loop-history.jsonl';
const SNAPSHOTS_DIR = 'evolution-loop-snapshots';
const SCHEMA_VERSION = 'thumbgate.evolution-loop/1';
const DEFAULT_HALF_LIFE_DAYS = 7.0;
const DEFAULT_DECAY_FLOOR = 0.01;
const MIN_CALIBRATED_SAMPLES = 5;

const safe = (fn, fb) => { try { return fn(); } catch { return fb; } };
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const round1 = (n) => Math.round(n * 10) / 10;
const round3 = (n) => Math.round(n * 1000) / 1000;

function readJsonl(filePath, maxLines = 5000) {
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const lines = raw.split('\n').filter(Boolean);
  const rows = [];
  for (const line of (lines.length > maxLines ? lines.slice(-maxLines) : lines)) {
    try { rows.push(JSON.parse(line)); } catch { /* skip torn line */ }
  }
  return rows;
}

const revision = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function writeJsonAtomic(filePath, obj, expected) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  try {
    // Refuse a stale snapshot if a promotion or a team sync already changed the store.
    if (expected && revision(JSON.parse(fs.readFileSync(filePath, 'utf8'))) !== expected) {
      throw new Error('Gate store changed. Run a fresh cycle before applying changes.');
    }
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Compute time-decayed Beta-Bernoulli posteriors per category directly from feedback-log.jsonl.
 */
function computeCategoryPosteriors(entries = [], { nowMs = Date.now(), halfLifeDays = DEFAULT_HALF_LIFE_DAYS, decayFloor = DEFAULT_DECAY_FLOOR } = {}) {
  const buckets = new Map();

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rawSig = String(entry.signal || entry.feedback || '').toLowerCase();
    const isPos = rawSig === 'positive' || rawSig === 'up' || rawSig === 'thumbs_up' || rawSig === 'thumbs-up';
    const isNeg = rawSig === 'negative' || rawSig === 'negative_strong' || rawSig === 'down' || rawSig === 'thumbs_down' || rawSig === 'thumbs-down';
    if (!isPos && !isNeg) continue;

    const ts = parseTimestamp(entry.timestamp || entry.at || entry.createdAt);
    let weight = decayFloor;
    if (ts) {
      const ageDays = Math.max(0, (nowMs - ts.getTime()) / (1000 * 60 * 60 * 24));
      weight = Math.max(Math.pow(2, -ageDays / halfLifeDays), decayFloor);
    }

    const cats = Array.isArray(entry.categories) && entry.categories.length
      ? entry.categories
      : (Array.isArray(entry.tags) && entry.tags.length ? entry.tags.slice(0, 3) : ['general']);

    for (const rawCat of cats) {
      const cat = String(rawCat || 'general').toLowerCase().trim() || 'general';
      if (!buckets.has(cat)) {
        buckets.set(cat, { alpha: 1.0, beta: 1.0, samples: 0, positives: 0, negatives: 0 });
      }
      const b = buckets.get(cat);
      if (isPos) {
        b.alpha += weight;
        b.positives += 1;
      } else {
        b.beta += weight;
        b.negatives += 1;
      }
      b.samples += 1;
    }
  }

  const posteriors = {};
  for (const [cat, b] of buckets.entries()) {
    const total = b.alpha + b.beta;
    const mean = b.alpha / total;
    const variance = (b.alpha * b.beta) / (total * total * (total + 1));
    const std = Math.sqrt(variance);
    posteriors[cat] = {
      alpha: round3(b.alpha),
      beta: round3(b.beta),
      mean: round3(mean),
      ci95: [round3(clamp(mean - 1.96 * std, 0, 1)), round3(clamp(mean + 1.96 * std, 0, 1))],
      samples: b.samples,
      positives: b.positives,
      negatives: b.negatives,
      calibrated: b.samples >= MIN_CALIBRATED_SAMPLES,
    };
  }

  return posteriors;
}

/**
 * Deterministic 0-100 Policy Health Score across 4 measurable operational dimensions:
 *   - learningScore (0-30): repeat mistakes per 100 lesson injections (lower is better)
 *   - precisionScore (0-30): human override share across gate fires (lower is better)
 *   - autonomyScore (0-20): active 👍 earned-autonomy patterns reducing approval fatigue
 *   - selfHealScore (0-20): observed-failure self-healing + clean learned gate precision
 */
function computeEvolutionScore({
  repeatMissesPer100 = null,
  totalGateFires = 0,
  humanOverrides = 0,
  autoApproveEnabled = false,
  activeAutoApprovePatterns = 0,
  thumbsUpEffectsCount = 0,
  observedHealed = 0,
  observedTaught = 0,
  observedActiveGates = 0,
  observedDemoted = 0,
  noisyGatesOpen = 0,
  gatesHealedThisCycle = 0,
} = {}) {
  let measuredDimensions = 0;

  // 1) Learning effectiveness (0-30)
  let learningScore = 15;
  let learningMeasured = false;
  if (typeof repeatMissesPer100 === 'number' && Number.isFinite(repeatMissesPer100)) {
    learningMeasured = true;
    measuredDimensions += 1;
    // 0 repeat misses -> 30 pts; >= 50 per 100 -> 0 pts
    learningScore = clamp(30 * (1 - repeatMissesPer100 / 50), 0, 30);
  }

  // 2) Gate precision / low false-positive override rate (0-30)
  let precisionScore = 15;
  let precisionMeasured = false;
  let overrideRate = null;
  if (totalGateFires > 0) {
    precisionMeasured = true;
    measuredDimensions += 1;
    overrideRate = clamp(humanOverrides / totalGateFires, 0, 1);
    // 0% override -> 30 pts; >= 50% override -> 0 pts
    precisionScore = clamp(30 * (1 - overrideRate / 0.5), 0, 30);
  }

  // 3) Earned autonomy from 👍 (0-20)
  let autonomyScore = 0;
  let autonomyMeasured = false;
  const autonomySignals = Math.max(0, Number(activeAutoApprovePatterns) || 0)
    + Math.min(3, Math.floor((Number(thumbsUpEffectsCount) || 0) / 3));
  if (autoApproveEnabled || autonomySignals > 0) {
    autonomyMeasured = true;
    measuredDimensions += 1;
    const rawAutonomy = 20 * (1 - Math.exp(-autonomySignals / 3));
    autonomyScore = autoApproveEnabled ? rawAutonomy : Math.min(8, rawAutonomy * 0.5);
  }

  // 4) Self-healing health (0-20)
  let selfHealScore = 10;
  let selfHealMeasured = false;
  const healedTotal = (Number(observedHealed) || 0) + (Number(observedTaught) || 0) + (Number(gatesHealedThisCycle) || 0);
  const unhealthyTotal = (Number(observedDemoted) || 0) + (Number(noisyGatesOpen) || 0);
  const observedTotal = healedTotal + (Number(observedActiveGates) || 0) + unhealthyTotal;
  if (observedTotal > 0) {
    selfHealMeasured = true;
    measuredDimensions += 1;
    const healRatio = (healedTotal + 1) / (observedTotal + 1);
    const penalty = Math.min(10, unhealthyTotal * 3);
    selfHealScore = clamp(20 * healRatio - penalty, 0, 20);
  }

  const total = round1(clamp(learningScore + precisionScore + autonomyScore + selfHealScore, 0, 100));

  return {
    total,
    measuredDimensions,
    overrideRate: overrideRate == null ? null : round3(overrideRate),
    breakdown: {
      learning: { score: round1(learningScore), max: 30, measured: learningMeasured },
      precision: { score: round1(precisionScore), max: 30, measured: precisionMeasured },
      autonomy: { score: round1(autonomyScore), max: 20, measured: autonomyMeasured },
      selfHeal: { score: round1(selfHealScore), max: 20, measured: selfHealMeasured },
    },
  };
}

const historyPath = (feedbackDir) => path.join(feedbackDir, HISTORY_FILE);
const snapshotsDir = (feedbackDir) => path.join(feedbackDir, SNAPSHOTS_DIR);
const readEvolutionHistory = (feedbackDir) => readJsonl(historyPath(feedbackDir), 1000);
const autoGatesPath = (feedbackDir) => path.join(feedbackDir, 'auto-promoted-gates.json');
const saveAutoGatesFile = (feedbackDir, data, expected) => writeJsonAtomic(autoGatesPath(feedbackDir), data, expected);

function appendEvolutionHistory(feedbackDir, row) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.appendFileSync(historyPath(feedbackDir), `${JSON.stringify(row)}\n`, 'utf8');
  return row;
}

function savePreEvolutionSnapshot(feedbackDir, cycleId, autoGatesData, after) {
  const dir = snapshotsDir(feedbackDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${cycleId}.json`);
  writeJsonAtomic(file, {
    schema: 'thumbgate.evolution-snapshot/2',
    cycleId,
    capturedAt: new Date().toISOString(),
    autoGatesData,
    appliedRevision: revision(after),
  });
  return { snapshotId: cycleId, snapshotPath: file };
}

function resolveFeedbackDirSafe(options = {}) {
  if (options.feedbackDir) return path.resolve(options.feedbackDir);
  return path.resolve(require('./feedback-paths').resolveFeedbackDir({ cwd: options.cwd || process.cwd() }));
}

function loadAutoGatesFile(feedbackDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(autoGatesPath(feedbackDir), 'utf8'));
    if (Array.isArray(parsed?.gates)) return parsed;
  } catch { /* missing or corrupt */ }
  return { version: 1, gates: [], promotionLog: [] };
}

function resolveMode(argv = [], env = process.env, explicitMode = null) {
  if (explicitMode) return explicitMode;
  if (argv.includes('--apply')) return 'safe-auto';
  const envMode = String(env.THUMBGATE_EVOLVE_MODE || '').trim().toLowerCase();
  return (envMode === 'safe-auto' || envMode === 'apply') ? 'safe-auto' : 'propose';
}

/**
 * Run one complete closed-loop evolution cycle.
 * Supports dependency injection via `options.inputs` for deterministic unit tests and `--demo`.
 */
function runEvolutionCycle(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const nowDate = new Date(nowMs);
  const feedbackDir = resolveFeedbackDirSafe(options);
  const mode = resolveMode(argv, env, options.mode);
  const cycleId = `evo_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;

  const halfLifeDays = getEffectiveSetting('half_life_days', DEFAULT_HALF_LIFE_DAYS, feedbackDir);
  const decayFloor = getEffectiveSetting('decay_floor', DEFAULT_DECAY_FLOOR, feedbackDir);

  const injected = options.inputs || null;

  // 1. Gather raw signals
  const feedbackEntries = (injected && Array.isArray(injected.feedbackEntries)) ? injected.feedbackEntries : readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
  const autoGatesData = (injected && injected.autoGatesData) ? JSON.parse(JSON.stringify(injected.autoGatesData)) : loadAutoGatesFile(feedbackDir);
  const statsByGate = (injected && injected.statsByGate) || safe(() => (require('./gates-engine').loadStats().byGate || {}), {});
  const overridesByGate = (injected && injected.overridesByGate) || safe(() => selfImprove.humanOverridesByGate(require('./override-audit').summarizeOverrides({ limit: 5000 }).records || []), {});
  const auditRows = (injected && Array.isArray(injected.auditRows)) ? injected.auditRows : safe(() => require('./auto-promote-gates').auditGateTriggers({ feedbackDir, data: autoGatesData }), []);
  const repeatMissesPer100 = (injected && 'repeatMissesPer100' in injected)
    ? injected.repeatMissesPer100
    : safe(() => {
      const h = require('./statusline-human-counts').computeHumanCounts({ env });
      return h && h.lessonEffect && typeof h.lessonEffect.repeatMissesPer100 === 'number' ? h.lessonEffect.repeatMissesPer100 : null;
    }, null);

  // 2. Earned autonomy (👍) & zero-thumbs observed-failure healing
  const autoApproveConf = (injected && injected.autoApproveConf) || safe(() => autoApprove.settings({ feedbackDir, env }), { enabled: false, minCommand: 1, minTool: 2 });
  const autoApproveRows = (injected && Array.isArray(injected.autoApproveRows)) ? injected.autoApproveRows : safe(() => autoApprove.listApprovals({ feedbackDir, env }), []);
  const activeAutoApprovePatterns = autoApproveRows.filter((r) => r && r.active).length;
  const thumbsUpEffectsRows = (injected && Array.isArray(injected.thumbsUpEffects)) ? injected.thumbsUpEffects : safe(() => thumbsUpEffects.readEffects({ feedbackDir }), []);
  const obsSummary = (injected && injected.observedSummary) || safe(() => observedFailure.summarize({ env }), { patterns: 0, byStatus: {} });
  const obsByStatus = obsSummary?.byStatus || {};
  const healed = obsSummary?.healed ?? obsByStatus.healed ?? 0;
  const taught = obsSummary?.taught ?? obsByStatus.taught ?? 0;
  const thumbsUpEffectsCount = thumbsUpEffectsRows.filter(row => row?.kind === 'pre-approved').length;

  // 3. Beta-Bernoulli category posteriors & gate classification
  const posteriors = computeCategoryPosteriors(feedbackEntries, { nowMs, halfLifeDays, decayFloor });
  const locked = new Set(autoGatesData.gates.filter(g => g.hardDeny).map(g => g.id));
  const verdicts = selfImprove.classifyGates({ gates: autoGatesData.gates, statsByGate, overridesByGate, auditRows })
    .map(v => locked.has(v.gateId) ? { ...v, verdict: 'keep', to: v.action, reason: 'explicit hard deny' } : v);

  let applied = [];
  let snapshotId = null;
  if (mode === 'safe-auto') {
    const result = selfImprove.applyVerdicts(autoGatesData, verdicts, nowDate, { allowLoosen: true });
    applied = result.applied;
    if (applied.length) {
      const snapshot = savePreEvolutionSnapshot(feedbackDir, cycleId, autoGatesData, result.data);
      try {
        saveAutoGatesFile(feedbackDir, result.data, revision(autoGatesData));
        snapshotId = snapshot.snapshotId;
      } catch (err) {
        fs.rmSync(snapshot.snapshotPath, { force: true });
        throw err;
      }
    }
  }

  // 4. Policy Health Score & trend
  let totalGateFires = 0;
  let totalHumanOverrides = 0;
  for (const v of verdicts) {
    totalGateFires += Number(v.fires) || 0;
    totalHumanOverrides += Number(v.overrides) || 0;
  }
  const gatesHealedThisCycle = applied.filter((a) => a.from === 'block' && a.to === 'warn').length;
  const gatesHardenedThisCycle = applied.filter((a) => a.from === 'warn' && a.to === 'block').length;
  const noisyGatesOpen = verdicts.filter((v) => v.verdict === 'loosen' && !applied.some((a) => a.gateId === v.gateId)).length;

  const priorHeals = autoGatesData.gates.filter(g => g.tunedBy === 'self-improve' && g.previousAction === 'block'
    && g.action === 'warn' && !applied.some(a => a.gateId === g.id)).length;
  const score = computeEvolutionScore({
    repeatMissesPer100, totalGateFires, humanOverrides: totalHumanOverrides,
    autoApproveEnabled: Boolean(autoApproveConf.enabled), activeAutoApprovePatterns,
    thumbsUpEffectsCount,
    observedHealed: healed, observedTaught: taught,
    observedActiveGates: obsByStatus.gate || 0, observedDemoted: obsByStatus.demoted || 0,
    noisyGatesOpen, gatesHealedThisCycle: gatesHealedThisCycle + priorHeals,
  });

  // The CLI history window may omit the first cycle. Retain only the scores as we scan.
  let cycles = 0, baseline = score.total, last = score.total;
  const history = safe(() => fs.readFileSync(historyPath(feedbackDir), 'utf8'), '');
  for (const line of history.split('\n')) {
    const entry = line && safe(() => JSON.parse(line), null);
    if (entry?.type !== 'cycle' || !Number.isFinite(entry.score?.total)) continue;
    if (!cycles) baseline = entry.score.total;
    last = entry.score.total;
    cycles++;
  }

  const record = {
    schema: SCHEMA_VERSION, type: 'cycle', cycleId, at: nowDate.toISOString(), mode, feedbackDir, snapshotId, score,
    trend: { cycles: cycles + 1, baseline, deltaFromFirst: round1(score.total - baseline), deltaFromPrev: round1(score.total - last) },
    metrics: {
      repeatMissesPer100, totalGateFires, humanOverrides: totalHumanOverrides, overrideRate: score.overrideRate,
      learnedGates: verdicts.length, gatesHardened: gatesHardenedThisCycle, gatesHealed: gatesHealedThisCycle,
      autoApproveEnabled: Boolean(autoApproveConf.enabled), activeAutoApprovePatterns,
      thumbsUpEffectsCount,
      observedFailures: {
        total: obsSummary.patterns || 0, watching: obsByStatus.watching || 0, gate: obsByStatus.gate || 0,
        healed, taught, demoted: obsByStatus.demoted || 0,
      },
      hyperparameters: { half_life_days: halfLifeDays, decay_floor: decayFloor },
    },
    posteriors, verdicts, applied,
  };

  if (options.recordHistory !== false) appendEvolutionHistory(feedbackDir, record);
  return record;
}

/**
 * Roll back the last (or named) pre-evolution snapshot cleanly.
 */
function rollbackEvolution({ feedbackDir, cycleId = null } = {}) {
  const dir = resolveFeedbackDirSafe({ feedbackDir });
  const snapsDir = snapshotsDir(dir);
  if (!fs.existsSync(snapsDir)) {
    return { ok: false, error: 'No evolution snapshots found to roll back.' };
  }

  let targetFile = null;
  if (cycleId) {
    if (!/^evo_[0-9]+_[a-z0-9]+$/.test(cycleId)) return { ok: false, error: 'Invalid cycle ID.' };
    const candidate = path.join(snapsDir, `${cycleId}.json`);
    if (fs.existsSync(candidate)) targetFile = candidate;
  } else {
    const files = fs.readdirSync(snapsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, full: path.join(snapsDir, f), mtime: fs.statSync(path.join(snapsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length) targetFile = files[0].full;
  }

  if (!targetFile) {
    return { ok: false, error: `Snapshot not found${cycleId ? `: ${cycleId}` : ''}.` };
  }

  const snap = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
  if (snap.schema !== 'thumbgate.evolution-snapshot/2' || !snap.appliedRevision ||
      !Array.isArray(snap.autoGatesData?.gates) || path.basename(targetFile) !== snap.cycleId + '.json') {
    return { ok: false, error: 'Snapshot lacks a verified applied revision.' };
  }
  try {
    saveAutoGatesFile(dir, snap.autoGatesData, snap.appliedRevision);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const event = {
    schema: SCHEMA_VERSION,
    type: 'rollback',
    at: new Date().toISOString(),
    restoredCycleId: snap.cycleId,
    snapshotPath: targetFile,
  };
  appendEvolutionHistory(dir, event);

  return {
    ok: true,
    restoredCycleId: snap.cycleId,
    restoredGates: Array.isArray(snap.autoGatesData && snap.autoGatesData.gates) ? snap.autoGatesData.gates.length : 0,
    snapshotPath: targetFile,
  };
}

// Illustrative fixtures exercise the engine. Their scores are not measured user outcomes.
function runEvolutionDemo() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-evolve-demo-'));
  const fbDir = path.join(tmpRoot, '.thumbgate');
  fs.mkdirSync(fbDir, { recursive: true });
  const dayMs = 24 * 60 * 60 * 1000;
  const baseNow = Date.UTC(2026, 11, 1, 12, 0, 0);
  const mkEntries = (now, specs) => specs.map(([sig, age, cat]) => ({
    signal: sig, timestamp: new Date(now - age * dayMs).toISOString(), categories: [cat],
  }));
  const mkAuto = (pats) => pats.map(([pattern, thumbsUp]) => ({ pattern, active: true, thumbsUp, thumbsDown: 0 }));

  try {
    saveAutoGatesFile(fbDir, {
      version: 1,
      gates: [
        { id: 'auto-prod-migrate', action: 'warn', source: 'thumbs-down', occurrences: 3, expiresAt: '2027-02-01T00:00:00Z', pattern: 'migrate --env prod' },
        { id: 'auto-noisy-md-check', action: 'block', source: 'thumbs-down', occurrences: 2, expiresAt: '2027-02-01T00:00:00Z', pattern: 'docs update' },
        { id: 'manual-force-push-floor', action: 'block', source: 'manual', expiresAt: null, pattern: 'git push --force' },
      ],
      promotionLog: [],
    });

    const specs = [
      {
        label: 'Day 1 (Static baseline)', day: 0, mode: 'propose', repeatMissesPer100: 36, autoOn: false,
        fb: [['negative', 1, 'deploy'], ['negative', 1, 'deploy'], ['negative', 0, 'docs'], ['positive', 0, 'testing']],
        stats: { 'auto-prod-migrate': { warned: 4, blocked: 0 }, 'auto-noisy-md-check': { warned: 0, blocked: 8 }, 'manual-force-push-floor': { warned: 0, blocked: 2 } },
        overrides: { 'auto-noisy-md-check': 4 },
        audit: [
          { gateId: 'auto-prod-migrate', evidence: 'strong', falseBlocks: 0, allowSampleSize: 80 },
          { gateId: 'auto-noisy-md-check', evidence: 'fires-on-safe-actions', falseBlocks: 5, allowSampleSize: 80 },
          { gateId: 'manual-force-push-floor', evidence: 'strong', falseBlocks: 0, allowSampleSize: 80 },
        ],
        auto: [], effects: 0, obs: { patterns: 2, byStatus: { gate: 2, healed: 0, taught: 0, demoted: 0 } },
      },
      {
        label: 'Day 7 (Self-heal + harden)', day: 7, mode: 'safe-auto', repeatMissesPer100: 18, autoOn: true,
        fb: [['negative', 7, 'deploy'], ['positive', 2, 'testing'], ['positive', 1, 'testing'], ['positive', 0, 'git'], ['positive', 0, 'deploy']],
        stats: { 'auto-prod-migrate': { warned: 4, blocked: 0 }, 'auto-noisy-md-check': { warned: 0, blocked: 8 }, 'manual-force-push-floor': { warned: 0, blocked: 2 } },
        overrides: { 'auto-noisy-md-check': 4 },
        audit: [
          { gateId: 'auto-prod-migrate', evidence: 'strong', falseBlocks: 0, allowSampleSize: 120 },
          { gateId: 'auto-noisy-md-check', evidence: 'fires-on-safe-actions', falseBlocks: 5, allowSampleSize: 120 },
          { gateId: 'manual-force-push-floor', evidence: 'strong', falseBlocks: 0, allowSampleSize: 120 },
        ],
        auto: [['npm test', 3], ['git status', 2]], effects: 3, obs: { patterns: 2, byStatus: { gate: 1, healed: 1, taught: 0, demoted: 0 } },
      },
      {
        label: 'Day 14 (Earned autonomy)', day: 14, mode: 'safe-auto', repeatMissesPer100: 6, autoOn: true,
        fb: [['positive', 2, 'testing'], ['positive', 1, 'testing'], ['positive', 1, 'testing'], ['positive', 0, 'testing'], ['positive', 0, 'testing'], ['positive', 0, 'deploy']],
        stats: { 'auto-prod-migrate': { warned: 0, blocked: 5 }, 'auto-noisy-md-check': { warned: 4, blocked: 0 }, 'manual-force-push-floor': { warned: 0, blocked: 3 } },
        overrides: { 'auto-noisy-md-check': 1 },
        audit: [
          { gateId: 'auto-prod-migrate', evidence: 'strong', falseBlocks: 0, allowSampleSize: 200 },
          { gateId: 'auto-noisy-md-check', evidence: 'weak', falseBlocks: 0, allowSampleSize: 200 },
          { gateId: 'manual-force-push-floor', evidence: 'strong', falseBlocks: 0, allowSampleSize: 200 },
        ],
        auto: [['npm test', 6], ['git status', 5], ['git diff', 4], ['npm run lint', 3]], effects: 6, obs: { patterns: 3, byStatus: { gate: 1, healed: 2, taught: 0, demoted: 0 } },
      },
      {
        label: 'Day 30 (Converged policy)', day: 30, mode: 'safe-auto', repeatMissesPer100: 0, autoOn: true,
        fb: [['positive', 2, 'testing'], ['positive', 1, 'testing'], ['positive', 1, 'testing'], ['positive', 0, 'testing'], ['positive', 0, 'testing'], ['positive', 0, 'deploy'], ['positive', 0, 'deploy']],
        stats: { 'auto-prod-migrate': { warned: 0, blocked: 9 }, 'auto-noisy-md-check': { warned: 2, blocked: 0 }, 'manual-force-push-floor': { warned: 0, blocked: 4 } },
        overrides: {},
        audit: [
          { gateId: 'auto-prod-migrate', evidence: 'strong', falseBlocks: 0, allowSampleSize: 350 },
          { gateId: 'auto-noisy-md-check', evidence: 'weak', falseBlocks: 0, allowSampleSize: 350 },
          { gateId: 'manual-force-push-floor', evidence: 'strong', falseBlocks: 0, allowSampleSize: 350 },
        ],
        auto: [['npm test', 12], ['git status', 10], ['git diff', 9], ['npm run lint', 7], ['npm run build', 5], ['git log', 4]],
        effects: 12, obs: { patterns: 4, byStatus: { gate: 0, healed: 3, taught: 1, demoted: 0 } },
      },
    ];

    const epochs = specs.map((sp) => {
      const nowMs = baseNow + sp.day * dayMs;
      return {
        label: sp.label,
        cycle: runEvolutionCycle({
          feedbackDir: fbDir,
          mode: sp.mode,
          nowMs,
          inputs: {
            feedbackEntries: mkEntries(nowMs, sp.fb),
            autoGatesData: loadAutoGatesFile(fbDir),
            statsByGate: sp.stats,
            overridesByGate: sp.overrides,
            auditRows: sp.audit,
            repeatMissesPer100: sp.repeatMissesPer100,
            autoApproveConf: { enabled: sp.autoOn, minCommand: 1, minTool: 2 },
            autoApproveRows: mkAuto(sp.auto),
            thumbsUpEffects: Array.from({ length: sp.effects }, () => ({ kind: 'pre-approved' })),
            observedSummary: sp.obs,
          },
        }),
      };
    });

    const postDay7Gates = loadAutoGatesFile(fbDir);
    const rollbackCheck = rollbackEvolution({ feedbackDir: fbDir, cycleId: epochs[1].cycle.snapshotId });
    const restoredGates = loadAutoGatesFile(fbDir);
    const findGate = (data, id) => (data.gates || []).find((g) => g.id === id);

    return {
      schema: 'thumbgate.evolution-demo/1', synthetic: true,
      isolated: true,
      epochs: epochs.map((e) => ({
        label: e.label,
        score: e.cycle.score.total,
        deltaFromFirst: e.cycle.trend.deltaFromFirst,
        repeatMissesPer100: e.cycle.metrics.repeatMissesPer100,
        overrideRate: e.cycle.metrics.overrideRate,
        activeAutoApprovePatterns: e.cycle.metrics.activeAutoApprovePatterns,
        observedHealed: e.cycle.metrics.observedFailures.healed + e.cycle.metrics.observedFailures.taught,
        applied: e.cycle.applied,
      })),
      invariantsVerified: {
        hardenedDangerGate: findGate(postDay7Gates, 'auto-prod-migrate').action === 'block',
        selfHealedNoisyGate: findGate(postDay7Gates, 'auto-noisy-md-check').action === 'warn',
        manualFloorUntouched: findGate(postDay7Gates, 'manual-force-push-floor').action === 'block',
        rollbackVerified: Boolean(
          rollbackCheck.ok
          && findGate(restoredGates, 'auto-prod-migrate').action === 'warn'
          && findGate(restoredGates, 'auto-noisy-md-check').action === 'block'
        ),
      },
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function formatCycleReport(report) {
  const lines = [];
  const s = report.score;
  const m = report.metrics;
  const sign = report.trend.deltaFromFirst > 0 ? '+' : '';

  lines.push('ThumbGate RL Policy Evolution Loop');
  lines.push(`  cycle: ${report.cycleId} | mode: ${report.mode}${report.mode === 'propose' ? ' (dry-run; pass --apply to apply safe self-tuning)' : ''}`);
  lines.push(`  Policy Health Score: ${s.total}/100 (${sign}${report.trend.deltaFromFirst} pts vs cycle 1; ${report.trend.cycles} cycle${report.trend.cycles === 1 ? '' : 's'}, ${s.measuredDimensions}/4 dimensions measured)`);
  lines.push(`    - Learning (repeat misses):   ${s.breakdown.learning.score}/${s.breakdown.learning.max}${m.repeatMissesPer100 == null ? ' (unmeasured)' : ` (${m.repeatMissesPer100}/100 injections)`}`);
  lines.push(`    - Precision (low overrides):  ${s.breakdown.precision.score}/${s.breakdown.precision.max}${m.overrideRate == null ? ' (unmeasured)' : ` (${Math.round(m.overrideRate * 100)}% human override rate across ${m.totalGateFires} fires)`}`);
  lines.push(`    - Earned autonomy (👍):       ${s.breakdown.autonomy.score}/${s.breakdown.autonomy.max} (auto-approve ${m.autoApproveEnabled ? 'ON' : 'OFF'}, ${m.activeAutoApprovePatterns} active patterns)`);
  lines.push(`    - Self-healing (no thumbs):   ${s.breakdown.selfHeal.score}/${s.breakdown.selfHeal.max} (${m.observedFailures.healed + m.observedFailures.taught} healed/taught, ${m.observedFailures.gate} active)`);

  const calCats = Object.entries(report.posteriors || {}).filter(([, p]) => p.samples > 0);
  if (calCats.length) {
    lines.push('  Category estimates (time-decayed, reporting only):');
    for (const [cat, p] of calCats.slice(0, 6)) {
      lines.push(`    - ${cat}: mean=${Math.round(p.mean * 100)}% [95% CI ${Math.round(p.ci95[0] * 100)}-${Math.round(p.ci95[1] * 100)}%] (n=${p.samples}${p.calibrated ? ', calibrated' : ', warming up'})`);
    }
  }

  const actionable = (report.verdicts || []).filter((v) => v.verdict !== 'keep');
  if (!actionable.length) {
    lines.push('  Policy mutations: none needed');
  } else {
    lines.push('  Policy mutations:');
    for (const v of actionable) {
      const done = (report.applied || []).some((a) => a.gateId === v.gateId);
      const tag = v.verdict === 'loosen' ? 'self-heal' : 'harden';
      lines.push(`    - [${done ? 'APPLIED' : 'PROPOSED'} · ${tag}] ${v.gateId}: ${v.action} -> ${v.to} (${v.reason})`);
    }
    if (report.metrics.gatesHardened) lines.push('  Stored block rules still warn unless strict mode or THUMBGATE_THUMBS_DOWN_BLOCKS=1 is active.');
    if (report.snapshotId) {
      lines.push(`  Rollback snapshot saved: ${report.snapshotId} (undo: thumbgate evolve --rollback ${report.snapshotId})`);
    }
  }

  return lines.join('\n');
}

function formatDemoReport(demo) {
  const lines = [];
  lines.push('ThumbGate 30-Day Evolution Demo (synthetic inputs, isolated sandbox)');
  lines.push('');
  lines.push('  Epoch                      |   Health | Repeat Misses | Override % | 👍 Autonomy | Self-Healed');
  lines.push('  ---------------------------+----------+---------------+------------+-------------+------------');
  for (const e of demo.epochs) {
    const label = e.label.padEnd(26);
    const health = `${e.score.toFixed(1)}/100`.padStart(8);
    const repeats = `${String(e.repeatMissesPer100).padStart(3)}/100`.padStart(13);
    const ov = `${Math.round((e.overrideRate || 0) * 100)}%`.padStart(10);
    const auto = `${e.activeAutoApprovePatterns} patterns`.padStart(11);
    const healed = `${e.observedHealed} fixed`.padStart(11);
    lines.push(`  ${label} | ${health} | ${repeats} | ${ov} | ${auto} | ${healed}`);
  }
  lines.push('');
  const day7 = demo.epochs[1];
  if (day7 && day7.applied && day7.applied.length) {
    lines.push('  Autonomous policy mutations applied on Day 7:');
    for (const a of day7.applied) {
      const kind = a.to === 'warn' ? 'SELF-HEALED false positive' : 'HARDENED proven danger';
      lines.push(`    - [${kind}] ${a.gateId}: ${a.from} -> ${a.to} (${a.reason})`);
    }
  }
  const inv = demo.invariantsVerified;
  lines.push('');
  lines.push(`  Invariants verified: harden=${inv.hardenedDangerGate ? 'PASS' : 'FAIL'} | self-heal=${inv.selfHealedNoisyGate ? 'PASS' : 'FAIL'} | manual-floor=${inv.manualFloorUntouched ? 'PASS' : 'FAIL'} | rollback=${inv.rollbackVerified ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

function evolveCmd(argv = process.argv.slice(3), options = {}) {
  const wantJson = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  const out = options.stdout || process.stdout;

  if (argv.includes('--demo')) {
    const demo = runEvolutionDemo();
    if (!quiet) out.write(wantJson ? `${JSON.stringify(demo, null, 2)}\n` : `${formatDemoReport(demo)}\n`);
    return demo;
  }

  if (argv.includes('--rollback')) {
    const idx = argv.indexOf('--rollback');
    const nextArg = argv[idx + 1];
    const cycleId = nextArg && !nextArg.startsWith('--') ? nextArg : null;
    const res = rollbackEvolution({ feedbackDir: options.feedbackDir, cycleId });
    if (!quiet) {
      out.write(wantJson
        ? `${JSON.stringify(res, null, 2)}\n`
        : (res.ok
          ? `Rolled back to snapshot ${res.restoredCycleId} (${res.restoredGates} learned gates restored).\n`
          : `Rollback failed: ${res.error}\n`));
    }
    if (!res.ok) process.exitCode = 1;
    return res;
  }

  if (argv.includes('--history')) {
    const fbDir = resolveFeedbackDirSafe(options);
    const history = readEvolutionHistory(fbDir).slice(-20);
    if (!quiet) {
      if (wantJson) {
        out.write(`${JSON.stringify({ schema: SCHEMA_VERSION, history }, null, 2)}\n`);
      } else if (!history.length) {
        out.write('No evolution cycles recorded yet. Run `thumbgate evolve` or `thumbgate evolve --demo`.\n');
      } else {
        for (const row of history) {
          if (row.type === 'rollback') {
            out.write(`${row.at}  ROLLBACK -> ${row.restoredCycleId}\n`);
          } else {
            out.write(`${row.at}  score=${row.score.total}/100  mode=${row.mode}  applied=${(row.applied || []).length}\n`);
          }
        }
      }
    }
    return history;
  }

  const report = runEvolutionCycle({ ...options, argv });
  if (!quiet) {
    out.write(wantJson ? `${JSON.stringify(report, null, 2)}\n` : `${formatCycleReport(report)}\n`);
  }
  return report;
}

module.exports = {
  HISTORY_FILE,
  SNAPSHOTS_DIR,
  SCHEMA_VERSION,
  computeCategoryPosteriors,
  computeEvolutionScore,
  readEvolutionHistory,
  runEvolutionCycle,
  rollbackEvolution,
  runEvolutionDemo,
  formatCycleReport,
  formatDemoReport,
  evolveCmd,
};

if (require.main === module) {
  evolveCmd(process.argv.slice(2));
}
