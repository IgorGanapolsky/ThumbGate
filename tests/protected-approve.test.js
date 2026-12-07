'use strict';
// A refusal on ThumbGate's own files must show the person how to approve the one file, and only the person can.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-protected-approve-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_NO_TELEMETRY = '1';
fs.mkdirSync(process.env.THUMBGATE_FEEDBACK_DIR, { recursive: true });

const engine = require('../scripts/gates-engine');
const approve = require('../scripts/protected-approve');

const editHook = (file) => ({ tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });
const reasonOf = (result) => JSON.parse(engine.formatOutput(result)).hookSpecificOutput.permissionDecisionReason;
const fakeTty = (isTTY) => ({ isTTY, on() {}, once() {}, removeListener() {}, resume() {}, pause() {}, setEncoding() {} });

test('a self-protect deny names the file and the three human ways to approve it', () => {
  const file = path.join(process.cwd(), 'scripts', 'hook-pre-tool-use.js');
  const result = engine.evaluateSelfProtectHardFloor(editHook(file));
  assert.equal(result.decision, 'deny');
  assert.equal(result.gate, 'self-protect-hooks-disable');
  const reason = reasonOf(result);
  assert.doesNotMatch(reason, /No override/);
  assert.match(reason, /approve .*hook-pre-tool-use\.js — <why>/);
  assert.match(reason, /npx thumbgate approve .*hook-pre-tool-use\.js --reason/);
  assert.match(reason, /dashboard --open/);
  assert.match(reason, /Only you can approve this edit \(1 hour/);
});

test('killing or uninstalling the guard still has no override', () => {
  assert.match(reasonOf({ decision: 'deny', gate: 'self-protect-kill', message: 'x' }), /No override for self-protect-kill/);
  assert.match(reasonOf({ decision: 'deny', gate: 'self-protect-env-override', message: 'x' }), /No override for self-protect-env-override/);
});

test('approving the file lifts the deny for that file only, and leaves an audit receipt', () => {
  const file = 'scripts/hook-session-start.js'; // the repo-relative path a deny shows
  const other = 'scripts/hook-post-tool-use.js';
  assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)).decision, 'deny');
  const granted = approve.approvePaths({ paths: [file], reason: 'owner reviewed the diff by hand', via: 'dashboard', by: 'dashboard' });
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(granted.receipt, true);
  assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)), null);
  assert.equal(engine.evaluateSelfProtectHardFloor(editHook(other)).decision, 'deny');
  assert.ok(approve.listActive().some((a) => a.pathGlobs.includes(file)));
  const ttl = new Date(granted.expiresAt).getTime() - Date.now();
  assert.ok(ttl > 59 * 60_000 && ttl <= 60 * 60_000, 'one hour');
  const { readOverrides } = require('../scripts/override-audit');
  const receipts = readOverrides({ feedbackDir: process.env.THUMBGATE_FEEDBACK_DIR });
  assert.ok(receipts.some((r) => r.gateId === 'protected-path-approval'), 'who approved what is on the audit log');
});

test('blanket, traversal and reasonless approvals are refused', () => {
  for (const paths of [['*'], ['**'], ['../../etc/passwd'], [], ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js', 'h.js', 'i.js']]) {
    assert.equal(approve.approvePaths({ paths, reason: 'long enough reason here', via: 'dashboard' }).ok, false, JSON.stringify(paths));
  }
  assert.equal(approve.approvePaths({ paths: ['CLAUDE.md'], reason: 'short', via: 'dashboard' }).ok, false);
});

test('wildcards are refused here, and an agent cannot write the approvals file by hand', () => {
  assert.equal(approve.approvePaths({ paths: ['scripts/*.js'], reason: 'long enough reason here', via: 'dashboard' }).ok, false);
  for (const command of [
    `jq '.protectedApprovals+=[{"pathGlobs":["x.js"]}]' ${tmp}/.thumbgate/governance-state.json > /tmp/g && mv /tmp/g ${tmp}/.thumbgate/governance-state.json`,
    `echo '{}' > ~/.thumbgate/governance-state.json`,
  ]) {
    const result = engine.evaluateSelfProtectHardFloor({ tool_name: 'Bash', tool_input: { command } });
    assert.equal(result && result.decision, 'deny', command);
  }
  assert.equal(engine.evaluateSelfProtectHardFloor({ tool_name: 'Bash', tool_input: { command: 'cat ~/.thumbgate/governance-state.json' } }), null);
});

test('a bare "approve" right after a refusal approves the file it named, once, and nothing else does', () => {
  const { grantFromPrompt, parseLooseApproval } = require('../scripts/person-approval');
  const file = 'scripts/hook-stop.js';
  assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)).decision, 'deny');
  const denial = approve.readLastDenial();
  assert.deepEqual(denial.files, [file]);
  for (const text of ['do everything', 'yes', 'go ahead', 'approve the plan', 'approve everything and delete the logs']) {
    assert.equal(parseLooseApproval(text, denial), null, text);
  }
  const seen = [];
  const stub = (input) => { seen.push(input); return { expiresAt: Date.now() + input.ttlMs }; };
  const granted = grantFromPrompt('Yes, approve it.', { approveProtectedAction: stub, lastDenial: () => denial, consumeDenial: approve.consumeLastDenial });
  assert.deepEqual(seen[0].pathGlobs, [file]);
  assert.match(granted.message, /hook-stop\.js/);
  assert.equal(approve.readLastDenial(), null, 'the denial is used up');
  assert.equal(parseLooseApproval('approve', null), null, 'with no refusal to point at, nothing is approved');
  assert.equal(parseLooseApproval('approve', { files: ['**'] }), null);
});

