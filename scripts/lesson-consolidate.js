'use strict';

// Lesson consolidation: the offline "dreaming" pass for ThumbGate's own lessons.
//
// Anthropic's agent-memory research (Nov 2026) shows memory gets worse when nothing tidies it: the same lesson is
// saved five times and crowds out the rest, and notes about code that has moved keep steering the agent. This pass
// finds two kinds of lesson in memory-log.jsonl:
//
//   - duplicates: near-identical text with the same signal (thumbs-up stays apart from thumbs-down). One lesson per
//     group is kept: the most up-voted, then the newest.
//   - drifted: every project file the lesson names is gone (scripts/lesson-drift.js).
//
// By default it only reports. With --apply it marks those lessons `demoted: true` with a reason, which every lesson
// reader already skips, after saving a backup of memory-log.jsonl next to it. Nothing is deleted; to undo, copy the
// backup back.
//
//   thumbgate lesson-consolidate [--apply] [--json] [--all-projects]

const fs = require('node:fs');
const path = require('node:path');

const SIMILARITY = 0.9;
const MAX_LESSONS = 3000;

function lessonText(lesson) {
  return [lesson.title, lesson.content, lesson.whatToChange, lesson.whatWentWrong, lesson.whatWorked]
    .filter((t) => typeof t === 'string' && t.trim()).join(' ');
}

function signalOf(lesson) {
  const s = String(lesson.signal || lesson.feedback || '').toLowerCase();
  if (/^(positive|up|thumbs?[_-]?up)$/.test(s)) return 'up';
  if (/^(negative|down|thumbs?[_-]?down)$/.test(s)) return 'down';
  return s || 'unknown';
}

function isActive(lesson) {
  return lesson && lesson.id && !lesson.pruned && lesson.demoted !== true;
}

function keepScore(lesson) {
  const t = Date.parse(lesson.timestamp || lesson.createdAt || '') || 0;
  return [Number(lesson.upVotes || 0) - Number(lesson.downVotes || 0), t];
}

function better(a, b) {
  const [sa, ta] = keepScore(a);
  const [sb, tb] = keepScore(b);
  return sa !== sb ? sa > sb : ta >= tb;
}

/** Groups of near-identical lessons with the same signal: [{ keep, duplicates: [...] }]. */
function findDuplicateGroups(lessons, { threshold = SIMILARITY } = {}) {
  const { bigrams, jaccardSimilarity, normalizeContext } = require('./semantic-dedup');
  const items = [];
  for (const lesson of lessons || []) {
    if (!isActive(lesson)) continue;
    const text = normalizeContext(lessonText(lesson)).toLowerCase();
    if (text.length < 12) continue; // too short to call two of them the same lesson
    items.push({ lesson, signal: signalOf(lesson), text, grams: bigrams(text) });
  }
  const recent = items.slice(-MAX_LESSONS);
  const parent = recent.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < recent.length; i += 1) {
    for (let j = i + 1; j < recent.length; j += 1) {
      const a = recent[i];
      const b = recent[j];
      if (a.signal !== b.signal) continue;
      const ratio = Math.min(a.text.length, b.text.length) / Math.max(a.text.length, b.text.length);
      if (ratio < threshold) continue; // Jaccard can't reach the threshold when lengths differ this much
      if (a.text === b.text || jaccardSimilarity(a.grams, b.grams) >= threshold) parent[find(j)] = find(i);
    }
  }
  const groups = new Map();
  recent.forEach((item, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(item.lesson);
  });
  const out = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    let keep = members[0];
    for (const m of members) if (better(m, keep)) keep = m;
    out.push({ keep, duplicates: members.filter((m) => m !== keep) });
  }
  return out;
}

