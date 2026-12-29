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

test('hasRootCauseStatement rejects unknown, unclear, and not-yet-found disclaimers while preserving fixHold', () => {
  const uncertainStatements = [
    'Root cause: the root cause is still unknown to me',
    'Root cause: unknown — need to inspect the logs',
    'Root cause: unclear - need to check the stack trace',
    'Root cause: **unknown** — need more logs',
    'Root cause: \'unknown\' — need more logs',
    'Root cause: unknown (need to check logs first)',
    'Root cause: unknown/unclear after reading logs',
    'Root cause: unknown or unclear after reading logs',
    'Root cause: the root cause is unclear — need more logs',
    'Root cause: unclear why the parser failed',
    'Root cause: not yet found after reading the logs',
    'Root cause: isn\'t clear from the logs yet',
    'Root cause: the root cause isn\'t clear from the stack trace',
    'Root cause: it isn\'t known why the test failed',
    'Root cause: it\'s not been determined why the build fails',
    'Root cause: it\'s inconclusive from the logs so far',
    'Root cause: the actual cause hasn\'t been determined yet',
    'Root cause: the root cause had not been determined yet',
    'Root cause: has not been determined why the test failed',
    'Root cause: hasn\'t been identified yet after reading logs',
    'Root cause: currently investigating why the build failed',
    'Root cause: currently debugging why the test failed',
    'Root cause: I don\u2019t know why the test failed',
    'Root cause: I don\'t really know why the build broke',
    'Root cause: I don\'t know if the cache is stale or expired',
    'Root cause: I\'m unable to determine why the test failed',
    'Root cause: I\'m not able to determine why it failed',
    'Root cause: I was unable to determine why the test failed',
    'Root cause: we were unable to diagnose the issue',
    'Root cause: I cannot find out why the build broke',
    'Root cause: we haven\'t been able to figure out why it fails',
    'Root cause: we\'re unable to find the root cause',
    'Root cause: we have not been able to determine why it fails',
    'Root cause: no clue why the migration failed',
    'Root cause: cannot be determined from the logs alone',
    'Root cause: the root cause could not be determined from the logs',
    'Root cause: TBD by inspecting the container logs',
    'Root cause: [unknown] at this point in the investigation',
    'Root cause: unknown and we should inspect logs first',
    'Root cause: unclear if this is a race condition',
    'Root cause: needs more investigation before editing',
    'Root cause: after reading logs, couldn\'t determine whether the lock timed out',
    'Root cause: we haven\'t figured out why it fails',
  ];

  for (const statement of uncertainStatements) {
    assert.equal(gate.hasRootCauseStatement(statement), false, `must reject disclaimer: ${statement}`);
    assert.equal(gate.isUncertainRootCause(statement.replace(/^Root cause:\s*/i, '')), true, `isUncertainRootCause must be true for: ${statement}`);
  }

  // End-to-end: uncertain statement must NOT lift fixHold, while a concrete diagnosis afterwards DOES lift it.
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

  appendAssistant(transcript, 'Root cause: the root cause is still unknown to me\nRoot cause: parser skips trailing --flag when argv ends with empty string');
  assert.equal(gate.evaluatePre(editPre('src/app.js', { transcript_path: transcript }), { env, now: t0 + 200 }).deny, false);
});

