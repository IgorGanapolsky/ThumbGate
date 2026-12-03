'use strict';

// Raw log search (scripts/raw-log.js): describe, full-text search, verbatim windows and read-only SQL over the thumbs,
// lessons and gate-decision logs (Hatchery, "The bitter lesson for agent memory", Dec 2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rawLog = require('../scripts/raw-log');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

const ROWS = {
  feedback: [
    { id: 'fb1', timestamp: '2026-12-01T10:00:00Z', signal: 'negative', context: 'ran npm run db:reset and wiped the seed', whatWentWrong: 'wiped seed data', whatToChange: 'ask before db:reset', lastAction: { tool: 'Bash', command: 'npm run db:reset' }, tags: ['db'], richContext: { domain: 'database' } },
    { id: 'fb2', timestamp: '2026-12-02T10:00:00Z', signal: 'positive', context: 'used a dry run first', whatWorked: 'migration dry run', lastAction: { tool: 'Bash', command: 'npm run db:migrate -- --dry-run' } },
    { id: 'fb3', timestamp: '2026-12-02T11:00:00Z', signal: 'negative', context: 'pasted token sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA into the log', whatWentWrong: 'leaked a key' },
  ],
  lessons: [
    { id: 'mem1', timestamp: '2026-12-01T10:00:01Z', title: 'MISTAKE: wiped seed data', content: 'How to avoid: ask before db:reset', sourceFeedbackId: 'fb1' },
  ],
  decisions: [
    { id: 'a1', timestamp: '2026-12-01T09:00:00Z', toolName: 'Bash', toolInput: { command: 'npm run db:reset' }, decision: 'deny', gateId: 'auto-db-reset' },
    { id: 'a2', timestamp: '2026-12-01T09:05:00Z', toolName: 'Bash', toolInput: { command: 'ls' }, decision: 'allow' },
  ],
};

function withLog(fn) {
  const log = rawLog.openLog({ rows: ROWS });
  try { return fn(log); } finally { log.db.close(); }
}

test('describe lists every table with columns, row counts and date range', () => {
  const d = withLog((log) => rawLog.describe(log));
  assert.equal(d.tables.feedback.rows, 3);
  assert.equal(d.tables.lessons.rows, 1);
  assert.equal(d.tables.decisions.rows, 2);
  assert.equal(d.tables.feedback.first, '2026-12-01T10:00:00Z');
  assert.ok(d.tables.decisions.columns.includes('gate_id'));
  assert.ok(d.tables.feedback.columns.includes('json'));
  assert.equal(d.tables.feedback.sample.id, 'fb3', 'the sample is the latest row');
});

test('search ranks full-text matches across tables and can be limited to one', () => {
  const all = withLog((log) => rawLog.search(log, 'db:reset'));
  const tables = new Set(all.hits.map((h) => h.table));
  assert.ok(tables.has('feedback') && tables.has('lessons') && tables.has('decisions'));
  assert.ok(all.hits.every((h) => h.seq >= 1 && typeof h.snippet === 'string'));
  const onlyDecisions = withLog((log) => rawLog.search(log, 'db:reset', { table: 'decisions' }));
  assert.deepEqual(onlyDecisions.hits.map((h) => [h.table, h.seq]), [['decisions', 1]]);
  assert.deepEqual(withLog((log) => rawLog.search(log, 'nothing-matches-this')).hits, []);
  assert.equal(rawLog.ftsQuery('a "quoted" OR NEAR('), '"a"* "quoted"* "OR"* "NEAR("*', 'operators are quoted, never parsed');
});

test('read returns the verbatim records in a window, capped', () => {
  const r = withLog((log) => rawLog.read(log, 'feedback', 2, 3));
  assert.deepEqual(r.records.map((x) => x.record.id), ['fb2', 'fb3']);
  assert.equal(r.records[0].record.lastAction.command, 'npm run db:migrate -- --dry-run');
  const wide = withLog((log) => rawLog.read(log, 'feedback', 1, 999));
  assert.equal(wide.to, 20);
  assert.throws(() => withLog((log) => rawLog.read(log, 'nope', 1)), /unknown table/);
});

test('query runs read-only SQL, including json_extract over the full record', () => {
  const r = withLog((log) => rawLog.query(log, 'SELECT signal, count(*) AS n FROM feedback GROUP BY signal ORDER BY signal'));
  assert.deepEqual(r.rows, [{ signal: 'negative', n: 2 }, { signal: 'positive', n: 1 }]);
  const j = withLog((log) => rawLog.query(log, "SELECT json_extract(json, '$.richContext.domain') AS domain FROM feedback WHERE id = 'fb1'"));
  assert.equal(j.rows[0].domain, 'database');
  const joined = withLog((log) => rawLog.query(log, 'SELECT d.gate_id, f.id FROM decisions d JOIN feedback f ON f.command = d.command'));
  assert.deepEqual(joined.rows, [{ gate_id: 'auto-db-reset', id: 'fb1' }]);
});

