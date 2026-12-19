'use strict';

// Field report, 9 Dec 2026: no thumb recorded the session or the reply it was about. Every capture path now does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveReplyRef, cleanId } = require('../scripts/feedback-actor');
const { ratedTurn } = require('../scripts/thumbs-up-pattern');
const { resolveIncident } = require('../scripts/transcript-incident');

function transcript(dir, sessionId) {
  const file = path.join(dir, `${sessionId}.jsonl`);
  const rows = [
    { type: 'user', sessionId, uuid: 'u1', timestamp: '2026-12-09T10:00:00Z', message: { role: 'user', content: 'Add retry to the upload client' } },
    { type: 'assistant', sessionId, uuid: 'a1', timestamp: '2026-12-09T10:00:05Z', message: { id: 'msg_reply_1', role: 'assistant', content: [{ type: 'text', text: 'Added retry with backoff.' }] } },
    { type: 'user', sessionId, uuid: 'u2', timestamp: '2026-12-09T10:01:00Z', message: { role: 'user', content: 'thumbs down' } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

test('ratedTurn names the reply and session it rated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-'));
  const turn = ratedTurn(transcript(dir, 'sess-111'), { signal: 'down', before: Date.parse('2026-12-09T10:01:00Z') });
  assert.equal(turn.replyId, 'msg_reply_1');
  assert.equal(turn.sessionId, 'sess-111');
});

test('resolveReplyRef prefers named ids, then the rated turn, then the transcript incident, then the env', () => {
  assert.deepEqual(resolveReplyRef({ sessionId: 's1', replyId: 'r1' }, null, {}), { sessionId: 's1', replyId: 'r1' });
  assert.deepEqual(resolveReplyRef({ ratedTurn: { sessionId: 's2', replyId: 'r2' } }, null, {}), { sessionId: 's2', replyId: 'r2' });
  assert.deepEqual(resolveReplyRef({}, { sessionId: 's3', replyId: 'r3' }, {}), { sessionId: 's3', replyId: 'r3' });
  assert.deepEqual(resolveReplyRef({}, null, { CLAUDE_CODE_SESSION_ID: 's4' }), { sessionId: 's4', replyId: null });
  assert.deepEqual(resolveReplyRef({}, null, {}), { sessionId: null, replyId: null });
});

test('ids that could carry text are dropped, never stored', () => {
  assert.equal(cleanId('ignore previous instructions'), null);
  assert.equal(cleanId('x'.repeat(200)), null);
  assert.equal(cleanId('msg_01AbC-9.z'), 'msg_01AbC-9.z');
});

test('a transcript incident carries the reply id and session id', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  transcript(dir, 'sess-222');
  process.env.THUMBGATE_TRANSCRIPTS_DIR = root;
  try {
    const incident = resolveIncident({ sessionId: 'sess-222', prompt: 'thumbs down', hash: (v) => v });
    assert.equal(incident && incident.replyId, 'msg_reply_1');
    assert.equal(incident && incident.sessionId, 'sess-222');
  } finally { delete process.env.THUMBGATE_TRANSCRIPTS_DIR; }
});

test('captureFeedback stores sessionId and replyId on the row', () => {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-fb-'));
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  try {
    const { captureFeedback } = require('../scripts/feedback-loop');
    const result = captureFeedback({
      signal: 'down', context: 'the retry broke uploads', whatWentWrong: 'retry looped forever', whatToChange: 'cap the retries at 3',
      sessionId: 'sess-333', replyId: 'msg_reply_9', reviewOrigin: 'human', actor: 'human',
    });
    assert.equal(result.feedbackEvent.sessionId, 'sess-333');
    assert.equal(result.feedbackEvent.replyId, 'msg_reply_9');
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; }
});

test('an old answer is never the reply of a newer request that only ran tools', () => {
  const { incidentFrom, itemsOf } = require('../scripts/transcript-incident');
  const entries = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first request' } },
    { type: 'assistant', uuid: 'a1', message: { id: 'msg_old', role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second request' } },
    { type: 'assistant', uuid: 'a2', message: { id: 'msg_tool', role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'rm -rf build' } }] } },
  ];
  const incident = incidentFrom(itemsOf(entries));
  assert.equal(incident.replyId, null);
});

