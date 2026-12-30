'use strict';

// Raw log search: let the agent query ThumbGate's own event logs instead of only the lessons distilled from them.
//
// Hatchery's "The bitter lesson for agent memory" (Dec 2026) found that an agent searching its verbatim, append-only
// event log at query time (describe, full-text search, read a window, read-only SQL) matched or beat memory systems
// that compress experience when it is written, and that the advantage grows with the model's strength: "memory
// systems lose valuable task-relevant information during compression." ThumbGate compresses too: thumbs become
// lessons, lessons become gates. The lessons stay, and this keeps the raw layer queryable next to them:
//
//   feedback    every thumb as captured (feedback-log.jsonl)
//   lessons     the lessons written from them (memory-log.jsonl)
//   decisions   every gate decision on a tool call: allow, warn, deny (audit-trail.jsonl)
//
//   thumbgate log describe                      tables, columns, row counts, date range, a sample row each
//   thumbgate log search <terms> [--table t]    ranked full-text matches (FTS5) with table and row number
//   thumbgate log read <table> <seq> [--to N]   the verbatim records in a row range
//   thumbgate log query "<SELECT ...>"          read-only SQL; each table also has a `json` column for json_extract()
//   common flags: --json, --limit N, --all-projects
//
// Read-only and local. The logs are loaded into an in-memory SQLite database for each call, so nothing can write to
// them; on top of that only single read-only statements run and the connection is query_only. Text is
// secret-redacted on load. Only this project's rows are read unless --all-projects is passed.

const TABLES = {
  feedback: {
    file: 'feedback-log.jsonl',
    about: 'every thumb as captured',
    columns: {
      id: (r) => r.id,
      timestamp: (r) => r.timestamp,
      signal: (r) => r.signal,
      context: (r) => r.context,
      what_went_wrong: (r) => r.whatWentWrong,
      what_to_change: (r) => r.whatToChange,
      what_worked: (r) => r.whatWorked,
      command: (r) => commandOf(r.lastAction),
      tool: (r) => (r.lastAction && r.lastAction.tool) || (r.metadata && r.metadata.tool),
      tags: (r) => tags(r.tags),
      review_origin: (r) => r.reviewOrigin,
      session_id: (r) => r.scope && r.scope.sessionId,
    },
  },
  lessons: {
    file: 'memory-log.jsonl',
    about: 'the lessons written from thumbs',
    columns: {
      id: (r) => r.id,
      timestamp: (r) => r.timestamp || r.createdAt,
      title: (r) => r.title,
      content: (r) => r.content,
      category: (r) => r.category,
      importance: (r) => r.importance,
      command: (r) => commandOf(r.lastAction),
      tags: (r) => tags(r.tags),
      source_feedback_id: (r) => r.sourceFeedbackId,
    },
  },
  decisions: {
    file: 'audit-trail.jsonl',
    about: 'every gate decision on a tool call',
    columns: {
      id: (r) => r.id,
      timestamp: (r) => r.timestamp,
      tool_name: (r) => r.toolName,
      decision: (r) => r.decision,
      gate_id: (r) => r.gateId,
      message: (r) => r.message,
      severity: (r) => r.severity,
      command: (r) => commandOf(r.toolInput),
      session_id: (r) => r.sessionId,
    },
  },
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_WINDOW = 20;

function commandOf(input) {
  if (!input || typeof input !== 'object') return null;
  for (const k of ['command', 'file_path', 'path', 'url']) if (typeof input[k] === 'string' && input[k]) return input[k];
  return null;
}

function tags(value) {
  return Array.isArray(value) ? value.filter((t) => typeof t === 'string').join(',') : (typeof value === 'string' ? value : null);
}

function scalar(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return String(value);
}

// Redact the structured record before anything is projected or serialized: string leaves go through the secret
// patterns and credential-named keys are masked, so neither `json`/json_extract() nor `log read` can show what the
// columns hide (a quoted password="..." is only caught before JSON escapes its quotes).
function redactor() {
  try {
    const { redactSecrets, redactSecretKeysDeep } = require('./secret-redaction');
    return { text: (t) => (t == null ? t : redactSecrets(String(t))), record: (r) => redactSecretKeysDeep(r) };
  } catch {
    return { text: (t) => t, record: (r) => r };
  }
}

/** Every string leaf of a record, so full-text search finds text outside the projected columns too. */
function stringLeaves(value, out = [], depth = 0) {
  if (depth > 8 || out.length > 200) return out;
  if (typeof value === 'string') { if (value.trim()) out.push(value); }
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, out, depth + 1);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringLeaves(v, out, depth + 1);
  return out;
}

function readRows(table, { cwd, env, allProjects }) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const dir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  const options = {};
  if (!allProjects) options.projectKey = require('./project-identity').resolveLocalProject(cwd).projectKey;
  try {
    return require('./project-catalog').readProjectRows(dir, TABLES[table].file, options);
  } catch {
    return [];
  }
}

