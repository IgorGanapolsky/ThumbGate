'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const learner = require('../scripts/observed-failure-learner');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-failures-'));
  return { HOME: dir, THUMBGATE_OBSERVED_FAILURES_FILE: path.join(dir, 'f.json') };
}
const fail = (command, sid, error = 'Error: build exploded') => ({ session_id: sid, tool_name: 'Bash', hook_event_name: 'PostToolUseFailure', tool_input: { command }, error });
const ok = (command, sid) => ({ session_id: sid, tool_name: 'Bash', hook_event_name: 'PostToolUse', tool_input: { command }, tool_response: { exit_code: 0 } });
const pre = (command, sid) => ({ session_id: sid, tool_name: 'Bash', tool_input: { command } });

function promote(e, cmds = ['npm run build', 'cd /x && npm run build', 'sudo npm run build 2>&1 | tail -3']) {
  learner.record(fail(cmds[0], 's1'), { env: e });
  learner.record(fail(cmds[1], 's1'), { env: e });
  return learner.record(fail(cmds[2], 's2'), { env: e });
}

test('3 failures across 2 sessions promote, even when path, wrapper and plumbing differ', () => {
  const e = env();
  learner.record(fail('npm run build', 's1'), { env: e });
  learner.record(fail('npm run build', 's1'), { env: e });
  assert.equal(learner.summarize({ env: e }).byStatus.watching, 1, 'two failures in one session stay watching');
  const p = learner.record(fail('cd /tmp/y && sudo npm run build 2>&1 | tail -3', 's2'), { env: e });
  assert.equal(p.status, 'gate');
  assert.equal(p.failures, 3);
});

test('remind first, then a firmer note on a same-session retry; deny only when opted in', () => {
  const e = env();
  promote(e);
  const first = learner.evaluate(pre('npm run build', 's3'), { env: e });
  assert.equal(first.action, 'remind');
  assert.equal(first.deny, false);
  assert.match(first.message, /REMINDER.*failed 3 times across 2 sessions/);
  const again = learner.evaluate(pre('npm run build', 's3'), { env: e });
  assert.equal(again.action, 'repeat');
  assert.equal(again.deny, false, 'advice only by default');
  const optIn = learner.evaluate(pre('npm run build', 's3'), { env: { ...e, THUMBGATE_OBSERVED_FAILURE_BLOCK: '1' } });
  assert.equal(optIn.deny, true);
  assert.equal(learner.evaluate(pre('npm run lint:fix', 's3'), { env: e }).action, 'none');
});

test('3 consecutive successes heal the gate and reset its count', () => {
  const e = env();
  promote(e);
  for (let i = 0; i < 3; i += 1) learner.record(ok('npm run build', 's4'), { env: e });
  assert.equal(learner.evaluate(pre('npm run build', 's5'), { env: e }).action, 'none');
  const store = JSON.parse(fs.readFileSync(e.THUMBGATE_OBSERVED_FAILURES_FILE, 'utf8'));
  assert.equal(store.patterns['npm run build'].status, 'watching');
  assert.equal(store.patterns['npm run build'].failures, 0);
});

test('3 failures after the gate demote it, and it never re-promotes by itself', () => {
  const e = env();
  promote(e);
  for (let i = 0; i < 3; i += 1) learner.record(fail('npm run build', `n${i}`), { env: e });
  assert.equal(learner.summarize({ env: e }).byStatus.demoted, 1);
  for (let i = 0; i < 6; i += 1) learner.record(fail('npm run build', `m${i}`), { env: e });
  assert.equal(learner.evaluate(pre('npm run build', 'z'), { env: e }).action, 'none');
});

test('# thumbgate:proceed lets the call through and 3 of them demote the gate', () => {
  const e = env();
  promote(e);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(learner.evaluate(pre('npm run build # thumbgate:proceed', `p${i}`), { env: e }).action, 'proceed');
  }
  assert.equal(learner.summarize({ env: e }).byStatus.demoted, 1);
});

test('5 reminders with no reoffense retire the gate as taught', () => {
  const e = env();
  promote(e);
  for (let i = 0; i < 5; i += 1) learner.evaluate(pre('npm run build', `t${i}`), { env: e });
  assert.equal(learner.evaluate(pre('npm run build', 'late'), { env: e }).action, 'none');
});

test('a pattern with no failure for 60 days expires', () => {
  const e = env();
  promote(e);
  const later = Date.now() + 61 * 24 * 60 * 60 * 1000;
  learner.record(fail('git push origin feature', 'x'), { env: e, now: later });
  const store = JSON.parse(fs.readFileSync(e.THUMBGATE_OBSERVED_FAILURES_FILE, 'utf8'));
  assert.equal(store.patterns['npm run build'], undefined);
});

test('diagnostics, generic commands, interrupted calls and other tools are never learned', () => {
  const e = env();
  for (const cmd of ['npx tsc --noEmit', 'pytest -x', 'grep foo bar.txt', 'ls', './run 1 2 3']) {
    for (const sid of ['a', 'b', 'c']) learner.record(fail(cmd, sid), { env: e });
  }
  learner.record({ session_id: 'a', tool_name: 'Edit', hook_event_name: 'PostToolUseFailure', tool_input: { command: 'npm run build' }, error: 'x' }, { env: e });
  learner.record({ session_id: 'a', tool_name: 'Bash', tool_input: { command: 'npm run build' }, tool_response: { interrupted: true } }, { env: e });
  assert.equal(learner.summarize({ env: e }).patterns, 0);
});

test('noteForFailure returns a reminder beside the error once the pattern is a gate', () => {
  const e = env();
  assert.equal(learner.noteForFailure(fail('npm run build', 's1'), { env: e }), '');
  assert.equal(learner.noteForFailure(fail('npm run build', 's1'), { env: e }), '');
  const note = learner.noteForFailure(fail('npm run build', 's2'), { env: e });
  assert.match(note, /REMINDER.*failed 3 times across 2 sessions/);
  assert.match(learner.noteForFailure(fail('npm run build', 's2'), { env: e }), /SAME FAILURE AGAIN/);
  assert.equal(learner.noteForFailure(ok('npm run build', 's2'), { env: e }), '');
});

test('THUMBGATE_OBSERVED_FAILURES=off records nothing, and junk input never throws', () => {
  const e = { ...env(), THUMBGATE_OBSERVED_FAILURES: 'off' };
  learner.record(fail('npm run build', 's1'), { env: e });
  assert.equal(fs.existsSync(e.THUMBGATE_OBSERVED_FAILURES_FILE), false);
  for (const junk of [null, undefined, {}, { tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: { command: 5 } }]) {
    assert.doesNotThrow(() => learner.evaluate(junk || {}, { env: env() }));
    assert.doesNotThrow(() => learner.noteForFailure(junk || {}, { env: env() }));
  }
});

test('a chain is counted as a whole, never as its last command', () => {
  const e = env();
  for (const sid of ['s1', 's1', 's2']) learner.record(fail('node -e "process.exit(1)" && npm run build', sid), { env: e });
  assert.equal(learner.evaluate(pre('npm run build', 's9'), { env: e }).action, 'none', 'the build never ran, so it is not blamed');
  assert.equal(learner.evaluate(pre('node -e "process.exit(1)" && npm run build', 's9'), { env: e }).action, 'remind');
});
