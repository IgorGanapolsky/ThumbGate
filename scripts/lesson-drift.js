'use strict';

// Lesson drift: re-check lessons against the project as it is now.
//
// Anthropic's agent-memory research (Nov 2026) names drift as a main way memory goes wrong: a note was right when it
// was written, the code moved on, and the agent keeps trusting it. Their offline "dreaming" pass re-checks notes
// against the source. This is the cheap, local part of that: a lesson about files that no longer exist in this
// project is flagged, so a person can retire or rewrite it. Report-only; it never edits or deletes a lesson.
//
//   thumbgate lesson-drift [--json]

const fs = require('node:fs');
const path = require('node:path');

// Relative paths with a folder and a file extension, like scripts/gates-engine.js or src/api/server.ts.
const PATH_IN_TEXT = /(?:^|[\s`'"(])((?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8})(?=$|[\s`'"),:;])/gi;

function referencedPaths(lesson) {
  const out = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v && !/^[a-z]+:\/\//i.test(v)) out.add(v);
  };
  const action = lesson && typeof lesson.lastAction === 'object' && lesson.lastAction ? lesson.lastAction : {};
  const rich = lesson && typeof lesson.richContext === 'object' && lesson.richContext ? lesson.richContext : {};
  add(action.file);
  for (const f of Array.isArray(rich.filePaths) ? rich.filePaths : []) add(f);
  const text = [lesson.title, lesson.content, lesson.whatToChange, lesson.howToAvoid, lesson.whatWentWrong]
    .filter((t) => typeof t === 'string').join('\n');
  for (const m of text.matchAll(PATH_IN_TEXT)) add(m[1]);
  return [...out];
}

function pathExists(p, cwd) {
  const full = path.isAbsolute(p) ? p : path.resolve(cwd, p);
  // An absolute path outside this project says nothing about this project.
  if (path.isAbsolute(p) && !full.startsWith(path.resolve(cwd) + path.sep)) return null;
  try { fs.accessSync(full); return true; } catch { return false; }
}

/** Lessons whose referenced project files are all gone. Lessons with no checkable path are left alone. */
function findDriftedLessons(lessons, { cwd = process.cwd(), home = require('node:os').homedir() } = {}) {
  const { staleHomePath } = require('./context-budget');
  const drifted = [];
  let checked = 0;
  for (const lesson of lessons || []) {
    if (!lesson || lesson.pruned || lesson.demoted) continue;
    // #5624: a lesson that sends agents into a folder under home that is gone (a retired checkout) is drifted, even
    // though that folder is outside this project.
    const text = [lesson.title, lesson.content, lesson.whatToChange, lesson.howToAvoid, lesson.whatWentWrong, lesson.whatWorked]
      .filter((t) => typeof t === 'string').join('\n');
    const goneFolder = staleHomePath(text, { home });
    if (goneFolder) {
      checked += 1;
      drifted.push({ id: String(lesson.id || ''), title: String(lesson.title || lesson.content || '').slice(0, 120), missing: [goneFolder] });
      continue;
    }
    const results = referencedPaths(lesson).map((p) => ({ path: p, exists: pathExists(p, cwd) })).filter((r) => r.exists !== null);
    if (results.length === 0) continue;
    checked += 1;
    if (results.every((r) => r.exists === false)) {
      drifted.push({ id: String(lesson.id || ''), title: String(lesson.title || lesson.content || '').slice(0, 120), missing: results.map((r) => r.path) });
    }
  }
  return { checked, drifted };
}

function run({ cwd = process.cwd(), json = false, env = process.env } = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  const projectKey = resolveLocalProject(cwd).projectKey;
  const rows = require('./project-catalog').readProjectRows(dir, 'memory-log.jsonl', { projectKey });
  const report = findDriftedLessons(rows, { cwd });
  if (json) return JSON.stringify(report, null, 2);
  const lines = [`Lesson drift: ${report.drifted.length} of ${report.checked} lessons that name project files point only at files that are gone.`];
  for (const d of report.drifted.slice(0, 20)) lines.push(`  ${d.id.slice(0, 12)}  ${d.title}  (missing: ${d.missing.slice(0, 3).join(', ')})`);
  if (report.drifted.length > 20) lines.push(`  ... and ${report.drifted.length - 20} more`);
  if (report.drifted.length) lines.push('Retire or rewrite them: a lesson about code that moved can steer the agent wrong.');
  return lines.join('\n');
}

module.exports = { referencedPaths, findDriftedLessons, run };
