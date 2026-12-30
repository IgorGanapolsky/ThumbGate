#!/usr/bin/env node
'use strict';

// `thumbgate forget`: say "forget that" and a lesson is gone, along with what was built on it.
// Borrowed from Axel Labs' Mynd ("Say 'forget that' and it's gone, along with everything built on it. Only your own
// words can start a forget"). Raw thumbs, the memory records made from them, the lesson database rows, the lesson wiki
// entries and pages, and the exported lesson skill are all cleaned in one pass. The default is a dry run that shows what
// would go ("see it"). Applying needs an interactive terminal and a typed confirmation, so an agent's non-interactive
// shell cannot forget a lesson on its own. A tombstone keeps only hashed ids and counts, never the lesson text.
//
//   thumbgate forget <id|"text">            dry run: list matches and every store they touch
//   thumbgate forget <id|"text"> --apply    delete (interactive terminal, type "forget" to confirm)
//   thumbgate forget ... --json

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOGS = ['feedback-log.jsonl', 'memory-log.jsonl', 'diagnostic-log.jsonl', 'rejection-ledger.jsonl', 'recovery-pairs.jsonl', 'thumbs-loop.jsonl'];
const ID_FIELDS = ['id', 'feedbackId', 'sourceFeedbackId', 'memoryId', 'lessonId'];
const MIN_QUERY = 4;

const str = (v) => (v == null ? '' : String(v));
const hash = (v) => crypto.createHash('sha256').update(str(v)).digest('hex').slice(0, 12);

function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  return text.split('\n').filter((l) => l.trim()).map((raw) => {
    let record = null;
    try { record = JSON.parse(raw); } catch { /* keep the raw line untouched */ }
    return { raw, record };
  });
}

function idsOf(record) {
  const out = [];
  if (record && typeof record === 'object') for (const f of ID_FIELDS) if (record[f]) out.push(str(record[f]));
  return out;
}

function matchesQuery(record, needle) {
  return JSON.stringify(record).toLowerCase().includes(needle);
}

function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/** Seed ids: an exact id match wins (fb_1 never drags in fb_10); only with none, records whose text contains the target. */
function collectIds(entries, target) {
  const needle = str(target).trim().toLowerCase();
  const seeds = new Set();
  for (const { record } of entries.flat()) {
    if (!record) continue;
    const ids = idsOf(record);
    if (ids.some((id) => id.toLowerCase() === needle)) seeds.add(ids.find((id) => id.toLowerCase() === needle));
  }
  if (!seeds.size && needle.length >= MIN_QUERY) {
    for (const { record } of entries.flat()) if (record && matchesQuery(record, needle)) idsOf(record).forEach((id) => seeds.add(id));
  }
  // A memory record names the feedback it came from (sourceFeedbackId) and a thumb names nothing back: close the set
  // both ways so the thumb, the memory and any row built on either go together.
  let grew = true;
  while (grew) {
    grew = false;
    for (const { record } of entries.flat()) {
      const ids = idsOf(record);
      if (ids.some((id) => seeds.has(id))) for (const id of ids) if (!seeds.has(id)) { seeds.add(id); grew = true; }
    }
  }
  return seeds;
}

function wikiFiles(feedbackDir) {
  const root = path.join(feedbackDir, 'wiki');
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name)); } catch { /* no wiki */ }
  return dirs.map((dir) => ({ dir, file: path.join(dir, 'wiki.json'), pages: path.join(dir, 'pages'), index: path.join(dir, 'index.md') })).filter((p) => fs.existsSync(p.file));
}

function planWiki(feedbackDir, ids) {
  const plans = [];
  for (const p of wikiFiles(feedbackDir)) {
    let data;
    try { data = JSON.parse(fs.readFileSync(p.file, 'utf8')); } catch { continue; }
    const entries = Array.isArray(data.entries) ? data.entries : [];
    let sources = 0;
    const kept = [];
    const dropped = [];
    for (const e of entries) {
      const own = Array.isArray(e.sources) ? e.sources : [];
      const hit = own.filter((x) => ids.has(str(x.id))).length;
      sources += hit;
      (hit ? dropped : kept).push(e);
    }
    if (sources) plans.push({ ...p, data, kept, dropped, sources });
  }
  return plans;
}

