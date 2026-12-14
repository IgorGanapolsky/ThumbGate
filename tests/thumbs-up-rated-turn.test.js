'use strict';

// Field report 2026-12-14 (Claude Enterprise, thumbs-up learning 31/100): a "good job" rated a subagent hand-back as if
// the person had typed it, and a second thumbs-up "approved" ThumbGate's own capture_feedback tool instead of the work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tp = require('../scripts/thumbs-up-pattern');
const sendGate = require('../scripts/send-gate');

function transcript(entries) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tu-')), 's.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n'));
  return file;
}
const user = (text, t) => ({ type: 'user', timestamp: t, message: { role: 'user', content: text } });
const assistant = (blocks, t, id) => ({ type: 'assistant', timestamp: t, uuid: id, message: { id, role: 'assistant', content: blocks } });
const call = (name, input) => ({ type: 'tool_use', name, input });
const text = (t) => ({ type: 'text', text: t });

const SESSION = [
  user('is this alarm bad?', '2026-12-14T19:00:00Z'),
  assistant([call('Bash', { command: 'psn-alarm-triage --last' }), call('Read', { file_path: '/tmp/record.json' })], '2026-12-14T19:00:05Z', 'r1'),
  user('Another Claude session sent a message while you were working: <agent-message from="a1">fact check done</agent-message>', '2026-12-14T19:00:20Z'),
  assistant([call('mcp__thumbgate__capture_feedback', { signal: 'up' }), text('The alarm email: no real problem. One test order.')], '2026-12-14T19:00:30Z', 'r2'),
];

test('a thumbs-up rates the message the person typed, not a subagent hand-back', () => {
  const rated = tp.ratedTurn(transcript(SESSION), { signal: 'up' });
  assert.equal(rated.request, 'is this alarm bad?');
  assert.match(rated.reply, /no real problem/);
});

test('a thumbs-up credits the work of the turn and never a ThumbGate tool', () => {
  const rated = tp.ratedTurn(transcript(SESSION), { signal: 'up' });
  assert.deepEqual(rated.calls.map((c) => c.name), ['Bash', 'Read']);
  assert.ok(!/thumbgate/i.test(rated.tools));
});

test('a thumbs-down rates the same merged turn', () => {
  const rated = tp.ratedTurn(transcript(SESSION), { signal: 'down' });
  assert.equal(rated.request, 'is this alarm bad?');
  assert.equal(rated.calls.length, 2);
});

test('recordApproval skips ThumbGate tools and credits only the rated turn', () => {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tu-fb-'));
  sendGate.evaluate({ feedbackDir, toolName: 'Bash', toolInput: { command: 'psn-alarm-triage --last' }, sessionId: 's' });
  sendGate.evaluate({ feedbackDir, toolName: 'Bash', toolInput: { command: 'rm -rf build-cache' }, sessionId: 's' });
  sendGate.evaluate({ feedbackDir, toolName: 'mcp__thumbgate__capture_feedback', toolInput: { signal: 'up' }, sessionId: 's' });
  const ratedCalls = [{ name: 'Bash', summary: 'psn-alarm-triage --last' }];
  const approval = sendGate.recordApproval({ feedbackDir, sessionId: 's', ratedCalls });
  assert.ok(approval, 'the rated command is credited');
  assert.notEqual(approval.toolName, 'mcp__thumbgate__capture_feedback');
  assert.match(approval.signature, /psn-alarm-triage/);
  // Without a known turn the last non-ThumbGate action is credited, never the feedback tool.
  const fallback = sendGate.recordApproval({ feedbackDir, sessionId: 's' });
  assert.ok(!/thumbgate/i.test(fallback.toolName));
});

test('a real person message that merely quotes an agent phrase is not merged away', () => {
  const rated = tp.ratedTurn(transcript([
    user('summarise the report', '2026-12-14T19:00:00Z'),
    assistant([text('Done: three findings.')], '2026-12-14T19:00:05Z', 'a'),
    user('now fix the bug', '2026-12-14T19:01:00Z'),
    assistant([call('Edit', { file_path: 'a.js' }), text('Fixed.')], '2026-12-14T19:01:05Z', 'b'),
  ]), { signal: 'up' });
  assert.equal(rated.request, 'now fix the bug');
});

test('a shell-invoked ThumbGate command is never credited or held', () => {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tu-sh-'));
  sendGate.evaluate({ feedbackDir, toolName: 'Bash', toolInput: { command: 'psn-alarm-triage --last' }, sessionId: 's' });
  sendGate.evaluate({ feedbackDir, toolName: 'Bash', toolInput: { command: 'npx thumbgate capture up' }, sessionId: 's' });
  const approval = sendGate.recordApproval({ feedbackDir, sessionId: 's' });
  assert.ok(approval);
  assert.doesNotMatch(approval.signature || '', /thumbgate/i);
  assert.match(approval.signature, /psn-alarm-triage/);
});