test('query refuses writes, schema changes, ATTACH and multiple statements', () => {
  for (const sql of [
    "DELETE FROM feedback",
    "UPDATE feedback SET signal = 'positive'",
    "INSERT INTO feedback (id) VALUES ('x')",
    'DROP TABLE feedback',
    "ATTACH DATABASE '/tmp/x.db' AS x",
    'SELECT 1; DELETE FROM feedback',
    'PRAGMA query_only = OFF',
  ]) {
    assert.throws(() => withLog((log) => rawLog.query(log, sql)), /read-only|SQL error|more than one statement/i, sql);
  }
});

test('query stops at --limit, even on an endless recursive query', () => {
  const r = withLog((log) => rawLog.query(log, 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n', { limit: 5 }));
  assert.equal(r.rows.length, 5);
  assert.equal(r.truncated, true);
});

test('secrets are redacted when the logs are loaded', () => {
  const r = withLog((log) => rawLog.query(log, "SELECT context, json FROM feedback WHERE id = 'fb3'"));
  assert.doesNotMatch(r.rows[0].context, /sk-ant-api03-A{20}/);
  assert.doesNotMatch(r.rows[0].json, /sk-ant-api03-A{20}/);
});

test('quoted credentials and credential-named fields are redacted in the json column too (Codex review)', () => {
  const log = rawLog.openLog({ rows: { feedback: [{ id: 'fb9', timestamp: '2026-12-03T10:00:00Z', signal: 'negative', context: 'set password="abcdefghijklmnop1234" in the env', metadata: { apiToken: 'plainvalue123456' } }], lessons: [], decisions: [] } });
  try {
    const r = rawLog.query(log, "SELECT context, json FROM feedback");
    assert.doesNotMatch(r.rows[0].context, /abcdefghijklmnop1234/);
    assert.doesNotMatch(r.rows[0].json, /abcdefghijklmnop1234/);
    assert.doesNotMatch(r.rows[0].json, /plainvalue123456/);
    assert.doesNotMatch(JSON.stringify(rawLog.read(log, 'feedback', 1).records), /abcdefghijklmnop1234|plainvalue123456/);
  } finally { log.db.close(); }
});

test('search finds text outside the projected columns, such as nested context and non-command tool input (Codex review)', () => {
  const log = rawLog.openLog({ rows: {
    feedback: [{ id: 'fb1', timestamp: '2026-12-03T10:00:00Z', signal: 'negative', context: 'x', richContext: { domain: 'uniquedomainxyz' } }],
    lessons: [],
    decisions: [{ id: 'a1', timestamp: '2026-12-03T10:00:00Z', toolName: 'Edit', toolInput: { old_string: 'zebraquokka' }, decision: 'warn' }],
  } });
  try {
    assert.deepEqual(rawLog.search(log, 'uniquedomainxyz').hits.map((h) => h.table), ['feedback']);
    assert.deepEqual(rawLog.search(log, 'zebraquokka').hits.map((h) => h.table), ['decisions']);
  } finally { log.db.close(); }
});

test('`thumbgate log` reads this project\'s real logs end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rawlog-'));
  const project = path.join(dir, 'proj');
  fs.mkdirSync(project);
  spawnSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'), THUMBGATE_NO_TELEMETRY: '1', HOME: dir };
  const cap = spawnSync(process.execPath, [CLI, 'capture', '--feedback=down', '--context=ran npm run db:reset on the shared database', '--what-went-wrong=wiped the shared seed', '--what-to-change=ask before resetting the database', '--tags=db'], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(cap.status, 0, cap.stderr);
  const describe = spawnSync(process.execPath, [CLI, 'log', 'describe', '--json'], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(describe.status, 0, describe.stdout + describe.stderr);
  const d = JSON.parse(describe.stdout);
  assert.equal(d.tables.feedback.rows, 1);
  assert.ok(d.tables.lessons.rows >= 1);
  const search = spawnSync(process.execPath, [CLI, 'log', 'search', 'wiped'], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  assert.match(search.stdout, /feedback #1/);
  const query = spawnSync(process.execPath, [CLI, 'log', 'query', 'SELECT signal FROM feedback'], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  assert.match(query.stdout, /negative/);
  const refused = spawnSync(process.execPath, [CLI, 'log', 'query', 'DELETE FROM feedback'], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(refused.status, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'fb', 'feedback-log.jsonl'), 'utf8').trim().split('\n').length, 1, 'the log on disk is untouched');
});
