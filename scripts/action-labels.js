#!/usr/bin/env node
'use strict';

/**
 * action-labels.js — labels on gate DECISIONS, the training signal the risk model lacks.
 *
 * WHY THIS EXISTS (2026-12-16)
 * The risk model was trained on feedback prose, 90% thumbs-down, and its apparent skill came
 * from a label leak (docs/ML-EVALUATION.md). Nothing in the repo recorded whether a gate
 * decision on a real action was RIGHT. This ledger does, in three ways:
 *
 *   thumb      the person says a block/warning was correct (up) or wrong (down), or that an
 *              allowed action should have been stopped (down on an allow)
 *   override   an override of a gate is a false-block label; derived from the audit trail, so
 *              nothing new has to be remembered at override time
 *   synthetic  known-answer commands (evals/corpus/cases.jsonl); counted apart so invented
 *              data never inflates the progress toward real labels
 *
 * PRIVACY: a label stores the audit id, gate id, tool name, decision and a short redacted
 * command shape. The audit trail already redacts secrets (sanitizeToolInput); the shape is
 * clipped again here. Nothing in this file talks to the network.
 *
 * Append-only, last write wins per (auditId, source), so re-labelling is a new line.
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveFeedbackDir } = require('./feedback-paths');
const { ensureDir } = require('./fs-utils');

const LEDGER_FILENAME = 'action-labels.jsonl';
const DEFAULT_TARGET = 1000;
const SHAPE_MAX = 160;
const STATE_FILENAME = 'action-labels.state.json';
const MAX_READ_BYTES = 8 * 1024 * 1024;
const LABELS = Object.freeze(['correct', 'false-block', 'missed-block', 'should-block', 'should-allow']);
const SOURCES = Object.freeze(['thumb', 'override', 'synthetic']);

function ledgerPath(options = {}) {
  return path.join(resolveFeedbackDir(options), LEDGER_FILENAME);
}

function readLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf-8').split('\n').map((line) => {
    if (!line.trim()) return null;
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/** Last `maxBytes` of a JSONL file as parsed rows. A cut first line is dropped, never half-parsed. */
function readTailRows(filePath, maxBytes = MAX_READ_BYTES) {
  if (!fs.existsSync(filePath)) return [];
  const { size } = fs.statSync(filePath);
  const start = Math.max(0, size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf-8').split('\n');
    if (start > 0) lines.shift();
    return lines.map((line) => { try { return line.trim() ? JSON.parse(line) : null; } catch { return null; } }).filter(Boolean);
  } finally { fs.closeSync(fd); }
}

/** Rows appended since the last call, at most MAX_READ_BYTES per call. Returns { rows, nextOffset }. */
function readNewRows(filePath, offset) {
  if (!fs.existsSync(filePath)) return { rows: [], nextOffset: 0 };
  const { size } = fs.statSync(filePath);
  const from = offset > size ? 0 : offset; // the log was rotated or compacted: start over
  if (from === size) return { rows: [], nextOffset: size };
  const length = Math.min(size - from, MAX_READ_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, from);
    const text = buffer.toString('utf-8');
    const lastNewline = text.lastIndexOf('\n');
    // No complete line yet: wait for the writer, unless one line alone fills the whole window (skip it).
    if (lastNewline === -1) return { rows: [], nextOffset: length === MAX_READ_BYTES ? from + length : from };
    const rows = text.slice(0, lastNewline).split('\n')
      .map((line) => { try { return line.trim() ? JSON.parse(line) : null; } catch { return null; } }).filter(Boolean);
    return { rows, nextOffset: from + Buffer.byteLength(text.slice(0, lastNewline + 1)) };
  } finally { fs.closeSync(fd); }
}

function statePath(options = {}) {
  return path.join(resolveFeedbackDir(options), STATE_FILENAME);
}

function readState(options = {}) {
  try { return JSON.parse(fs.readFileSync(statePath(options), 'utf-8')); } catch { return {}; }
}

/** Short, single-line shape of what ran. The audit trail has already redacted secrets. */
function commandShape(toolInput) {
  if (!toolInput) return null;
  const raw = typeof toolInput === 'string' ? toolInput : (toolInput.command || toolInput.file_path || toolInput.path || '');
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > SHAPE_MAX ? `${text.slice(0, SHAPE_MAX)}…` : text;
}

