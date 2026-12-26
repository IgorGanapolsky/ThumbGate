#!/usr/bin/env node
'use strict';

/**
 * Honest feedback-loop progress computed strictly from real local data:
 * - lessonsTaught: real error/learning lessons in local memory-log.jsonl
 * - repeatsBlocked: real deny/block gate decisions in local audit-trail.jsonl
 * - cleanStreak: consecutive real allow decisions in audit-trail.jsonl since
 *   the latest human thumbs-down (resets to 0 on a human thumbs-down)
 * No fake scores, XP, multipliers, or fabricated numbers.
 */

const fs = require('node:fs');
const path = require('node:path');
const { NON_HUMAN_TAGS, isCountedPersonFeedback } = require('./human-feedback');
const { DEFAULT_JSONL_TAIL_BYTES, DEFAULT_JSONL_TAIL_ENTRIES, readTextTail } = require('./fs-utils');
const { resolveAllEffects } = require('./statusline-effects');

function parseTimestampMs(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.timestamp || entry.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const parsed = Date.parse(String(raw || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSignal(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = String(entry.signal || entry.feedback || '').trim().toLowerCase();
  if (raw === 'positive' || raw === 'up' || raw === 'thumbs_up') return 'up';
  if (raw === 'negative' || raw === 'down' || raw === 'thumbs_down') return 'down';
  return null;
}

function isHumanDownFeedback(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || normalizeSignal(entry) !== 'down') return false;
  if (options.trustHumanFeedback) return true;
  const tags = Array.isArray(entry.tags) ? entry.tags.map((t) => String(t).trim().toLowerCase()) : [];
  if (tags.includes('audit-trail') || tags.some((t) => NON_HUMAN_TAGS.has(t))) return false;
  const source = String(entry.memorySource || entry.source || '').trim().toLowerCase();
  if (NON_HUMAN_TAGS.has(source)) return false;
  const origin = String(entry.reviewOrigin || '').trim().toLowerCase();
  if (!origin) return true;
  return isCountedPersonFeedback(entry, { includeLegacyHostedMcp: Boolean(options.includeLegacyHostedMcp) });
}

function readJsonlBounded(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_JSONL_TAIL_BYTES;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : DEFAULT_JSONL_TAIL_ENTRIES;
  let text = '';
  try { text = readTextTail(filePath, maxBytes).text; } catch (_) { return []; }
  if (!text || !text.trim()) return [];
  const lines = text.split('\n');
  const rows = [];
  for (let i = Math.max(0, lines.length - maxEntries); i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch (_) { /* skip damaged tail line */ }
  }
  return rows;
}

function dedupeRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.id) {
      const key = String(row.id);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(row);
  }
  return out;
}

function computeThumbProgress({
  memoryEntries = [],
  auditEntries = [],
  feedbackEntries = [],
  gateStatsBlocked = 0,
  trustHumanFeedback = false,
  includeLegacyHostedMcp = false,
} = {}) {
  let errorLessons = 0;
  let learningLessons = 0;
  for (const m of dedupeRows(memoryEntries)) {
    if (m.category === 'error') errorLessons += 1;
    else if (m.category === 'learning') learningLessons += 1;
  }
  const lessonsTaught = errorLessons + learningLessons;

  let auditBlocked = 0;
  let cleanActionsTotal = 0;
  const timeline = [];
  for (const row of dedupeRows(auditEntries)) {
    const decision = String(row.decision || '').trim().toLowerCase();
    if (decision === 'deny' || decision === 'block') {
      auditBlocked += 1;
    } else if (decision === 'allow') {
      cleanActionsTotal += 1;
      const at = parseTimestampMs(row);
      if (at !== null) timeline.push({ at, kind: 'clean' });
    }
  }

  let humanThumbsDown = 0;
  let unplacedDown = false;
  for (const row of dedupeRows(feedbackEntries)) {
    if (!isHumanDownFeedback(row, { trustHumanFeedback, includeLegacyHostedMcp })) continue;
    humanThumbsDown += 1;
    const at = parseTimestampMs(row);
    if (at !== null) timeline.push({ at, kind: 'down' });
    else unplacedDown = true;
  }

  // Chronological order; equal-ms tie puts 'clean' before 'down' so thumbs-down resets.
  timeline.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.kind === b.kind ? 0 : a.kind === 'clean' ? -1 : 1));

  let cleanStreak = 0;
  let bestStreak = 0;
  let lastResetAt = null;
  for (const event of timeline) {
    if (event.kind === 'clean') {
      cleanStreak += 1;
      if (cleanStreak > bestStreak) bestStreak = cleanStreak;
    } else {
      cleanStreak = 0;
      lastResetAt = new Date(event.at).toISOString();
    }
  }
  if (unplacedDown && timeline.length === 0) cleanStreak = 0;

  const fallbackBlocked = Number.isFinite(Number(gateStatsBlocked)) && Number(gateStatsBlocked) > 0
    ? Math.floor(Number(gateStatsBlocked)) : 0;
  const repeatsBlocked = Math.max(auditBlocked, fallbackBlocked);
  const hasData = lessonsTaught > 0 || repeatsBlocked > 0 || cleanStreak > 0 || cleanActionsTotal > 0 || humanThumbsDown > 0;

  return {
    lessonsTaught,
    errorLessons,
    learningLessons,
    repeatsBlocked,
    cleanStreak,
    bestStreak,
    cleanActionsTotal,
    humanThumbsDown,
    lastResetAt,
    hasData,
    source: 'local-data',
  };
}

