'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { normalizeReason, reasonCodes } = require('../scripts/feedback-reasons');
const slack = require('../scripts/slack-feedback');

test('normalizeReason accepts codes, labels and underscores; rejects unknown', () => {
  assert.equal(normalizeReason('wrong-action').code, 'wrong-action');
  assert.equal(normalizeReason('Wrong_Action').code, 'wrong-action');
  assert.equal(normalizeReason('Claimed it without checking').code, 'unverified-claim');
  assert.equal(normalizeReason('nonsense'), null);
  assert.equal(normalizeReason(undefined), null);
  assert.deepEqual(reasonCodes().sort(), ['bad-output', 'ignored-instruction', 'other', 'unsafe', 'unverified-claim', 'wrong-action']);
});

test('captureFeedback stores the reason and uses it as whatWentWrong on a thumbs-down', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reason-'));
  const { captureFeedback } = require('../scripts/feedback-loop');
  const res = captureFeedback({
    signal: 'down',
    reason: 'unverified-claim',
    context: 'said the deploy was live without curling /health',
    tags: 'deploy',
  }, { feedbackDir: dir });
  const log = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const event = log[log.length - 1];
  assert.equal(event.reason, 'unverified-claim');
  assert.ok(event.tags.includes('reason:unverified-claim'));
  assert.equal(event.whatWentWrong, 'The agent claimed a result without checking it first.');
  assert.equal(event.metadata.failureClass, 'execution');
  assert.ok(res);
});

test('a reason on a thumbs-up is ignored for whatWentWrong', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reason-up-'));
  const { captureFeedback } = require('../scripts/feedback-loop');
  captureFeedback({ signal: 'up', reason: 'bad-output', context: 'ran the tests first and showed the output', tags: 'testing' }, { feedbackDir: dir });
  const log = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log[log.length - 1].whatWentWrong, null);
});

test('buildFeedbackBlock is a context_actions block with feedback_buttons', () => {
  const block = slack.buildFeedbackBlock({ blockId: 'b1' });
  assert.equal(block.type, 'context_actions');
  assert.equal(block.block_id, 'b1');
  assert.equal(block.elements[0].type, 'feedback_buttons');
  assert.equal(block.elements[0].positive_button.value, slack.POSITIVE_VALUE);
  assert.equal(block.elements[0].negative_button.value, slack.NEGATIVE_VALUE);
});

test('verifySlackSignature accepts a valid signature and rejects tampering and stale timestamps', () => {
  const secret = 'shh';
  const now = 1_800_000_000_000;
  const ts = String(Math.floor(now / 1000));
  const body = 'payload=%7B%7D';
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  assert.equal(slack.verifySlackSignature({ signingSecret: secret, timestamp: ts, rawBody: body, signature: sig, now }), true);
  assert.equal(slack.verifySlackSignature({ signingSecret: secret, timestamp: ts, rawBody: body + 'x', signature: sig, now }), false);
  assert.equal(slack.verifySlackSignature({ signingSecret: secret, timestamp: ts, rawBody: body, signature: sig, now: now + 600_000 }), false);
  assert.equal(slack.verifySlackSignature({ signingSecret: '', timestamp: ts, rawBody: body, signature: sig, now }), false);
});

test('interactionToCapture maps clicks and ignores other actions', () => {
  const payload = {
    type: 'block_actions',
    user: { id: 'U1' },
    channel: { id: 'C1' },
    message: { ts: '1.2', text: 'Opened PR   #12' },
    actions: [{ action_id: slack.ACTION_ID, value: slack.NEGATIVE_VALUE }],
  };
  const out = slack.interactionToCapture(payload);
  assert.equal(out.signal, 'down');
  assert.match(out.context, /Opened PR #12/);
  assert.equal(out.metadata.channel, 'C1');
  assert.equal(slack.interactionToCapture({ ...payload, actions: [{ action_id: 'other', value: 'x' }] }), null);
  assert.equal(slack.interactionToCapture({ type: 'view_submission' }), null);
  assert.equal(slack.interactionToCapture({ ...payload, actions: [{ action_id: slack.ACTION_ID, value: 'weird' }] }), null);
});

test('summarizeLessonVotes totals thumbs on lessons and gives null when none voted', () => {
  const { summarizeLessonVotes } = require('../scripts/dashboard');
  assert.deepEqual(summarizeLessonVotes([]), { up: 0, down: 0, votedLessons: 0, helpfulRate: null });
  assert.deepEqual(
    summarizeLessonVotes([{ upVotes: 3, downVotes: 1 }, { upVotes: 0, downVotes: 0 }, { upVotes: 1 }]),
    { up: 4, down: 1, votedLessons: 2, helpfulRate: 80 },
  );
  assert.deepEqual(summarizeLessonVotes(null), { up: 0, down: 0, votedLessons: 0, helpfulRate: null });
});
