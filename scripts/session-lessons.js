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

function sessionLessonLines(feedbackDir, { max = MAX_LESSONS } = {}) {
  if (!feedbackDir) return [];
  const rows = readTail(path.join(feedbackDir, 'memory-log.jsonl'))
    .filter((row) => row.category === 'error' && clip(row.title))
    .reverse();
  const seen = new Set();
  const lines = [];
  for (const row of rows) {
    const title = clip(row.title, 120);
    if (seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const fix = clip(row.whatToChange || row.howToAvoid || '');
    lines.push(`  ${lines.length + 1}. Avoid: ${title}${fix ? ` Do this: ${fix}` : ''}`);
    if (lines.length >= max) break;
  }
  return lines.length ? ['Lessons you saved earlier (apply before your first action):', ...lines] : [];
}

module.exports = { sessionLessonLines };