function plural(n, singular, pluralWord) {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

function formatProgressStatusLine(progress, options = {}) {
  if (!progress || typeof progress !== 'object') return '';
  const lessonsTaught = Number(progress.lessonsTaught) || 0;
  const repeatsBlocked = Number(progress.repeatsBlocked) || 0;
  const cleanStreak = Number(progress.cleanStreak) || 0;
  if (!options.includeEmpty && lessonsTaught === 0 && repeatsBlocked === 0 && cleanStreak === 0) return '';
  return `Feedback loop: ${plural(lessonsTaught, 'lesson', 'lessons')} taught · ${plural(repeatsBlocked, 'repeat', 'repeats')} blocked · ${cleanStreak} clean streak`;
}

function computeLocalProjectThumbProgress(options = {}) {
  const env = options.env || process.env;
  const { collectHumanRows } = require('./statusline-human-counts');
  const { rows: humanRows, injectionDirs } = collectHumanRows(options);
  const dirs = Array.isArray(injectionDirs) ? injectionDirs : [];
  const memoryEntries = [];
  const auditEntries = [];
  let gateStatsBlocked = 0;

  for (const dir of new Set(dirs.map((d) => path.resolve(d)))) {
    memoryEntries.push(...readJsonlBounded(path.join(dir, 'memory-log.jsonl'), { maxBytes: 1024 * 1024 }));
    auditEntries.push(...readJsonlBounded(path.join(dir, 'audit-trail.jsonl'), { maxBytes: 1024 * 1024 }));
    try {
      const statsPath = path.join(dir, 'gate-stats.json');
      if (fs.existsSync(statsPath)) {
        const blocked = Number((JSON.parse(fs.readFileSync(statsPath, 'utf8')) || {}).blocked) || 0;
        if (blocked > gateStatsBlocked) gateStatsBlocked = blocked;
      }
    } catch (_) { /* ignore unreadable gate-stats.json */ }
  }

  return computeThumbProgress({ memoryEntries, auditEntries, feedbackEntries: humanRows, gateStatsBlocked, trustHumanFeedback: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  try {
    const args = process.argv.slice(2);
    const lineMode = args.includes('--line') || args.includes('--statusline');
    const env = process.env;
    const effects = resolveAllEffects(env);
    if (lineMode && !effects.statusProgress) process.exit(0);
    const progress = computeLocalProjectThumbProgress({ cwd: process.cwd(), env });
    if (lineMode) {
      const line = formatProgressStatusLine(progress);
      if (line) process.stdout.write(`${line}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ ...progress, effects, line: formatProgressStatusLine(progress) })}\n`);
    }
  } catch (_) {
    process.exit(0);
  }
}

module.exports = { computeThumbProgress, computeLocalProjectThumbProgress, formatProgressStatusLine, isHumanDownFeedback };
