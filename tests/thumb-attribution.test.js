'use strict';

// Field report 2026-12-14 (Claude Enterprise, usefulness 35/100): "your thumbs down landed on my unrelated
// mention-fixing command and put a hold on it". A thumb rates one reply, so it may only hold an action that reply ran.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sendGate = require('../scripts/send-gate');

function setup() {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-thumb-attr-'));
  const record = (command) => sendGate.evaluate({ feedbackDir, toolName: 'Bash', toolInput: { command }, sessionId: 's' });
  return { feedbackDir, record };
}

test('a thumb on a reply that ran a different command holds nothing', () => {
  const { feedbackDir, record } = setup();
  record('node scripts/fix-mentions.js --all');
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down', ratedCalls: [{ name: 'Read', summary: '/tmp/notes.md' }] });
  assert.equal(hold, null);
});

test('a thumb on a reply that ran no tool at all holds nothing', () => {
  const { feedbackDir, record } = setup();
  record('node scripts/fix-mentions.js --all');
  assert.equal(sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down', ratedCalls: [] }), null);
});

test('a thumb on a reply that ran the command holds that command', () => {
  const { feedbackDir, record } = setup();
  record('node scripts/fix-mentions.js --all');
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down', ratedCalls: [{ name: 'Bash', summary: 'node scripts/fix-mentions.js --all' }] });
  assert.ok(hold, 'the rated command is held');
  assert.equal(hold.kind, 'action');
  assert.equal(hold.toolName, 'Bash');
});

test('with several recent commands only the rated one is held, not the latest', () => {
  const { feedbackDir, record } = setup();
  record('node scripts/send-report.js --go');
  record('node scripts/fix-mentions.js --all');
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down', ratedCalls: [{ name: 'Bash', summary: 'node scripts/send-report.js --go' }] });
  assert.ok(hold);
  assert.match(String(hold.signature), /send-report/);
  assert.doesNotMatch(String(hold.signature), /fix-mentions/);
});

test('without rated calls (no transcript) the old behaviour holds the latest action', () => {
  const { feedbackDir, record } = setup();
  record('node scripts/fix-mentions.js --all');
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down' });
  assert.ok(hold);
  assert.match(String(hold.signature), /fix-mentions/);
});

test('two chat sends by the same tool cannot be told apart, so the thumb holds neither', () => {
  const { feedbackDir } = setup();
  const send = (chat, text) => sendGate.evaluate({ feedbackDir, toolName: 'mcp__teams__send_chat_message', toolInput: { chat_id: chat, text }, sessionId: 's' });
  send('chat-a', 'first update');
  send('chat-b', 'second update');
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'thumbs down', ratedCalls: [{ name: 'mcp__teams__send_chat_message', summary: '' }] });
  assert.equal(hold, null);
});

test('ratedAttachment: no turn is unknown, a text-only or tool-only turn is known', () => {
  assert.equal(sendGate.ratedAttachment(null).ratedCalls, undefined);
  assert.equal(sendGate.ratedAttachment({ reply: '', calls: [] }).ratedCalls, undefined);
  assert.deepEqual(sendGate.ratedAttachment({ reply: 'hello', calls: [] }).ratedCalls, []);
  const toolOnly = sendGate.ratedAttachment({ reply: '', calls: [{ name: 'Bash', summary: 'ls' }] });
  assert.equal(toolOnly.ratedCalls.length, 1);
  assert.equal(sendGate.ratedAttachment({ reply: 'x'.repeat(300), calls: [] }).ratedReply.length, 100);
});

test('a long inline script still matches its shortened transcript copy', () => {
  const { feedbackDir, record } = setup();
  const body = 'print("x")\n'.repeat(60);
  const command = `python3 - <<'PY'\n${body}PY`;
  record(command);
  const hold = sendGate.placeHold({ feedbackDir, sessionId: 's', reason: 'no', ratedCalls: [{ name: 'Bash', summary: command.slice(0, 400) }] });
  assert.ok(hold, 'the rated inline script is held even though the transcript copy is cut');
});

test('holdsActive is false when thumbs-down holds are off', () => {
  const { feedbackDir } = setup();
  assert.equal(sendGate.holdsActive(feedbackDir), true);
  const prev = process.env.THUMBGATE_THUMBS_DOWN_HOLD;
  process.env.THUMBGATE_THUMBS_DOWN_HOLD = '0';
  try { assert.equal(sendGate.holdsActive(feedbackDir), false); } finally {
    if (prev === undefined) delete process.env.THUMBGATE_THUMBS_DOWN_HOLD; else process.env.THUMBGATE_THUMBS_DOWN_HOLD = prev;
  }
});
