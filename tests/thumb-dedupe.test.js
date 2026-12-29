'use strict';

// Field report, 9 Dec 2026: the same thumb often landed in two of the three logs a minute apart, so every counter had to
// remove the duplicate. One definition of "same thumb", used on write and on read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sameThumb, dedupeThumbRows, findTwinAcrossStores } = require('../scripts/feedback-actor');

const row = (over) => ({ id: `fb_${Math.random()}`, signal: 'negative', context: 'thumbs down on the deploy claim', reviewOrigin: 'human', actor: 'human', timestamp: '2026-12-09T11:25:00Z', scope: { projectId: 'thumbgate' }, ...over });

test('the person row and an agent re-log a minute apart in one session are one thumb', () => {
  const person = row({ sessionId: 's1' });
  const agent = row({ sessionId: 's1', reviewOrigin: 'automated', actor: 'agent', context: 'thumbs down on the deploy claim, logged by agent', timestamp: '2026-12-09T11:26:00Z' });
  assert.equal(sameThumb(person, agent), true);
  assert.deepEqual(dedupeThumbRows([agent, person]).map((r) => r.reviewOrigin), ['human']);
});

test('same words in two different replies stay two thumbs', () => {
  const a = row({ sessionId: 's1', replyId: 'r1' });
  const b = row({ sessionId: 's1', replyId: 'r2', timestamp: '2026-12-09T11:26:00Z' });
  assert.equal(sameThumb(a, b), false);
  assert.equal(dedupeThumbRows([a, b]).length, 2);
});

test('same words in two sessions, or two projects, stay two thumbs', () => {
  assert.equal(sameThumb(row({ sessionId: 's1' }), row({ sessionId: 's2' })), false);
  assert.equal(sameThumb(row({}), row({ scope: { projectId: 'other' } })), false);
});

test('identical long words within ten minutes in two logs are one thumb; far apart, or in one log, they are two', () => {
  assert.equal(sameThumb(row({}), row({ timestamp: '2026-12-09T11:28:00Z' }), { crossLog: true }), true);
  assert.equal(sameThumb(row({}), row({ timestamp: '2026-12-09T12:25:00Z' }), { crossLog: true }), false);
  assert.equal(sameThumb(row({}), row({ timestamp: '2026-12-09T11:28:00Z' })), false);
});

test('dedupeThumbRows merges identical words only across two log files', () => {
  const a = row({ id: 'a' });
  const b = row({ id: 'b', timestamp: '2026-12-09T11:26:00Z' });
  assert.equal(dedupeThumbRows([a, b], { sources: ['one.jsonl', 'two.jsonl'] }).length, 1);
  assert.equal(dedupeThumbRows([a, b], { sources: ['one.jsonl', 'one.jsonl'] }).length, 2);
});

test('a short bare thumb typed twice is not merged on words alone', () => {
  assert.equal(sameThumb(row({ context: 'thumbs down' }), row({ context: 'thumbs down', timestamp: '2026-12-09T11:26:00Z' })), false);
});

test('a prompt-id source key is one thumb whatever the time; a content key only inside the repeat window', () => {
  const a = row({ sourceEvent: { key: 'fev_1', promptIdHash: 'p1' } });
  const b = row({ sourceEvent: { key: 'fev_1', promptIdHash: 'p1' }, timestamp: '2026-12-09T18:00:00Z' });
  assert.equal(dedupeThumbRows([a, b]).length, 1);
  const c = row({ context: 'thumbs down', sourceEvent: { key: 'fev_2' } });
  assert.equal(dedupeThumbRows([c, { ...c, id: 'later', timestamp: '2026-12-09T11:27:00Z' }]).length, 2);
  assert.equal(dedupeThumbRows([c, { ...c, id: 'redelivered', timestamp: '2026-12-09T11:25:04Z' }]).length, 1);
});

test('an agent logging its own, different mistake right after the person thumb is not merged', () => {
  const person = row({ sessionId: 's1', context: 'thumbs down on the deploy claim' });
  const agent = row({ sessionId: 's1', reviewOrigin: 'automated', actor: 'agent', context: 'migration ran against the wrong database', timestamp: '2026-12-09T11:26:00Z' });
  assert.equal(sameThumb(person, agent), false);
});

test('order is kept and unrelated rows survive', () => {
  const a = row({ context: 'first unrelated complaint here', timestamp: '2026-12-09T09:00:00Z' });
  const b = row({ signal: 'positive', context: 'nice work on the fix', timestamp: '2026-12-09T09:01:00Z' });
  assert.deepEqual(dedupeThumbRows([a, b]), [a, b]);
});

