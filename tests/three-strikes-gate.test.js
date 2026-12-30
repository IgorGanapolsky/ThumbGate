'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gate = require('../scripts/three-strikes-gate');

function tmpEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'three-strikes-'));
  return { THUMBGATE_PR_LEDGER_DIR: dir, HOME: dir };
}

function fail(command, error = 'Error: 3 tests failed') {
  return { session_id: 's1', tool_name: 'Bash', hook_event_name: 'PostToolUseFailure', tool_input: { command }, error };
}

function ok(command) {
  return { session_id: 's1', tool_name: 'Bash', hook_event_name: 'PostToolUse', tool_input: { command }, tool_response: { stdout: 'pass', stderr: '' } };
}

function pre(command) {
  return { session_id: 's1', tool_name: 'Bash', hook_event_name: 'PreToolUse', tool_input: { command } };
}

function editOk(filePath = 'src/app.js', toolName = 'Edit') {
  return { session_id: 's1', tool_name: toolName, hook_event_name: 'PostToolUse', tool_input: { file_path: filePath }, tool_response: { ok: true } };
}

function editFail(filePath = 'src/app.js') {
  return { session_id: 's1', tool_name: 'Edit', hook_event_name: 'PostToolUseFailure', tool_input: { file_path: filePath }, error: 'old_string not found' };
}

function editPre(filePath = 'src/app.js', extra = {}) {
  return { session_id: 's1', tool_name: 'Edit', hook_event_name: 'PreToolUse', tool_input: { file_path: filePath }, ...extra };
}

function appendAssistant(transcriptPath, text) {
  fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
}

