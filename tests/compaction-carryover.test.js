'use strict';

// Lessons re-shown after a Claude Code compaction (scripts/compaction-carryover.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const carry = require('../scripts/compaction-carryover');

function writeInjections(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lesson-injections.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

const LESSONS = [
  { id: 'l1', title: 'Run the migration dry-run before applying', content: 'Always run the migration dry-run before applying it to the shared database.', tags: ['db'] },
  { id: 'l2', title: 'Do not edit generated files', content: 'Generated client files get overwritten; change the schema instead.', tags: ['codegen'] },
  { id: 'l3', title: 'Voted down lesson', content: 'This lesson was voted down after it was shown.', upVotes: 0, downVotes: 2 },
];

test('lists this session’s lessons newest first, once each, skipping other sessions and voted-down lessons', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [
    { sessionId: 's1', lessonId: 'l1' },
    { sessionId: 's2', lessonId: 'l2' },
    { sessionId: 's1', lessonId: 'l3' },
    { sessionId: 's1', lessonId: 'l2' },
    { sessionId: 's1', lessonId: 'l1' },
  ]);
  assert.deepEqual(carry.sessionLessonIds(dir, 's1'), ['l1', 'l2', 'l3']);
  const chosen = carry.carryoverLessons({ feedbackDir: dir, sessionId: 's1', rows: LESSONS });
  assert.deepEqual(chosen.map((l) => l.id), ['l1', 'l2']);
  const lines = carry.formatCarryover(chosen);
  assert.match(lines[0], /re-shown because the conversation was compacted/);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^1\. .*dry-run/);
  assert.doesNotMatch(lines.join('\n'), /system-reminder/);
});

test('held-out rows (never shown) are not carried over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [{ sessionId: 's', lessonId: 'l1', heldOut: true }, { sessionId: 's', lessonId: 'l2' }]);
  assert.deepEqual(carry.sessionLessonIds(dir, 's'), ['l2']);
});

test('respects the limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  writeInjections(dir, [{ sessionId: 's', lessonId: 'l1' }, { sessionId: 's', lessonId: 'l2' }]);
  assert.equal(carry.carryoverLessons({ feedbackDir: dir, sessionId: 's', rows: LESSONS, limit: 1 }).length, 1);
});

test('only a compact SessionStart with a session id triggers it, and it can be turned off', () => {
  assert.deepEqual(carry.carryoverReminder({ hookInput: null }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'startup', session_id: 'x' } }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'compact' } }), []);
  assert.deepEqual(carry.carryoverReminder({ hookInput: { source: 'compact', session_id: 'x' }, env: { THUMBGATE_COMPACT_CARRYOVER: '0' } }), []);
});

test('readHookInput tolerates empty or plain text stdin', () => {
  assert.equal(carry.readHookInput(''), null);
  assert.equal(carry.readHookInput('hello'), null);
  assert.deepEqual(carry.readHookInput('{"source":"compact"}'), { source: 'compact' });
});

test('missing injection log gives nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-'));
  assert.deepEqual(carry.sessionLessonIds(dir, 's1'), []);
});

test('end to end: session-start after compaction re-shows the session’s lessons', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-carry-proj-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${LESSONS.map((l) => JSON.stringify({ ...l, signal: 'negative', timestamp: '2026-12-01T00:00:00Z' })).join('\n')}\n`);
  writeInjections(feedbackDir, [{ sessionId: 'sess-9', lessonId: 'l2' }]);
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SELF_IMPROVE: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const run = (input) => spawnSync(process.execPath, [cli, 'session-start'], { cwd: project, env, input, encoding: 'utf8', timeout: 60000 });
  const after = run(JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: 'sess-9', cwd: project }));
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /re-shown because the conversation was compacted/);
  assert.match(after.stdout, /Generated client files/);
  const fresh = run(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-9', cwd: project }));
  assert.doesNotMatch(fresh.stdout, /re-shown because/);
});