/** Load the logs into a fresh in-memory database. `rows` ({ table: [records] }) replaces reading from disk (tests). */
function openLog({ cwd = process.cwd(), env = process.env, allProjects = false, rows } = {}) {
  const { Database } = require('./sqlite-driver');
  const db = new Database(':memory:');
  const redact = redactor();
  db.exec('CREATE VIRTUAL TABLE search USING fts5(tbl UNINDEXED, seq UNINDEXED, body)');
  const addSearch = db.prepare('INSERT INTO search (tbl, seq, body) VALUES (?, ?, ?)');
  const counts = {};
  for (const [name, spec] of Object.entries(TABLES)) {
    const cols = Object.keys(spec.columns);
    db.exec(`CREATE TABLE ${name} (seq INTEGER PRIMARY KEY, ${cols.map((c) => `${c} TEXT`).join(', ')}, json TEXT)`);
    const insert = db.prepare(`INSERT INTO ${name} (seq, ${cols.join(', ')}, json) VALUES (${['?', ...cols.map(() => '?'), '?'].join(', ')})`);
    const records = (rows ? rows[name] : readRows(name, { cwd, env, allProjects })) || [];
    db.transaction(() => {
      records.forEach((raw, i) => {
        if (!raw || typeof raw !== 'object') return;
        const record = redact.record(raw);
        const values = cols.map((c) => {
          const v = scalar(spec.columns[c](record));
          return typeof v === 'string' ? redact.text(v) : v;
        });
        const seq = i + 1;
        insert.run(seq, ...values, redact.text(JSON.stringify(record)));
        const body = [...new Set([...values.filter((v) => typeof v === 'string'), ...stringLeaves(record)])].join('\n');
        addSearch.run(name, seq, body);
      });
    })();
    counts[name] = db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n;
  }
  db.pragma('query_only = ON');
  return { db, counts };
}