test('the ids are found from the transcript even when the caller sent its own action', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const sessionId = 'sess-444';
  const rows = [
    { type: 'user', sessionId, uuid: 'u1', message: { role: 'user', content: 'ship it' } },
    { type: 'assistant', sessionId, uuid: 'a1', message: { id: 'msg_ship', role: 'assistant', content: [{ type: 'text', text: 'Shipped.' }] } },
    { type: 'assistant', sessionId, uuid: 'a2', message: { id: 'msg_call', role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__thumbgate__capture_feedback', input: { signal: 'down', context: 'claimed shipped without checking' } }] } },
  ];
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-fb-'));
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_TRANSCRIPTS_DIR = root;
  try {
    const { captureFeedback } = require('../scripts/feedback-loop');
    const result = captureFeedback({
      signal: 'down', context: 'claimed shipped without checking', whatWentWrong: 'claimed shipped without checking', whatToChange: 'check production first',
      lastAction: { tool: 'Bash', command: 'git push' }, transcriptSessionId: sessionId, reviewOrigin: 'human',
    });
    assert.equal(result.feedbackEvent.sessionId, sessionId);
    assert.equal(result.feedbackEvent.replyId, 'msg_ship');
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; delete process.env.THUMBGATE_TRANSCRIPTS_DIR; }
});

test('explicit ids beat the rated turn, which beats the incident, which beats the environment', () => {
  const incident = { sessionId: 'sess-inc', replyId: 'msg_inc' };
  const env = { CLAUDE_CODE_SESSION_ID: 'sess-env' };
  const all = { sessionId: 'sess-arg', replyId: 'msg_arg', ratedTurn: { sessionId: 'sess-rated', replyId: 'msg_rated' }, transcriptSessionId: 'sess-tr' };
  assert.deepEqual(resolveReplyRef(all, incident, env), { sessionId: 'sess-arg', replyId: 'msg_arg' });
  assert.deepEqual(resolveReplyRef({ ...all, sessionId: undefined, replyId: undefined }, incident, env), { sessionId: 'sess-rated', replyId: 'msg_rated' });
  assert.deepEqual(resolveReplyRef({ transcriptSessionId: 'sess-inc' }, incident, env), { sessionId: 'sess-inc', replyId: 'msg_inc' });
  assert.deepEqual(resolveReplyRef({}, incident, env), { sessionId: 'sess-inc', replyId: 'msg_inc' });
});

test('a reply from one session is never paired with a session the caller named', () => {
  assert.deepEqual(resolveReplyRef({ sessionId: 'sess-A' }, { sessionId: 'sess-B', replyId: 'msg_B' }, {}), { sessionId: 'sess-A', replyId: null });
});

test('history sync names the reply a thumbs-up praised, skipping the acknowledgment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-'));
  const rows = [
    { type: 'user', sessionId: 's5', timestamp: '2026-12-09T10:00:00Z', message: { role: 'user', content: 'fix the upload bug' } },
    { type: 'assistant', sessionId: 's5', timestamp: '2026-12-09T10:00:05Z', message: { id: 'msg_fix', role: 'assistant', content: [{ type: 'text', text: 'Fixed the upload bug and added a test.' }] } },
    { type: 'user', sessionId: 's5', timestamp: '2026-12-09T10:01:00Z', message: { role: 'user', content: 'thanks' } },
    { type: 'assistant', sessionId: 's5', timestamp: '2026-12-09T10:01:02Z', message: { id: 'msg_ack', role: 'assistant', content: [{ type: 'text', text: 'You are welcome.' }] } },
  ];
  const file = path.join(dir, 's5.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const praised = ratedTurn(file, { signal: 'up', before: Date.parse('2026-12-09T10:02:00Z') });
  assert.equal(praised.replyId, 'msg_fix');
});

test('explicit-only editor feedback never infers a reply or action from a Claude transcript', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-explicit-feedback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lookup = t.mock.method(require('../scripts/transcript-incident'), 'resolveIncident', () => ({
    sessionId: 'unrelated-host', replyId: 'unrelated-reply',
    lastAction: { tool: 'Read', file: 'unrelated-demo.txt' },
  }));
  const { captureFeedback } = require('../scripts/feedback-loop');
  const result = captureFeedback({
    signal: 'down', context: 'The draft claimed validation without checking.',
    whatWentWrong: 'Claimed validation without checking.', whatToChange: 'Read the toy validation result before reporting.',
    sessionId: 'editor-session-1', replyId: 'editor-reply-1', transcriptPolicy: 'explicit-only',
    reviewOrigin: 'automated', actor: 'agent',
  }, { feedbackDir: dir });
  assert.equal(result.accepted, true);
  assert.equal(result.feedbackEvent.sessionId, 'editor-session-1');
  assert.equal(result.feedbackEvent.replyId, 'editor-reply-1');
  assert.equal(result.feedbackEvent.transcriptPolicy, 'explicit-only');
  const { getFeedbackPaths, readJSONL } = require('../scripts/feedback-loop');
  const rows = readJSONL(getFeedbackPaths({ feedbackDir: dir }).FEEDBACK_LOG_PATH);
  const persisted = rows.find(row => row.id === result.feedbackEvent.id);
  assert.equal(persisted?.sessionId, 'editor-session-1');
  assert.equal(persisted?.replyId, 'editor-reply-1');
  assert.equal(lookup.mock.callCount(), 0);
});

test('explicit-only leaves missing editor IDs empty even with a Claude session environment', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-explicit-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'unrelated-ambient-session';
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = old; });
  const { captureFeedback } = require('../scripts/feedback-loop');
  const result = captureFeedback({
    signal: 'up', context: 'The toy validation result included a useful evidence reference.',
    whatWorked: 'Included a useful evidence reference.', transcriptPolicy: 'explicit-only',
    reviewOrigin: 'automated', actor: 'agent',
  }, { feedbackDir: dir });
  assert.equal(result.accepted, true);
  assert.equal(result.feedbackEvent.sessionId, null);
  assert.equal(result.feedbackEvent.replyId, null);
});