function planDb(feedbackDir, ids) {
  const file = path.join(feedbackDir, 'lessons.sqlite');
  if (!fs.existsSync(file) || !ids.size) return null;
  try {
    const { Database } = require('./sqlite-driver');
    const db = new Database(file, { readonly: true });
    const list = [...ids];
    let rows = 0;
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200);
      const q = chunk.map(() => '?').join(',');
      rows += db.prepare(`SELECT COUNT(*) AS n FROM lessons WHERE id IN (${q}) OR sourceFeedbackId IN (${q})`).get(...chunk, ...chunk).n;
    }
    db.close();
    return { file, rows };
  } catch { return null; }
}

/** What forgetting `target` would remove. Touches nothing. */
function plan({ feedbackDir, target }) {
  const logs = LOGS.map((name) => ({ name, file: path.join(feedbackDir, name), lines: readJsonl(path.join(feedbackDir, name)) })).filter((l) => l.lines);
  const ids = collectIds(logs.map((l) => l.lines), target);
  const perLog = logs.map((l) => ({ name: l.name, file: l.file, lines: l.lines, remove: l.lines.filter(({ record }) => record && idsOf(record).some((id) => ids.has(id))) }));
  const samples = perLog.flatMap((l) => l.remove).map(({ record }) => str(record.title || record.whatToChange || record.context || record.content || record.id).replace(/\s+/g, ' ').slice(0, 100));
  const wikiIds = new Set(ids);
  const lessonWikiMod = require('./lesson-wiki');
  for (const { record } of perLog.filter((l) => l.name === 'recovery-pairs.jsonl').flatMap((l) => l.remove)) {
    if (record.rejectedKey && record.chosenKey) wikiIds.add(lessonWikiMod.recoverySourceId(record.rejectedKey, record.chosenKey));
  }
  const wiki = planWiki(feedbackDir, wikiIds);
  const db = planDb(feedbackDir, ids);
  const total = perLog.reduce((n, l) => n + l.remove.length, 0) + wiki.reduce((n, w) => n + w.sources, 0) + (db ? db.rows : 0);
  return { feedbackDir, target: str(target), ids, perLog, wiki, db, samples: [...new Set(samples)].slice(0, 5), total };
}

function dirOf(cwd, env) {
  if (env.THUMBGATE_FEEDBACK_DIR) return env.THUMBGATE_FEEDBACK_DIR;
  return require('./feedback-paths').resolveFeedbackDir({ cwd, feedbackDir: undefined });
}

/** Delete everything the plan lists. Returns counts. */
function apply(p, { cwd = process.cwd(), now = new Date() } = {}) {
  const counts = { logLines: 0, wikiSources: 0, wikiEntries: 0, dbRows: 0, skillRefreshed: false };
  // Re-read each log now and filter by id, so a record a hook appended while the person was confirming survives.
  for (const l of p.perLog) {
    if (!l.remove.length) continue;
    const fresh = readJsonl(l.file) || [];
    const keep = fresh.filter(({ record }) => !(record && idsOf(record).some((id) => p.ids.has(id))));
    writeAtomic(l.file, keep.length ? `${keep.map((x) => x.raw).join('\n')}\n` : '');
    counts.logLines += fresh.length - keep.length;
  }
  const lessonWiki = require('./lesson-wiki');
  const here = lessonWiki.wikiPaths(p.feedbackDir, cwd).dir;
  for (const w of p.wiki) {
    writeAtomic(w.file, `${JSON.stringify({ ...w.data, entries: w.kept }, null, 2)}\n`);
    for (const e of w.dropped) { try { fs.rmSync(path.join(w.pages, `${e.slug}.md`), { force: true }); } catch { /* page already gone */ } }
    counts.wikiSources += w.sources;
    counts.wikiEntries += w.dropped.length;
    let final = { ...w.data, entries: w.kept };
    if (w.dir === here) {
      // Entries that lost a source are rebuilt from the thumbs that remain, so their wording, history and counts
      // no longer carry the forgotten one; a person's notes on an entry are kept.
      const notes = new Map(w.dropped.filter((e) => e.notes).map((e) => [e.slug, e.notes]));
      final = lessonWiki.buildWiki({ cwd, feedbackDir: p.feedbackDir }).wiki;
      for (const e of final.entries) if (!e.notes && notes.has(e.slug)) e.notes = notes.get(e.slug);
      writeAtomic(w.file, `${JSON.stringify(final, null, 2)}\n`);
    }
    for (const e of final.entries) { try { writeAtomic(path.join(w.pages, `${e.slug}.md`), lessonWiki.renderPage(e)); } catch { /* page dir missing */ } }
    try { writeAtomic(w.index, lessonWiki.renderIndex(final)); } catch { /* index optional */ }
    if (w.dir === here) {
      for (const target of Object.values(lessonWiki.SKILL_TARGETS)) {
        const skill = path.join(cwd, target);
        try { if (fs.readFileSync(skill, 'utf8').includes(lessonWiki.MARKER)) { writeAtomic(skill, lessonWiki.renderSkill(final)); counts.skillRefreshed = true; } } catch { /* not exported */ }
      }
    }
  }
  if (p.db && p.db.rows) {
    const { Database } = require('./sqlite-driver');
    const db = new Database(p.db.file);
    const list = [...p.ids];
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200);
      const q = chunk.map(() => '?').join(',');
      counts.dbRows += db.prepare(`DELETE FROM lessons WHERE id IN (${q}) OR sourceFeedbackId IN (${q})`).run(...chunk, ...chunk).changes;
    }
    db.close();
  }
  fs.appendFileSync(path.join(p.feedbackDir, 'forgotten.jsonl'), `${JSON.stringify({ at: now.toISOString(), idHashes: [...p.ids].map(hash), ...counts })}\n`);
  return counts;
}

