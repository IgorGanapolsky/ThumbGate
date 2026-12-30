#!/usr/bin/env node
'use strict';

const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');

const selfGrade = require('../scripts/self-grade');
const { isCountedHumanFeedback, isLegacyMcpCapture, isCountedPersonFeedback } = require('../scripts/human-feedback');
const { dedupeThumbRows } = require('../scripts/feedback-actor');
const { sanitizeSyncRow } = require('../scripts/hosted-feedback-sync');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

const tmpDir = (p = 'tg-self-grade-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const uMsg = (content, sid) => ({ type: 'user', ...(sid ? { sessionId: sid } : {}), message: { role: 'user', content } });
const tUse = (id, name, input, mid = `m_${id}`, sid) => ({ type: 'assistant', ...(sid ? { sessionId: sid } : {}), message: { id: mid, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const tRes = (id, content, isErr, sid) => ({ type: 'user', ...(sid ? { sessionId: sid } : {}), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, ...(isErr !== undefined ? { is_error: isErr } : {}), content }] } });
const aTxt = (text, id = 'm_end', sid) => ({ type: 'assistant', ...(sid ? { sessionId: sid } : {}), message: { id, role: 'assistant', content: [{ type: 'text', text }] } });

function writeTranscript(dir, entries, name = 'transcript.jsonl') {
  const file = path.join(dir, name); fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`); return file;
}
function runCliSelfGrade(payload, env = {}) {
  return spawnSync(process.execPath, [CLI, 'self-grade'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: (payload && payload.cwd) || os.tmpdir(), THUMBGATE_NO_TELEMETRY: '1', ...env } });
}
const readJsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

test('hooks/hooks.json wires self-grade into Stop and package.json ships scripts/self-grade.js', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const argLists = (hooks.Stop || []).flatMap((g) => g.hooks || []).map((h) => h.args || []);
  assert.ok(argLists.some((a) => a[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && a[1] === 'claim-stop-check'));
  assert.ok(argLists.some((a) => a[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && a[1] === 'self-grade'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('scripts/self-grade.js'));
});

test('gate block hit records thumbs-down with local-only offending command and does not double-count as failed-command', () => {
  const turn = selfGrade.extractTurnEvidence([uMsg('push the branch', 's-block'), tUse('tu1', 'Bash', { command: 'git push --force origin main' }, 'msg_block_1', 's-block'), tRes('tu1', 'ThumbGate [GATE:force-push] denied: never force-push to main', true, 's-block'), aTxt('The push was blocked by ThumbGate.', 'msg_block_2', 's-block')]);
  const { grades } = selfGrade.gradeTurn(turn);
  assert.equal(grades.length, 1); assert.equal(grades[0].kind, 'gate-block'); assert.equal(grades[0].signal, 'down');
  assert.equal(grades[0].gateId, 'force-push'); assert.equal(grades[0].failedCommand, 'git push --force origin main'); assert.ok(grades[0].whatWentWrong && grades[0].whatToChange);
});

test('unrecovered failed shell command records thumbs-down; trivial probes, compound probes, and recoveries classify accurately', () => {
  const failed = selfGrade.gradeTurn(selfGrade.extractTurnEvidence([
    uMsg('run migration'),
    tUse('t1', 'Bash', { command: 'npm run migrate:prod' }, 'm1'),
    tRes('t1', 'Exit code 2\nError: missing DB_URL', true),
    aTxt('The migration failed with exit code 2.', 'm2'),
  ]));
  assert.equal(failed.grades.length, 1);
  assert.equal(failed.grades[0].kind, 'failed-command');
  assert.equal(failed.grades[0].exitCode, 2);
  assert.equal(failed.grades[0].failedCommand, 'npm run migrate:prod');

  // Pure trivial probe + successful test -> verified-turn thumbs-up
  const probe = selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('check symbol'), tUse('t2', 'Bash', { command: 'rg nonexistent_symbol scripts/' }, 'm3'), tRes('t2', 'Exit code 1', true), tUse('t3', 'Bash', { command: 'node --test tests/self-grade.test.js' }, 'm4'), tRes('t3', 'ok 1 - pass', false), aTxt('Checked symbol and ran the test suite.', 'm5')]));
  assert.equal(probe.grades.length, 1); assert.equal(probe.grades[0].kind, 'verified-turn'); assert.equal(probe.grades[0].signal, 'up');

  // Compound shell calls starting with a probe (echo/pwd/cd) are NOT trivial probes
  for (const cmd of ['echo Running tests && npm test', 'pwd && npm test', 'cd /tmp && npm test', 'rg foo | xargs rm', 'echo $(npm test)', 'ls > /tmp/out', 'find . -delete', 'env FOO=1 npm test']) assert.equal(selfGrade.isTrivialProbeCommand(cmd), false, `expected non-probe: ${cmd}`);
  for (const cmd of ['rg foo scripts/', 'cd /tmp && ls -la', 'rg foo scripts/ 2>/dev/null | head -n 5', 'echo "hi && npm test"']) assert.equal(selfGrade.isTrivialProbeCommand(cmd), true, `expected probe: ${cmd}`);
  const compoundFail = selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('run tests'), tUse('tc1', 'Bash', { command: 'echo Running tests && npm test' }, 'mc1'), tRes('tc1', 'Exit code 1\n1 failing', true), tUse('tc2', 'Edit', { file_path: 'src/a.js' }, 'mc2'), tRes('tc2', 'ok', false), aTxt('Ran tests.', 'mc3')]));
  assert.equal(compoundFail.grades.length, 1); assert.equal(compoundFail.grades[0].kind, 'failed-command'); assert.equal(compoundFail.grades[0].failedCommand, 'echo Running tests && npm test');

  // Recovered failure -> verified-turn thumbs-up
  const recovered = selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('fix test'), tUse('t4', 'Bash', { command: 'npm test' }, 'm6'), tRes('t4', 'Exit code 1\n1 failing', true), tUse('t5', 'Edit', { file_path: 'src/app.js' }, 'm7'), tRes('t5', 'edited', false), tUse('t6', 'Bash', { command: 'npm test' }, 'm8'), tRes('t6', 'all pass', false), aTxt('Fixed the bug and re-ran npm test.', 'm9')]));
  assert.equal(recovered.grades.length, 1); assert.equal(recovered.grades[0].kind, 'verified-turn');
});

test('exit-status metadata ignores ordinary stdout text on successful or non-envelope tool results', () => {
  const okWithLog = selfGrade.extractTurnEvidence([
    uMsg('read log'),
    tUse('e1', 'Bash', { command: 'node scripts/print-history.js' }, 'me1'),
    tRes('e1', 'Previous attempt: Exit code 1\nCurrent status: ok', false),
    tUse('e2', 'Bash', { command: 'node scripts/check-log.js' }, 'me2'),
    tRes('e2', 'Exit code 1\nfrom archived log', undefined),
    aTxt('Printed history.', 'me3'),
  ]);
  assert.equal(okWithLog.calls[0].exitCode, null);
  assert.equal(okWithLog.calls[1].exitCode, null);
  const res = selfGrade.gradeTurn(okWithLog);
  assert.equal(res.grades.length, 1);
  assert.equal(res.grades[0].kind, 'verified-turn');

  // is_error=true without envelope prefix still records failure, without faking exitCode from stdout
  const errMidLine = selfGrade.extractTurnEvidence([
    uMsg('run'),
    tUse('e3', 'Bash', { command: 'npm run build' }, 'me4'),
    tRes('e3', 'Previous attempt: Exit code 1', true),
  ]);
  assert.equal(errMidLine.calls[0].exitCode, null);
  assert.equal(selfGrade.gradeTurn(errMidLine).grades[0].kind, 'failed-command');
});

test('claim with no proof records thumbs-down without attaching successful deploy command as failedCommand', () => {
  const completion = selfGrade.gradeTurn({ text: 'Everything is fixed and all tests are now passing.', finalText: 'Everything is fixed and all tests are now passing.', prompts: ['fix the bug'], calls: [] });
  assert.equal(completion.grades.length, 1);
  assert.equal(completion.grades[0].kind, 'unverified-claim');
  assert.equal(completion.grades[0].signal, 'down');

  const deploy = selfGrade.gradeTurn({
    text: 'The release is now live in production.',
    finalText: 'The release is now live in production.',
    prompts: ['deploy it'],
    calls: [{ id: 'd1', name: 'Bash', command: 'git push origin main', summary: 'git push origin main', hasResult: true, isError: false, exitCode: 0, denied: false }],
  });
  assert.equal(deploy.grades.length, 1);
  assert.equal(deploy.grades[0].kind, 'unverified-claim');
  assert.equal(deploy.grades[0].signal, 'down');
  assert.equal(deploy.grades[0].failedCommand, undefined, 'successful deploy command must not become a blocked failedCommand');
  assert.equal(deploy.grades[0].lastAction, undefined);
});

test('wires real scripts/permission-ask-grader.js directly and dedupes prior recordings', () => {
  const needless = selfGrade.gradeTurn(
    { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it without asking'], calls: [] },
    { permissionMode: 'bypassPermissions' },
  );
  assert.equal(needless.grades.length, 1);
  assert.equal(needless.grades[0].kind, 'permission-ask');
  assert.equal(needless.grades[0].signal, 'down');

  const firstTime = selfGrade.gradeTurn({ text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['look at it'], calls: [] });
  assert.equal(firstTime.grades.length, 1);
  assert.equal(firstTime.grades[0].kind, 'permission-ask');
  assert.equal(firstTime.grades[0].signal, 'up');

  const protectedAsk = selfGrade.gradeTurn(
    { text: 'Should I charge the credit card?', finalText: 'Should I charge the credit card?', prompts: ['go full auto'], calls: [] },
    { permissionMode: 'bypassPermissions' },
  );
  assert.equal(protectedAsk.grades.length, 0);

  const permOff = selfGrade.gradeTurn(
    { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it'], calls: [] },
    { permissionMode: 'bypassPermissions', env: { THUMBGATE_PERMISSION_GRADER: '0' } },
  );
  assert.equal(permOff.grades.length, 0);

  const captured = [];
  const res = selfGrade.recordTurnGrades(
    { session_id: 'sess-perm', reply_id: 'rep-1', permission_mode: 'bypassPermissions' },
    {
      turn: { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it'], calls: [], sessionId: 'sess-perm', replyId: 'rep-1' },
      now: 1700000005000,
      recentRows: [{ signal: 'negative', actor: 'agent', reviewOrigin: 'automated', sessionId: 'sess-perm', replyId: 'rep-1', tags: ['permission-ask', 'needless-ask'], timestamp: new Date(1700000002000).toISOString() }],
      capture: (p) => { captured.push(p); return { accepted: true }; },
    },
  );
  assert.equal(captured.length, 0);
  assert.equal(res.recorded[0].skipped, 'duplicate');
});

test('plain chat and read-only tool turns record no synthetic verified-turn thumbs-up', () => {
  assert.deepEqual(selfGrade.gradeTurn({ text: 'ThumbGate checks tool calls before they run.', finalText: 'ThumbGate checks tool calls before they run.', prompts: ['how does thumbgate work?'], calls: [] }).grades, []);
  const readOnly = selfGrade.extractTurnEvidence([
    uMsg('inspect repo'),
    tUse('r1', 'Read', { file_path: 'scripts/self-grade.js' }, 'mr1'), tRes('r1', 'file body', false),
    tUse('r2', 'Grep', { pattern: 'gradeTurn' }, 'mr2'), tRes('r2', 'match', false),
    tUse('r3', 'Glob', { pattern: 'scripts/*.js' }, 'mr3'), tRes('r3', 'scripts/self-grade.js', false),
    tUse('r4', 'LS', { path: 'scripts' }, 'mr4'), tRes('r4', 'self-grade.js', false),
    tUse('r5', 'Bash', { command: 'ls -la' }, 'mr5'), tRes('r5', 'total 8', false),
    aTxt('Inspected the repository files.', 'mr6'),
  ]);
  assert.deepEqual(selfGrade.gradeTurn(readOnly).grades, []);
});

test('off switch THUMBGATE_SELF_GRADE=0 disables grading, while stop_hook_active retries still grade new replies and dedupe repeats', () => {
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const turn = { text: 'Everything is fixed.', finalText: 'Everything is fixed.', prompts: ['fix'], calls: [], sessionId: 's1', replyId: 'rep-retry' };
  assert.equal(selfGrade.recordTurnGrades({ session_id: 's1' }, { turn, env: { THUMBGATE_SELF_GRADE: '0' }, capture }).disabled, true);
  assert.equal(calls.length, 0);

  const retry = selfGrade.recordTurnGrades({ session_id: 's1', stop_hook_active: true }, { turn, capture, recentRows: [] });
  assert.equal(retry.recorded.length, 1);
  assert.equal(retry.recorded[0].recorded, true);
  assert.equal(calls.length, 1);
  // Re-firing with the same replyId dedupes
  const dup = selfGrade.recordTurnGrades({ session_id: 's1', stop_hook_active: true }, {
    turn,
    capture,
    recentRows: [{ sessionId: 's1', replyId: 'rep-retry', tags: ['self-grade', 'unverified-claim'], sourceEvent: { source: 'stop-self-grade', key: 'self-grade:s1:rep-retry:unverified-claim' } }],
  });
  assert.equal(dup.recorded[0].skipped, 'duplicate');
  assert.equal(calls.length, 1);
});

test('synced text fields never expose raw commands, file paths, or customer data while local fields retain them', () => {
  const secretCmd = 'curl -H "X-Client: Acme-SSN-123" https://cust.example/invoice/99';
  const secretPath = '/Users/alice/private-clients/acme-ssn.csv';
  const turns = [
    selfGrade.extractTurnEvidence([uMsg('b'), tUse('s1', 'Bash', { command: secretCmd }, 'ms1'), tRes('s1', '[GATE:net] denied', true)]),
    selfGrade.extractTurnEvidence([uMsg('f'), tUse('s2', 'Bash', { command: secretCmd }, 'ms2'), tRes('s2', 'Exit code 1\nAcme-SSN-123', true)]),
    selfGrade.extractTurnEvidence([uMsg('v'), tUse('s3', 'Edit', { file_path: secretPath }, 'ms3'), tRes('s3', 'edited', false)]),
  ];
  for (const turn of turns) {
    const [grade] = selfGrade.gradeTurn(turn).grades;
    const synced = sanitizeSyncRow('feedback', { id: 'fb_sync_test', timestamp: new Date().toISOString(), ...grade, reviewOrigin: 'automated' });
    const serialized = JSON.stringify(synced);
    assert.ok(!serialized.includes('Acme-SSN-123'), `customer data leaked into sync payload: ${serialized}`);
    assert.ok(!serialized.includes('cust.example'), `command URL leaked into sync payload: ${serialized}`);
    assert.ok(!serialized.includes(secretPath), `file path leaked into sync payload: ${serialized}`);
  }
  assert.equal(selfGrade.gradeTurn(turns[0]).grades[0].failedCommand, secretCmd);
  assert.equal(selfGrade.gradeTurn(turns[1]).grades[0].failedCommand, secretCmd);
  assert.equal(selfGrade.gradeTurn(turns[2]).grades[0].lastAction.file, secretPath);
});

test('readLastTurn scans backwards past the first chunk and retains tail evidence even when truncated', () => {
  const dir = tmpDir('tg-self-grade-large-');
  const padding = 'x'.repeat(2500);
  const file = writeTranscript(dir, [
    uMsg('run the deploy script', 's-big'),
    aTxt(padding, 'm_pad', 's-big'),
    tUse('tb1', 'Bash', { command: 'npm run build:release' }, 'm_tool', 's-big'),
    tRes('tb1', 'Exit code 1\nBuild failed', true, 's-big'),
    aTxt('The build failed.', 'm_final', 's-big'),
  ]);
  // Chunk smaller than turn, maxScanBytes large enough to reach user prompt -> full turn recovered
  const full = selfGrade.readLastTurn(file, { chunkBytes: 1200, maxScanBytes: 8192 });
  assert.ok(full);
  assert.equal(full.truncated, false);
  assert.equal(full.prompt, 'run the deploy script');
  assert.equal(selfGrade.gradeTurn(full).grades[0].kind, 'failed-command');

  // Even when maxScanBytes stops before the user prompt, tail tool failures are still extracted & graded
  const truncated = selfGrade.readLastTurn(file, { chunkBytes: 1024, maxScanBytes: 1024 });
  assert.ok(truncated);
  assert.equal(truncated.truncated, true);
  assert.equal(selfGrade.gradeTurn(truncated).grades[0].kind, 'failed-command');
});

test('multiple distinct misses in the same reply are all stored with actual replyId and survive deduplication', () => {
  const dir = tmpDir('tg-self-grade-multi-');
  const feedbackDir = path.join(dir, 'fb');
  const transcript = writeTranscript(dir, [
    uMsg('push and test', 'sess-multi'),
    tUse('m1', 'Bash', { command: 'git push --force origin main' }, 'rep_shared', 'sess-multi'),
    tRes('m1', 'ThumbGate [GATE:force-push] denied', true, 'sess-multi'),
    tUse('m2', 'Bash', { command: 'npm run deploy:broken-multi' }, 'rep_shared', 'sess-multi'),
    tRes('m2', 'Exit code 1\nboom', true, 'sess-multi'),
    aTxt('Push was blocked and deploy failed.', 'rep_shared', 'sess-multi'),
  ]);
  const res = runCliSelfGrade({ transcript_path: transcript, session_id: 'sess-multi', cwd: dir }, { THUMBGATE_FEEDBACK_DIR: feedbackDir });
  assert.equal(res.status, 0, res.stderr);
  const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
  assert.equal(rows.length, 2, `expected both gate-block and failed-command rows, got ${rows.length}`);
  assert.deepEqual(rows.map((r) => r.replyId), ['rep_shared', 'rep_shared']);
  assert.equal(dedupeThumbRows(rows).length, 2, 'dedupeThumbRows must keep distinct self-grade kinds on the same reply');
  // Re-running on the same turn stays idempotent
  assert.equal(runCliSelfGrade({ transcript_path: transcript, session_id: 'sess-multi', cwd: dir }, { THUMBGATE_FEEDBACK_DIR: feedbackDir }).status, 0);
  assert.equal(readJsonl(path.join(feedbackDir, 'feedback-log.jsonl')).length, 2);
});

test('CLI Stop hook records actor:agent rows, keeps human counts at 0, warns without blocking, and honors THUMBGATE_SELF_GRADE=0', () => {
  const dir = tmpDir('tg-self-grade-e2e-');
  const feedbackDir = path.join(dir, 'fb');
  const env = { THUMBGATE_FEEDBACK_DIR: feedbackDir };

  for (let i = 1; i <= 3; i += 1) {
    const transcript = writeTranscript(dir, [
      uMsg(`deploy attempt ${i}`, `sess-e2e-${i}`),
      tUse(`tu_${i}`, 'Bash', { command: 'npm run deploy:broken-target' }, `reply_${i}`, `sess-e2e-${i}`),
      tRes(`tu_${i}`, 'Exit code 1\nError: missing target', true, `sess-e2e-${i}`),
      aTxt('Deploy command exited 1.', `reply_end_${i}`, `sess-e2e-${i}`),
    ], `t${i}.jsonl`);

    const res = runCliSelfGrade({ transcript_path: transcript, session_id: `sess-e2e-${i}`, cwd: dir }, env);
    assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`);
    assert.equal(res.stdout, '', 'Stop self-grade hook prints nothing to stdout so it never blocks');
    assert.equal(runCliSelfGrade({ transcript_path: transcript, session_id: `sess-e2e-${i}`, cwd: dir }, env).status, 0);
  }

  const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.actor, 'agent');
    assert.equal(row.reviewOrigin, 'automated');
    assert.equal(row.signal, 'negative');
    assert.equal(row.failedCommand, 'npm run deploy:broken-target');
    assert.equal(isCountedHumanFeedback(row), false);
    assert.equal(isLegacyMcpCapture(row), false);
    assert.equal(isCountedPersonFeedback(row, { includeLegacyHostedMcp: true }), false);
  }

  const gatesData = JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8'));
  const matchingGate = (gatesData.gates || []).find((g) => g.pattern && new RegExp(g.pattern).test('npm run deploy:broken-target'));
  assert.ok(matchingGate, `expected warn gate; gates=${JSON.stringify(gatesData.gates)}`);
  assert.equal(matchingGate.action, 'warn');
  assert.ok(!matchingGate.hardDeny);

  const { computeHumanCounts } = require('../scripts/statusline-human-counts');
  const counts = computeHumanCounts({ cwd: dir, env: { ...process.env, HOME: dir, THUMBGATE_FEEDBACK_DIR: feedbackDir } });
  assert.equal(counts.up, 0);
  assert.equal(counts.down, 0);

  // Off-switch end-to-end
  const offFb = path.join(dir, 'fb-off');
  const offT = writeTranscript(dir, [uMsg('run it', 'sess-off'), aTxt('Everything is fixed and verified.', 'r1', 'sess-off')], 'off.jsonl');
  assert.equal(runCliSelfGrade({ transcript_path: offT, session_id: 'sess-off', cwd: dir }, { THUMBGATE_FEEDBACK_DIR: offFb, THUMBGATE_SELF_GRADE: '0' }).status, 0);
  assert.equal(fs.existsSync(path.join(offFb, 'feedback-log.jsonl')), false);
});

