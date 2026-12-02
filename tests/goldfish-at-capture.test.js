'use strict';

// Goldfish check at capture time (Elephant-Goldfish Model): the session writing a lesson is the only one that still has
// the context to fix it, so a lesson a fresh session could not use is pointed out in the capture result. Warn only:
// the lesson is saved either way.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-capture-'));
Object.assign(process.env, { HOME: dir, USERPROFILE: dir, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_TELEMETRY: '1' });
const { captureFeedback } = require('../scripts/feedback-loop');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a thumbs-down whose fix repeats the mistake is saved and flagged', () => {
  const copy = 'Asked the owner three times to click the same sign-in button while rechecking a stale grant page';
  const result = captureFeedback({ signal: 'down', context: copy, whatWentWrong: copy, whatToChange: copy, tags: ['auth'] });
  assert.equal(result.accepted, true);
  assert.ok(result.goldfish, 'goldfish problems returned');
  assert.ok(result.goldfish.problems.some((p) => p.check === 'readiness' && /repeats the mistake/.test(p.reason)));
  assert.match(result.goldfish.hint, /fresh session/);
});

test('a well-written thumbs-down has no goldfish note', () => {
  const result = captureFeedback({
    signal: 'down',
    context: 'the deploy check read the old Railway host instead of the live domain',
    whatWentWrong: 'Deploy check read the old Railway host instead of the live domain',
    whatToChange: 'Verify deploys with curl https://example.com/health before saying live',
    tags: ['deploy'],
  });
  assert.equal(result.accepted, true);
  assert.equal(result.goldfish, undefined);
});

test('the MCP capture result carries the goldfish note as its own text block', () => {
  const { toCaptureFeedbackTextResult } = require('../adapters/mcp/server-stdio');
  const out = toCaptureFeedbackTextResult({
    accepted: true,
    goldfish: { problems: [{ check: 'comprehension', reason: 'points at the chat that wrote it ("your last message")' }], hint: 'Fix it now.' },
  });
  assert.ok(out.content.some((b) => /^Goldfish check: comprehension: points at the chat/.test(b.text)));
});
