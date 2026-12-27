#!/usr/bin/env node
'use strict';

/**
 * Honest feedback-loop progress computed strictly from real local data:
 * - lessonsTaught: real error/learning lessons in local memory-log.jsonl
 * - repeatsBlocked: real deny/block decisions that came after a human thumbs-down
 *   about the same command or file (joined to that earlier correction)
 * - actionsBlocked: every real deny/block decision; unjoinedBlocked is the part
 *   not tied to an earlier human correction, labeled "actions blocked"
 * - cleanStreak: consecutive real allow decisions in audit-trail.jsonl since
 *   the latest human thumbs-down, deny, or block (warnings are not counted as clean)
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

function normalizeActionText(value) {
  if (typeof value !== 'string') return '';
  // audit-trail.js keeps 200 chars and appends '...'; compare on the kept prefix.
  // Case and whitespace inside quotes stay significant: different case or quoted spacing can name another target.
  let out = '';
  let quote = '';
  for (const ch of value.replace(/\.\.\.$/, '').trim()) {
    if (quote) { out += ch; if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") { quote = ch; out += ch; } else if (/\s/.test(ch)) { if (!out.endsWith(' ')) out += ' '; } else out += ch;
  }
  return out;
}

function actionKeysFromInput(input) {
  const keys = [];
  if (!input || typeof input !== 'object') return keys;
  for (const field of ['command', 'file_path', 'path', 'notebook_path']) {
    const text = normalizeActionText(input[field]);
    if (text) keys.push(`${field === 'command' ? 'cmd' : 'file'}:${text}`);
  }
  return keys;
}

// The action a human thumbs-down was about, as recorded on the feedback row (lastAction) or a lesson (command/file).
function correctionActionKeys(row) {
  const keys = [];
  const last = row && typeof row.lastAction === 'object' ? row.lastAction : null;
  if (last) {
    const cmd = normalizeActionText(last.command);
    if (cmd) keys.push(`cmd:${cmd}`);
    const input = normalizeActionText(last.input);
    if (input) keys.push(`cmd:${input}`);
    const file = normalizeActionText(last.file);
    if (file) keys.push(`file:${file}`);
  }
  for (const field of ['command', 'action']) {
    const text = normalizeActionText(row && row[field]);
    if (text) keys.push(`cmd:${text}`);
  }
  return keys;
}

function computeThumbProgress({
  memoryEntries = [],
  auditEntries = [],
  feedbackEntries = [],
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

  // Human thumbs-down corrections, placed in time, with the action each one was about.
  const projectOf = (row) => String((row && (row.projectKey || row.projectId)) || '');
  const corrections = [];
  let humanThumbsDown = 0;
  let unplacedDown = false;
  const timeline = [];
  for (const row of dedupeRows(feedbackEntries)) {
    if (!isHumanDownFeedback(row, { trustHumanFeedback, includeLegacyHostedMcp })) continue;
    humanThumbsDown += 1;
    const at = parseTimestampMs(row);
    if (at !== null) {
      timeline.push({ at, kind: 'reset' });
      corrections.push({ at, keys: new Set(correctionActionKeys(row)), project: projectOf(row) });
    } else unplacedDown = true;
  }

  let actionsBlocked = 0;
  let actionsWarned = 0;
  let repeatsBlocked = 0;
  let cleanActionsTotal = 0;
  const blocks = [];
  // The engine may log an allow that the security baseline then denies or asks about; only the final outcome counts.
  const auditRows = dedupeRows(auditEntries);
  const superseded = new Set();
  auditRows.forEach((row, i) => {
    if (row.source !== 'security-baseline' || !/^(deny|block|ask)$/.test(String(row.decision || '').trim().toLowerCase())) return;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = auditRows[j];
      if (prev.source === 'security-baseline' || (row.sessionId && prev.sessionId && row.sessionId !== prev.sessionId)) continue;
      if (String(prev.decision || '').trim().toLowerCase() === 'allow') superseded.add(prev);
      break;
    }
  });
  for (const row of auditRows) {
    if (superseded.has(row)) continue;
    const decision = String(row.decision || '').trim().toLowerCase();
    const at = parseTimestampMs(row);
    if (decision === 'deny' || decision === 'block') {
      actionsBlocked += 1;
      blocks.push({ at, keys: actionKeysFromInput(row.toolInput), project: projectOf(row) });
      // A deny or block is not a clean action: it ends the current clean streak.
      if (at !== null) timeline.push({ at, kind: 'reset' });
    } else if (decision === 'warn') {
      actionsWarned += 1;
      // A warning means a rule matched, so the action was not clean; the call still ran, so it does not reset.
    } else if (decision === 'allow') {
      cleanActionsTotal += 1;
      if (at !== null) timeline.push({ at, kind: 'clean' });
    }
  }

  // A repeat blocked is a deny/block that happened after a human thumbs-down about the same command or file.
  // Blocks that cannot be joined to such a correction are only reported as actionsBlocked.
  for (const block of blocks) {
    if (block.at === null || block.keys.length === 0) continue;
    const joined = corrections.some((c) => c.at < block.at && (!c.project || !block.project || c.project === block.project) && block.keys.some((k) => c.keys.has(k)));
    if (joined) repeatsBlocked += 1;
  }
  const unjoinedBlocked = actionsBlocked - repeatsBlocked;

  // Chronological order; equal-ms tie puts 'clean' before 'reset' so the reset wins.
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

  const hasData = lessonsTaught > 0 || actionsBlocked > 0 || cleanStreak > 0 || cleanActionsTotal > 0 || humanThumbsDown > 0;

  return {
    lessonsTaught,
    errorLessons,
    learningLessons,
    repeatsBlocked,
    actionsBlocked,
    unjoinedBlocked,
    actionsWarned,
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
  const actionsBlocked = Number(progress.actionsBlocked) || 0;
  const cleanStreak = Number(progress.cleanStreak) || 0;
  if (!options.includeEmpty && lessonsTaught === 0 && repeatsBlocked === 0 && actionsBlocked === 0 && cleanStreak === 0) return '';
  const blockedPart = repeatsBlocked > 0 || actionsBlocked === 0
    ? `${plural(repeatsBlocked, 'repeat', 'repeats')} blocked`
    : `${plural(actionsBlocked, 'action', 'actions')} blocked`;
  return `Feedback loop: ${plural(lessonsTaught, 'lesson', 'lessons')} taught · ${blockedPart} · ${cleanStreak} clean streak`;
}

function projectRowFilter(options, collected) {
  const env = options.env || process.env;
  const { resolveProjectDir, getHomeDir } = require('./feedback-paths');
  const { projectForRecord, hash } = require('./project-identity');
  const projectDir = path.resolve(collected.projectDir || resolveProjectDir({ cwd: options.cwd || process.cwd(), env, projectDir: options.projectDir }));
  const projectLocalDir = path.resolve(projectDir, '.thumbgate');
  const globalDir = path.resolve(path.join(getHomeDir({ env }), '.thumbgate'));
  const projectKey = collected.projectKey;
  const aliasKey = `legacy_${hash(path.basename(projectDir))}`;
  return (dir, row) => {
    const resolved = path.resolve(dir);
    const insideProject = resolved === projectLocalDir || resolved.startsWith(`${projectDir}${path.sep}`);
    if (insideProject && resolved !== globalDir) return true;
    let key = row && row.projectKey;
    try { key = projectForRecord(row).projectKey || key; } catch (_) { /* keep recorded key */ }
    return Boolean(projectKey) && (key === projectKey || key === aliasKey);
  };
}

function computeLocalProjectThumbProgress(options = {}) {
  const env = options.env || process.env;
  const collected = require('./statusline-human-counts').collectHumanRows(options);
  const { rows: humanRows, injectionDirs } = collected;
  const dirs = [...(Array.isArray(injectionDirs) ? injectionDirs : []), path.join(require('./feedback-paths').getHomeDir({ env }), '.thumbgate')];
  const belongs = projectRowFilter(options, collected);
  const memoryEntries = [];
  const auditEntries = [];
  for (const dir of new Set(dirs.map((d) => path.resolve(d)))) {
    memoryEntries.push(...readJsonlBounded(path.join(dir, 'memory-log.jsonl'), { maxBytes: 1024 * 1024 }).filter((row) => belongs(dir, row)));
    auditEntries.push(...readJsonlBounded(path.join(dir, 'audit-trail.jsonl'), { maxBytes: 1024 * 1024 }).filter((row) => belongs(dir, row)));
  }

  return computeThumbProgress({ memoryEntries, auditEntries, feedbackEntries: humanRows, trustHumanFeedback: true });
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
