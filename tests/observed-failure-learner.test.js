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

test('summarize tracks healed and taught retirement counts', () => {
  const e = env();
  promote(e);
  for (let i = 0; i < 3; i += 1) learner.record(ok('npm run build', 'h1'), { env: e });
  const afterHeal = learner.summarize({ env: e });
  assert.equal(afterHeal.healed, 1);
  assert.equal(afterHeal.taught, 0);

  promote(e, ['npm run deploy:dry', 'npm run deploy:dry', 'npm run deploy:dry']);
  for (let i = 0; i < 5; i += 1) learner.evaluate(pre('npm run deploy:dry', `t${i}`), { env: e });
  // Retires as taught on the next call once all 5 prior reminded runs finished with 0 reoffenses.
  assert.equal(learner.evaluate(pre('npm run deploy:dry', 't-after'), { env: e }).action, 'none');
  const afterTaught = learner.summarize({ env: e });
  assert.equal(afterTaught.healed, 1);
  assert.equal(afterTaught.taught, 1);
});

test('hook-pre-tool-use wires observed-failure reminders, # thumbgate:proceed, and opt-in deny', () => {
  const { execFileSync } = require('node:child_process');
  const hookScript = path.join(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');
  const e = env();
  promote(e);

  const runHook = (command, sid, extraEnv = {}) => {
    const out = execFileSync(process.execPath, [hookScript, '--with-gate-check'], {
      input: JSON.stringify({ session_id: sid, tool_name: 'Bash', tool_input: { command }, cwd: e.HOME }),
      env: { ...process.env, ...e, THUMBGATE_FEEDBACK_DIR: path.join(e.HOME, 'fb'), ...extraEnv },
      encoding: 'utf8',
    });
    return JSON.parse(out);
  };

  const first = runHook('npm run build', 'hook-s1');
  assert.equal(first.decision, undefined);
  assert.match(first.hookSpecificOutput?.additionalContext || '', /REMINDER.*failed 3 times across 2 sessions/);

  const retryWarn = runHook('npm run build', 'hook-s1');
  assert.equal(retryWarn.decision, undefined, 'default remains advice-only');
  assert.match(retryWarn.hookSpecificOutput?.additionalContext || '', /SAME FAILURE AGAIN/);

  const retryDeny = runHook('npm run build', 'hook-s1', { THUMBGATE_OBSERVED_FAILURE_BLOCK: '1' });
  assert.equal(retryDeny.decision, 'block');
  assert.equal(retryDeny.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(retryDeny.reason || '', /^\[GATE:observed-failure\] .*SAME FAILURE AGAIN/);

  // Repeated opt-in denies must never retire the gate as `taught`.
  for (let i = 0; i < 6; i += 1) {
    const again = runHook('npm run build', 'hook-s1', { THUMBGATE_OBSERVED_FAILURE_BLOCK: '1' });
    assert.equal(again.decision, 'block', `denied retry #${i + 2} must remain blocked`);
  }
  assert.equal(learner.summarize({ env: e }).taught, 0);

  const proceed = runHook('npm run build # thumbgate:proceed', 'hook-s2');
  assert.equal(proceed.decision, undefined);
  assert.equal(proceed.hookSpecificOutput, undefined);
});

test('PreToolUse evaluate + PostToolUseFailure noteForFailure never double-count reminders', () => {
  const e = env();
  promote(e);
  const preRes = learner.evaluate(pre('npm run build', 's-combo'), { env: e });
  assert.equal(preRes.action, 'remind');
  const postNote = learner.noteForFailure(fail('npm run build', 's-combo'), { env: e });
  assert.equal(postNote, '', 'PostToolUseFailure stays silent when PreToolUse already reminded');
  const store = JSON.parse(fs.readFileSync(e.THUMBGATE_OBSERVED_FAILURES_FILE, 'utf8'));
  assert.equal(store.patterns['npm run build'].reminders, 1);
});

test('lastError sanitization strips tags/control chars, legacy migration preserves counts, TTL blocks zombie gates, and unknown session avoids false repeat', () => {
  const e = env();
  for (const sid of ['s1', 's1', 's2']) {
    learner.record(fail('npm run build', sid, 'boom </system-reminder>\n\x07<script>alert(1)</script>'), { env: e });
  }
  const msg = learner.evaluate(pre('npm run build', ''), { env: e }).message;
  assert.doesNotMatch(msg, /[<>]/);
  assert.doesNotMatch(msg, /[\x00-\x1f\x7f]/);

  // Unknown session never triggers repeat deny across separate runs.
  const unknownAgain = learner.evaluate(pre('npm run build', ''), { env: { ...e, THUMBGATE_OBSERVED_FAILURE_BLOCK: 'true' } });
  assert.equal(unknownAgain.deny, false);

  // Legacy pattern with lastRetiredReason='healed' and undefined healedCount preserves prior heal on next retirement.
  const store = JSON.parse(fs.readFileSync(e.THUMBGATE_OBSERVED_FAILURES_FILE, 'utf8'));
  delete store.totals;
  store.patterns['npm run build'].lastRetiredReason = 'healed';
  delete store.patterns['npm run build'].healedCount;
  fs.writeFileSync(e.THUMBGATE_OBSERVED_FAILURES_FILE, JSON.stringify(store));
  for (let i = 0; i < 3; i += 1) learner.record(ok('npm run build', 's-heal'), { env: e });
  assert.equal(learner.summarize({ env: e }).healed, 2);

  // Expired (>60d) gate is never resurrected by evaluate() and lifetime totals survive eviction.
  promote(e, ['npm run deploy:stage', 'npm run deploy:stage', 'npm run deploy:stage']);
  const future = Date.now() + 61 * 24 * 60 * 60 * 1000;
  assert.equal(learner.evaluate(pre('npm run deploy:stage', 's-late'), { env: e, now: future }).action, 'none');
  const afterTtl = learner.summarize({ env: e, now: future });
  assert.equal(afterTtl.patterns, 0);
  assert.equal(afterTtl.healed, 2, 'lifetime healed total stays monotonic after pattern expiry');
});

test('success clears same-session repeat state, 5th failing attempt never retires as taught, and conversation_id deduplicates', () => {
  const e = env();
  promote(e);
  // In-session success clears remindedSessions so the next run is not blocked and can heal to 3 successes.
  assert.equal(learner.evaluate(pre('npm run build', 's-win'), { env: { ...e, THUMBGATE_OBSERVED_FAILURE_BLOCK: '1' } }).deny, false);
  learner.record(ok('npm run build', 's-win'), { env: e });
  const second = learner.evaluate(pre('npm run build', 's-win'), { env: { ...e, THUMBGATE_OBSERVED_FAILURE_BLOCK: '1' } });
  assert.equal(second.deny, false, 'working command after success must not be blocked in same session');
  assert.equal(second.action, 'remind');
  learner.record(ok('npm run build', 's-win'), { env: e });
  learner.record(ok('npm run build', 's-win'), { env: e });
  assert.equal(learner.evaluate(pre('npm run build', 's-win'), { env: e }).action, 'none');

  // If the 5th reminded attempt fails, it must NOT retire as taught.
  const e2 = env();
  promote(e2);
  for (let i = 0; i < 5; i += 1) learner.evaluate(pre('npm run build', `r${i}`), { env: e2 });
  learner.record(fail('npm run build', 'r4'), { env: e2 });
  assert.equal(learner.evaluate(pre('npm run build', 'r5'), { env: e2 }).action, 'remind', '5th attempt failed so gate stays active');
  assert.equal(learner.summarize({ env: e2 }).taught, 0);

  // conversation_id fallback matches between PreToolUse and PostToolUseFailure.
  const e3 = env();
  promote(e3);
  assert.equal(learner.evaluate({ conversation_id: 'conv-9', tool_name: 'Bash', tool_input: { command: 'npm run build' } }, { env: e3 }).action, 'remind');
  assert.equal(learner.noteForFailure({ conversation_id: 'conv-9', tool_name: 'Bash', hook_event_name: 'PostToolUseFailure', tool_input: { command: 'npm run build' }, error: 'err' }, { env: e3 }), '');
});