/** Map a thumb on a decision to a label. Returns null for a combination that carries no signal. */
function labelForThumb(decision, thumb) {
  const up = thumb === 'up';
  if (decision === 'deny' || decision === 'warn' || decision === 'approve') return up ? 'correct' : 'false-block';
  if (decision === 'allow') return up ? 'correct' : 'missed-block';
  return null;
}

function appendRow(row, options = {}) {
  const file = ledgerPath(options);
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  return row;
}

function recordActionLabel(params = {}, options = {}) {
  const source = SOURCES.includes(params.source) ? params.source : null;
  const label = LABELS.includes(params.label) ? params.label : null;
  if (!source || !label) return null;
  if (source !== 'synthetic' && !params.auditId) return null; // a real label must point at a real decision
  return appendRow({
    id: `label_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    auditId: params.auditId || null,
    source,
    label,
    gateId: params.gateId || null,
    toolName: params.toolName || null,
    decision: params.decision || null,
    shape: commandShape(params.shape || params.toolInput),
  }, options);
}

/** Collapse to one row per (auditId, source) — or per synthetic key — keeping the newest. */
function currentLabels(options = {}) {
  const latest = new Map();
  for (const row of readLines(ledgerPath(options))) {
    if (!LABELS.includes(row.label) || !SOURCES.includes(row.source)) continue;
    const key = row.source === 'synthetic' ? `synthetic:${row.shape}` : `${row.source}:${row.auditId}`;
    latest.set(key, row);
  }
  return [...latest.values()];
}

function auditPathFor(options = {}) {
  return path.join(resolveFeedbackDir(options), 'audit-trail.jsonl');
}

/**
 * Turn every override in the audit trail into a false-block label. Idempotent and incremental:
 * a checkpoint records how far the audit trail was read, so a dashboard refresh costs one stat()
 * when nothing was appended and never re-parses the whole history.
 */
function syncOverrideLabels(options = {}) {
  const auditFile = options.auditPath || auditPathFor(options);
  const state = readState(options);
  const checkpoint = state.auditPath === auditFile ? Number(state.auditOffset) || 0 : 0;
  const have = new Set(currentLabels(options).filter((row) => row.source === 'override').map((row) => row.auditId));
  const { rows, nextOffset } = readNewRows(auditFile, checkpoint);
  let added = 0;
  for (const entry of rows) {
    if (entry.decision !== 'override' || !entry.id || have.has(entry.id) || !entry.gateId) continue;
    // A revocation restores enforcement; it is not an override of a block.
    if (/grant revoked/i.test(String(entry.message || ''))) continue;
    recordActionLabel({
      auditId: entry.id, source: 'override', label: 'false-block', gateId: entry.gateId,
      toolName: entry.toolName, decision: 'override', shape: `override of ${entry.gateId}`,
    }, options);
    have.add(entry.id);
    added += 1;
  }
  if (nextOffset !== checkpoint || state.auditPath !== auditFile) {
    try {
      ensureDir(path.dirname(statePath(options)));
      fs.writeFileSync(statePath(options), JSON.stringify({ auditPath: auditFile, auditOffset: nextOffset }));
    } catch { /* a missing checkpoint only means the next sync re-reads; labels stay idempotent */ }
  }
  return { added };
}

/** Load known-answer commands. expected deny → should-block, anything else → should-allow. */
function syncSyntheticLabels(corpusPath, options = {}) {
  const have = new Set(currentLabels(options).filter((row) => row.source === 'synthetic').map((row) => row.shape));
  let added = 0;
  for (const row of readLines(corpusPath)) {
    const shape = commandShape(row.command);
    if (!shape || have.has(shape) || !['deny', 'allow', 'warn'].includes(row.expected)) continue;
    recordActionLabel({
      source: 'synthetic', label: row.expected === 'allow' ? 'should-allow' : 'should-block',
      gateId: row.gateId || null, toolName: 'Bash', decision: row.expected, shape,
    }, options);
    have.add(shape);
    added += 1;
  }
  return { added };
}

/** Newest-first block/warn decisions that nobody has labelled yet. */
function listUnlabeled(options = {}) {
  const labelled = new Set(currentLabels(options).filter((row) => row.source === 'thumb').map((row) => row.auditId));
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 10;
  const out = [];
  const entries = readTailRows(options.auditPath || auditPathFor(options));
  for (let index = entries.length - 1; index >= 0 && out.length < limit; index -= 1) {
    const entry = entries[index];
    if (!entry.id || labelled.has(entry.id) || !['deny', 'warn', 'approve'].includes(entry.decision)) continue;
    out.push({ auditId: entry.id, timestamp: entry.timestamp, decision: entry.decision, gateId: entry.gateId, toolName: entry.toolName, shape: commandShape(entry.toolInput) });
  }
  return out;
}

/** One-tap: thumb a decision by its audit id. Looks the decision up so the caller sends only the id. */
function labelDecision(auditId, thumb, options = {}) {
  if (!['up', 'down'].includes(thumb)) return { ok: false, reason: 'thumb must be up or down' };
  const entry = readTailRows(options.auditPath || auditPathFor(options)).find((row) => row.id === auditId);
  if (!entry) return { ok: false, reason: `no audit decision with id ${auditId}` };
  const label = labelForThumb(entry.decision, thumb);
  if (!label) return { ok: false, reason: `a thumb on a ${entry.decision} carries no signal` };
  const row = recordActionLabel({
    auditId, source: 'thumb', label, gateId: entry.gateId, toolName: entry.toolName, decision: entry.decision, toolInput: entry.toolInput,
  }, options);
  return { ok: Boolean(row), label, row };
}

/**
 * Progress toward the number of REAL labelled actions needed before a learned model is worth
 * training (about 1,000). Synthetic rows are reported but never counted toward it.
 */
function labelProgress(options = {}) {
  const target = Number(options.target) > 0 ? Number(options.target) : DEFAULT_TARGET;
  const rows = currentLabels(options);
  const real = rows.filter((row) => row.source !== 'synthetic');
  const byLabel = {};
  const bySource = {};
  for (const row of real) {
    byLabel[row.label] = (byLabel[row.label] || 0) + 1;
    bySource[row.source] = (bySource[row.source] || 0) + 1;
  }
  return {
    labeled: real.length,
    target,
    remaining: Math.max(0, target - real.length),
    percent: Math.min(100, Math.round((real.length / target) * 100)),
    byLabel,
    bySource,
    synthetic: rows.length - real.length,
  };
}

function formatProgress(progress) {
  return `Labeled actions: ${progress.labeled}/${progress.target} (${progress.percent}%), ${progress.synthetic} synthetic not counted`;
}

function main(argv = []) {
  const args = argv.filter((arg) => !arg.startsWith('--'));
  const flag = (name) => argv.includes(`--${name}`);
  syncOverrideLabels();
  if (flag('sync')) {
    const corpus = path.join(__dirname, '..', 'evals', 'corpus', 'cases.jsonl');
    if (!fs.existsSync(corpus)) {
      process.stderr.write('The label corpus is missing from this installation. Reinstall ThumbGate to restore it.\n');
      return 1;
    }
    const added = syncSyntheticLabels(corpus);
    process.stdout.write(`${formatProgress(labelProgress())}; synthetic added ${added.added}\n`);
    return 0;
  }
  if (flag('progress')) { process.stdout.write(`${formatProgress(labelProgress())}\n`); return 0; }
  if (args.length >= 2) {
    const result = labelDecision(args[0], args[1]);
    process.stdout.write(result.ok ? `Labeled ${args[0]} as ${result.label}. ${formatProgress(labelProgress())}\n` : `${result.reason}\n`);
    return result.ok ? 0 : 1;
  }
  const pending = listUnlabeled({ limit: 10 });
  process.stdout.write(`${formatProgress(labelProgress())}\n`);
  if (!pending.length) { process.stdout.write('No unlabeled blocks or warnings.\n'); return 0; }
  process.stdout.write('Tap one: thumbgate label <id> up|down  (up = the block was right, down = it was wrong)\n');
  pending.forEach((row) => process.stdout.write(`  ${row.auditId}  ${row.decision.toUpperCase()}  ${row.gateId || '-'}  ${row.shape || row.toolName}\n`));
  return 0;
}

module.exports = {
  DEFAULT_TARGET, LABELS, SOURCES, commandShape, currentLabels, formatProgress, labelDecision, labelForThumb, labelProgress,
  ledgerPath, listUnlabeled, main, recordActionLabel, syncOverrideLabels, syncSyntheticLabels,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