function appendToolResult(transcriptPath, text) {
  fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: text }] } })}\n`);
}

test('normalizeCommand drops output plumbing and leading cd', () => {
  assert.equal(gate.normalizeCommand('cd /repo && npm test 2>&1 | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('npm   test | tail -n 5'), 'npm test');
  assert.equal(gate.normalizeCommand('node --test tests/a.test.js >/dev/null 2>&1'), 'node --test tests/a.test.js');
});

test('a fourth identical try after three failures is denied, with the errors', () => {
  const env = tmpEnv();
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    assert.equal(gate.evaluatePre(pre('npm test'), { env, now }).deny, false);
    gate.recordResult(fail('npm test 2>&1 | tail -30', `boom ${i}`), { env, now });
  }
  const r = gate.evaluatePre(pre('cd /x && npm test'), { env, now });
  assert.equal(r.deny, true);
  assert.equal(r.rule, 'three-strikes');
  assert.match(r.reason, /failed 3 times/);
  assert.match(r.reason, /boom 2/);
  assert.match(r.reason, /Change the approach/);
});

test('a different command is allowed, so narrowing the retry works', () => {
  const env = tmpEnv();
  for (let i = 0; i < 3; i++) gate.recordResult(fail('npm test'), { env });
  assert.equal(gate.evaluatePre(pre('node --test tests/only-the-failing.test.js'), { env }).deny, false);
});

test('a success clears the streak', () => {
  const env = tmpEnv();
  gate.recordResult(fail('npm run lint'), { env });
  gate.recordResult(fail('npm run lint'), { env });
  gate.recordResult(ok('npm run lint'), { env });
  gate.recordResult(fail('npm run lint'), { env });
  assert.equal(gate.evaluatePre(pre('npm run lint'), { env }).deny, false);
});

test('the block expires after the strike window', () => {
  const env = tmpEnv();
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) gate.recordResult(fail('npm run build'), { env, now: t0 });
  assert.equal(gate.evaluatePre(pre('npm run build'), { env, now: t0 + 60_000 }).deny, true);
  assert.equal(gate.evaluatePre(pre('npm run build'), { env, now: t0 + 31 * 60_000 }).deny, false);
});

test('read-only probes such as grep never count as strikes', () => {
  const env = tmpEnv();
  for (let i = 0; i < 5; i++) gate.recordResult(fail('grep -rn needle src', ''), { env });
  assert.equal(gate.evaluatePre(pre('grep -rn needle src'), { env }).deny, false);
  assert.equal(gate.isProbe('ls missing'), true);
  assert.equal(gate.isProbe('npm test'), false);
  assert.equal(gate.isProbe('grep -q x a.txt && ls'), true);
  assert.equal(gate.isProbe('command -v node'), true);
});

test('a compound command that runs something real is not a probe', () => {
  assert.equal(gate.isProbe('test -f package.json && npm test'), false);
  assert.equal(gate.isProbe('command npm test'), false);
  const env = tmpEnv();
  for (let i = 0; i < 3; i++) gate.recordResult(fail('test -f package.json && npm test'), { env });
  assert.equal(gate.evaluatePre(pre('test -f package.json && npm test'), { env }).deny, true);
});

test('a failure after the window starts a new streak instead of extending the old one', () => {
  const env = tmpEnv();
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) gate.recordResult(fail('npm run build'), { env, now: t0 });
  const later = t0 + 31 * 60_000;
  assert.equal(gate.evaluatePre(pre('npm run build'), { env, now: later }).deny, false);
  gate.recordResult(fail('npm run build'), { env, now: later });
  assert.equal(gate.evaluatePre(pre('npm run build'), { env, now: later + 1000 }).deny, false);
  for (let i = 0; i < 2; i++) gate.recordResult(fail('npm run build'), { env, now: later + 2000 });
  assert.equal(gate.evaluatePre(pre('npm run build'), { env, now: later + 3000 }).deny, true);
});

test('an interrupted command is not a strike; an explicit exit code is honored', () => {
  assert.equal(gate.failed({ tool_response: { interrupted: true } }), false);
  assert.equal(gate.failed({ tool_response: { exit_code: 2 } }), true);
  assert.equal(gate.failed({ tool_response: { exit_code: 0 } }), false);
  assert.equal(gate.failed({ hook_event_name: 'PostToolUse', tool_response: { stdout: 'x' } }), false);
});

test('sessions are independent', () => {
  const env = tmpEnv();
  for (let i = 0; i < 3; i++) gate.recordResult(fail('npm test'), { env });
  assert.equal(gate.evaluatePre({ ...pre('npm test'), session_id: 'other' }, { env }).deny, false);
});

test('main is off by default and fails open on bad input', async () => {
  const env = { ...tmpEnv(), CLAUDE_PROJECT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-proj-')) };
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => { chunks.push(String(s)); return true; };
  try {
    await gate.main('pre', { stdin: '{not json', env });
    await gate.main('pre', { stdin: JSON.stringify(pre('npm test')), env: { ...env, THUMBGATE_PR_DISCIPLINE: '1' } });
  } finally {
    process.stdout.write = orig;
  }
  assert.deepEqual(chunks.map((c) => JSON.parse(c)), [{}, {}]);
});

test('main denies through the hook contract when enabled', async () => {
  const env = { ...tmpEnv(), THUMBGATE_PR_DISCIPLINE: '1', CLAUDE_PROJECT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-proj-')) };
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => { chunks.push(String(s)); return true; };
  try {
    for (let i = 0; i < 3; i++) await gate.main('post', { stdin: JSON.stringify(fail('npm test')), env });
    await gate.main('pre', { stdin: JSON.stringify(pre('npm test')), env });
  } finally {
    process.stdout.write = orig;
  }
  const last = JSON.parse(chunks[chunks.length - 1]);
  assert.equal(last.hookSpecificOutput.permissionDecision, 'deny');
});

test('debugging nudge holds the next edit after 2 failed fixes until root cause is stated', () => {
  const env = tmpEnv();
  const transcript = path.join(env.HOME, 'transcript.jsonl');
  appendAssistant(transcript, 'Root cause: pre-hold hypothesis must not unlock a future hold.');
  const t0 = Date.now();

  gate.recordResult(editOk('src/app.js'), { env, now: t0 });
  gate.recordResult({ ...fail('npm test', 'AssertionError: expected 1 to equal 2'), transcript_path: transcript }, { env, now: t0 + 1000 });
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 2000 }).deny, false);

  gate.recordResult(editOk('src/app.js'), { env, now: t0 + 3000 });
  gate.recordResult({ ...fail('npm test', 'AssertionError: still 1'), transcript_path: transcript }, { env, now: t0 + 4000 });

  const held = gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 5000 });
  assert.equal(held.deny, true);
  assert.equal(held.rule, 'debugging-nudge');
  assert.match(held.reason, /2 fix attempts failed/);
  assert.match(held.reason, /Root cause:/);

  // Quoting the denial prompt or giving an empty label does not unlock.
  appendAssistant(transcript, 'It told me "Root cause: what actually caused the failure". Root cause: bug');
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 6000 }).deny, true);

  // A real technical explanation (including inline backticks) releases the hold.
  appendAssistant(transcript, 'Root cause: `normalizeCommand` stripped the flag before `parseArgs` checked it.');
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 7000 }).deny, false);

  // Subsequent edits stay unlocked until 2 more failed fixes occur.
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 8000 }).deny, false);
});

test('debugging nudge scans past >64 KiB of post-diagnosis tool outputs and handles transcript truncation', () => {
  const env = tmpEnv();
  const transcript = path.join(env.HOME, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  const t0 = Date.now();

  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/a.js'), { env, now: t0 + i * 10 });
    gate.recordResult({ ...fail('npm test'), transcript_path: transcript }, { env, now: t0 + i * 10 + 5 });
  }
  appendAssistant(transcript, 'Root cause: cache key omits tenant id so lookups collide.');
  // Append >80 KiB of Read/Grep tool_result lines after the diagnosis.
  appendToolResult(transcript, 'x'.repeat(85 * 1024));

  assert.equal(gate.evaluatePre(editPre('src/a.js', { transcript_path: transcript }), { env, now: t0 + 100 }).deny, false);

  // Verify truncation/rotation fallback when file shrinks below prior byte offset.
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/a.js'), { env, now: t0 + 200 + i * 10 });
    gate.recordResult({ ...fail('npm test'), transcript_path: transcript }, { env, now: t0 + 200 + i * 10 + 5 });
  }
  assert.equal(gate.evaluatePre(editPre('src/a.js', { transcript_path: transcript }), { env, now: t0 + 300 }).deny, true);
  fs.writeFileSync(transcript, '');
  appendAssistant(transcript, 'Root cause: rotated transcript still contains our causal diagnosis.');
  assert.equal(gate.evaluatePre(editPre('src/a.js', { transcript_path: transcript }), { env, now: t0 + 400 }).deny, false);
});

test('debugging nudge preserves pendingEdit across probes and passing builds, and exempts TDD baseline', () => {
  const env = tmpEnv();
  const t0 = Date.now();

  // TDD red-phase: test-only edit + first failing test does not count as a failed fix.
  gate.recordResult(editOk('tests/new.test.js'), { env, now: t0 });
  gate.recordResult(fail('npm test'), { env, now: t0 + 10 });
  gate.recordResult(editOk('src/impl.js'), { env, now: t0 + 20 });
  gate.recordResult(fail('npm test'), { env, now: t0 + 30 });
  assert.equal(gate.evaluatePre(editPre('src/impl.js'), { env, now: t0 + 40 }).deny, false, 'only 1 fix attempt so far');

  // Probes and passing intermediate builds do not erase pendingEdit; repeating failing command without edit does not reset fixAttempts.
  gate.recordResult(editOk('src/impl.js'), { env, now: t0 + 50 });
  gate.recordResult(ok('npm run build'), { env, now: t0 + 60 });
  gate.recordResult(fail('npm test'), { env, now: t0 + 70 });
  assert.equal(gate.evaluatePre(editPre('src/impl.js'), { env, now: t0 + 80 }).deny, true);

  // A passing run of the held command clears the hold.
  gate.recordResult(ok('npm test'), { env, now: t0 + 90 });
  assert.equal(gate.evaluatePre(editPre('src/impl.js'), { env, now: t0 + 100 }).deny, false);
});

test('debugging nudge ignores failed edits, preserves fixAttempts on raw retries, and honors fallback/window/notebook', () => {
  const env = tmpEnv();
  const t0 = Date.now();

  // Failed Edit (e.g. old_string not found) must not set pendingEdit.
  gate.recordResult(editFail('src/a.js'), { env, now: t0 });
  gate.recordResult(fail('npm test'), { env, now: t0 + 10 });
  gate.recordResult(editOk('nb.ipynb', 'NotebookEdit'), { env, now: t0 + 20 });
  gate.recordResult(fail('npm test'), { env, now: t0 + 30 });
  // Retrying npm test without an edit must not wipe fixAttempts=1.
  gate.recordResult(fail('npm test'), { env, now: t0 + 40 });
  assert.equal(gate.evaluatePre(editPre('src/a.js'), { env, now: t0 + 50 }).deny, false);

  gate.recordResult({ session_id: 's1', tool_name: 'NotebookEdit', hook_event_name: 'PostToolUse', tool_input: { notebook_path: 'nb.ipynb' } }, { env, now: t0 + 60 });
  gate.recordResult({ ...fail('npm test'), last_assistant_message: 'Root cause: pre-hold fallback text' }, { env, now: t0 + 70 });

  // Same pre-hold fallback message must not release the hold.
  assert.equal(gate.evaluatePre(editPre('src/a.js', { last_assistant_message: 'Root cause: pre-hold fallback text' }), { env, now: t0 + 80 }).deny, true);
  // A changed fallback message with root cause releases the hold.
  assert.equal(gate.evaluatePre(editPre('src/a.js', { last_assistant_message: 'Why it failed: missing await on ledger flush' }), { env, now: t0 + 90 }).deny, false);

  // Expiry after strikeWindowMinutes clears hold.
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/a.js'), { env, now: t0 + 200 + i * 10 });
    gate.recordResult(fail('npm test'), { env, now: t0 + 200 + i * 10 + 5 });
  }
  assert.equal(gate.evaluatePre(editPre('src/a.js'), { env, now: t0 + 300 }).deny, true);
  assert.equal(gate.evaluatePre(editPre('src/a.js'), { env, now: t0 + 32 * 60_000 }).deny, false);
});

test('main denies Edit via hook contract when debugging nudge hold is active', async () => {
  const env = { ...tmpEnv(), THUMBGATE_PR_DISCIPLINE: '1', CLAUDE_PROJECT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-proj-')) };
  const transcript = path.join(env.HOME, 't.jsonl');
  fs.writeFileSync(transcript, '');
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => { chunks.push(String(s)); return true; };
  try {
    for (let i = 0; i < 2; i++) {
      await gate.main('post', { stdin: JSON.stringify(editOk('src/x.js')), env });
      await gate.main('post', { stdin: JSON.stringify({ ...fail('npm test'), transcript_path: transcript }), env });
    }
    await gate.main('pre', { stdin: JSON.stringify(editPre('src/x.js', { transcript_path: transcript })), env });
    appendAssistant(transcript, 'Root cause: parser dropped trailing option argument.');
    await gate.main('pre', { stdin: JSON.stringify(editPre('src/x.js', { transcript_path: transcript })), env });
  } finally {
    process.stdout.write = orig;
  }
  const denied = JSON.parse(chunks[chunks.length - 2]);
  const allowed = JSON.parse(chunks[chunks.length - 1]);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /debugging nudge/);
  assert.deepEqual(allowed, {});
});

test('debugging nudge advances transcript scan past >512 KiB tool outputs and buried diagnoses', () => {
  const env = tmpEnv();
  const transcript = path.join(env.HOME, 'large-transcript.jsonl');
  fs.writeFileSync(transcript, '');
  const t0 = Date.now();

  // Case 1: 530 KiB single tool_result followed by assistant diagnosis releases immediately.
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/a.js'), { env, now: t0 + i * 10 });
    gate.recordResult({ ...fail('npm test'), transcript_path: transcript }, { env, now: t0 + i * 10 + 5 });
  }
  appendToolResult(transcript, 'x'.repeat(530 * 1024));
  appendAssistant(transcript, 'Root cause: stale offset ignored bytes beyond the first 512 KiB window.');
  assert.equal(gate.evaluatePre(editPre('src/a.js', { transcript_path: transcript }), { env, now: t0 + 100 }).deny, false);

  // Case 2: 530 KiB tool_result, then diagnosis buried before another 600 KiB of tool output.
  // Bounded scans persist progress across checks and eventually find the middle diagnosis.
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/a.js'), { env, now: t0 + 200 + i * 10 });
    gate.recordResult({ ...fail('npm test'), transcript_path: transcript }, { env, now: t0 + 200 + i * 10 + 5 });
  }
  appendToolResult(transcript, 'a'.repeat(530 * 1024));
  appendAssistant(transcript, 'Root cause: worker dropped reconnect token when queue overflowed.');
  appendToolResult(transcript, 'b'.repeat(600 * 1024));

  let released = false;
  for (let step = 0; step < 5; step++) {
    const res = gate.evaluatePre(editPre('src/a.js', { transcript_path: transcript }), { env, now: t0 + 300 + step });
    if (!res.deny) { released = true; break; }
  }
  assert.equal(released, true, 'persisted bounded scan must reach diagnosis buried past >512 KiB');
});

test('debugging nudge preserves active hold boundary when retrying failing command without an edit', () => {
  const env = tmpEnv();
  const transcript = path.join(env.HOME, 'retry-transcript.jsonl');
  fs.writeFileSync(transcript, '');
  const t0 = Date.now();

  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/app.js'), { env, now: t0 + i * 10 });
    gate.recordResult({ ...fail('npm test', `fail ${i}`), transcript_path: transcript }, { env, now: t0 + i * 10 + 5 });
  }
  const beforeRetry = JSON.parse(fs.readFileSync(gate.ledgerPath({ env }), 'utf8')).s1.fixHold;

  // Assistant diagnoses the failure, then re-runs npm test without editing first.
  appendAssistant(transcript, 'Root cause: query builder omitted WHERE tenant_id filter on retry.');
  gate.recordResult({ ...fail('npm test', 'fail 2'), transcript_path: transcript }, { env, now: t0 + 100 });

  const afterRetry = JSON.parse(fs.readFileSync(gate.ledgerPath({ env }), 'utf8')).s1.fixHold;
  assert.equal(afterRetry.heldAt, beforeRetry.heldAt, 'raw retry must preserve original heldAt');
  assert.equal(afterRetry.transcriptByteOffset, beforeRetry.transcriptByteOffset, 'raw retry must preserve original transcriptByteOffset');

  // Next edit must see the diagnosis written before the 3rd test run and release the hold.
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 120 }).deny, false);
});

test('concurrent edit and bash hooks serialize ledger updates without losing strikes', async () => {
  const { spawn } = require('node:child_process');
  const env = { ...process.env, ...tmpEnv(), THUMBGATE_PR_DISCIPLINE: '1', CLAUDE_PROJECT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-conc-')) };
  const script = path.join(__dirname, '..', 'scripts', 'three-strikes-gate.js');
  const runHook = (payload) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'post'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`))));
    child.stdin.end(JSON.stringify(payload));
  });

  // Interleave 6 concurrent hooks across two sessions: 3 Bash failures for session A and 3 Edits for session B.
  await Promise.all([
    runHook({ ...fail('npm test', 'boom-1'), session_id: 'sess-bash' }),
    runHook({ ...editOk('src/a.js'), session_id: 'sess-edit' }),
    runHook({ ...fail('npm test', 'boom-2'), session_id: 'sess-bash' }),
    runHook({ ...editOk('src/b.js'), session_id: 'sess-edit' }),
    runHook({ ...fail('npm test', 'boom-3'), session_id: 'sess-bash' }),
    runHook({ ...editOk('src/c.js'), session_id: 'sess-edit' }),
  ]);

  const ledger = JSON.parse(fs.readFileSync(gate.ledgerPath({ env }), 'utf8'));
  assert.equal(ledger['sess-bash'].commands['npm test'].strikes, 3, 'all 3 concurrent Bash strikes must survive concurrent Edit hooks');
  assert.equal(ledger['sess-edit'].pendingEdit.files.length, 3, 'all 3 concurrent Edit files must survive concurrent Bash hooks');
  assert.equal(gate.evaluatePre({ ...pre('npm test'), session_id: 'sess-bash' }, { env }).deny, true);
});

