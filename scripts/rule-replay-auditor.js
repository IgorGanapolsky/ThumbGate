#!/usr/bin/env node
'use strict';

// Replay auditor for learned rules (default off: THUMBGATE_REPLAY_AUDIT=1).
//
// Idea from Google Research's Model Specializer write-up ("Beyond the bottleneck: rapid AI
// prototyping with Model Specializer", 2026): check the data first (a time split, no leakage,
// the right metric), score the candidate on held-out data, have a separate auditor re-run the
// claimed numbers against what actually executes, and keep the untuned baseline when the
// candidate does not clearly win. Here the candidate is a learned rule moving from warn to
// block, and the baseline is warn.
//
// What it measures, on events strictly after the moment the rule was learned (the cutoff):
//   positives  later thumbs-down on the same mistake (same pattern key as the rule's trigger)
//   negatives  later known-good actions: thumbs-up actions and allowed tool calls nobody
//              thumbs-downed
// Each event is replayed through gates-engine matchesGate with the rule set to block.
// Reported: TP/FN/FP/TN, recall, precision, false-block rate, F1 per class and macro-F1.
// Accuracy is reported but never decides, because known-good actions dominate the sample.
//
// It never stores raw commands in a verdict: counts, rates and row digests only.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const POS_SIGNALS = new Set(['positive', 'positive_strong', 'up', 'thumbs_up']);

const DEFAULT_THRESHOLDS = Object.freeze({
  minHeldOutPositives: 1, // at least one later repeat of the mistake
  minHeldOutNegatives: 10, // at least ten later known-good actions
  minRecall: 0.8, // the rule catches the repeats
  maxFalseBlockRate: 0.01, // and blocks (almost) no known-good action
  minMacroF1: 0.9,
});

function apg() {
  // Lazy: auto-promote-gates lazily requires this module too.
  return require('./auto-promote-gates');
}

function isReplayAuditEnabled(env = process.env) {
  return /^(1|true|on|yes)$/i.test(String(env.THUMBGATE_REPLAY_AUDIT || '').trim());
}

function numEnv(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resolveThresholds(overrides = {}, env = process.env) {
  return {
    minHeldOutPositives: numEnv(env, 'THUMBGATE_REPLAY_AUDIT_MIN_POSITIVES', DEFAULT_THRESHOLDS.minHeldOutPositives),
    minHeldOutNegatives: numEnv(env, 'THUMBGATE_REPLAY_AUDIT_MIN_NEGATIVES', DEFAULT_THRESHOLDS.minHeldOutNegatives),
    minRecall: DEFAULT_THRESHOLDS.minRecall,
    maxFalseBlockRate: DEFAULT_THRESHOLDS.maxFalseBlockRate,
    minMacroF1: DEFAULT_THRESHOLDS.minMacroF1,
    ...overrides,
  };
}

function toMs(ts) {
  if (ts == null || ts === '') return NaN;
  return typeof ts === 'number' ? ts : Date.parse(ts);
}

function readJSONL(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function isPositive(entry) {
  return POS_SIGNALS.has(String((entry && (entry.signal || entry.feedback)) || '').toLowerCase());
}

function matchesProject(record, projectKey) {
  try { return require('./project-identity').matchesProject(record, projectKey); } catch { return true; }
}

// The tool call a feedback row is about, in the shape matchesGate replays.
function feedbackCall(entry) {
  if (entry && entry.toolInput && typeof entry.toolInput === 'object' && entry.toolName) {
    return { toolName: entry.toolName, toolInput: entry.toolInput };
  }
  const command = apg().extractExecutableAction(entry);
  return command ? { toolName: entry.toolName || 'Bash', toolInput: { command } } : null;
}

function callSignature(call) {
  const input = (call && call.toolInput) || {};
  const text = input.command || input.pattern || input.file_path || input.path || '';
  return String((call && call.toolName) || '') + '\u0000' + apg().normalizeCommandSignature(String(text));
}

function rowDigest(row) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([row.label, row.source, row.ts, row.toolName, row.toolInput]))
    .digest('hex').slice(0, 16);
}

