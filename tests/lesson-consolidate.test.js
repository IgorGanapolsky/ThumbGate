'use strict';

// Lesson consolidation (scripts/lesson-consolidate.js): duplicates and drifted lessons, report-only by default.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { findDuplicateGroups, buildPlan, applyPlan } = require('../scripts/lesson-consolidate');

const SAME = 'Run the migration dry-run before applying it to the shared database.';

test('groups near-identical lessons with the same signal and keeps the most up-voted', () => {
  const groups = findDuplicateGroups([
    { id: 'a', signal: 'negative', content: SAME, timestamp: '2026-11-01T00:00:00Z' },
    { id: 'b', signal: 'negative', content: `${SAME} `, upVotes: 3, timestamp: '2026-10-01T00:00:00Z' },
    { id: 'c', signal: 'negative', content: SAME.replace('Run', 'run'), timestamp: '2026-12-01T00:00:00Z' },
    { id: 'up', signal: 'positive', content: SAME },
    { id: 'other', signal: 'negative', content: 'Never edit generated client files; change the schema instead.' },
    { id: 'gone', signal: 'negative', content: SAME, demoted: true },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keep.id, 'b');
  assert.deepEqual(groups[0].duplicates.map((d) => d.id).sort(), ['a', 'c']);
});

test('plan adds drifted lessons, apply demotes them with a backup and leaves other rows alone', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-'));
  const rows = [
    { id: 'k', signal: 'negative', content: SAME, upVotes: 1 },
    { id: 'd', signal: 'negative', content: SAME },
    { id: 'drift', signal: 'negative', content: 'Never hand-edit src/old-router.js' },
    { id: 'keep2', signal: 'positive', content: 'Thanks, the tests ran first.' },
  ];
  const plan = buildPlan(rows, { cwd });
  assert.deepEqual(plan.changes.map((c) => c.id).sort(), ['d', 'drift']);
  assert.match(plan.changes.find((c) => c.id === 'd').reason, /^duplicate_of:k$/);

  const file = path.join(cwd, 'memory-log.jsonl');
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\nnot json\n`);
  const before = fs.readFileSync(file, 'utf8');
  const res = applyPlan(file, plan.changes, { now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(res.demoted, 2);
  assert.equal(fs.readFileSync(res.backup, 'utf8'), before);
  const after = fs.readFileSync(file, 'utf8').split('\n');
  assert.ok(after.includes('not json'));
  const byId = Object.fromEntries(after.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).map((r) => [r.id, r]));
  assert.equal(byId.d.demoted, true);
  assert.equal(byId.drift.demoted, true);
  assert.equal(byId.k.demoted, undefined);
  assert.equal(byId.keep2.demoted, undefined);
  assert.equal(applyPlan(file, plan.changes).demoted, 0, 'a second apply changes nothing');
});

test('cli: report-only by default, --apply demotes', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-cli-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-fb-'));
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const rows = [
    { id: 'x1', signal: 'negative', content: SAME, timestamp: '2026-12-01T00:00:00Z', projectKey },
    { id: 'x2', signal: 'negative', content: SAME, timestamp: '2026-12-01T01:00:00Z', projectKey },
  ];
  const file = path.join(feedbackDir, 'memory-log.jsonl');
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const report = spawnSync(process.execPath, [cli, 'lesson-consolidate', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout.slice(report.stdout.indexOf('{')));
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.applied, null);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"demoted":true/);
  const applied = spawnSync(process.execPath, [cli, 'lesson-consolidate', '--apply'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /Demoted 1 lessons/);
  const after = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(after.filter((r) => r.demoted).map((r) => r.id), ['x1']);
});

test('apply reaches a nested project store, and never a same-id row of another project', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-nested-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-nfb-'));
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const nested = path.join(feedbackDir, 'projects', 'app');
  fs.mkdirSync(nested, { recursive: true });
  const mine = [
    { id: 'n1', signal: 'negative', content: SAME, timestamp: '2026-12-01T00:00:00Z', projectKey },
    { id: 'n2', signal: 'negative', content: SAME, timestamp: '2026-12-01T01:00:00Z', projectKey },
  ];
  fs.writeFileSync(path.join(nested, 'memory-log.jsonl'), `${mine.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const other = { id: 'n1', signal: 'negative', content: SAME, projectKey: 'local_someoneelse' };
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${JSON.stringify(other)}\n`);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'lesson-consolidate', '--apply', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
  assert.equal(report.duplicates, 1);
  assert.equal(report.applied.demoted, 1);
  const nestedRows = fs.readFileSync(path.join(nested, 'memory-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(nestedRows.filter((r) => r.demoted).length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(feedbackDir, 'memory-log.jsonl'), 'utf8'), /"demoted":true/);
});

test('cli: a lesson shown 3+ times with the same mistake back each time is demoted as ineffective', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-eff-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-eff-fb-'));
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const lessons = [
    { id: 'useless', signal: 'negative', content: 'Never force-push to main.', timestamp: '2026-11-01T00:00:00Z', projectKey },
    { id: 'works', signal: 'negative', content: 'Run the migration dry-run first.', timestamp: '2026-11-01T00:00:00Z', projectKey },
  ];
  const day = 24 * 60 * 60 * 1000;
  const injections = [];
  const downs = [];
  for (let i = 0; i < 4; i += 1) {
    const t = Date.UTC(2026, 10, 2) + i * day;
    injections.push({ injectedAt: new Date(t).toISOString(), lessonId: 'useless', tags: ['force-push'] });
    injections.push({ injectedAt: new Date(t).toISOString(), lessonId: 'works', tags: ['migration-dry-run'] });
    downs.push({ signal: 'negative', timestamp: new Date(t + 60000).toISOString(), tags: ['force-push'], projectKey });
  }
  const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const file = path.join(feedbackDir, 'memory-log.jsonl');
  fs.writeFileSync(file, jsonl(lessons));
  fs.writeFileSync(path.join(feedbackDir, 'lesson-injections.jsonl'), jsonl(injections));
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl(downs));
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const report = spawnSync(process.execPath, [cli, 'lesson-consolidate', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout.slice(report.stdout.indexOf('{')));
  assert.equal(parsed.ineffective, 1);
  assert.equal(parsed.repeatMissesPer100, 50);
  assert.equal(parsed.repeatMissesPer100WithoutIneffective, 0);
  assert.deepEqual(parsed.changes, [{ id: 'useless', reason: 'ineffective:4/4' }]);
  const applied = spawnSync(process.execPath, [cli, 'lesson-consolidate', '--apply'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /Repeat mistakes per 100 lessons shown: 50 now, 0 over the rest/);
  const after = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(after.filter((r) => r.demoted).map((r) => [r.id, r.demoteReason]), [['useless', 'ineffective:4/4']]);
});

test('per-rule repeat rates are reported and a rule never shown in 30+ days is planned as dead', () => {
  const effect = require('../scripts/lesson-effect');
  const day = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 7);
  const injections = [];
  const downs = [];
  for (let i = 0; i < 4; i += 1) {
    const at = now - (40 - i) * day;
    injections.push({ at, lessonId: 'repeater', tags: ['force-push'], terms: [], heldOut: false });
    injections.push({ at, lessonId: 'quiet', tags: ['dry-run'], terms: [], heldOut: false });
    downs.push({ at: at + 60000, tags: ['force-push'] });
  }
  const result = effect.ineffectiveLessons(injections, downs);
  assert.deepEqual(result.rules.map((r) => [r.lessonId, r.shown, r.repeats, r.per100]), [['repeater', 4, 4, 100], ['quiet', 4, 0, 0]]);
  const lessons = [
    { id: 'repeater', signal: 'negative', timestamp: '2026-10-01T00:00:00Z' },
    { id: 'quiet', signal: 'negative', timestamp: '2026-10-01T00:00:00Z' },
    { id: 'ghost', signal: 'negative', timestamp: '2026-10-01T00:00:00Z' },
    { id: 'fresh', signal: 'negative', timestamp: '2026-12-01T00:00:00Z' },
    { id: 'praise', signal: 'positive', timestamp: '2026-10-01T00:00:00Z' },
  ];
  assert.deepEqual(effect.deadLessons(lessons, result, { now }).map((d) => d.id), ['ghost']);
  const plan = buildPlan(lessons, { effect: result, now });
  assert.deepEqual(plan.changes.map((c) => c.id).sort(), ['ghost', 'repeater']);
  // A young injection log cannot call anything dead.
  const young = effect.ineffectiveLessons([{ at: now - 2 * day, lessonId: 'quiet', tags: [], terms: [], heldOut: false }], []);
  assert.deepEqual(effect.deadLessons(lessons, young, { now }), []);
});

test('cli: a lesson shown only in a nested store is not planned as dead', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-nest-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-nest-fb-'));
  const nested = path.join(feedbackDir, 'projects', 'app');
  fs.mkdirSync(nested, { recursive: true });
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const day = 24 * 60 * 60 * 1000;
  const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const lesson = { id: 'nested-live', signal: 'negative', content: 'Run the migration dry-run first.', timestamp: new Date(Date.now() - 60 * day).toISOString(), projectKey };
  fs.writeFileSync(path.join(nested, 'memory-log.jsonl'), jsonl([lesson]));
  fs.writeFileSync(path.join(nested, 'lesson-injections.jsonl'), jsonl([{ injectedAt: new Date().toISOString(), lessonId: 'nested-live', tags: [] }]));
  fs.writeFileSync(path.join(feedbackDir, 'lesson-injections.jsonl'), jsonl([{ injectedAt: new Date(Date.now() - 40 * day).toISOString(), lessonId: 'other', tags: [] }]));
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const report = spawnSync(process.execPath, [cli, 'lesson-consolidate', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout.slice(report.stdout.indexOf('{')));
  assert.equal(parsed.checked, 1);
  assert.equal(parsed.dead, 0);
});

test('cli: --all-projects checks old lessons saved without a projectKey, and a project-scoped pass does not', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-all-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consolidate-all-fb-'));
  const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const file = path.join(feedbackDir, 'memory-log.jsonl');
  fs.writeFileSync(file, jsonl([
    { id: 'old-a', signal: 'negative', content: SAME, timestamp: '2026-10-01T00:00:00Z' },
    { id: 'old-b', signal: 'negative', content: SAME, timestamp: '2026-10-02T00:00:00Z' },
  ]));
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const run = (...args) => spawnSync(process.execPath, [cli, 'lesson-consolidate', ...args], { cwd, env, encoding: 'utf8', timeout: 60000 });
  const parse = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); };
  assert.equal(parse(run('--json')).checked, 0);
  const all = parse(run('--json', '--all-projects'));
  assert.equal(all.checked, 2);
  assert.equal(all.duplicates, 1);
  const applied = run('--apply', '--all-projects');
  assert.equal(applied.status, 0, applied.stderr);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.filter((r) => r.demoted).length, 1);
});
