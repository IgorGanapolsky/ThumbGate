'use strict';

// Lessons shown at session start: the 3 most recent mistakes the person corrected, in plain words, so the agent
// has them before the first action and does not need to know to look them up.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LESSONS = 3;
const MAX_CHARS = 200;

// Saved text is shown to the agent at session start: keep commands intact (> and ` stay) but break up anything that
// could close or open a tag, and drop control characters.
function clip(text, max = MAX_CHARS) {
  const t = String(text || '').replace(/^\s*(?:MISTAKE|SUCCESS)\s*:\s*/i, '').replace(/<(?=[\/a-z])/gi, '<\u200b').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, '')}...` : t;
}

// Read only the end of the log: it grows without limit and this runs at every session start.
const TAIL_BYTES = 1024 * 1024;
function readTail(file, maxLines = 5000) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // first line may be cut in half
    return lines.filter(Boolean).slice(-maxLines).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

// The fix lives in the stored content as "How to avoid: ..." when the lesson came from the feedback pipeline.
function fixOf(row) {
  const direct = row.whatToChange || row.howToAvoid;
  if (direct) return clip(direct);
  const match = String(row.content || '').match(/How to avoid:\s*([^\n]+)/i);
  return match ? clip(match[1]) : '';
}

// Same eligibility the normal lesson lookup applies: the active project (by name and by project key), and nothing
// retired or voted down. If the lookup cannot run, show nothing rather than another project's lessons.
function eligible(rows, cwd) {
  try {
    const { selectRetrievalMemories } = require('./lesson-retrieval');
    const named = selectRetrievalMemories(rows, { cwd });
    let activeKey = null;
    try { activeKey = require('./project-identity').resolveLocalProject(cwd || process.cwd()).projectKey || null; } catch { /* no key: name scope only */ }
    if (!activeKey || activeKey === 'unassigned') return named;
    const { inferProjectFromLesson } = require('./project-scope');
    return named.filter((row) => !row.projectKey || row.projectKey === 'unassigned' || row.projectKey === activeKey || inferProjectFromLesson(row) === 'global');
  } catch {
    return [];
  }
}

function recency(row) {
  const t = Date.parse(row.lastUpdated || row.timestamp || row.createdAt || '');
  return Number.isFinite(t) ? t : 0;
}

function sessionLessonLines(feedbackDir, { max = MAX_LESSONS, cwd } = {}) {
  if (!feedbackDir) return [];
  // A holdout test of lesson effect assigns an arm per prompt session; a session-start injection would leak into the control arm.
  if (Number.parseFloat(process.env.THUMBGATE_LESSON_HOLDOUT || '') > 0) return [];
  // The dose experiment assigns 1 to 3 lessons per session and counts exposures itself.
  try { if (require('./prompt-lessons').doseArms().length > 0) return []; } catch { if (process.env.THUMBGATE_LESSON_DOSE) return []; }
  // Folders and projects the owner excluded (excluded-stores.txt, THUMBGATE_EXCLUDED_STORES) never reach a session; if the check cannot run, show nothing.
  let skipKey;
  try {
    const registry = require('./feedback-store-registry');
    if (registry.isExcludedStore(feedbackDir)) return [];
    skipKey = registry.projectKeyFilter();
  } catch { return []; }
  const errors = readTail(path.join(feedbackDir, 'memory-log.jsonl'))
    .filter((row) => row.category === 'error' && clip(row.title) && !(row.projectKey && skipKey(row.projectKey)));
  // Keep the log's own order (oldest first) whatever order the filter returns, then show newest first.
  const allowed = new Set(eligible(errors, cwd));
  // Newest correction first: a repeated correction updates its row in place (lastUpdated), so file order is not enough.
  const rows = errors.filter((row) => allowed.has(row))
    .map((row, index) => ({ row, index }))
    .sort((x, y) => recency(y.row) - recency(x.row) || y.index - x.index)
    .map((entry) => entry.row);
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