/** What --apply would change: [{ id, reason }]. */
function buildPlan(lessons, { cwd = process.cwd(), effect = null, now = Date.now() } = {}) {
  const plan = new Map();
  const groups = findDuplicateGroups(lessons);
  for (const g of groups) for (const d of g.duplicates) plan.set(String(d.id), `duplicate_of:${g.keep.id}`);
  const { findDriftedLessons } = require('./lesson-drift');
  const { drifted } = findDriftedLessons(lessons, { cwd });
  for (const d of drifted) if (d.id && !plan.has(d.id)) plan.set(d.id, `drifted_files_gone:${d.missing.slice(0, 3).join(',')}`);
  // Shown again and again, and the same mistake came back after most showings: it is not changing behavior.
  const active = new Set(lessons.filter(isActive).map((l) => String(l.id)));
  const ineffective = ((effect && effect.ineffective) || []).filter((s) => active.has(String(s.lessonId)));
  for (const s of ineffective) if (!plan.has(String(s.lessonId))) plan.set(String(s.lessonId), `ineffective:${s.repeats}/${s.shown}`);
  // Never shown in 30+ days while the injection log covers that long: the rule matches nothing the agent does.
  let dead = [];
  try { dead = require('./lesson-effect').deadLessons(lessons.filter(isActive), effect, { now }); } catch { /* no effect data */ }
  for (const d of dead) if (!plan.has(d.id)) plan.set(d.id, `dead:never-shown-${d.ageDays}d`);
  return { groups, drifted, ineffective, dead, changes: [...plan].map(([id, reason]) => ({ id, reason })) };
}

