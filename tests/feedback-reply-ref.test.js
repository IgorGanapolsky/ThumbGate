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

test('a transcript incident carries the reply id and session id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ref-'));
  transcript(dir, 'sess-222');
  process.env.THUMBGATE_TRANSCRIPTS_DIR = path.dirname(dir);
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
