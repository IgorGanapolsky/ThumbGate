'use strict';

// Machine-readable holds (Zambo comparison, 7 Dec 2026): every deny ends with one JSON line, and
// `thumbgate holds --json` lists held steps and lets an agent mark one waiting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const holdRecord = require('../scripts/hold-record');
const { formatOutput } = require('../scripts/gates-engine');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function holdLineOf(output) {
  const reason = JSON.parse(output).hookSpecificOutput.permissionDecisionReason;
  const last = reason.split('\n').filter((l) => l.startsWith(holdRecord.LINE_PREFIX)).pop();
  return last ? JSON.parse(last.slice(holdRecord.LINE_PREFIX.length)) : null;
}

test('a deny ends with a parseable hold line that names the match and who can clear it', () => {
  const out = formatOutput({
    decision: 'deny',
    gate: 'auto-gh-api-pulls',
    message: 'Learned rule: do not edit PR bodies without a diagram. More text follows.',
    reasoning: ['Pattern /isDraft/ matched "gh api repos/o/r/pulls/1 --jq .isDraft"'],
  });
  const hold = holdLineOf(out);
  assert.equal(hold.schema, 'thumbgate.hold/1');
  assert.equal(hold.held, true);
  assert.equal(hold.gate, 'auto-gh-api-pulls');
  assert.equal(hold.matched, 'gh api repos/o/r/pulls/1 --jq .isDraft');
  assert.equal(hold.reason, 'Learned rule: do not edit PR bodies without a diagram.');
  // #6342: the person lifts it, not the agent.
  assert.equal(hold.agentCanClear, false);
  assert.equal(hold.clearWith, null);
  assert.match(hold.humanApprove, /^Approve: npx thumbgate unblock auto-gh-api-pulls --reason/);
  assert.match(hold.safeNextStep, /ask the person/);
  assert.match(hold.safeNextStep, /mark this step waiting/);
});

test('a hard block says the agent cannot clear it', () => {
  const out = formatOutput({ decision: 'deny', gate: 'self-protect-config', message: 'Editing ThumbGate config is refused.', reasoning: [] });
  const hold = holdLineOf(out);
  assert.equal(hold.agentCanClear, false);
  assert.equal(hold.clearWith, null);
  assert.match(hold.humanApprove, /No override/);
  assert.equal(hold.matched, null);
});

test('the prose of a deny is unchanged: the hold line is appended last', () => {
  const out = JSON.parse(formatOutput({ decision: 'deny', gate: 'x-gate', message: 'Blocked for a test.', reasoning: [] }));
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.startsWith('[GATE:x-gate] Blocked for a test.'));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('holds --json lists a held step and `holds wait` marks it waiting without releasing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hold-json-'));
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_STATE_DIR: dir, THUMBGATE_SEND_GATE: '1' };
  try {
    const sendGate = require('../scripts/send-gate');
    const saved = { dir: process.env.THUMBGATE_FEEDBACK_DIR, gate: process.env.THUMBGATE_SEND_GATE };
    process.env.THUMBGATE_SEND_GATE = '1';
    try {
      const hold = sendGate.placeHold({ feedbackDir: dir, reason: 'wrong chat' });
      assert.ok(hold, 'a hold is placed');
      const list = spawnSync(process.execPath, [CLI, 'holds', '--json'], { env, encoding: 'utf8' });
      assert.equal(list.status, 0, list.stderr);
      const body = JSON.parse(list.stdout);
      assert.equal(body.schema, 'thumbgate.hold/1');
      assert.equal(body.holds.length, 1);
      assert.equal(body.holds[0].id, hold.id);
      assert.equal(body.holds[0].status, 'held');
      assert.equal(body.holds[0].agentCanClear, false);

      const wait = spawnSync(process.execPath, [CLI, 'holds', 'wait', hold.id, '--json', '--note', 'needs person'], { env, encoding: 'utf8' });
      assert.equal(wait.status, 0, wait.stderr);
      assert.equal(JSON.parse(wait.stdout).status, 'waiting');

      const again = JSON.parse(spawnSync(process.execPath, [CLI, 'holds', '--json'], { env, encoding: 'utf8' }).stdout);
      assert.equal(again.holds.length, 1, 'waiting is not released');
      assert.equal(again.holds[0].status, 'waiting');

      const missing = spawnSync(process.execPath, [CLI, 'holds', 'wait', 'hold_nope'], { env, encoding: 'utf8' });
      assert.equal(missing.status, 1);
    } finally {
      if (saved.gate === undefined) delete process.env.THUMBGATE_SEND_GATE; else process.env.THUMBGATE_SEND_GATE = saved.gate;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
