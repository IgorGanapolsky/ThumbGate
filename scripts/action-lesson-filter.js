'use strict';

// Lessons shown before a tool call must be about that call (Igor, 2 Dec 2026: "It just pasted the same three
// warnings before I wrote a text file, warnings about the status band and a Teams message to Jason. When
// everything gets a warning, I learn to skim them."). The recent-mistakes and recurring-rules blocks used to be
// pasted on every call whatever it did; now each line must share a file, command term or two meaningful words
// with the call (lesson-hook-relevance.lessonSharesAction), and all lesson blocks together show at most
// MAX_LESSONS_PER_CALL lines.

const MAX_LESSONS_PER_CALL = 2;

function actionContextOf(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return String(toolName || '');
  const parts = [toolName];
  for (const key of ['command', 'file_path', 'path', 'url', 'description', 'pattern', 'prompt']) {
    if (toolInput[key] != null) parts.push(String(toolInput[key]).slice(0, 400));
  }
  for (const key of ['content', 'new_string']) {
    if (toolInput[key] != null) parts.push(String(toolInput[key]).slice(0, 600));
  }
  return parts.filter(Boolean).join(' ');
}

/** Does this lesson text (plus tags) fit the tool call? With no tool call, everything fits (old callers). */
function fitsAction(text, { toolName, toolInput, tags } = {}) {
  if (!toolName) return true;
  const { lessonSharesAction } = require('./lesson-hook-relevance');
  return lessonSharesAction({ title: String(text || ''), tags: Array.isArray(tags) ? tags : [] }, {
    toolName,
    actionContext: actionContextOf(toolName, toolInput),
  });
}

const BULLET = /^\s{2}[•-]\s/;

/** Lesson lines in a context block. */
function countLessons(block) {
  return String(block || '').split('\n').filter((line) => BULLET.test(line)).length;
}

/**
 * Keep at most `max` lesson lines across the blocks, in order (the call-matched block first), dropping a
 * block's header when none of its lines survive. Non-lesson text passes unchanged.
 */
function capLessonBlocks(blocks, max = MAX_LESSONS_PER_CALL) {
  let left = max;
  return blocks.map((block) => {
    if (!block || typeof block !== 'string') return block;
    const out = [];
    let header = null;
    let kept = 0;
    let dropping = false;
    for (const line of block.split('\n')) {
      if (BULLET.test(line)) {
        dropping = left <= 0;
        if (!dropping) { if (header !== null && !out.includes(header)) out.push(header); out.push(line); left -= 1; kept += 1; }
      } else if (/^\s{4}/.test(line)) {
        if (!dropping) out.push(line); // the "→ advice" line under a kept bullet
      } else if (!line.trim()) {
        header = null;
      } else {
        header = line;
        dropping = false;
      }
    }
    if (!kept) return countLessons(block) ? null : block;
    return out.join('\n');
  });
}

module.exports = { MAX_LESSONS_PER_CALL, actionContextOf, fitsAction, countLessons, capLessonBlocks };
