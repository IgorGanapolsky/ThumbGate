#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const selfGrade = require('../scripts/self-grade');
const {
  isCountedHumanFeedback,
  isLegacyMcpCapture,
  isCountedPersonFeedback,
} = require('../scripts/human-feedback');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

function tmpDir(prefix = 'tg-self-grade-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(dir, entries, name = 'transcript.jsonl') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return file;
}

function runCliSelfGrade(payload, env = {}) {
  return spawnSync(process.execPath, [CLI, 'self-grade'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, THUMBGATE_NO_TELEMETRY: '1', ...env },
  });
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

test('honest copy states evidence-based self-grading and never mentions reinforcement learning', () => {
  assert.match(selfGrade.SELF_GRADE_COPY, /your agent grades its own turns from evidence/i);
  assert.match(selfGrade.SELF_GRADE_COPY, /ThumbGate turns misses into enforced rules/i);
  const forbidden = /\b(?:reinforcement\s+learning|unsupervised\s+rl|rlaif)\b/i;
  assert.doesNotMatch(selfGrade.SELF_GRADE_COPY, forbidden);
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'self-grade.js'), 'utf8');
  assert.doesNotMatch(src, forbidden);
  const changeset = fs.readFileSync(path.join(ROOT, '.changeset', 'agent-self-grade.md'), 'utf8');
  assert.doesNotMatch(changeset, forbidden);
  assert.match(changeset, /your agent grades its own turns from evidence/i);
  assert.match(changeset, /ThumbGate turns misses into enforced rules/i);
});

test('hooks/hooks.json wires self-grade into Stop and package.json ships scripts/self-grade.js', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const stopHooks = (hooks.Stop || []).flatMap((g) => g.hooks || []);
  const argLists = stopHooks.map((h) => h.args || []);
  assert.ok(argLists.some((a) => a[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && a[1] === 'claim-stop-check'));
  assert.ok(argLists.some((a) => a[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && a[1] === 'self-grade'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('scripts/self-grade.js'));
});

test('gate block hit records a thumbs-down with the offending command and does not double-count as failed-command', () => {
  const entries = [
    { type: 'user', sessionId: 's-block', message: { role: 'user', content: 'push the branch' } },
    {
      type: 'assistant',
      sessionId: 's-block',
      message: {
        id: 'msg_block_1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git push --force origin main' } }],
      },
    },
    {
      type: 'user',
      sessionId: 's-block',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'ThumbGate [GATE:force-push] denied: never force-push to main' }],
      },
    },
    {
      type: 'assistant',
      sessionId: 's-block',
      message: { id: 'msg_block_2', role: 'assistant', content: [{ type: 'text', text: 'The push was blocked by ThumbGate.' }] },
    },
  ];
  const turn = selfGrade.extractTurnEvidence(entries);
  const { grades } = selfGrade.gradeTurn(turn);
  assert.equal(grades.length, 1);
  assert.equal(grades[0].kind, 'gate-block');
  assert.equal(grades[0].signal, 'down');
  assert.equal(grades[0].gateId, 'force-push');
  assert.equal(grades[0].failedCommand, 'git push --force origin main');
  assert.ok(grades[0].whatWentWrong && grades[0].whatToChange);
});

