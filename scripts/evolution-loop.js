#!/usr/bin/env node
'use strict';

// Report local learning signals. Only applied cycles own a change to the learned gate store.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getAutoGatesPath } = require('./auto-promote-gates');
const { writeLockedJson } = require('./file-ledger-lock');
const selfImprove = require('./self-improve');
const autoApprove = require('./thumbs-up-auto-approve');
const thumbsUpEffects = require('./thumbs-up-effects');
const observedFailure = require('./observed-failure-learner');

const HISTORY_FILE = 'evolution-loop-history.jsonl';
const SNAPSHOTS_DIR = 'evolution-loop-snapshots';
const SCHEMA_VERSION = 'thumbgate.evolution-loop/1';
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
function saveAutoGatesFile(feedbackDir, data, expected) {
  writeLockedJson(getAutoGatesPath({ feedbackDir }), data, expected && (current => {
    if (revision(current) !== expected) throw new Error('Gate store changed. Recheck before writing.');
  }));
}

function appendEvolutionHistory(feedbackDir, row) {
  try {
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.appendFileSync(historyPath(feedbackDir), JSON.stringify(row) + '\n');
  } catch (err) {
    // A history failure must not obscure a committed policy change.
    row.historyError = 'History append failed (' + (err.code || 'I/O error') + ').';
  }
  return row;
}

function savePreEvolutionSnapshot(feedbackDir, cycleId, autoGatesData, after) {
  const dir = snapshotsDir(feedbackDir);
  const file = path.join(dir, `${cycleId}.json`);
  writeLockedJson(file, {
    schema: 'thumbgate.evolution-snapshot/2',
    cycleId,
    capturedAt: new Date().toISOString(),
    autoGatesData,
    appliedRevision: revision(after),
  });
  return { snapshotId: cycleId, snapshotPath: file };
}

function resolveFeedbackDirSafe(options = {}) {
  return path.dirname(path.resolve(getAutoGatesPath(options)));
}

function loadAutoGatesFile(feedbackDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(getAutoGatesPath({ feedbackDir }), 'utf8'));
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

  const injected = options.inputs || null;

  // 1. Gather raw signals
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

  // 3. Use the same evidence checks as the regular improvement cycle.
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
    },
    verdicts, applied,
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

  const valid = /^evo_[0-9]+_[a-z0-9]+$/;
  if (cycleId && !valid.test(cycleId)) return { ok: false, error: 'Invalid cycle ID.' };
  const ids = cycleId ? [cycleId] : fs.readdirSync(snapsDir)
    .filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(id => valid.test(id));
  const current = revision(loadAutoGatesFile(dir));
  // Follow the revision chain, even on filesystems with coarse timestamps.
  const files = ids.map(id => path.join(snapsDir, id + '.json'))
    .map(file => ({ file, time: safe(() => fs.statSync(file).mtimeMs, 0) }))
    .sort((a, b) => b.time - a.time);
  let snap, targetFile;
  for (const { file } of files) {
    const item = safe(() => JSON.parse(fs.readFileSync(file, 'utf8')), null);
    if (item?.schema !== 'thumbgate.evolution-snapshot/2' || item.appliedRevision !== current ||
        !Array.isArray(item.autoGatesData?.gates) || path.basename(file) !== item.cycleId + '.json') continue;
    snap = item;
    targetFile = file;
    break;
  }
  if (!snap) return { ok: false, error: 'No verified snapshot matches the current gate store.' };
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
  return { ok: true, ...event, restoredGates: snap.autoGatesData.gates.length };
}

// Illustrative fixtures exercise the engine. Their scores are not measured user outcomes.
function runEvolutionDemo() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-evolve-demo-'));
  const fbDir = path.join(tmpRoot, '.thumbgate');
  fs.mkdirSync(fbDir, { recursive: true });
  const dayMs = 24 * 60 * 60 * 1000;
  const baseNow = Date.UTC(2026, 11, 1, 12, 0, 0);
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

  lines.push('ThumbGate policy evolution');
  lines.push(`  cycle: ${report.cycleId} | mode: ${report.mode}${report.mode === 'propose' ? ' (dry-run; pass --apply to apply safe self-tuning)' : ''}`);
  lines.push(`  Policy Health Score: ${s.total}/100 (${sign}${report.trend.deltaFromFirst} pts vs cycle 1; ${report.trend.cycles} cycle${report.trend.cycles === 1 ? '' : 's'}, ${s.measuredDimensions}/4 dimensions measured)`);
  lines.push(`    - Learning (repeat misses):   ${s.breakdown.learning.score}/${s.breakdown.learning.max}${m.repeatMissesPer100 == null ? ' (unmeasured)' : ` (${m.repeatMissesPer100}/100 injections)`}`);
  lines.push(`    - Precision (low overrides):  ${s.breakdown.precision.score}/${s.breakdown.precision.max}${m.overrideRate == null ? ' (unmeasured)' : ` (${Math.round(m.overrideRate * 100)}% human override rate across ${m.totalGateFires} fires)`}`);
  lines.push(`    - Earned autonomy (👍):       ${s.breakdown.autonomy.score}/${s.breakdown.autonomy.max} (auto-approve ${m.autoApproveEnabled ? 'ON' : 'OFF'}, ${m.activeAutoApprovePatterns} active patterns)`);
  lines.push(`    - Self-healing (no thumbs):   ${s.breakdown.selfHeal.score}/${s.breakdown.selfHeal.max} (${m.observedFailures.healed + m.observedFailures.taught} healed/taught, ${m.observedFailures.gate} active)`);

  if (report.historyError) lines.push(report.historyError);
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
          ? `Rolled back to snapshot ${res.restoredCycleId} (${res.restoredGates} learned gates restored). ${res.historyError || ''}\n`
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
        out.write('No evolution cycles recorded yet. Run `thumbgate evolve`.\n');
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
