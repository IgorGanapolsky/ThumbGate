'use strict';

// 01-event-store.test.js — runs against the module the patch adds.
// Run: node --test implementation/thumbgate-autonomy/tests/01-event-store.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../scripts/event-store.js');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-events-'));
}

function readAll(dir) {
  return store.readEvents({ dir });
}

test('appends a hash-chained, monotonically sequenced log', () => {
  const dir = tmpdir();
  const a = store.appendEvent({ type: 'receipt', payload: { actionId: 'a1', decision: 'allow' } }, { dir });
  const b = store.appendEvent({ type: 'receipt', payload: { actionId: 'a2', decision: 'deny' } }, { dir });
  assert.strictEqual(a.seq, 1);
  assert.strictEqual(b.seq, 2);
  const events = readAll(dir);
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].prevHash, 'GENESIS');
  assert.strictEqual(events[1].prevHash, events[0].hash);
  assert.ok(store.verify({ dir }).ok);
});

test('replay rebuilds receipts, gates, policy and feedback counts', () => {
  const dir = tmpdir();
  store.appendEvent({ type: 'receipt', payload: { actionId: 'x1', decision: 'deny', policyHash: 'p1', ruleId: 'g1' } }, { dir });
  store.appendEvent({ type: 'gate.tuned', payload: { gateId: 'g1', action: 'warn', reason: 'override share' } }, { dir });
  store.appendEvent({ type: 'feedback', payload: { signal: 'down' } }, { dir });
  store.appendEvent({ type: 'feedback', payload: { signal: 'up' } }, { dir });
  const { state } = store.replay({ dir });
  assert.strictEqual(state.receipts.x1.decision, 'deny');
  assert.strictEqual(state.gates.g1.action, 'warn');
  assert.strictEqual(state.policy.hash, 'p1');
  assert.strictEqual(state.feedback.down, 1);
  assert.strictEqual(state.feedback.up, 1);
});

test('repeating an idempotency key writes nothing new', () => {
  const dir = tmpdir();
  const one = store.appendEvent({ type: 'receipt', idempotencyKey: 'k1', payload: { actionId: 'a' } }, { dir });
  const two = store.appendEvent({ type: 'receipt', idempotencyKey: 'k1', payload: { actionId: 'a' } }, { dir });
  assert.strictEqual(one.duplicate, false);
  assert.strictEqual(two.duplicate, true);
  assert.strictEqual(readAll(dir).length, 1);
});

test('scrubs secret-shaped keys and clamps long strings', () => {
  const dir = tmpdir();
  store.appendEvent({
    type: 'feedback',
    payload: { signal: 'down', apiKey: 'sk-live-should-not-be-stored', note: 'x'.repeat(5000), nested: { password: 'hunter2', keep: 'yes' } },
  }, { dir });
  const [event] = readAll(dir);
  const text = JSON.stringify(event);
  assert.ok(!text.includes('sk-live-should-not-be-stored'));
  assert.ok(!text.includes('hunter2'));
  assert.strictEqual(event.payload.nested.keep, 'yes');
  assert.ok(event.payload.note.length <= 2000);
});

test('verify reports an edited line instead of trusting it', () => {
  const dir = tmpdir();
  store.appendEvent({ type: 'receipt', payload: { actionId: 'a1', decision: 'allow' } }, { dir });
  store.appendEvent({ type: 'receipt', payload: { actionId: 'a2', decision: 'deny' } }, { dir });
  const [file] = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(dir, n));
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const edited = JSON.parse(lines[1]);
  edited.payload.decision = 'allow';
  lines[1] = JSON.stringify(edited);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const result = store.verify({ dir });
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((e) => e.reason === 'edited'));
});

test('migrateLegacy imports today\'s files once', () => {
  const dir = tmpdir();
  const feedbackDir = tmpdir();
  fs.writeFileSync(path.join(feedbackDir, 'action-receipts.jsonl'), [
    JSON.stringify({ recordedAt: '2026-12-01T10:00:00.000Z', toolName: 'Bash', decision: 'warn', entryHash: 'h1', actionId: 'a1', seq: 1 }),
    JSON.stringify({ recordedAt: '2026-12-01T11:00:00.000Z', toolName: 'Bash', decision: 'deny', entryHash: 'h2', actionId: 'a2', seq: 2 }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(feedbackDir, 'self-improvement-history.jsonl'), `${JSON.stringify({ at: '2026-12-02T09:00:00.000Z', mode: 'propose', learnedGates: 4 })}\n`);
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), `${JSON.stringify({ id: 'f1', timestamp: '2026-12-02T09:05:00.000Z', signal: 'down' })}\n`);

  const first = store.migrateLegacy({ dir, feedbackDir });
  assert.strictEqual(first.total, 4);
  const second = store.migrateLegacy({ dir, feedbackDir });
  assert.strictEqual(second.total, 0);
  assert.strictEqual(second.skipped, 4);
  assert.strictEqual(readAll(dir).length, 4);
  assert.ok(store.verify({ dir }).ok);
});

test('rejects an event type that is not a plain name', () => {
  assert.throws(() => store.appendEvent({ type: 'Bad Type!', payload: {} }, { dir: tmpdir() }), /event type/);
});