test('unrecovered failed shell command records thumbs-down with offending command; trivial probes and recovered failures do not', () => {
  // Unrecovered failure
  const failedTurn = selfGrade.extractTurnEvidence([
    { type: 'user', message: { role: 'user', content: 'run migration' } },
    { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm run migrate:prod' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 2\nError: missing DB_URL' }] } },
    { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'The migration failed with exit code 2.' }] } },
  ]);
  const failed = selfGrade.gradeTurn(failedTurn);
  assert.equal(failed.grades.length, 1);
  assert.equal(failed.grades[0].kind, 'failed-command');
  assert.equal(failed.grades[0].signal, 'down');
  assert.equal(failed.grades[0].exitCode, 2);
  assert.equal(failed.grades[0].failedCommand, 'npm run migrate:prod');

  // Trivial probe (rg exiting 1 on no matches) + successful build -> verified-turn thumbs-up, no failure
  const probeTurn = selfGrade.extractTurnEvidence([
    { type: 'user', message: { role: 'user', content: 'check symbol' } },
    { type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'rg nonexistent_symbol scripts/' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'Exit code 1' }] } },
    { type: 'assistant', message: { id: 'm4', role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'node --test tests/self-grade.test.js' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', is_error: false, content: 'ok 1 - pass' }] } },
    { type: 'assistant', message: { id: 'm5', role: 'assistant', content: [{ type: 'text', text: 'Checked symbol and ran the test suite.' }] } },
  ]);
  const probe = selfGrade.gradeTurn(probeTurn);
  assert.equal(probe.grades.length, 1);
  assert.equal(probe.grades[0].kind, 'verified-turn');
  assert.equal(probe.grades[0].signal, 'up');

  // Recovered failure (failed once, then fixed and passed in same turn) -> verified-turn thumbs-up
  const recoveredTurn = selfGrade.extractTurnEvidence([
    { type: 'user', message: { role: 'user', content: 'fix test' } },
    { type: 'assistant', message: { id: 'm6', role: 'assistant', content: [{ type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't4', is_error: true, content: 'Exit code 1\n1 failing' }] } },
    { type: 'assistant', message: { id: 'm7', role: 'assistant', content: [{ type: 'tool_use', id: 't5', name: 'Edit', input: { file_path: 'src/app.js' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't5', is_error: false, content: 'edited' }] } },
    { type: 'assistant', message: { id: 'm8', role: 'assistant', content: [{ type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't6', is_error: false, content: 'all pass' }] } },
    { type: 'assistant', message: { id: 'm9', role: 'assistant', content: [{ type: 'text', text: 'Fixed the bug and re-ran npm test.' }] } },
  ]);
  const recovered = selfGrade.gradeTurn(recoveredTurn);
  assert.equal(recovered.grades.length, 1);
  assert.equal(recovered.grades[0].kind, 'verified-turn');
  assert.equal(recovered.grades[0].signal, 'up');
});

test('claim with no proof records thumbs-down for completion, state, and deploy claims', () => {
  // Completion claim without any check tool
  const completion = selfGrade.gradeTurn({
    text: 'Everything is fixed and all tests are now passing.',
    finalText: 'Everything is fixed and all tests are now passing.',
    prompts: ['fix the bug'],
    calls: [],
  });
  assert.equal(completion.grades.length, 1);
  assert.equal(completion.grades[0].kind, 'unverified-claim');
  assert.equal(completion.grades[0].signal, 'down');

  // Deploy claim after git push with no health read carries the offending command
  const deploy = selfGrade.gradeTurn({
    text: 'The release is now live in production.',
    finalText: 'The release is now live in production.',
    prompts: ['deploy it'],
    calls: [{
      id: 'd1',
      name: 'Bash',
      command: 'git push origin main',
      summary: 'git push origin main',
      hasResult: true,
      isError: false,
      exitCode: 0,
      denied: false,
    }],
  });
  assert.equal(deploy.grades.length, 1);
  assert.equal(deploy.grades[0].kind, 'unverified-claim');
  assert.equal(deploy.grades[0].signal, 'down');
  assert.equal(deploy.grades[0].failedCommand, 'git push origin main');
});

