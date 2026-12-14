'use strict';

// Lessons that survive compaction.
//
// ThumbGate shows lessons as <system-reminder> blocks inside the conversation (prompt-lessons.js). When Claude Code
// compacts a long session, those blocks are summarized away with everything else, and the agent can repeat a mistake
// it was warned about an hour earlier. Anthropic's memory guidance makes the same point: compaction keeps the active
// context small, and anything that must outlive the summary has to live outside it.
//
// Claude Code runs SessionStart again right after a compaction, with `"source": "compact"` on stdin. On that run
// `thumbgate session-start` calls carryoverReminder(), which re-shows the lessons this session already saw (read from
// lesson-injections.jsonl by session id), newest first. Nothing new is learned or logged, so lesson-effect counts
// stay honest. THUMBGATE_COMPACT_CARRYOVER=0 turns it off.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_LIMIT = 5;
const TAIL_BYTES = 2 * 1024 * 1024;

function readTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Lesson ids shown in this session, newest first, without repeats. */
function sessionLessonIds(feedbackDir, sessionId) {
  if (!sessionId) return [];
  const { INJECTION_LOG } = require('./prompt-lessons');
  const ids = [];
  const lines = readTail(path.join(feedbackDir, INJECTION_LOG)).split('\n').filter(Boolean).reverse();
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    // A held-out row was logged for the lesson-worth experiment but never shown; carrying it would leak into the control arm.
    if (row && row.sessionId === sessionId && row.lessonId && row.heldOut !== true && !ids.includes(row.lessonId)) ids.push(row.lessonId);
  }
  return ids;
}

function carryoverLessons({ feedbackDir, sessionId, rows, limit = DEFAULT_LIMIT } = {}) {
  const ids = sessionLessonIds(feedbackDir, sessionId);
  if (ids.length === 0) return [];
  const byId = new Map();
  for (const row of rows || []) if (row && row.id) byId.set(String(row.id), row);
  const out = [];
  for (const id of ids) {
    const lesson = byId.get(id);
    // A lesson voted down or demoted since it was shown is not worth carrying.
    if (!lesson || lesson.demoted === true || Number(lesson.downVotes || 0) > Number(lesson.upVotes || 0)) continue;
    out.push(lesson);
    if (out.length >= limit) break;
  }
  return out;
}

function formatCarryover(lessons) {
  if (!lessons || lessons.length === 0) return [];
  const { formatPromptReminder } = require('./prompt-lessons');
  const body = formatPromptReminder(lessons).split('\n').slice(2, -1);
  return ['ThumbGate lessons shown earlier in this session (re-shown because the conversation was compacted):', ...body];
}

/** Reminder lines for a SessionStart hook run, or [] when it is not a post-compaction run. */
function carryoverReminder({ hookInput, cwd = process.cwd(), env = process.env } = {}) {
  if (env.THUMBGATE_COMPACT_CARRYOVER === '0') return [];
  if (!hookInput || hookInput.source !== 'compact') return [];
  const sessionId = String(hookInput.session_id || hookInput.sessionId || '');
  if (!sessionId) return [];
  const { resolveFeedbackDir } = require('./feedback-paths');
  const dir = resolveFeedbackDir({ cwd: hookInput.cwd || cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  // No project filter: the ids come from this session's own injection log, so they were scoped when first shown.
  const rows = require('./project-catalog').readProjectRows(dir, 'memory-log.jsonl');
  return formatCarryover(carryoverLessons({ feedbackDir: dir, sessionId, rows }));
}

/** Parse a hook's stdin JSON; anything else (a TTY, plain text, nothing) gives null. */
function readHookInput(stdinText) {
  if (!stdinText || !String(stdinText).trim()) return null;
  try {
    const parsed = JSON.parse(stdinText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = { DEFAULT_LIMIT, sessionLessonIds, carryoverLessons, formatCarryover, carryoverReminder, readHookInput };