test('hasRootCauseStatement rejects unknown/unclear disclaimers while accepting real diagnoses', () => {
  for (const tail of [
    'the root cause is still unknown to me',
    'honestly, still unknown to me why it failed',
    'at this point, unclear without more logs',
    'not clear why the test failed',
    'not sure what caused the timeout',
    'I still don\'t know why the test failed',
    'the cause of the failure is unknown to me',
    'maybe a race condition, not sure yet',
    'we cannot be sure without inspecting server logs',
    'unknown — need to inspect the logs',
    '**unknown** — need more logs',
    'unknown/unclear after reading logs',
    'the root cause isn\'t clear from the stack trace',
    'the actual cause hasn\'t been determined yet',
    'currently investigating why the build failed',
    'I don\u2019t know why the test failed',
    'we were unable to diagnose the issue',
    'after reading logs, couldn\'t determine whether the lock timed out',
    'no clue why the migration failed',
    'not yet found after reading the logs',
  ]) {
    assert.equal(gate.hasRootCauseStatement(`Root cause: ${tail}`), false, `must reject: ${tail}`);
    assert.equal(gate.isUncertainRootCause(tail), true, `isUncertainRootCause: ${tail}`);
  }

  for (const tail of [
    'unknown flag --foo caused the CLI to exit 2',
    'unknown/unsupported flag --foo caused CLI exit 2',
    'Node cannot find ./utils.js because tsconfig paths are not aliased',
    'not found in PATH because nvm was not sourced in non-interactive shells',
    'the cause is not clear-cut — parser fails only when BOM is present',
    'the regression had not yet been found by unit tests because the fixture was empty',
    'the issue was not found in Jira because the query filtered out closed tickets',
    'the parser still cannot determine whether the input is YAML or JSON',
    'cache key omits tenant id so it is not found on lookup',
  ]) {
    assert.equal(gate.hasRootCauseStatement(`Root cause: ${tail}`), true, `must accept: ${tail}`);
  }

  const env = tmpEnv();
  const transcript = path.join(env.HOME, 'uncertain-transcript.jsonl');
  fs.writeFileSync(transcript, '');
  const t0 = Date.now();
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/app.js'), { env, now: t0 + i * 10 });
    gate.recordResult({ ...fail('npm test'), transcript_path: transcript }, { env, now: t0 + i * 10 + 5 });
  }
  appendAssistant(transcript, 'Root cause: the root cause is still unknown to me');
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 100 }).deny, true);

  appendAssistant(transcript, 'Root cause: the issue was not found in Jira because the query filtered out closed tickets');
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 200 }).deny, false);
});