function clip(value, max) {
  if (typeof value !== 'string') return value;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function describe(log) {
  const tables = {};
  for (const [name, spec] of Object.entries(TABLES)) {
    const range = log.db.prepare(`SELECT min(timestamp) AS first, max(timestamp) AS last FROM ${name}`).get();
    const sample = log.db.prepare(`SELECT * FROM ${name} ORDER BY seq DESC LIMIT 1`).get() || null;
    if (sample) delete sample.json;
    tables[name] = {
      about: spec.about,
      file: spec.file,
      rows: log.counts[name],
      first: range.first,
      last: range.last,
      columns: ['seq', ...Object.keys(spec.columns), 'json'],
      sample,
    };
  }
  return { tables };
}

function ftsQuery(text) {
  const words = String(text || '').split(/\s+/).map((w) => w.replace(/"/g, '').trim()).filter(Boolean).slice(0, 8);
  return words.map((w) => `"${w}"*`).join(' ');
}

function search(log, text, { table = null, limit = 10 } = {}) {
  const match = ftsQuery(text);
  if (!match) return { query: String(text || ''), hits: [] };
  if (table && !TABLES[table]) throw new Error(`unknown table "${table}" (feedback, lessons, decisions)`);
  const hits = log.db.prepare(`SELECT tbl AS "table", seq, snippet(search, 2, '[', ']', '…', 16) AS snippet, bm25(search) AS score
    FROM search WHERE search MATCH ? ${table ? 'AND tbl = ?' : ''} ORDER BY score LIMIT ?`)
    .all(...[match, ...(table ? [table] : []), clampLimit(limit)]);
  for (const h of hits) {
    const row = log.db.prepare(`SELECT timestamp FROM ${h.table} WHERE seq = ?`).get(h.seq);
    h.timestamp = row ? row.timestamp : null;
    h.score = Math.round(h.score * 100) / 100;
  }
  return { query: String(text), hits };
}

function read(log, table, from, to) {
  if (!TABLES[table]) throw new Error(`unknown table "${table}" (feedback, lessons, decisions)`);
  const start = Math.max(1, Number(from) || 1);
  const end = Math.min(start + MAX_WINDOW - 1, Math.max(start, Number(to) || start + 4));
  const rows = log.db.prepare(`SELECT seq, json FROM ${table} WHERE seq BETWEEN ? AND ? ORDER BY seq`).all(start, end);
  return { table, from: start, to: end, total: log.counts[table], records: rows.map((r) => ({ seq: r.seq, record: JSON.parse(r.json) })) };
}

function clampLimit(limit) {
  const n = Math.floor(Number(limit));
  return Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(n) && n > 0 ? n : DEFAULT_LIMIT));
}

/** Run one read-only SELECT. Throws on anything that could write or returns no rows. */
function query(log, sql, { limit = DEFAULT_LIMIT } = {}) {
  const text = String(sql || '').trim();
  if (!text) throw new Error('give a SELECT statement, e.g. thumbgate log query "SELECT signal, count(*) FROM feedback GROUP BY signal"');
  let stmt;
  try {
    stmt = log.db.prepare(text);
  } catch (err) {
    throw new Error(`SQL error: ${err.message}`);
  }
  if (!stmt.readonly || !stmt.reader) throw new Error('only read-only statements that return rows (SELECT, WITH ... SELECT) are allowed');
  const max = clampLimit(limit);
  const rows = [];
  let truncated = false;
  for (const row of stmt.iterate()) {
    if (rows.length >= max) { truncated = true; break; }
    rows.push(row);
  }
  return { sql: text, columns: stmt.columns().map((c) => c.name), rows, truncated, limit: max };
}

// ---- text output -----------------------------------------------------------------------------------------------

function formatDescribe(d) {
  const lines = ['ThumbGate raw logs (this project; --all-projects for every project). Read-only SQL: thumbgate log query "SELECT ..."', ''];
  for (const [name, t] of Object.entries(d.tables)) {
    lines.push(`${name}  ${t.rows} rows  ${t.about} (${t.file})${t.first ? `  ${String(t.first).slice(0, 10)} → ${String(t.last).slice(0, 10)}` : ''}`);
    lines.push(`  columns: ${t.columns.join(', ')}`);
    if (t.sample) lines.push(`  latest: ${clip(Object.entries(t.sample).filter(([, v]) => v != null).map(([k, v]) => `${k}=${v}`).join(' | '), 240)}`);
    lines.push('');
  }
  lines.push('Full-text: thumbgate log search <terms>   Verbatim rows: thumbgate log read <table> <seq> [--to N]');
  lines.push("Every table has a json column: SELECT json_extract(json, '$.richContext.domain') FROM feedback");
  return lines.join('\n');
}

function formatSearch(r) {
  if (!r.query.trim()) return 'Usage: thumbgate log search <terms> [--table feedback|lessons|decisions] [--limit N]';
  const lines = [`Raw log matches for "${r.query}": ${r.hits.length}`];
  for (const h of r.hits) lines.push(`  ${h.table} #${h.seq}  ${String(h.timestamp || '').slice(0, 16).replace('T', ' ')}  ${clip(h.snippet.replace(/\s+/g, ' '), 200)}`);
  if (r.hits.length) lines.push('', `Read the rows around a match: thumbgate log read ${r.hits[0].table} ${r.hits[0].seq}`);
  return lines.join('\n');
}

function formatRead(r) {
  const lines = [`${r.table} rows ${r.from}-${r.to} of ${r.total}`];
  for (const rec of r.records) lines.push('', `#${rec.seq}`, JSON.stringify(rec.record, null, 2));
  if (!r.records.length) lines.push('(no rows in that range)');
  return lines.join('\n');
}

function formatQuery(r) {
  const lines = [r.columns.join('\t')];
  for (const row of r.rows) lines.push(r.columns.map((c) => clip(row[c] == null ? '' : String(row[c]).replace(/\s+/g, ' '), 300)).join('\t'));
  lines.push(`(${r.rows.length} row${r.rows.length === 1 ? '' : 's'}${r.truncated ? `, stopped at --limit ${r.limit}` : ''})`);
  return lines.join('\n');
}

const USAGE = [
  'Usage: thumbgate log <describe|search|read|query> [...]',
  '  thumbgate log describe',
  '  thumbgate log search <terms> [--table feedback|lessons|decisions] [--limit N]',
  '  thumbgate log read <table> <seq> [--to N]',
  '  thumbgate log query "<SELECT ...>" [--limit N]',
  '  flags: --json, --all-projects',
].join('\n');

function run(argv = [], { cwd = process.cwd(), env = process.env, rows } = {}) {
  const positional = [];
  const flags = { json: false, allProjects: false, limit: null, table: null, to: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = (name) => (a.startsWith(`--${name}=`) ? a.slice(name.length + 3) : (i += 1, argv[i]));
    if (a === '--json') flags.json = true;
    else if (a === '--all-projects') flags.allProjects = true;
    else if (a === '--limit' || a.startsWith('--limit=')) flags.limit = value('limit');
    else if (a === '--table' || a.startsWith('--table=')) flags.table = value('table');
    else if (a === '--to' || a.startsWith('--to=')) flags.to = value('to');
    else positional.push(a);
  }
  const [sub, ...rest] = positional;
  if (!['describe', 'search', 'read', 'query'].includes(sub)) return { code: sub ? 1 : 0, out: USAGE };
  let log;
  try {
    log = openLog({ cwd, env, allProjects: flags.allProjects, rows });
  } catch (err) {
    return { code: 1, out: `Could not open the raw logs: ${err.message}` };
  }
  try {
    let result;
    let text;
    if (sub === 'describe') { result = describe(log); text = formatDescribe(result); }
    if (sub === 'search') { result = search(log, rest.join(' '), { table: flags.table, limit: flags.limit || 10 }); text = formatSearch(result); }
    if (sub === 'read') { result = read(log, rest[0], rest[1], flags.to); text = formatRead(result); }
    if (sub === 'query') { result = query(log, rest.join(' '), { limit: flags.limit }); text = formatQuery(result); }
    return { code: 0, out: flags.json ? JSON.stringify(result, null, 2) : text };
  } catch (err) {
    return { code: 1, out: err.message };
  } finally {
    log.db.close();
  }
}

module.exports = { TABLES, openLog, describe, search, read, query, run, ftsQuery };

if (require.main === module) {
  const { code, out } = run(process.argv.slice(2));
  console.log(out);
  process.exitCode = code;
}