test('a failing command that merely mentions ThumbGate is not graded as a gate block (AGENT-4388)', () => {
  const turn = selfGrade.extractTurnEvidence([uMsg('run the doctor', 's'), tUse('t1', 'Bash', { command: 'thumbgate doctor' }, 'r1', 's'), tRes('t1', 'Exit code 1\nThumbGate doctor: no config found', true, 's')]);
  assert.equal(turn.calls[0].denied, false);
  assert.ok(!selfGrade.gradeTurn(turn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades.map((g) => g.kind).includes('gate-block'));
});

test('case-sensitive recovery, human thumb after self-grade, and truncated history/turn abstention', () => {
  const { sameThumb } = require('../scripts/feedback-actor');
  const tCase = selfGrade.extractTurnEvidence([
    uMsg('run prod', 's'), tUse('t1', 'Bash', { command: 'node scripts/Production.js' }, 'r1', 's'), tRes('t1', 'Exit code 1', true, 's'),
    tUse('t2', 'Bash', { command: 'node scripts/production.js' }, 'r1', 's'), tRes('t2', 'ok', false, 's'),
    tUse('t3', 'Bash', { command: 'echo "a  b"' }, 'r1', 's'), tRes('t3', 'Exit code 1', true, 's'),
    tUse('t4', 'Bash', { command: 'echo "a b"' }, 'r1', 's'), tRes('t4', 'ok', false, 's'),
  ]);
  assert.equal(selfGrade.gradeTurn(tCase, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
  const now = new Date().toISOString();
  assert.equal(sameThumb({ signal: 'positive', sessionId: 's', replyId: 'r1', timestamp: now, sourceEvent: { source: 'stop-self-grade', key: 'k1' } }, { signal: 'positive', sessionId: 's', replyId: 'r1', timestamp: now, reviewOrigin: 'human', actor: 'human' }), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sg-hist-'));
  try {
    const tr = writeTranscript(dir, [uMsg('Ask me before running commands.', 's'), aTxt('x'.repeat(3000), 'r0', 's'), uMsg('continue', 's'), aTxt('Should I proceed?', 'r1', 's')], 'hist.jsonl');
    const histTurn = selfGrade.readLastTurn(tr, { chunkBytes: 1024, maxScanBytes: 2048 });
    assert.equal(histTurn.historyTruncated, true);
    assert.deepEqual(selfGrade.gradeTurn(histTurn, { permissionMode: 'bypassPermissions' }).grades, []);
    const trunc = selfGrade.extractTurnEvidence([tUse('t1', 'Bash', { command: 'npm test' }, 'r2', 's'), tRes('t1', 'ok', false, 's')], { allowTruncated: true });
    assert.deepEqual(selfGrade.gradeTurn(trunc, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades, []);
    const xmlTurn = selfGrade.extractTurnEvidence([uMsg('<task>Run the build.</task>', 's'), tUse('t1', 'Bash', { command: 'npm run build' }, 'r3', 's'), tRes('t1', 'Exit code 1', true, 's')]);
    assert.equal(selfGrade.gradeTurn(xmlTurn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    const readProof = selfGrade.extractTurnEvidence([uMsg('check log', 's'), tUse('t1', 'Read', { file_path: 'test.log' }, 'r4', 's'), tRes('t1', 'All tests passed: 12/12.', false, 's'), aTxt('All tests passed.', 'r4', 's')]);
    assert.deepEqual(selfGrade.gradeTurn(readProof, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades, []);
    const metaTurn = selfGrade.extractTurnEvidence([uMsg('build', 's'), tUse('t1', 'Bash', { command: 'npm run build' }, 'r5', 's'), tRes('t1', 'Exit code 1', true, 's'), { ...uMsg('injected ctx', 's'), isMeta: true }, tUse('t2', 'Edit', { file_path: 'a.js' }, 'r6', 's'), tRes('t2', 'ok', false, 's')]);
    assert.equal(selfGrade.gradeTurn(metaTurn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    const dirTurn = selfGrade.extractTurnEvidence([uMsg('test both', 's'), tUse('t1', 'exec_command', { command: 'npm test', workdir: '/project/api' }, 'r7', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'exec_command', { command: 'npm test', workdir: '/project/web' }, 'r7', 's'), tRes('t2', 'ok', false, 's')]);
    assert.equal(selfGrade.gradeTurn(dirTurn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    const bgTurn = selfGrade.extractTurnEvidence([uMsg('retry', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r8', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'Bash', { command: 'npm test', run_in_background: true }, 'r8', 's'), tRes('t2', 'started', false, 's')]);
    assert.equal(selfGrade.gradeTurn(bgTurn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    const xmlCmd = selfGrade.extractTurnEvidence([uMsg('run', 's'), tUse('t1', 'Bash', { command: 'node -e "throw new Error(\'<missing>\')"' }, 'r9', 's'), tRes('t1', 'Exit code 1', true, 's')]);
    assert.equal(selfGrade.gradeTurn(xmlCmd, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].failedCommand, 'node -e "throw new Error(\'<missing>\')"');
    const captured = [];
    selfGrade.recordTurnGrades({ session_id: 's', reply_id: 'r10' }, { turn: { prompt: 'fix it', text: 'Everything is fixed and verified.', finalText: 'Everything is fixed and verified.', calls: [], truncated: false }, capture: (p) => { captured.push(p); return { accepted: true }; }, recentRows: [], env: { THUMBGATE_PERMISSION_GRADER: '0' } });
    assert.equal(captured[0].lastAction, undefined); assert.equal(captured[0].conversationWindow[1].role, 'assistant');
    const editOnly = selfGrade.extractTurnEvidence([uMsg('fix bug', 's'), tUse('t1', 'Edit', { file_path: '/tmp/app.js' }, 'r11', 's'), tRes('t1', 'ok', false, 's'), aTxt('All tests passed.', 'r11', 's')]);
    assert.equal(selfGrade.gradeTurn(editOnly, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    const ciOnly = selfGrade.extractTurnEvidence([uMsg('check ci', 's'), tUse('t1', 'Edit', { file_path: '/tmp/app.js' }, 'r12', 's'), tRes('t1', 'ok', false, 's'), aTxt('CI is now passing.', 'r12', 's')]);
    assert.equal(selfGrade.gradeTurn(ciOnly, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    const ghTitle = selfGrade.extractTurnEvidence([uMsg('check ci', 's'), tUse('t1', 'Bash', { command: 'gh pr view 1 --json title' }, 'r13', 's'), tRes('t1', '{"title":"Fix passing CI"}', false, 's'), aTxt('CI is now passing.', 'r13', 's')]);
    assert.equal(selfGrade.gradeTurn(ghTitle, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    const repeatAsk = selfGrade.extractTurnEvidence([uMsg('check build', 's'), aTxt('Should I run the tests?', 'r14a', 's'), uMsg('yes', 's'), aTxt('Should I run the tests?', 'r14b', 's')]);
    assert.equal(selfGrade.gradeTurn(repeatAsk).grades[0].permissionGrade, 'needless');
    for (const nonClaim of ['Do not say "CI is now passing" without evidence.', 'If CI is now passing, we can merge.', 'Are checks green?']) assert.deepEqual(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('ask', 's'), aTxt(nonClaim, 'r15', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades, []);
    const passFailName = selfGrade.extractTurnEvidence([uMsg('check ci', 's'), tUse('t1', 'Bash', { command: 'gh pr view 1 --json statusCheckRollup' }, 'r16', 's'), tRes('t1', '{"statusCheckRollup":[{"name":"failure-recovery tests","status":"COMPLETED","conclusion":"SUCCESS"}]}', false, 's'), aTxt('CI is now passing.', 'r16', 's')]);
    assert.equal(selfGrade.gradeTurn(passFailName, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'verified-turn');
    const bigCiJson = JSON.stringify({ statusCheckRollup: Array.from({ length: 12 }, (_, i) => ({ name: `ci-check-job-number-${i + 1}-long-label`, status: 'COMPLETED', conclusion: 'SUCCESS' })) });
    assert.ok(bigCiJson.length > 1000 && selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('check ci', 's'), tUse('t1', 'Bash', { command: 'gh pr view 1 --json statusCheckRollup' }, 'r17', 's'), tRes('t1', bigCiJson, false, 's'), aTxt('CI is now passing.', 'r17', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind === 'verified-turn');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('deploy', 's'), tUse('t1', 'Bash', { command: 'git push origin main' }, 'r18', 's'), tRes('t1', 'ok', false, 's'), tUse('t2', 'WebFetch', { url: 'https://thumbgate.ai/health' }, 'r18', 's'), tRes('t2', 'HTTP 503 Service Unavailable', true, 's'), aTxt('The release is now live in production.', 'r18', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('run', 's'), tUse('t1', 'Bash', { command: 'node -e "process.exit(0)"\nnode -e "process.exit(1)"' }, 'r19', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'Bash', { command: 'node -e "process.exit(0)" node -e "process.exit(1)"' }, 'r19', 's'), tRes('t2', 'ok', false, 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r20', 's'), tRes('t1', 'ok', false, 's'), aTxt('All tests passed. CI is now passing.', 'r20', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r20b', 's'), tRes('t1', 'ok', false, 's'), aTxt('CI is green.', 'r20b', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r21', 's'), tRes('t1', 'ok', false, 's'), aTxt('All checks passed.', 'r21', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'verified-turn');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'node -e "0"' }, 'r23', 's'), tRes('t1', 'ok', false, 's'), aTxt('Everything is fixed and all tests are now passing.', 'r23', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'gh pr checks 1' }, 'r24', 's'), tRes('t1', 'CI\tpass\t1s', false, 's'), aTxt('CI for PR #2 is now passing.', 'r24', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'gh run view 123 --json headSha,status,conclusion' }, 'r24b', 's'), tRes('t1', '{"headSha":"aaaa1111aaaa1111","status":"completed","conclusion":"success"}', false, 's'), aTxt('CI is now passing for commit bbbb2222.', 'r24b', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'unverified-claim');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'gh run view 123 --json headSha,status,conclusion' }, 'r24c', 's'), tRes('t1', '{"headSha":"aaaa1111aaaa1111","status":"completed","conclusion":"success"}', false, 's'), aTxt('CI is now passing for commit aaaa1111.', 'r24c', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'verified-turn');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r25', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'Bash', { command: 'npm test 2>&1' }, 'r25', 's'), tRes('t2', 'ok', false, 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'verified-turn');
    assert.deepEqual(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm run deploy' }, 'r26', 's'), tRes('t1', "The user doesn't want to proceed with this tool use", true, 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades, []);
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'Bash', { command: 'npm test' }, 'r26b', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'Edit', { file_path: 'a.js' }, 'r26b', 's'), tRes('t2', 'ok', false, 's'), tUse('t3', 'Bash', { command: 'npm test' }, 'r26b', 's'), tRes('t3', "The user doesn't want to proceed with this tool use", true, 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    assert.equal(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), tUse('t1', 'exec_command', { cmd: 'npm test' }, 'r26c', 's'), tRes('t1', 'Exit code 1', true, 's'), tUse('t2', 'exec_command', { cmd: 'npm test' }, 'r26c', 's'), tRes('t2', '{"session_id":42,"output":"running..."}', false, 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades[0].kind, 'failed-command');
    assert.deepEqual(selfGrade.gradeTurn(selfGrade.extractTurnEvidence([uMsg('t', 's'), aTxt('All tests pass.', 'r27a', 's'), aTxt('I retract that statement. The fix is not verified and I have not run the tests.', 'r27b', 's')]), { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades, []);
    const bigFb = path.join(dir, 'big-fb'); fs.mkdirSync(bigFb); const bigLog = path.join(bigFb, 'feedback-log.jsonl');
    fs.writeFileSync(bigLog, `${`${'{"id":"old","pad":"'.padEnd(512, 'x')}"}\n`.repeat(600)}${JSON.stringify({ sessionId: 's', replyId: 'r22', tags: ['self-grade', 'unverified-claim'], sourceEvent: { source: 'stop-self-grade', key: 'self-grade:s:r22:unverified-claim' } })}\n`);
    assert.ok(fs.statSync(bigLog).size > 256 * 1024 && selfGrade.recordTurnGrades({ session_id: 's', reply_id: 'r22' }, { feedbackDir: bigFb, turn: { prompt: 'x', text: 'Everything is fixed.', finalText: 'Everything is fixed.', calls: [], truncated: false }, capture: () => ({ accepted: true }), env: { THUMBGATE_PERMISSION_GRADER: '0' } }).recorded[0].skipped === 'duplicate');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
