'use strict';

// `thumbgate memory-export [--out <dir>] [--json]`: everything ThumbGate remembers for this project, as plain
// Markdown files you can read, diff, zip or move: one file per active lesson, the learned rules, and the notes
// Claude kept through the memory tool (.thumbgate/memories). Secrets are redacted on the way out. Read-only:
// nothing in the store changes.

const fs = require('node:fs');
const path = require('node:path');

function slug(text, max = 40) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'lesson';
}

function lessonMarkdown(lesson, redact) {
  const { signalOf } = require('./lesson-consolidate');
  const field = (label, value) => (typeof value === 'string' && value.trim() ? [`## ${label}`, '', redact(value.trim()), ''] : []);
  const tags = Array.isArray(lesson.tags) ? lesson.tags.filter((t) => typeof t === 'string') : [];
  return [
    '---',
    `id: ${JSON.stringify(String(lesson.id))}`,
    `signal: ${signalOf(lesson)}`,
    lesson.timestamp ? `timestamp: ${JSON.stringify(String(lesson.timestamp))}` : null,
    tags.length ? `tags: ${JSON.stringify(tags)}` : null,
    '---',
    '',
    `# ${redact(String(lesson.title || lesson.content || lesson.id).split('\n')[0].slice(0, 120))}`,
    '',
    ...field('Lesson', lesson.content),
    ...field('What went wrong', lesson.whatWentWrong),
    ...field('What to change', lesson.whatToChange),
    ...field('What worked', lesson.whatWorked),
  ].filter((line) => line !== null).join('\n');
}

// Copy regular files only (never follow a symlink out of the folder), redacting text on the way.
function copyNotes(src, dest, redact, rel = '') {
  let copied = 0;
  let entries = [];
  try { entries = fs.readdirSync(path.join(src, rel), { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const relPath = path.join(rel, entry.name);
    if (entry.isDirectory()) copied += copyNotes(src, dest, redact, relPath);
    else if (entry.isFile()) {
      const text = fs.readFileSync(path.join(src, relPath), 'utf8');
      fs.mkdirSync(path.dirname(path.join(dest, relPath)), { recursive: true });
      fs.writeFileSync(path.join(dest, relPath), redact(text));
      copied += 1;
    }
  }
  return copied;
}

function run({ cwd = process.cwd(), out, json = false, env = process.env, now = new Date() } = {}) {
  const { resolveFeedbackDir, resolveProjectDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  const { isActive } = require('./lesson-consolidate');
  const { redactSecrets } = require('./secret-redaction');
  const redact = (text) => redactSecrets(String(text));

  const feedbackDir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  const projectKey = resolveLocalProject(cwd).projectKey;
  const lessons = require('./project-catalog').readProjectRows(feedbackDir, 'memory-log.jsonl', { projectKey }).filter(isActive);
  const projectDir = resolveProjectDir({ cwd, env });
  const memoriesDir = env.THUMBGATE_MEMORY_DIR || path.join(projectDir, '.thumbgate', 'memories');

  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const target = path.resolve(cwd, out || `thumbgate-memory-export-${stamp}`);
  if (fs.existsSync(target) && fs.readdirSync(target).length) {
    throw new Error(`${target} already exists and is not empty; pass --out <new folder>`);
  }
  fs.mkdirSync(path.join(target, 'lessons'), { recursive: true });

  const used = new Set();
  for (const lesson of lessons) {
    const day = String(lesson.timestamp || '').slice(0, 10) || 'undated';
    let name = `${day}-${slug(lesson.title || lesson.content)}`;
    while (used.has(name)) name += `-${String(lesson.id).slice(-6)}`;
    used.add(name);
    fs.writeFileSync(path.join(target, 'lessons', `${name}.md`), `${lessonMarkdown(lesson, redact)}\n`);
  }

  let rules = 0;
  try {
    const exportMod = require('./cloud-rules-export');
    const collected = exportMod.collectRules({ feedbackDir, cwd });
    fs.writeFileSync(path.join(target, 'rules.md'), redact(exportMod.renderMarkdown(collected)));
    rules = 1;
  } catch { /* no rules yet */ }

  const notes = copyNotes(memoriesDir, path.join(target, 'memories'), redact);

  const summary = { out: target, lessons: lessons.length, notes, rulesFile: Boolean(rules), exportedAt: now.toISOString() };
  fs.writeFileSync(path.join(target, 'README.md'), [
    '# ThumbGate memory export',
    '',
    `Exported ${summary.exportedAt} from ${projectDir}.`,
    '',
    `- \`lessons/\`: ${summary.lessons} active lessons, one Markdown file each (demoted and pruned lessons are left out).`,
    `- \`rules.md\`: the rules ThumbGate learned for this project${rules ? '' : ' (none yet)'}.`,
    `- \`memories/\`: ${summary.notes} notes Claude kept through the memory tool.`,
    '',
    'Secrets were replaced with [REDACTED:<kind>]. Nothing in ThumbGate was changed by this export.',
    '',
  ].join('\n'));

  if (json) return JSON.stringify(summary, null, 2);
  return `Exported ${summary.lessons} lessons, ${summary.notes} memory notes${rules ? ' and rules.md' : ''} to ${target}`;
}

module.exports = { run, lessonMarkdown, slug };