function render(p) {
  const lines = [`thumbgate forget "${p.target}": ${p.total} item(s) in ${p.feedbackDir}`];
  for (const l of p.perLog) if (l.remove.length) lines.push(`  ${l.name}: ${l.remove.length} line(s)`);
  for (const w of p.wiki) lines.push(`  lesson wiki: ${w.sources} source(s) in ${w.dropped.length} entr${w.dropped.length === 1 ? 'y' : 'ies'}, rebuilt from the thumbs that remain`);
  if (p.db) lines.push(`  lessons.sqlite: ${p.db.rows} row(s)`);
  for (const s of p.samples) lines.push(`  e.g. ${s}`);
  lines.push('  Not rewritten: prevention-rules.md and auto-promoted gates are built from many thumbs; rebuild them with `thumbgate rules`.');
  return lines.join('\n');
}

function confirmOnTty(question) {
  return new Promise((resolve) => {
    const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim().toLowerCase() === 'forget'); });
  });
}

async function run(argv, { cwd = process.cwd(), env = process.env, out = (s) => console.log(s), isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY), confirm = confirmOnTty } = {}) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const target = argv.filter((a) => !a.startsWith('--')).join(' ').trim();
  if (!target) { out('Usage: thumbgate forget <feedback-id|text> [--apply] [--json]'); return 2; }
  const p = plan({ feedbackDir: dirOf(cwd, env), target });
  const summary = { target, matches: p.total, ids: p.ids.size, stores: p.perLog.filter((l) => l.remove.length).map((l) => l.name), wikiSources: p.wiki.reduce((n, w) => n + w.sources, 0), dbRows: p.db ? p.db.rows : 0 };
  if (!flags.has('--apply')) {
    out(flags.has('--json') ? JSON.stringify({ applied: false, ...summary }) : `${render(p)}\n  Dry run. Add --apply to delete.`);
    return 0;
  }
  if (!p.total) { out(flags.has('--json') ? JSON.stringify({ applied: false, ...summary }) : `Nothing matches "${target}".`); return 1; }
  if (!isTty) { out('thumbgate forget --apply only runs in an interactive terminal: a lesson is forgotten on a person\'s word, not an agent\'s. Run it yourself.'); return 3; }
  out(render(p));
  if (!(await confirm('Type "forget" to delete these permanently: '))) { out('Cancelled. Nothing was deleted.'); return 1; }
  const counts = apply(p, { cwd });
  out(flags.has('--json') ? JSON.stringify({ applied: true, ...summary, ...counts }) : `Forgotten: ${counts.logLines} log line(s), ${counts.wikiSources} wiki source(s), ${counts.wikiEntries} wiki entr${counts.wikiEntries === 1 ? 'y' : 'ies'}, ${counts.dbRows} database row(s). A tombstone with hashed ids is in forgotten.jsonl.`);
  return 0;
}

module.exports = { plan, apply, render, run, collectIds };

if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