test('a bare "approve" in one session never approves another session\'s refusal', () => {
  const { grantFromPrompt } = require('../scripts/person-approval');
  const refuse = (sessionId, file) => engine.evaluateSelfProtectHardFloor({ session_id: sessionId, ...editHook(file) });
  refuse('sess-A', 'scripts/hook-a.js');
  refuse('sess-B', 'config/gates/default.json');
  assert.deepEqual(approve.readLastDenial({ sessionId: 'sess-A' }).files, ['scripts/hook-a.js']);
  assert.deepEqual(approve.readLastDenial({ sessionId: 'sess-B' }).files, ['config/gates/default.json']);
  const seen = [];
  grantFromPrompt('approve', {
    approveProtectedAction: (input) => { seen.push(input); return { expiresAt: Date.now() + input.ttlMs }; },
    lastDenial: () => approve.readLastDenial({ sessionId: 'sess-A' }),
  });
  assert.deepEqual(seen[0].pathGlobs, ['scripts/hook-a.js']);
  assert.equal(approve.readLastDenial({ sessionId: 'sess-C' }), null, 'a session that was never refused has nothing to approve');
});

test('a grant made outside the agent\'s session environment lands in the refused session', () => {
  const file = 'scripts/hook-stop-hook.js';
  const prior = process.env.CLAUDE_SESSION_ID;
  try {
    process.env.CLAUDE_SESSION_ID = 'sess-agent';
    assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)).decision, 'deny');
    delete process.env.CLAUDE_SESSION_ID; // the person's terminal or dashboard has no agent session env
    assert.equal(approve.approvePaths({ paths: [file], reason: 'owner reviewed the diff by hand', via: 'terminal' }).ok, true);
    process.env.CLAUDE_SESSION_ID = 'sess-agent';
    assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)), null, 'the refused session sees the approval');
    process.env.CLAUDE_SESSION_ID = 'sess-other';
    assert.equal(engine.evaluateSelfProtectHardFloor(editHook(file)).decision, 'deny', 'an unrelated session does not');
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_SESSION_ID; else process.env.CLAUDE_SESSION_ID = prior;
  }
});

test('an agent cannot plant the denial file the person approval points at', () => {
  const command = `echo '{"files":["scripts/hook-x.js"],"at":9999999999999}' > ${tmp}/.thumbgate/governance-state.last-denial.json`;
  const result = engine.evaluateSelfProtectHardFloor({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(result && result.decision, 'deny');
});

test('the terminal command refuses a non-interactive shell, as an agent has', async () => {
  const errors = [];
  const code = await approve.runCli(['CLAUDE.md', '--reason', 'owner approved this edit'], {
    io: { input: fakeTty(false), output: fakeTty(false) }, log() {}, error: (m) => errors.push(m),
  });
  assert.equal(code, 2);
  assert.match(errors.join('\n'), /needs a person at a terminal/);
  assert.ok(!approve.listActive().some((a) => a.pathGlobs.includes('CLAUDE.md')));
});

test('the terminal command needs a reason and a path before it asks anything', async () => {
  assert.equal(await approve.runCli([], { log() {}, error() {} }), 1);
  assert.equal(await approve.runCli(['CLAUDE.md'], { log() {}, error() {} }), 1);
});

test('the status line and CLI refusal point path-approvable gates at the one-file approval', () => {
  const unblock = require('../scripts/unblock');
  assert.match(unblock.refusalFor('self-protect-hooks-disable'), /npx thumbgate approve <file>/);
  assert.match(unblock.refusalFor('self-protect-kill'), /never unblocked/);
  assert.equal(unblock.unblockGate({ gateId: 'self-protect-config', reason: 'owner approved this edit' }).refused, true);
});