test('hasRootCauseStatement continues accepting genuine technical diagnoses mentioning system artifacts', () => {
  const genuineDiagnoses = [
    'Root cause: unknown flag --foo caused the CLI to exit 2',
    'Root cause: unknown --foo flag caused the CLI to exit 2',
    'Root cause: unknown/unsupported flag --foo caused CLI exit 2',
    'Root cause: unknown or unsupported flag --foo caused CLI exit 2',
    'Root cause: unverified/self-signed TLS certificate rejected by undici',
    'Root cause: unverified or self-signed TLS certificate rejected by undici',
    'Root cause: unknown/invalid tenant ID rejected by gateway',
    'Root cause: unknown /api/v2/users endpoint returns 404 from gateway',
    'Root cause: unknown ./config.json path in worker caused ENOENT',
    'Root cause: the failure is unknown host api.internal in /etc/hosts',
    'Root cause: it\'s unknown flag --foo passed to the CLI',
    'Root cause: unverified on the client side before sending the JWT',
    'Root cause: unknown to the upstream registry because the package is private',
    'Root cause: unverified TLS certificate rejected by undici client',
    'Root cause: Node cannot find ./utils.js because tsconfig paths are not aliased',
    'Root cause: we cannot find ./utils.js because tsconfig paths are not aliased',
    'Root cause: we cannot find /etc/app.conf in CI because the mount is missing',
    'Root cause: cannot find ./dist/index.js because build output moved to build/',
    'Root cause: unable to find ./dist/index.js because build output moved to build/',
    'Root cause: we couldn\'t find (null) sentinel in the response stream',
    'Root cause: unit tests didn\'t find the bug because the fixture was non-empty',
    'Root cause: the parser still cannot determine whether the input is YAML or JSON',
    'Root cause: the router is currently unable to determine where to forward requests',
    'Root cause: the dynamic port is not yet known before bind() so the client connects to 0',
    'Root cause: we cannot find ~/.config/app.json in CI because HOME is ephemeral',
    'Root cause: the regression had not yet been found by unit tests because the fixture was empty',
    'Root cause: null check missed empty arrays, and the bug was not found by unit tests because the fixture was non-empty',
    'Root cause: the TLS certificate is unverified in the sandbox container',
    'Root cause: the TLS connection was not established before write()',
    'Root cause: cache key omits tenant id so it is not found on lookup',
    'Root cause: we didn\'t know the API returns 204 so JSON.parse threw on empty body',
    'Root cause: config file not found when cwd is relative',
    'Root cause: session cache was not cleared on logout',
  ];

  for (const statement of genuineDiagnoses) {
    assert.equal(gate.hasRootCauseStatement(statement), true, `must accept genuine diagnosis: ${statement}`);
  }
});

test('normalizeCommand strips pipefail prefixes and redirections safely without corrupting arguments', () => {
  assert.equal(gate.normalizeCommand('npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test | head -n 50'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test | tail -n20'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test | tail -20 2>&1'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test | tail -20 | head -5'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test &>/dev/null | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test 2>>/dev/null | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('npm test &>>/dev/null | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail\n2>/dev/null npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -euo pipefail; npm test | head -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -oe pipefail && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -e; set -o pipefail && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail -e && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail 1>&2 && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail >/dev/null && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail\r\nnpm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('setopt PIPE_FAIL; npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('setopt -o pipefail && npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('setopt errexit pipefail; npm test | tail -20'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail && npm test | tail -20 | head -5'), 'npm test');
  assert.equal(gate.normalizeCommand('set -o pipefail && npm test &>/dev/null | tail -20'), 'npm test');

  // Preserve non-plumbing constructs intact.
  assert.equal(gate.normalizeCommand('npm test | tail 20'), 'npm test | tail 20');
  assert.equal(gate.normalizeCommand('npm test || tail -20'), 'npm test || tail -20');
  assert.equal(gate.normalizeCommand('cd /repo;npm;echo hi'), 'npm;echo hi');
  assert.equal(gate.normalizeCommand('npm test &&>/dev/null'), 'npm test &&');
  assert.equal(gate.normalizeCommand('cmd1>&2'), 'cmd1');
  assert.equal(gate.normalizeCommand('npm test 2>&10'), 'npm test 2>&10');
  assert.equal(gate.normalizeCommand('npm test >/dev/null.bak'), 'npm test >/dev/null.bak');
  assert.equal(gate.normalizeCommand('setopt pipefail\nnpm test && npm run lint'), 'npm test && npm run lint');
});

test('piped failures still match base command, while piped zero exits do not clear hold/strikes without pipefail', () => {
  const env = tmpEnv();
  const t0 = Date.now();

  // Trigger fixHold via two edit-then-piped-failure cycles (must still match 'npm test').
  gate.recordResult(editOk('src/app.js'), { env, now: t0 });
  gate.recordResult(fail('npm test | tail -20', 'fail 1'), { env, now: t0 + 10 });
  gate.recordResult(editOk('src/app.js'), { env, now: t0 + 20 });
  gate.recordResult(fail('npm test | head -n 50', 'fail 2'), { env, now: t0 + 30 });
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env, now: t0 + 40 }).deny, true);

  // Add a pendingEdit and a 3rd piped failure to verify both fixHold and 3-strike hold.
  gate.recordResult(fail('npm test | tail -20 | head -5', 'fail 3'), { env, now: t0 + 50 });
  assert.equal(gate.evaluatePre(pre('npm test'), { env, now: t0 + 60 }).deny, true);

  // Record a fresh pendingEdit marker to ensure unverified piped zero exits do NOT wipe it.
  gate.recordResult(editOk('src/app.js'), { env, now: t0 + 70 });

  // Piped zero exits without pipefail must return null and leave fixHold, commands['npm test'], and pendingEdit untouched.
  assert.equal(gate.recordResult(ok('npm test | tail -20'), { env, now: t0 + 80 }), null);
  assert.equal(gate.recordResult(ok('npm test | head -n 50'), { env, now: t0 + 90 }), null);

  const ledgerBefore = JSON.parse(fs.readFileSync(gate.ledgerPath({ env }), 'utf8'));
  assert.equal(ledgerBefore.s1.fixHold.command, 'npm test');
  assert.equal(ledgerBefore.s1.commands['npm test'].strikes, 3);
  assert.ok(ledgerBefore.s1.pendingEdit, 'pendingEdit must survive unverified piped zero exit');
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env, now: t0 + 100 }).deny, true);
  assert.equal(gate.evaluatePre(pre('npm test'), { env, now: t0 + 100 }).deny, true);

  // A piped zero exit WITH pipefail clears both fixHold and strikes.
  const cleared = gate.recordResult(ok('set -o pipefail && npm test | tail -20'), { env, now: t0 + 110 });
  assert.deepEqual(cleared, { strikes: 0 });
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env, now: t0 + 120 }).deny, false);
  assert.equal(gate.evaluatePre(pre('npm test'), { env, now: t0 + 120 }).deny, false);
});