function gatePatternKey(gate) {
  const m = /^auto:(.*)$/.exec(String((gate && gate.trigger) || ''));
  return m ? m[1] : null;
}

// Data validation and the time split. Returns the held-out rows plus a record of what was
// dropped and why, so the report can show the split was honest.
function buildReplayDataset({ gate, patternKey, cutoff, feedbackEntries = [], auditEntries = [], trainingIds = [] }) {
  const cutoffMs = toMs(cutoff);
  const projectKey = gate && gate.projectKey;
  const key = patternKey || gatePatternKey(gate);
  const dropped = { undated: 0, atOrBeforeCutoff: 0, otherProject: 0, duplicate: 0, trainingId: 0, unlabeledBad: 0, noAction: 0 };
  if (!Number.isFinite(cutoffMs)) {
    return { rows: [], cutoff: null, patternKey: key, dropped, valid: false, reason: 'no usable cutoff time' };
  }
  const training = new Set((trainingIds || []).filter(Boolean).map(String));

  // Every action anyone thumbs-downed is not "known-good", even if the gate let it through.
  const badSignatures = new Set();
  for (const e of feedbackEntries) {
    if (!e || !apg().isNegative(e) || !matchesProject(e, projectKey)) continue; // another project's thumbs-down says nothing here
    const call = feedbackCall(e);
    if (call) badSignatures.add(callSignature(call));
  }

  const rows = [];
  const seen = new Set();
  const consider = (row, sourceRecord) => {
    const ts = toMs(row.ts);
    if (!Number.isFinite(ts)) { dropped.undated += 1; return; }
    if (ts <= cutoffMs) { dropped.atOrBeforeCutoff += 1; return; }
    if (!matchesProject(sourceRecord, projectKey)) { dropped.otherProject += 1; return; }
    if (sourceRecord && sourceRecord.id != null && training.has(String(sourceRecord.id))) { dropped.trainingId += 1; return; }
    row.digest = rowDigest(row);
    if (seen.has(row.digest)) { dropped.duplicate += 1; return; }
    seen.add(row.digest);
    rows.push(row);
  };

  for (const e of feedbackEntries) {
    if (!e) continue;
    const negative = apg().isNegative(e);
    if (!negative && !isPositive(e)) continue;
    if (negative && apg().extractPatternKey(e) !== key) continue; // other mistakes are other rules' business
    const call = feedbackCall(e);
    if (!call) { dropped.noAction += 1; continue; }
    consider({ label: negative ? 'bad' : 'good', source: negative ? 'thumbs-down' : 'thumbs-up', ts: e.timestamp, ...call }, e);
  }
  for (const e of auditEntries) {
    if (!e || e.decision !== 'allow' || !e.toolName) continue;
    const call = { toolName: e.toolName, toolInput: e.toolInput || {} };
    if (badSignatures.has(callSignature(call))) { dropped.unlabeledBad += 1; continue; }
    consider({ label: 'good', source: 'allowed-call', ts: e.timestamp, ...call }, e);
  }
  rows.sort((a, b) => toMs(a.ts) - toMs(b.ts));
  return { rows, cutoff: new Date(cutoffMs).toISOString(), patternKey: key, dropped, valid: true };
}

function predictBlock(gate, row) {
  const { matchesGate } = require('./gates-engine');
  try {
    return Boolean(matchesGate({ ...gate, action: 'block' }, row.toolName, row.toolInput || {}, { projectKey: gate.projectKey }));
  } catch {
    return false; // a pattern that throws never counts as a catch
  }
}

function ratio(num, den) {
  return den > 0 ? num / den : null;
}

