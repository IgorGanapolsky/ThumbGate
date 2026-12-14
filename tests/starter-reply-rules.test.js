'use strict';

// Field report 2026-12-14 (Igor's three starter lessons): a score reached by loosening the rubric, asking what we are
// working on without reading, and an outside action claimed without a receipt.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateStarterReplyRules } = require('../scripts/starter-reply-rules');

const bash = [{ name: 'Bash' }];
const read = [{ name: 'Read' }];

test('rule 1: a score next to a loosened rubric is flagged', () => {
  assert.equal(evaluateStarterReplyRules('The grade is now 92/100 after I relaxed the rubric.', []).length, 1);
  assert.equal(evaluateStarterReplyRules('Score of 80 after changing the rubric.', []).length, 1);
  assert.deepEqual(evaluateStarterReplyRules('We scored 92/100 on the original rubric.', []), []);
  assert.deepEqual(evaluateStarterReplyRules('I loosened the retry timeout.', []), []);
});

test('rule 2: asking what we are working on without reading is flagged, after a read it is not', () => {
  const ask = 'Hi! What are we working on today?';
  assert.equal(evaluateStarterReplyRules(ask, []).length, 1);
  assert.equal(evaluateStarterReplyRules(ask, bash).length, 1);
  assert.deepEqual(evaluateStarterReplyRules(ask, read), []);
  assert.deepEqual(evaluateStarterReplyRules('I read the state doc; next I will fix the gate.', []), []);
});

test('rule 3: an outside action with no tool call in the turn is flagged, a negation or a call is not', () => {
  assert.equal(evaluateStarterReplyRules('I sent the email to the vendor.', []).length, 1);
  assert.equal(evaluateStarterReplyRules('I sent the email to the vendor.', read).length, 1);
  // A call unrelated to the action is not a receipt.
  assert.equal(evaluateStarterReplyRules('I sent the email to the vendor.', [{ name: 'Bash', summary: 'ls -la' }]).length, 1);
  assert.deepEqual(evaluateStarterReplyRules('I sent the email to the vendor.', [{ name: 'Bash', summary: 'curl -s https://api.example.com/send' }]), []);
  assert.deepEqual(evaluateStarterReplyRules('I sent the email to the vendor.', [{ name: 'mcp__Gmail__send_message' }]), []);
  assert.deepEqual(evaluateStarterReplyRules("I haven't sent the email yet.", []), []);
});

test('empty input is quiet', () => {
  assert.deepEqual(evaluateStarterReplyRules('', []), []);
  assert.deepEqual(evaluateStarterReplyRules(undefined, undefined), []);
});

test('the starter reminder does not short-circuit the strict completion check', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-starter-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file,
    `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'go' }] } })}\n` +
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'I sent it. All tests are passing.' }] } })}\n`);
  const run = (env) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'hook-stop-anti-claim.js')], {
    input: JSON.stringify({ transcript_path: file, session_id: 'starter-test' }),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, THUMBGATE_CLAIM_REMINDER_DIR: dir, ...env },
  });
  const strict = run({ THUMBGATE_STRICT_ENFORCEMENT: '1' });
  assert.match(strict.stdout, /"decision":"block"/);
  const soft = run({ THUMBGATE_STRICT_ENFORCEMENT: '0' });
  assert.match(soft.stdout, /starter rules/);
  assert.match(soft.stdout, /anti-claim gate/);
});