test('isPipedWithoutPipefail allows verified pipefail passes and non-pipe commands, and rejects shell bypasses', () => {
  const verifiedPipefail = [
    'set -o pipefail && npm test | tail -20',
    'set -euo pipefail; npm test | head -20',
    'set -oe pipefail && npm test | tail -20',
    'set -e; set -o pipefail && npm test | tail -20',
    'set -o pipefail -e && npm test | tail -20',
    'set -o pipefail 1>&2 && npm test | tail -20',
    'set -o pipefail >/dev/null && npm test | tail -20',
    'set -o pipefail\r\nnpm test | tail -20',
    'setopt PIPE_FAIL; npm test | tail -20',
    'setopt -o pipefail && npm test | tail -20',
    'setopt errexit pipefail; npm test | tail -20',
    'set -o pipefail && npm test | tail -20 | head -5',
    'set -o pipefail && npm test &>/dev/null | tail -20',
    'set -o pipefail && npm test &> out.log | tail -20',
    '(set -o pipefail && npm test | tail -20)',
    '{ set -o pipefail; npm test | tail -20; }',
    'set -o pipefail && set -o -- +o pipefail >/dev/null && npm test | tail -20',
    'shopt -o -s -- -x pipefail; npm test | tail -20',
    'set -o pipefail && FOO=$( set +o pipefail ) && npm test | tail -20',
  ];
  for (const cmd of verifiedPipefail) {
    assert.equal(gate.isPipedWithoutPipefail(cmd), false, `pipefail-enabled command must be trusted: ${cmd}`);
  }

  const nonPipeCommands = [
    'node --test --test-name-pattern "a|b"',
    'echo "$(echo "a|b")"',
    'npm test >| out.log',
    'npm test # a | b',
    'echo a\\|b',
  ];
  for (const cmd of nonPipeCommands) {
    assert.equal(gate.isPipedWithoutPipefail(cmd), false, `non-pipe command must be trusted: ${cmd}`);
  }

  // Non-pipe command with quoted pipe still clears fixHold on zero exit.
  const envNonPipe = tmpEnv();
  const t0 = Date.now();
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/app.js'), { env: envNonPipe, now: t0 + i * 10 });
    gate.recordResult(fail('node --test --test-name-pattern "a|b"'), { env: envNonPipe, now: t0 + i * 10 + 5 });
  }
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env: envNonPipe, now: t0 + 50 }).deny, true);
  assert.deepEqual(gate.recordResult(ok('node --test --test-name-pattern "a|b"'), { env: envNonPipe, now: t0 + 60 }), { strikes: 0 });
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env: envNonPipe, now: t0 + 70 }).deny, false);

  const shellBypasses = [
    'set +o pipefail && npm test | tail -20',
    'set -o pipefail && set +oe pipefail && npm test | tail -20',
    'set -o -e -o pipefail && npm test | tail -20',
    'set -o pipefail && set -o +o pipefail >/dev/null && npm test | tail -20',
    'set -o pipefail && set -o -e +o pipefail >/dev/null && npm test | tail -20',
    'set -o pipefail && set +o +o pipefail >/dev/null && npm test | tail -20',
    'set -o pipefail && set -eo +o pipefail >/dev/null && npm test | tail -20',
    'setopt PIPE_FAIL; set +o PIPE_FAIL; npm test | tail -20',
    'setopt PIPE_FAIL; set -o nopipefail; npm test | tail -20',
    'set -o pipefail; echo ${X:- #}; set +o pipefail\nnpm test | tail -20',
    'set -o pipefail; shopt -o -u - pipefail; npm test | tail -20',
    'command -x set -o pipefail && npm test | tail -20',
    'command FOO=1 set -o pipefail; npm test | tail -20',
    'builtin FOO=1 set -o pipefail; npm test | tail -20',
    'set -o pipefail && echo >| { ; set +o pipefail && npm test | tail -20',
    '{ set -o pipefail; echo >| } ; true; } & npm test | tail -20',
    'set -o pipefail && > { ; set +o pipefail && npm test | tail -20',
    'arr=(a b)#; npm test | tail -20',
    'set -o pipefail; arr=(a b)#; set +o pipefail && npm test | tail -20',
    'set -o pipefail && setopt +eo pipefail && npm test | tail -20',
    'set -o pipefail && time -- set +o pipefail && npm test | tail -20',
    'set -o pipefail && shopt -o -u -- pipefail && npm test | tail -20',
    'set -o pipefail && echo hello! { bar; set +o pipefail && npm test | tail -20',
    'set -o pipefail && echo foo{ { bar; set +o pipefail && npm test | tail -20',
    '{ set -o pipefail; echo foo} } ; true; } & npm test | tail -20',
    '{ set -o pipefail; echo $(echo hi) } ; true; } & npm test | tail -20',
    'set -o pipefail1>/dev/null; npm test | tail -20',
    'set -o pipefail && set 2>& 1 +o pipefail && npm test | tail -20',
    'set -o pipefail && set >| /dev/null +o pipefail && npm test | tail -20',
    'set -o pipefail && set <<< foo +o pipefail && npm test | tail -20',
    'set -o pipefail && set >/dev/null< /dev/null +o pipefail && npm test | tail -20',
    'set -o pipefail && set < <(echo hi) +o pipefail && npm test | tail -20',
    'set -o pipefail && echo if { foo; set +o pipefail && npm test | tail -20',
    '{ set -o pipefail; echo done } ; true; } & npm test | tail -20',
    'set -o pipefail && cat <(echo hi)#; set +o pipefail; npm test | tail -20',
    'set -o pipefail && echo hi > >(cat)#; set +o pipefail; npm test | tail -20',
    'set -o pipefail && (set +o pipefail; npm test | tail -20)',
    'set -o pipefail && { set +o pipefail; npm test | tail -20; }',
    'set -o pipefail && true |& (set +o pipefail; npm test | tail -20)',
    'set -o pipefail && true |& { set +o pipefail; npm test | tail -20; }',
    'set -o pipefail && time set +o pipefail 2>/dev/null && npm test | tail -20',
    'set -o pipefail && time { set +o pipefail; } 2>/dev/null && npm test | tail -20',
    '!set -o pipefail; npm test | tail -20',
    'set -o pipefail && unsetopt -- pipefail && npm test | tail -20',
    'shopt -o -s -x pipefail && npm test | tail -20',
    'set -o pipefail && if true; then { set +o pipefail; npm test | tail -20; }; fi',
    'set -o pipefail && ! { set +o pipefail; echo x; }; npm test | tail -20',
    'set -o pipefail && if set +o pipefail; then npm test | tail -20; fi',
    'set -o pipefail && while set +o pipefail; do npm test | tail -20; break; done',
    'set -o pipefail && true | (set +o pipefail; npm test | tail -20)',
    'set -o pipefail && ! (set +o pipefail; npm test | tail -20)',
    'set -o pipefail && if true; then set +o pipefail; fi && npm test | tail -20',
    'set -o pipefail && builtin set +o pipefail && npm test | tail -20',
    'set -o pipefail && builtin -- set +o pipefail && npm test | tail -20',
    'set -o pipefail && command set +o pipefail && npm test | tail -20',
    'set -o pipefail && command -p set +o pipefail && npm test | tail -20',
    'set -o pipefail && command builtin set +o pipefail && npm test | tail -20',
    'set -o pipefail && FOO=1 set +o pipefail && npm test | tail -20',
    'set -o pipefail && FOO+=1 set +o pipefail && npm test | tail -20',
    'set -o pipefail && set 2>/dev/null +o pipefail && npm test | tail -20',
    'set -o pipefail && set +o pipefail>/dev/null && npm test | tail -20',
    'set -o pipefail && shopt -o -u pipefail && npm test | tail -20',
    'shopt -o -u -s pipefail && npm test | tail -20',
    'setopt +o pipefail && npm test | tail -20',
    'setopt -o -e pipefail && npm test | tail -20',
    'set -o pipefail && true | true && set +o pipefail && npm test | tail -20',
    'set -- -o pipefail && npm test | tail -20',
    'set foo -o pipefail && npm test | tail -20',
    'set "" -o pipefail && npm test | tail -20',
    '"echo" set -o pipefail && npm test | tail -20',
    'echo set -o pipefail && npm test | tail -20',
    'echo { set -o pipefail && npm test | tail -20',
    'FOO=$( set -o pipefail ) && npm test | tail -20',
    'FOO=$(x=1 set -o pipefail ) && npm test | tail -20',
    'echo $(echo hi)#; npm test | tail -20',
    'set -o pipefail && echo $(echo hi)#; set +o pipefail\nnpm test | tail -20',
    'echo "$(echo $(echo hi)#)" && npm test | tail -20',
    'echo $((1+1))#; npm test | tail -20',
    'echo "$(echo "x; set -o pipefail; echo y")" && npm test | tail -20',
    'echo "`echo "x; set -o pipefail; echo "`" && npm test | tail -20',
    'echo "$(echo ${#HOME})"\nnpm test | tail -20',
    'echo "$(echo "a"#)" && npm test | tail -20',
    'echo "$(echo \'a\'#)" && npm test | tail -20',
    '# set -o pipefail\nnpm test | tail -20',
    'echo \\\n# ; set -o pipefail\nnpm test | tail -20',
    'echo `set -o pipefail` && npm test | tail -20',
    '(set -o pipefail; echo ok) && npm test | tail -20',
    '(set -o pipefail) 2>&1 && npm test | tail -20',
    'true | { echo ok; set -o pipefail; } && npm test | tail -20',
    '{ echo ok; set -o pipefail; } & npm test | tail -20',
    '{ set -o pipefail; (true) } & npm test | tail -20',
    '{ echo ok; { set -o pipefail; } } & npm test | tail -20',
    '{ set -o pipefail; }>/dev/null & npm test | tail -20',
    '{ set -o pipefail; if true; then true; fi } & npm test | tail -20',
    '! { echo ok; set -o pipefail; } & npm test | tail -20',
    'if true; then { echo ok; set -o pipefail; } & fi; npm test | tail -20',
    'set -o pipefail & npm test | tail -20',
    'set -o pipefail && true & npm test | tail -20',
    'set -o pipefail | npm test | tail -20',
    'npm test | tail -20; set -o pipefail',
    'echo "a\\\nb" && echo "set -o pipefail && x" && npm test | tail -20',
  ];

  for (const cmd of shellBypasses) {
    assert.equal(gate.isPipedWithoutPipefail(cmd), true, `shell bypass must be rejected: ${cmd}`);
  }

  // End-to-end: bypass commands must not clear fixHold.
  const envBypass = tmpEnv();
  for (let i = 0; i < 2; i++) {
    gate.recordResult(editOk('src/app.js'), { env: envBypass, now: t0 + i * 10 });
    gate.recordResult(fail('npm test'), { env: envBypass, now: t0 + i * 10 + 5 });
  }
  assert.equal(gate.recordResult(ok('set +o pipefail && npm test | tail -20'), { env: envBypass, now: t0 + 50 }), null);
  assert.equal(gate.recordResult(ok('set -o pipefail && set +o pipefail && npm test | tail -20'), { env: envBypass, now: t0 + 60 }), null);
  assert.equal(gate.evaluatePre(editPre('src/app.js'), { env: envBypass, now: t0 + 70 }).deny, true);

  // Verify every zsh/bash pipefail prefix that normalizes to 'npm test' clears fixHold end-to-end.
  for (const passCmd of ['set -euo pipefail; npm test | head -20', 'setopt PIPE_FAIL; npm test | tail -20', 'setopt -o pipefail && npm test | tail -20']) {
    const envPass = tmpEnv();
    for (let i = 0; i < 2; i++) {
      gate.recordResult(editOk('src/app.js'), { env: envPass, now: t0 + i * 10 });
      gate.recordResult(fail('npm test'), { env: envPass, now: t0 + i * 10 + 5 });
    }
    assert.deepEqual(gate.recordResult(ok(passCmd), { env: envPass, now: t0 + 50 }), { strikes: 0 }, `must clear hold: ${passCmd}`);
    assert.equal(gate.evaluatePre(editPre('src/app.js'), { env: envPass, now: t0 + 60 }).deny, false);
  }
});