test('piped failures accrue strikes while piped zero exits and set -n never clear holds without pipefail', () => {
  const env = tmpEnv();
  const t0 = Date.now();

  // Piped failures normalize to base command and trigger fixHold + 3 strikes.
  gate.recordResult(editOk('src/app.js'), { env, now: t0 });
  gate.recordResult(fail('npm test | tail -20', 'fail 1'), { env, now: t0 + 10 });
  gate.recordResult(editOk('src/app.js'), { env, now: t0 + 20 });
  gate.recordResult(fail('npm test | head -n 50', 'fail 2'), { env, now: t0 + 30 });
  gate.recordResult(fail('npm test | tail -20 | head -5', 'fail 3'), { env, now: t0 + 40 });
  gate.recordResult(editOk('src/app.js'), { env, now: t0 + 50 });

  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env, now: t0 + 60 }).deny, true);
  assert.equal(gate.evaluatePre(pre('npm test'), { env, now: t0 + 60 }).deny, true);

  // Unverified piped passes and set -n no-execution runs must NOT clear hold or strikes.
  for (const unverified of [
    'npm test | tail -20',
    'npm test | head -n 50',
    'npm test | tail -20; set -o pipefail',
    'echo "set -o pipefail" && npm test | tail -20',
    'set +o pipefail && npm test | tail -20',
    'set -o pipefail && set +o pipefail && npm test | tail -20',
    'set -o pipefail && (set +o pipefail; npm test | tail -20)',
    'set -o pipefail && { set +o pipefail; npm test | tail -20; }',
    'set -o pipefail && shopt -uo pipefail && npm test | tail -20',
    'setopt pipefail && setopt no_pipefail && npm test | tail -20',
    'setopt pipefail no_pipefail && npm test | tail -20',
    'set -o pipefail & npm test | tail -20',
    '(set -o pipefail) && npm test | tail -20',
    'set -n; npm test',
    '(set -n; npm test)',
    'set -e -n && npm test',
    'set -o pipefail -o noexec && npm test',
    'setopt pipefail noexec && npm test',
    'set -o noexec && npm test',
  ]) {
    assert.equal(gate.recordResult(ok(unverified), { env, now: t0 + 70 }), null, `must ignore unverified pass: ${unverified}`);
  }
  assert.notEqual(gate.normalizeCommand('set -n; npm test'), 'npm test');
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env, now: t0 + 80 }).deny, true);
  assert.equal(gate.evaluatePre(pre('npm test'), { env, now: t0 + 80 }).deny, true);

  // Verified pipefail passes (and non-pipe commands with literal |) clear hold and strikes.
  for (const passCmd of [
    'set -o pipefail && npm test | tail -20',
    'set -o pipefail && npm test |& tail -20',
    'set -o pipefail && npm test 2>&1 | tail -20',
    'set -o pipefail\nnpm test | tail -20',
    'set -euo pipefail; npm test | head -20',
    'set -o errexit -o pipefail && npm test | tail -20',
    'setopt pipefail && npm test | tail -20',
    'setopt PipeFail && npm test | tail -20',
  ]) {
    const envPass = tmpEnv();
    for (let i = 0; i < 2; i++) {
      gate.recordResult(editOk('src/app.js'), { env: envPass, now: t0 + i * 10 });
      gate.recordResult(fail('npm test'), { env: envPass, now: t0 + i * 10 + 5 });
    }
    assert.deepEqual(gate.recordResult(ok(passCmd), { env: envPass, now: t0 + 50 }), { strikes: 0 }, `must clear: ${passCmd}`);
    assert.equal(gate.evaluatePre(editPre('src/app.js'), { env: envPass, now: t0 + 60 }).deny, false);
  }

  for (const nonPipe of [
    'node --test --test-name-pattern "a|b"',
    'echo "$(echo "a|b")" && npm test',
    'echo $\'foo\\\'bar\' && npm test',
    'npm test >| out.log',
    'npm test # a | b',
    'npm test || tail -20',
  ]) {
    assert.equal(gate.isPipedWithoutPipefail(nonPipe), false, `not a pipe: ${nonPipe}`);
  }
});