test('capture writes a thumb once even when another log already holds it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-dedupe-'));
  const feedbackDir = path.join(root, '.thumbgate');
  fs.mkdirSync(path.join(feedbackDir, 'projects', 'other'), { recursive: true });
  const existing = row({ id: 'fb_existing', timestamp: new Date().toISOString(), context: 'deploy claim was never verified live', sessionId: 's9', replyId: 'r9' });
  fs.writeFileSync(path.join(feedbackDir, 'projects', 'other', 'feedback-log.jsonl'), `${JSON.stringify(existing)}\n`);
  const twin = findTwinAcrossStores({ ...existing, id: 'fb_new' }, { feedbackDir });
  assert.equal(twin && twin.id, 'fb_existing');
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  try {
    const { captureFeedback } = require('../scripts/feedback-loop');
    const result = captureFeedback({ signal: 'down', context: existing.context, whatWentWrong: 'The agent claimed the deploy was live without checking production.', whatToChange: 'Always curl the live health endpoint before saying deployed.', sessionId: 's9', replyId: 'r9', reviewOrigin: 'human', actor: 'human', scope: { projectId: 'thumbgate' } });
    assert.equal(result.duplicate, true);
    const own = path.join(feedbackDir, 'feedback-log.jsonl');
    assert.equal(fs.existsSync(own) ? fs.readFileSync(own, 'utf8').trim().split('\n').filter(Boolean).length : 0, 0);
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; }
});

test('a burst of identical-time rows stays linear and still removes a real twin', () => {
  // 40,000 rows share one timestamp (an import, or an oversized log): scanning every earlier row per row was quadratic.
  const burst = Array.from({ length: 40000 }, (_, i) => row({ id: `fb_b${i}`, sessionId: `s${i}`, context: `distinct thumb number ${i} about a different claim`, timestamp: '2026-12-09T11:00:00Z' }));
  const person = row({ id: 'fb_person', sessionId: 'twin', timestamp: '2026-12-09T12:00:00Z' });
  const agent = row({ id: 'fb_agent', sessionId: 'twin', reviewOrigin: 'automated', actor: 'agent', timestamp: '2026-12-09T12:00:30Z' });
  const started = Date.now();
  const out = dedupeThumbRows([...burst, agent, person]);
  assert.ok(Date.now() - started < 5000, `dedupe of a 40k burst took ${Date.now() - started} ms`);
  assert.equal(out.length, burst.length + 1);
  assert.equal(out.some((r) => r.id === 'fb_agent'), false);
  assert.equal(out.some((r) => r.id === 'fb_person'), true);
});

test('the same large batch in two logs is still one thumb each, not capped by a recent-rows window', () => {
  // Codex review on the cap: 33+ distinct thumbs followed by their copies from another log must all pair up.
  const batch = (prefix) => Array.from({ length: 80 }, (_, i) => row({ id: `${prefix}${i}`, sessionId: `s${i}`, context: `distinct thumb number ${i} about a different claim`, timestamp: '2026-12-09T11:00:00Z' }));
  const rows = [...batch('a'), ...batch('b')];
  const sources = rows.map((_, i) => (i < 80 ? 'log-a' : 'log-b'));
  assert.equal(dedupeThumbRows(rows, { sources }).length, 80);
});

test('rows that share a thumbId are one thumb, even days apart or in different words (AGENT-3794)', () => {
  const local = row({ id: 'fb_local', thumbId: 'fb_cloud', context: 'a short local note' });
  const cloud = row({ id: 'fb_cloud', thumbId: 'fb_cloud', context: 'the cloud copy has other words', timestamp: '2026-12-20T09:00:00Z', reviewOrigin: 'imported', actor: undefined });
  assert.equal(sameThumb(local, cloud), true);
  assert.deepEqual(dedupeThumbRows([local, cloud], { sources: ['a.jsonl', 'b.jsonl'] }).map((r) => r.id), ['fb_local']);
});

test('different thumbIds never merge, and a row without one falls back to the old rules', () => {
  const a = row({ thumbId: 'fb_1', sessionId: 's1', replyId: 'r1' });
  const b = row({ thumbId: 'fb_2', sessionId: 's1', replyId: 'r2' });
  assert.equal(sameThumb(a, b), false);
  assert.equal(dedupeThumbRows([a, b]).length, 2);
});

test('a capture stores a thumbId (its own id by default, a caller-supplied one when given) and a repeat of that id is not counted twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-thumbid-'));
  const { captureFeedback } = require('../scripts/feedback-loop');
  const opts = { feedbackDir: dir, cwd: dir };
  const first = captureFeedback({ signal: 'down', context: 'thumbs down: the summary claimed tests passed without running them', whatWentWrong: 'claimed pass unrun', whatToChange: 'run tests first', thumbId: 'fb_cloud_1', reviewOrigin: 'human' }, opts);
  assert.equal(first.accepted, true);
  assert.equal(first.feedbackEvent.thumbId, 'fb_cloud_1');
  const second = captureFeedback({ signal: 'down', context: 'entirely different words typed later', whatWentWrong: 'x', whatToChange: 'y', thumbId: 'fb_cloud_1', reviewOrigin: 'human' }, opts);
  assert.equal(second.duplicate, true);
  const plain = captureFeedback({ signal: 'up', context: 'thumbs up: ran the tests before claiming done', whatWorked: 'ran tests', reviewOrigin: 'human' }, opts);
  assert.equal(plain.feedbackEvent.thumbId, plain.feedbackEvent.id);
});
