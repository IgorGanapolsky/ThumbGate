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
//   thumbgate lesson-consolidate [--apply] [--json]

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
function buildPlan(lessons, { cwd = process.cwd(), effect = null } = {}) {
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
  return { groups, drifted, ineffective, changes: [...plan].map(([id, reason]) => ({ id, reason })) };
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
  fs.renameSync(tmp, file);
  return { file, backup, demoted };
}

// Injections and the person's thumbs-downs from this store, for lessonEffect.ineffectiveLessons.
function readEffect(dir, projectKey) {
  try {
    const effect = require('./lesson-effect');
    const injections = effect.readInjections([dir]);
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

function run({ cwd = process.cwd(), apply = false, json = false, env = process.env } = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  const projectKey = resolveLocalProject(cwd).projectKey;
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
    const results = catalog.signalPaths(dir, 'memory-log.jsonl').map((file) => applyPlan(file, plan.changes, {
      now,
      match: (row) => projectForRecord(row, catalog.attributionForFile(attribution, file)).projectKey === projectKey,
    }));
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
    repeatMissesPer100: effect ? effect.before.per100 : null,
    repeatMissesPer100WithoutIneffective: effect ? effect.withoutIneffective.per100 : null,
    changes: plan.changes,
    applied,
  };
  if (json) return JSON.stringify(report, null, 2);
  const lines = [`Lesson consolidation: ${report.checked} active lessons, ${report.duplicates} duplicates in ${report.duplicateGroups} groups, ${report.drifted} about files that are gone, ${report.ineffective} shown 3+ times with the same mistake back after at least half.`];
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