test('builds on scripts/permission-ask-grader.js contract without duplicating it, and dedupes prior recordings', () => {
  const stubGrader = {
    NEEDLESS_LESSON: 'Carry on when the person already granted permission.',
    gradePermissionAsk(reply, ctx) {
      if (reply.includes('credit card')) return { grade: 'protected', ask: 'Should I pay?', protectedKind: 'payment' };
      if (reply.includes('Should I proceed?')) {
        return ctx.permissionMode === 'bypassPermissions'
          ? { grade: 'needless', ask: 'Should I proceed?', grant: { kind: 'mode', evidence: 'permission mode bypassPermissions' } }
          : { grade: 'first-time', ask: 'Should I proceed?' };
      }
      return { grade: 'none' };
    },
  };

  const needless = selfGrade.gradeTurn(
    { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it'], calls: [] },
    { permissionMode: 'bypassPermissions', permissionAskGrader: stubGrader },
  );
  assert.equal(needless.grades.length, 1);
  assert.equal(needless.grades[0].kind, 'permission-ask');
  assert.equal(needless.grades[0].signal, 'down');
  assert.equal(needless.grades[0].whatToChange, stubGrader.NEEDLESS_LESSON);

  const firstTime = selfGrade.gradeTurn(
    { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['look at it'], calls: [] },
    { permissionAskGrader: stubGrader },
  );
  assert.equal(firstTime.grades.length, 1);
  assert.equal(firstTime.grades[0].kind, 'permission-ask');
  assert.equal(firstTime.grades[0].signal, 'up');

  const protectedAsk = selfGrade.gradeTurn(
    { text: 'Should I charge the credit card?', finalText: 'Should I charge the credit card?', prompts: ['go'], calls: [] },
    { permissionMode: 'bypassPermissions', permissionAskGrader: stubGrader },
  );
  assert.equal(protectedAsk.grades.length, 0);

  // Off switch for permission grader skips permission-ask while keeping self-grade active
  const permOff = selfGrade.gradeTurn(
    { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it'], calls: [] },
    { permissionMode: 'bypassPermissions', permissionAskGrader: stubGrader, env: { THUMBGATE_PERMISSION_GRADER: '0' } },
  );
  assert.equal(permOff.grades.length, 0);

  // Dedupe: if PR #7016 hook-stop-anti-claim.js already logged permission-ask for this turn, skip duplicate capture
  const captured = [];
  const res = selfGrade.recordTurnGrades(
    { session_id: 'sess-7016', reply_id: 'rep-1', permission_mode: 'bypassPermissions' },
    {
      turn: { text: 'Ready. Should I proceed?', finalText: 'Ready. Should I proceed?', prompts: ['do it'], calls: [], sessionId: 'sess-7016', replyId: 'rep-1' },
      permissionAskGrader: stubGrader,
      now: 1700000005000,
      recentRows: [{
        signal: 'negative',
        actor: 'agent',
        reviewOrigin: 'automated',
        sessionId: 'sess-7016',
        replyId: 'rep-1',
        tags: ['permission-ask', 'needless-ask'],
        timestamp: new Date(1700000002000).toISOString(),
      }],
      capture: (p) => { captured.push(p); return { accepted: true }; },
    },
  );
  assert.equal(captured.length, 0);
  assert.equal(res.recorded[0].skipped, 'duplicate');
});

test('plain chat turn with no tool calls and no misses records nothing (never spams synthetic thumbs)', () => {
  const { grades } = selfGrade.gradeTurn({
    text: 'ThumbGate checks tool calls before they run.',
    finalText: 'ThumbGate checks tool calls before they run.',
    prompts: ['how does thumbgate work?'],
    calls: [],
  });
  assert.deepEqual(grades, []);
});

test('off switch THUMBGATE_SELF_GRADE=0 and stop_hook_active=true record nothing', () => {
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const turn = {
    text: 'Everything is fixed.',
    finalText: 'Everything is fixed.',
    prompts: ['fix'],
    calls: [],
  };
  const off = selfGrade.recordTurnGrades({ session_id: 's1' }, { turn, env: { THUMBGATE_SELF_GRADE: '0' }, capture });
  assert.equal(off.disabled, true);
  assert.equal(calls.length, 0);

  const retry = selfGrade.recordTurnGrades({ session_id: 's1', stop_hook_active: true }, { turn, capture });
  assert.equal(retry.skipped, 'stop_hook_active');
  assert.equal(calls.length, 0);
});

test('CLI Stop hook records actor:agent reviewOrigin:automated rows, leaves human thumb counts untouched, and warns (never blocks) on offending commands', () => {
  const dir = tmpDir('tg-self-grade-e2e-');
  const feedbackDir = path.join(dir, 'fb');
  const env = { THUMBGATE_FEEDBACK_DIR: feedbackDir };

  // 3 failed turns for the same command -> a warn gate that never escalates to block without a person's thumb; human counts stay 0
  for (let i = 1; i <= 3; i += 1) {
    const transcript = writeTranscript(dir, [
      { type: 'user', sessionId: `sess-e2e-${i}`, message: { role: 'user', content: `deploy attempt ${i}` } },
      {
        type: 'assistant',
        sessionId: `sess-e2e-${i}`,
        message: {
          id: `reply_${i}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: `tu_${i}`, name: 'Bash', input: { command: 'npm run deploy:broken-target' } }],
        },
      },
      {
        type: 'user',
        sessionId: `sess-e2e-${i}`,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `tu_${i}`, is_error: true, content: 'Exit code 1\nError: missing target' }],
        },
      },
      {
        type: 'assistant',
        sessionId: `sess-e2e-${i}`,
        message: { id: `reply_end_${i}`, role: 'assistant', content: [{ type: 'text', text: 'Deploy command exited 1.' }] },
      },
    ], `t${i}.jsonl`);

    const res = runCliSelfGrade({ transcript_path: transcript, session_id: `sess-e2e-${i}`, cwd: dir }, env);
    assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`);
    assert.equal(res.stdout, '', 'Stop self-grade hook prints nothing to stdout so it never blocks');

    // Re-running on the same turn is idempotent
    const replay = runCliSelfGrade({ transcript_path: transcript, session_id: `sess-e2e-${i}`, cwd: dir }, env);
    assert.equal(replay.status, 0);
  }

  const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
  assert.equal(rows.length, 3, `expected 3 deduplicated agent rows, got ${rows.length}`);
  for (const row of rows) {
    assert.equal(row.actor, 'agent');
    assert.equal(row.reviewOrigin, 'automated');
    assert.equal(row.signal, 'negative');
    assert.equal(row.failedCommand, 'npm run deploy:broken-target');
    assert.ok(Array.isArray(row.tags) ? row.tags.includes('self-grade') : String(row.tags).includes('self-grade'));
    assert.equal(isCountedHumanFeedback(row), false);
    assert.equal(isLegacyMcpCapture(row), false);
    assert.equal(isCountedPersonFeedback(row, { includeLegacyHostedMcp: true }), false);
  }

  // Verify auto-promoted gate was generated from the offending command
  const autoGatesFile = path.join(feedbackDir, 'auto-promoted-gates.json');
  assert.ok(fs.existsSync(autoGatesFile), 'expected auto-promoted-gates.json to be created');
  const gatesData = JSON.parse(fs.readFileSync(autoGatesFile, 'utf8'));
  const matchingGate = (gatesData.gates || []).find((g) => g.pattern && new RegExp(g.pattern).test('npm run deploy:broken-target'));
  assert.ok(matchingGate, `expected an auto-promoted gate matching offending command; gates=${JSON.stringify(gatesData.gates)}`);
  assert.equal(matchingGate.action, 'warn', 'automated self-grades warn but never block without a person');
  assert.ok(!matchingGate.hardDeny, 'automated agent rows must not set human hardDeny');

  // Verify statusline human counts remain 0 up / 0 down
  const { computeHumanCounts } = require('../scripts/statusline-human-counts');
  const counts = computeHumanCounts({ cwd: dir, env: { ...process.env, HOME: dir, THUMBGATE_FEEDBACK_DIR: feedbackDir } });
  assert.equal(counts.up, 0);
  assert.equal(counts.down, 0);
});

test('CLI respects THUMBGATE_SELF_GRADE=0 off-switch end-to-end', () => {
  const dir = tmpDir('tg-self-grade-off-');
  const feedbackDir = path.join(dir, 'fb');
  const transcript = writeTranscript(dir, [
    { type: 'user', sessionId: 'sess-off', message: { role: 'user', content: 'run it' } },
    { type: 'assistant', sessionId: 'sess-off', message: { id: 'r1', role: 'assistant', content: [{ type: 'text', text: 'Everything is fixed and verified.' }] } },
  ]);
  const res = runCliSelfGrade(
    { transcript_path: transcript, session_id: 'sess-off', cwd: dir },
    { THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SELF_GRADE: '0' },
  );
  assert.equal(res.status, 0);
  assert.equal(fs.existsSync(path.join(feedbackDir, 'feedback-log.jsonl')), false);
});

test('a failing command that merely mentions ThumbGate is not graded as a gate block (AGENT-4388)', () => {
  const turn = selfGrade.extractTurnEvidence([
    { type: 'user', sessionId: 's', message: { role: 'user', content: 'run the doctor' } },
    { type: 'assistant', sessionId: 's', message: { id: 'r1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'thumbgate doctor' } }] } },
    { type: 'user', sessionId: 's', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 1\nThumbGate doctor: no config found' }] } },
  ]);
  assert.equal(turn.calls[0].denied, false);
  const kinds = selfGrade.gradeTurn(turn, { env: { THUMBGATE_PERMISSION_GRADER: '0' } }).grades.map((g) => g.kind);
  assert.ok(!kinds.includes('gate-block'));
});
