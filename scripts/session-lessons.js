'use strict';

// Lessons shown at session start: the 3 most recent mistakes the person corrected, in plain words, so the agent
// has them before the first action and does not need to know to look them up.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LESSONS = 3;
const MAX_CHARS = 200;

function clip(text, max = MAX_CHARS) {
  const t = String(text || '').replace(/^\s*(?:MISTAKE|SUCCESS)\s*:\s*/i, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}...` : t;
}

function readTail(file, maxLines = 300) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-maxLines).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

// The fix lives in the stored content as "How to avoid: ..." when the lesson came from the feedback pipeline.
function fixOf(row) {
  const direct = row.whatToChange || row.howToAvoid;
  if (direct) return clip(direct);
  const match = String(row.content || '').match(/How to avoid:\s*([^\n]+)/i);
  return match ? clip(match[1]) : '';
}

// Same eligibility the normal lesson lookup applies: the active project, and nothing retired or voted down.
function eligible(rows, cwd) {
  try {
    const { selectRetrievalMemories } = require('./lesson-retrieval');
    return selectRetrievalMemories(rows, { cwd });
  } catch {
    return rows.filter((row) => row.demoted !== true && Number(row.downVotes || 0) <= Number(row.upVotes || 0));
  }
}

function sessionLessonLines(feedbackDir, { max = MAX_LESSONS, cwd } = {}) {
  if (!feedbackDir) return [];
  const errors = readTail(path.join(feedbackDir, 'memory-log.jsonl'))
    .filter((row) => row.category === 'error' && clip(row.title));
  // Keep the log's own order (oldest first) whatever order the filter returns, then show newest first.
  const allowed = new Set(eligible(errors, cwd));
  const rows = errors.filter((row) => allowed.has(row)).reverse();
  const seen = new Set();
  const lines = [];
  for (const row of rows) {
    const title = clip(row.title, 120);
    if (seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const fix = fixOf(row);
    lines.push(`  ${lines.length + 1}. Avoid: ${title}${fix ? ` Do this: ${fix}` : ''}`);
    if (lines.length >= max) break;
  }
  return lines.length ? ['Lessons you saved earlier (apply before your first action):', ...lines] : [];
}

module.exports = { sessionLessonLines };