/** Mark the planned lessons demoted in one memory-log.jsonl, after a backup. Returns { file, backup, demoted }. */
function applyPlan(file, changes, { now = new Date(), match = () => true } = {}) {
  const byId = new Map(changes.map((c) => [c.id, c.reason]));
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { file, backup: null, demoted: 0 }; }
  let demoted = 0;
  const lines = text.split('\n').map((line) => {
    if (!line.trim()) return line;
    let row;
    try { row = JSON.parse(line); } catch { return line; }
    const reason = row && byId.get(String(row.id));
    if (!reason || row.demoted === true || !match(row)) return line;
    demoted += 1;
    return JSON.stringify({ ...row, demoted: true, demoteReason: reason, consolidatedAt: now.toISOString() });
  });
  if (demoted === 0) return { file, backup: null, demoted: 0 };
  const backup = `${file}.pre-consolidate-${now.toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, lines.join('\n'));
  // Feedback writers append to this file while the pass runs. Re-read it just before the swap: lines appended since
  // the snapshot are carried over; any other change means another writer rewrote it, so this pass gives up.
  let latest;
  try { latest = fs.readFileSync(file, 'utf8'); } catch { latest = null; }
  if (latest === null || !latest.startsWith(text)) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    try { fs.unlinkSync(backup); } catch { /* ignore */ }
    return { file, backup: null, demoted: 0, skipped: 'changed_during_pass' };
  }
  if (latest.length > text.length) fs.appendFileSync(tmp, latest.slice(text.length));
  // Last look right before the swap, so the window for a lost append is the rename itself.
  try {
    const last = fs.readFileSync(file, 'utf8');
    if (last.length > latest.length && last.startsWith(latest)) fs.appendFileSync(tmp, last.slice(latest.length));
  } catch { /* the first re-read already passed */ }
  fs.renameSync(tmp, file);
  return { file, backup, demoted };
}

// Injections and the person's thumbs-downs from this store, for lessonEffect.ineffectiveLessons.
function readEffect(dir, projectKey) {
  try {
    const effect = require('./lesson-effect');
    // Lessons are read from the root store and every nested project store, so injections are too: a lesson shown only
    // in a nested store must not look never-shown (Codex on #5759).
    let dirs = [dir];
    try { dirs = [dir, ...require('./project-catalog').signalPaths(dir, 'memory-log.jsonl').map((f) => path.dirname(f))]; } catch { /* root only */ }
    const injections = effect.readInjections(dirs);
    if (!injections.length) return null;
    const rows = require('./project-catalog').readProjectRows(dir, 'feedback-log.jsonl', { projectKey });
    const downs = [];
    for (const row of rows) {
      const signal = String((row && (row.signal || row.feedback)) || '').toLowerCase();
      if (!['negative', 'down', 'thumbs_down'].includes(signal)) continue;
      const at = Date.parse(row.timestamp || row.createdAt || '');
      if (!Number.isFinite(at)) continue;
      downs.push({ at, tags: row.tags, text: require('./statusline-human-counts').downText(row) });
    }
    return effect.ineffectiveLessons(injections, downs);
  } catch { return null; }
}

function run({ cwd = process.cwd(), apply = false, json = false, allProjects = false, env = process.env } = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  // allProjects: every lesson in the store, including old rows saved before project tracking (no projectKey), which
  // a project-scoped pass never sees. Lesson ids are unique, so injections and thumbs still match their own lesson.
  const projectKey = allProjects ? null : resolveLocalProject(cwd).projectKey;
  const lessons = require('./project-catalog').readProjectRows(dir, 'memory-log.jsonl', { projectKey });
  const effect = readEffect(dir, projectKey);
  const plan = buildPlan(lessons, { cwd, effect });
  let applied = null;
  if (apply && plan.changes.length) {
    // Lessons can live in the root store or a nested project store: apply to every store the plan read from, and
    // only to rows of this project, so a lesson with the same id in another project is never touched.
    const catalog = require('./project-catalog');
    const { projectForRecord } = require('./project-identity');
    const attribution = catalog.accountAttribution(dir, {});
    const now = new Date();
    const results = catalog.signalPaths(dir, 'memory-log.jsonl').map((file) => {
      const fileAttribution = catalog.attributionForFile(attribution, file); // once per file, not per row
      return applyPlan(file, plan.changes, {
        now,
        match: (row) => projectKey === null || projectForRecord(row, fileAttribution).projectKey === projectKey,
      });
    });
    applied = {
      demoted: results.reduce((n, r) => n + r.demoted, 0),
      backups: results.filter((r) => r.backup).map((r) => ({ file: r.file, backup: r.backup })),
    };
  }
  const report = {
    checked: lessons.filter(isActive).length,
    duplicateGroups: plan.groups.length,
    duplicates: plan.groups.reduce((n, g) => n + g.duplicates.length, 0),
    drifted: plan.drifted.length,
    ineffective: plan.ineffective.length,
    dead: plan.dead.length,
    // Per-rule repeat misses, worst first (top 10); `repeatMissesPer100` below is the same count over all rules.
    rules: effect ? effect.rules.slice(0, 10).map((r) => ({ lessonId: r.lessonId, shown: r.shown, repeats: r.repeats, per100: r.per100 })) : [],
    repeatMissesPer100: effect ? effect.before.per100 : null,
    repeatMissesPer100WithoutIneffective: effect ? effect.withoutIneffective.per100 : null,
    changes: plan.changes,
    applied,
  };
  if (json) return JSON.stringify(report, null, 2);
  const lines = [`Lesson consolidation: ${report.checked} active lessons, ${report.duplicates} duplicates in ${report.duplicateGroups} groups, ${report.drifted} about files that are gone, ${report.ineffective} shown 3+ times with the same mistake back after at least half, ${report.dead} never shown in 30+ days.`];
  for (const r of report.rules.filter((x) => x.repeats > 0).slice(0, 5)) {
    lines.push(`  rule ${String(r.lessonId).slice(0, 12)}: repeated ${r.repeats} of ${r.shown} showings (${r.per100} per 100)`);
  }
  if (effect && effect.before.per100 != null && report.ineffective) {
    lines.push(`  Repeat mistakes per 100 lessons shown: ${effect.before.per100} now, ${effect.withoutIneffective.per100} over the rest (a projection; measure again after a week).`);
  }
  for (const g of plan.groups.slice(0, 10)) {
    lines.push(`  keep ${String(g.keep.id).slice(0, 12)}  ${lessonText(g.keep).slice(0, 80)}  (+${g.duplicates.length} same)`);
  }
  if (plan.groups.length > 10) lines.push(`  ... and ${plan.groups.length - 10} more groups`);
  if (applied) {
    lines.push(`Demoted ${applied.demoted} lessons.`);
    for (const b of applied.backups) lines.push(`  Backup: ${b.backup} (to undo, copy it over ${b.file})`);
  } else if (plan.changes.length) {
    lines.push(`Report only. Run with --apply to demote these ${plan.changes.length} lessons (a backup is saved first; nothing is deleted).`);
  }
  return lines.join('\n');
}

module.exports = { findDuplicateGroups, buildPlan, applyPlan, run, lessonText, signalOf, isActive };

// ---- Automatic pass (field report, 4 Dec 2026: 80.9 repeat misses per 100 lesson injections) -------------------
// Once a day per feedback store, the prompt hook starts this pass in a detached process: duplicates are merged into
// the strongest copy, lessons about files that are gone and lessons that kept failing (the same mistake came back 3
// or more times after they were shown) are retired. Retired means `demoted: true`, which no reader injects; a backup
// is saved first. THUMBGATE_AUTO_CONSOLIDATE=0 turns it off.
const AUTO_STAMP = 'lesson-consolidate-auto.json';
const AUTO_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AUTO_LOCK = 'lesson-consolidate-auto.lock';
const AUTO_LOCK_STALE_MS = 60 * 60 * 1000;

function autoDue(feedbackDir, { now = Date.now() } = {}) {
  try {
    const last = JSON.parse(fs.readFileSync(path.join(feedbackDir, AUTO_STAMP), 'utf8'));
    return !(now - Date.parse(last.at || '') < AUTO_INTERVAL_MS);
  } catch {
    return true;
  }
}

function runAuto({ cwd = process.cwd(), env = process.env, now = new Date() } = {}) {
  if (env.THUMBGATE_AUTO_CONSOLIDATE === '0') return null;
  const { resolveFeedbackDir } = require('./feedback-paths');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  if (!autoDue(dir, { now: now.getTime() })) return null;
  fs.mkdirSync(dir, { recursive: true });
  // Claim the day's run atomically: two prompt hooks that both saw it due cannot both rewrite the store.
  const lock = path.join(dir, AUTO_LOCK);
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now.toISOString() }), { flag: 'wx' });
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return null;
    let age = 0;
    try { age = now.getTime() - fs.statSync(lock).mtimeMs; } catch { return null; }
    if (age < AUTO_LOCK_STALE_MS) return null;
    try { fs.unlinkSync(lock); fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now.toISOString() }), { flag: 'wx' }); } catch { return null; }
  }
  try {
    if (!autoDue(dir, { now: now.getTime() })) return null; // another run finished while this one waited
    return runAutoClaimed({ cwd, env, now, dir });
  } finally {
    try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

function runAutoClaimed({ cwd, env, now, dir }) {
  fs.writeFileSync(path.join(dir, AUTO_STAMP), JSON.stringify({ at: now.toISOString(), status: 'running' }));
  const report = JSON.parse(run({ cwd, apply: true, json: true, env }));
  fs.writeFileSync(path.join(dir, AUTO_STAMP), JSON.stringify({
    at: now.toISOString(),
    status: 'done',
    demoted: report.applied ? report.applied.demoted : 0,
    duplicates: report.duplicates,
    ineffective: report.ineffective,
    repeatMissesPer100: report.repeatMissesPer100,
    repeatMissesPer100WithoutIneffective: report.repeatMissesPer100WithoutIneffective,
  }));
  return report;
}

/** Start the daily pass in a detached process when it is due. Never blocks or throws. */
function scheduleAuto({ cwd = process.cwd(), env = process.env } = {}) {
  try {
    if (env.THUMBGATE_AUTO_CONSOLIDATE === '0' || env.THUMBGATE_SANDBOX_EVAL === '1') return false;
    // Never under a test runner or CI unless asked: a background rewrite would race the test's own store.
    if ((env.NODE_TEST_CONTEXT || env.CI === 'true' || env.CI === '1') && env.THUMBGATE_AUTO_CONSOLIDATE !== '1') return false;
    const { resolveFeedbackDir } = require('./feedback-paths');
    const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
    if (!autoDue(dir)) return false;
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, [__filename, '--auto'], { cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

if (path.resolve(process.argv[1] || '') === path.resolve(__filename) && process.argv.includes('--auto')) {
  try { runAuto(); } catch { /* best effort */ }
}

module.exports.runAuto = runAuto;
module.exports.scheduleAuto = scheduleAuto;
module.exports.autoDue = autoDue;