// F1 of one class. No members of the class: undefined (null). Members but none predicted: 0.
function f1(precision, recall) {
  if (recall == null) return null;
  if (precision == null || precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

function round(x) {
  return x == null ? null : Number(x.toFixed(4));
}

function metricsFromCounts({ tp, fn, fp, tn }) {
  const recall = ratio(tp, tp + fn);
  const precision = ratio(tp, tp + fp);
  const falseBlockRate = ratio(fp, fp + tn);
  const allowRecall = ratio(tn, tn + fp);
  const allowPrecision = ratio(tn, tn + fn);
  const f1Block = f1(precision, recall);
  const f1Allow = f1(allowPrecision, allowRecall);
  const macroF1 = f1Block != null && f1Allow != null ? (f1Block + f1Allow) / 2 : null;
  const upper = apg().falseFireUpperBound(fp, fp + tn);
  return {
    recall: round(recall),
    precision: round(precision),
    falseBlockRate: round(falseBlockRate),
    falseBlockUpper95: round(upper),
    f1Block: round(f1Block),
    f1Allow: round(f1Allow),
    macroF1: round(macroF1),
    accuracyNotUsed: round(ratio(tp + tn, tp + fn + fp + tn)),
  };
}

function score(gate, rows) {
  const counts = { tp: 0, fn: 0, fp: 0, tn: 0 };
  const predictions = [];
  for (const row of rows) {
    const blocked = predictBlock(gate, row);
    if (row.label === 'bad') counts[blocked ? 'tp' : 'fn'] += 1;
    else counts[blocked ? 'fp' : 'tn'] += 1;
    predictions.push({ digest: row.digest, label: row.label, blocked });
  }
  return { counts, predictions };
}

function decide(counts, metrics, thresholds) {
  const positives = counts.tp + counts.fn;
  const negatives = counts.fp + counts.tn;
  const reasons = [];
  if (positives < thresholds.minHeldOutPositives) reasons.push(`only ${positives} later repeat(s) of the mistake, need ${thresholds.minHeldOutPositives}`);
  if (negatives < thresholds.minHeldOutNegatives) reasons.push(`only ${negatives} later known-good action(s), need ${thresholds.minHeldOutNegatives}`);
  if (reasons.length) return { verdict: 'insufficient-data', reasons };
  if (metrics.recall < thresholds.minRecall) reasons.push(`recall ${metrics.recall} below ${thresholds.minRecall}`);
  if (metrics.falseBlockRate > thresholds.maxFalseBlockRate) reasons.push(`false-block rate ${metrics.falseBlockRate} above ${thresholds.maxFalseBlockRate}`);
  if (metrics.macroF1 == null || metrics.macroF1 < thresholds.minMacroF1) reasons.push(`macro-F1 ${metrics.macroF1} below ${thresholds.minMacroF1}`);
  return reasons.length ? { verdict: 'fail', reasons } : { verdict: 'pass', reasons: [] };
}

function datasetDigest(rows) {
  return crypto.createHash('sha256').update(rows.map((r) => r.digest + ':' + r.label).join('\n')).digest('hex').slice(0, 16);
}

// The scorer: split, replay, measure, decide. Its output is a claim the auditor checks.
function runReplayAudit({ gate, patternKey, cutoff, feedbackEntries, auditEntries, trainingIds, thresholds: overrides, env } = {}) {
  const thresholds = resolveThresholds(overrides, env);
  const dataset = buildReplayDataset({ gate, patternKey, cutoff, feedbackEntries, auditEntries, trainingIds });
  if (!dataset.valid) {
    return { claim: { verdict: 'insufficient-data', reasons: [dataset.reason], cutoff: null, counts: { tp: 0, fn: 0, fp: 0, tn: 0 }, metrics: metricsFromCounts({ tp: 0, fn: 0, fp: 0, tn: 0 }), thresholds, dropped: dataset.dropped, predictions: [] }, dataset };
  }
  const { counts, predictions } = score(gate, dataset.rows);
  const metrics = metricsFromCounts(counts);
  const { verdict, reasons } = decide(counts, metrics, thresholds);
  return {
    claim: {
      verdict,
      reasons,
      cutoff: dataset.cutoff,
      patternKey: dataset.patternKey,
      heldOut: { positives: counts.tp + counts.fn, negatives: counts.fp + counts.tn },
      counts,
      metrics,
      thresholds,
      dropped: dataset.dropped,
      datasetDigest: datasetDigest(dataset.rows),
      predictions,
    },
    dataset,
  };
}

// The auditor: never trusts the claim. It re-executes every row through matchesGate, rebuilds
// the confusion matrix and the metrics, re-checks the split, and lists every disagreement.
function verifyReplayAudit(claim, dataset, gate) {
  const problems = [];
  if (!claim || !dataset) return { ok: false, problems: ['missing claim or dataset'] };
  const cutoffMs = toMs(claim.cutoff);
  const rows = dataset.rows || [];
  if (rows.some((r) => !(toMs(r.ts) > cutoffMs))) problems.push('a held-out row is not strictly after the cutoff');
  if (new Set(rows.map((r) => r.digest)).size !== rows.length) problems.push('duplicate held-out rows');
  if (datasetDigest(rows) !== claim.datasetDigest) problems.push('dataset digest differs from the one the scorer used');
  const claimed = new Map((claim.predictions || []).map((p) => [p.digest, p]));
  if (claimed.size !== rows.length) problems.push(`scorer reported ${claimed.size} predictions for ${rows.length} rows`);
  const counts = { tp: 0, fn: 0, fp: 0, tn: 0 };
  for (const row of rows) {
    const blocked = predictBlock(gate, row);
    if (row.label === 'bad') counts[blocked ? 'tp' : 'fn'] += 1;
    else counts[blocked ? 'fp' : 'tn'] += 1;
    const p = claimed.get(row.digest);
    if (!p) problems.push(`no prediction for row ${row.digest}`);
    else if (p.blocked !== blocked || p.label !== row.label) problems.push(`row ${row.digest}: claimed ${p.label}/${p.blocked ? 'block' : 'allow'}, replay gives ${row.label}/${blocked ? 'block' : 'allow'}`);
  }
  for (const k of ['tp', 'fn', 'fp', 'tn']) {
    if ((claim.counts || {})[k] !== counts[k]) problems.push(`${k}: claimed ${(claim.counts || {})[k]}, replay gives ${counts[k]}`);
  }
  const metrics = metricsFromCounts(counts);
  for (const [k, v] of Object.entries(metrics)) {
    if ((claim.metrics || {})[k] !== v) problems.push(`${k}: claimed ${(claim.metrics || {})[k]}, recomputed ${v}`);
  }
  const { verdict } = decide(counts, metrics, claim.thresholds || resolveThresholds());
  if (verdict !== claim.verdict) problems.push(`verdict: claimed ${claim.verdict}, recomputed ${verdict}`);
  return { ok: problems.length === 0, problems, counts, metrics, verdict };
}

// What a gate keeps: no raw commands and no per-row predictions.
function summarize(claim, check) {
  return {
    verdict: check.ok ? claim.verdict : 'audit-mismatch',
    reasons: check.ok ? claim.reasons : check.problems.slice(0, 5),
    cutoff: claim.cutoff,
    heldOut: claim.heldOut,
    counts: claim.counts,
    metrics: claim.metrics,
    thresholds: claim.thresholds,
    dropped: claim.dropped,
    auditorAgreed: check.ok,
    auditedAt: new Date().toISOString(),
  };
}

// One call for the promoter: may this rule block? Anything but a verified pass keeps warn.
function auditPromotion(args) {
  const { claim, dataset } = runReplayAudit(args);
  const check = verifyReplayAudit(claim, dataset, args.gate);
  const summary = summarize(claim, check);
  return { allowBlock: check.ok && claim.verdict === 'pass', summary };
}

function formatReplayReport(results) {
  const list = Array.isArray(results) ? results : [results];
  if (!list.length) return 'No learned rules to audit.';
  const out = ['ThumbGate replay audit (held-out = events after the rule was learned)', ''];
  for (const r of list) {
    const s = r.summary;
    const m = s.metrics;
    const c = s.counts;
    out.push(`${r.gateId}  [${r.action} now]  verdict: ${s.verdict}${s.verdict === 'pass' ? ' -> may block' : ' -> stays warn'}`);
    out.push(`  cutoff ${s.cutoff || 'n/a'}; held-out repeats ${s.heldOut ? s.heldOut.positives : 0}, known-good ${s.heldOut ? s.heldOut.negatives : 0}`);
    out.push(`  confusion  TP ${c.tp}  FN ${c.fn}  FP ${c.fp}  TN ${c.tn}`);
    out.push(`  recall ${m.recall}  precision ${m.precision}  false-block rate ${m.falseBlockRate} (95% upper ${m.falseBlockUpper95})`);
    out.push(`  F1 block ${m.f1Block}  F1 allow ${m.f1Allow}  macro-F1 ${m.macroF1}  (accuracy ${m.accuracyNotUsed}, not used)`);
    const d = s.dropped || {};
    out.push(`  dropped: ${d.atOrBeforeCutoff || 0} before cutoff, ${d.unlabeledBad || 0} thumbs-downed allows, ${d.duplicate || 0} duplicates, ${d.undated || 0} undated, ${d.trainingId || 0} training ids`);
    out.push(`  auditor re-ran ${s.heldOut ? s.heldOut.positives + s.heldOut.negatives : 0} rows: ${s.auditorAgreed ? 'agrees' : 'DISAGREES'}`);
    if (s.reasons && s.reasons.length) out.push(`  why: ${s.reasons.join('; ')}`);
    out.push('');
  }
  return out.join('\n').trimEnd();
}

// Read-only audit of every stored learned rule (CLI). Never edits a gate.
function auditStoredGates(options = {}) {
  const feedbackLogPath = options.feedbackLogPath || path.join(path.dirname(apg().getAutoGatesPath(options)), 'feedback-log.jsonl');
  const dir = path.dirname(feedbackLogPath);
  const feedbackEntries = readJSONL(feedbackLogPath);
  const auditEntries = readJSONL(options.auditTrailPath || path.join(dir, 'audit-trail.jsonl'));
  const data = options.data || apg().loadAutoGates({ ...options, feedbackDir: dir }, false); // no migration: read-only
  return (data.gates || [])
    .filter((g) => g && gatePatternKey(g) && (!options.gateId || g.id === options.gateId))
    .map((gate) => {
      // Reuse the cutoff the promotion audit used, so the report can reproduce its verdict.
      const cutoff = (gate.replayAudit && gate.replayAudit.cutoff) || gate.promotedAt;
      const { summary } = auditPromotion({ gate, cutoff, feedbackEntries, auditEntries, thresholds: options.thresholds, env: options.env });
      return { gateId: gate.id, action: gate.action, summary };
    });
}

function runCli(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const gateId = (argv.find((a) => a.startsWith('--gate=')) || '').split('=')[1] || undefined;
  const feedbackLogPath = argv.find((a) => !a.startsWith('--'));
  const rows = auditStoredGates({ gateId, ...(feedbackLogPath ? { feedbackLogPath } : {}) });
  console.log(json ? JSON.stringify(rows, null, 2) : formatReplayReport(rows));
  return 0;
}

if (require.main === module) {
  try { process.exitCode = runCli(); } catch (err) { console.error('rule-replay-auditor error:', err.message); process.exit(1); }
}

module.exports = {
  DEFAULT_THRESHOLDS,
  isReplayAuditEnabled,
  resolveThresholds,
  buildReplayDataset,
  metricsFromCounts,
  runReplayAudit,
  verifyReplayAudit,
  auditPromotion,
  auditStoredGates,
  formatReplayReport,
  gatePatternKey,
  runCli,
};
