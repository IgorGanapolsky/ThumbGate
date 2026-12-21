'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { validatePlan, countTableRows, countContracts, countValidationScenarios } = require('../scripts/plan-gate');

describe('plan-gate', () => {
  const VALID_PLAN = `
# Plan

## Status
DRAFT

## Clarifying Questions Resolved

| # | Question | Answer |
|---|----------|--------|
| 1 | What is X? | It's Y |
| 2 | Why Z? | Because A |
| 3 | How B? | Via C |

## Contracts

\`\`\`typescript
interface Foo { bar: string }
type Baz = { qux: number }
\`\`\`

## Validation Checklist

- [ ] Scenario 1
- [ ] Scenario 2
- [ ] Scenario 3
`;

  it('validatePlan passes for a well-formed plan', () => {
    const result = validatePlan(VALID_PLAN);
    assert.strictEqual(result.allPass, true);
    assert.ok(result.gates.every(g => g.pass));
  });

  it('countTableRows counts data rows excluding header and separator', () => {
    assert.strictEqual(countTableRows(VALID_PLAN, 'Clarifying Questions Resolved'), 3);
  });

  it('countContracts finds interfaces and types in code blocks', () => {
    assert.strictEqual(countContracts(VALID_PLAN), 2);
  });

  it('countValidationScenarios counts unchecked checkbox items', () => {
    assert.strictEqual(countValidationScenarios(VALID_PLAN), 3);
  });

  it('validatePlan fails when questions are missing', () => {
    const plan = '## Status\nDRAFT\n## Clarifying Questions Resolved\n\n## Contracts\n```\ninterface X {}\n```\n## Validation Checklist\n- [ ] A\n- [ ] B\n';
    const result = validatePlan(plan);
    assert.strictEqual(result.allPass, false);
  });

  it('CLI run executes successfully with mock file', () => {
    const { spawnSync } = require('child_process');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-plan-gate-'));
    const mockFile = path.join(tmpDir, 'mock-plan-for-cli.md');
    fs.writeFileSync(mockFile, VALID_PLAN);
    
    try {
      const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'plan-gate.js'), mockFile, '--json'], {
        encoding: 'utf8',
      });
      assert.strictEqual(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.allPass, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CLI run exits with 1 when plan file is missing', () => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    
    const result = spawnSync('node', [path.join(__dirname, '..', 'scripts', 'plan-gate.js')]);
    assert.strictEqual(result.status, 1);
  });

  it('CLI run exits with 1 when target file does not exist', () => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    
    const result = spawnSync('node', [path.join(__dirname, '..', 'scripts', 'plan-gate.js'), 'non-existent-plan-file-999.md']);
    assert.strictEqual(result.status, 1);
  });
});

describe('plan-then-execute (TG-14)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const pg = require('../scripts/plan-gate');
  const HOOK = path.join(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');

  function makeEnv(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-14-'));
    const proj = path.join(dir, 'repo');
    fs.mkdirSync(proj, { recursive: true });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ledgerFile = path.join(dir, 'plan-then-execute.json');
    return {
      dir,
      proj,
      ledgerFile,
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
        THUMBGATE_PLAN_LEDGER_FILE: ledgerFile,
        THUMBGATE_NO_TELEMETRY: '1',
      },
    };
  }

  function editCall(filePath, opts = {}) {
    return {
      tool_name: opts.tool_name || 'Edit',
      tool_input: opts.tool_input || { file_path: filePath, old_string: 'a', new_string: 'b' },
      session_id: opts.session_id !== undefined ? opts.session_id : 'sess-tg14',
      cwd: opts.cwd,
      transcript_path: opts.transcript_path,
      assistant_text: opts.assistant_text,
    };
  }

  it('stays silent for 1-2 files and warns on 3rd unplanned file, re-warning every +3 files', (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    const r1 = pg.evaluatePlanThenExecute(editCall('src/a.js', { cwd: proj }), { env });
    assert.strictEqual(r1.warn, false);
    assert.strictEqual(r1.deny, false);
    assert.strictEqual(r1.distinctFiles.length, 1);

    // Repeating same file does not increase count
    const r1b = pg.evaluatePlanThenExecute(editCall('src/a.js', { cwd: proj }), { env });
    assert.strictEqual(r1b.warn, false);
    assert.strictEqual(r1b.distinctFiles.length, 1);

    const r2 = pg.evaluatePlanThenExecute(editCall('src/b.js', { cwd: proj }), { env });
    assert.strictEqual(r2.warn, false);
    assert.strictEqual(r2.distinctFiles.length, 2);

    const r3 = pg.evaluatePlanThenExecute(editCall('src/c.js', { cwd: proj }), { env });
    assert.strictEqual(r3.warn, true);
    assert.strictEqual(r3.deny, false);
    assert.match(r3.message, /\[THUMBGATE:plan-then-execute\]/);
    assert.match(r3.message, /3 files/);

    // Files 4 and 5 stay quiet; file 6 re-warns
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/d.js', { cwd: proj }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/e.js', { cwd: proj }), { env }).warn, false);
    const r6 = pg.evaluatePlanThenExecute(editCall('src/f.js', { cwd: proj }), { env });
    assert.strictEqual(r6.warn, true);
    assert.match(r6.message, /6 files/);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(ledgerFile).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    }
  });

  it('suppresses warning when a planning tool or stated plan exists in transcript across tool_result reminders', (t) => {
    const { dir, proj, env } = makeEnv(t);
    const transcript = path.join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Refactor three files' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Plan:\n1. Update a.js\n2. Update b.js\n3. Update c.js and run tests.' },
          ],
        },
      }),
      // Claude Code tool_result carrying an injected <system-reminder> text block must NOT cut off the scan
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'ok' },
            { type: 'text', text: '<system-reminder>ThumbGate note</system-reminder>' },
          ],
        },
      }),
    ];
    fs.writeFileSync(transcript, lines.join('\n') + '\n');

    for (const f of ['a.js', 'b.js', 'c.js']) {
      const r = pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, transcript_path: transcript }), { env });
      assert.strictEqual(r.warn, false, `unexpected warn on ${f}: ${r.message}`);
    }

    // Also test TodoWrite planning tool
    const transcriptTool = path.join(dir, 'transcript-tool.jsonl');
    fs.writeFileSync(transcriptTool, [
      JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'Do task' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'TodoWrite', input: {} }] } }),
    ].join('\n') + '\n');
    for (const f of ['x.js', 'y.js', 'z.js']) {
      const r = pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 'sess-tool', transcript_path: transcriptTool }), { env });
      assert.strictEqual(r.warn, false);
    }
  });

  it('rejects false plan signals (<system-reminder>, fenced code bullets, bare headings, bare error lists)', () => {
    assert.strictEqual(pg.hasStatedPlanInText('<system-reminder>Plan: 1. Do X\n2. Do Y</system-reminder>'), false);
    assert.strictEqual(pg.hasStatedPlanInText('```\nPlan:\n- Step 1\n- Step 2\n```'), false);
    assert.strictEqual(pg.hasStatedPlanInText('Plan:\n'), false);
    assert.strictEqual(pg.hasStatedPlanInText('Errors found:\n- Type mismatch in a.js\n- Missing export in b.js'), false);
    assert.strictEqual(pg.hasStatedPlanInText("Here's my short plan:\n1. Update plan-gate.js\n2. Update tests"), true);
    assert.strictEqual(pg.hasStatedPlanInText('## Approach\nUpdate scripts/a.js and verify with node --test.'), true);
  });

  it('honors active PLAN.md and plan artifact writes while ignoring empty or COMPLETE PLAN.md', (t) => {
    const { proj, env } = makeEnv(t);
    fs.writeFileSync(path.join(proj, 'PLAN.md'), '# Plan\n\n## Status\nCOMPLETE\n\nDone.');
    pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: 's-comp' }), { env });
    pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, session_id: 's-comp' }), { env });
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c.js', { cwd: proj, session_id: 's-comp' }), { env }).warn, true);

    // Inline Status: COMPLETE also ignored
    fs.writeFileSync(path.join(proj, 'PLAN.md'), 'Status: COMPLETE\n');
    pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: 's-comp2' }), { env });
    pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, session_id: 's-comp2' }), { env });
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c.js', { cwd: proj, session_id: 's-comp2' }), { env }).warn, true);

    // Active PLAN.md suppresses
    fs.writeFileSync(path.join(proj, 'PLAN.md'), '## Status\nDRAFT\n- Step 1\n- Step 2\n');
    pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: 's-active' }), { env });
    pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, session_id: 's-active' }), { env });
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c.js', { cwd: proj, session_id: 's-active' }), { env }).warn, false);

    // Plan artifact edit suppresses
    const { proj: proj2, env: env2 } = makeEnv(t);
    pg.evaluatePlanThenExecute(editCall('docs/plans/feature.md', { cwd: proj2, session_id: 's-art' }), { env: env2 });
    for (const f of ['1.js', '2.js', '3.js']) {
      assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj2, session_id: 's-art' }), { env: env2 }).warn, false);
    }
  });

  it('resets task state when a new human prompt advances turnAnchor even with identical short text', (t) => {
    const { dir, proj, env } = makeEnv(t);
    const transcript = path.join(dir, 'turns.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', uuid: 'turn-1', message: { role: 'user', content: 'continue' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Plan: update a.js, b.js, c.js carefully' } }),
    ].join('\n') + '\n');

    for (const f of ['a.js', 'b.js', 'c.js']) {
      assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, transcript_path: transcript }), { env }).warn, false);
    }

    // New human turn with identical "continue" text and no new plan
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'turn-2', message: { role: 'user', content: 'continue' } }) + '\n');
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('d.js', { cwd: proj, transcript_path: transcript }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('e.js', { cwd: proj, transcript_path: transcript }), { env }).warn, false);
    const r = pg.evaluatePlanThenExecute(editCall('f.js', { cwd: proj, transcript_path: transcript }), { env });
    assert.strictEqual(r.warn, true);
    assert.strictEqual(r.distinctFiles.length, 3);
  });

  it('supports env disable/threshold, guards empty paths and sessionless MultiEdit, and honors dryRun', (t) => {
    const { proj, env } = makeEnv(t);
    assert.deepStrictEqual(pg.extractEditedFiles('Edit', { file_path: '   ' }, proj), []);

    // Disabled via env
    for (const f of ['1.js', '2.js', '3.js']) {
      assert.strictEqual(
        pg.evaluatePlanThenExecute(editCall(f, { cwd: proj }), { env: { ...env, THUMBGATE_PLAN_THEN_EXECUTE: 'off' } }).warn,
        false
      );
    }

    // Min files = 4
    const env4 = { ...env, THUMBGATE_PLAN_MIN_FILES: '4' };
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('1.js', { cwd: proj, session_id: 's4' }), { env: env4 }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('2.js', { cwd: proj, session_id: 's4' }), { env: env4 }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('3.js', { cwd: proj, session_id: 's4' }), { env: env4 }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('4.js', { cwd: proj, session_id: 's4' }), { env: env4 }).warn, true);

    // Sessionless calls do not accumulate across calls, but single MultiEdit spanning 3+ files warns
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: '' }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, session_id: '' }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c.js', { cwd: proj, session_id: '' }), { env }).warn, false);
    const multi = pg.evaluatePlanThenExecute({
      tool_name: 'MultiEdit',
      tool_input: { edits: [{ file_path: 'a.js' }, { file_path: 'b.js' }, { file_path: 'c.js' }] },
      cwd: proj,
    }, { env });
    assert.strictEqual(multi.warn, true);

    // dryRun does not write until commit()
    const dry = pg.evaluatePlanThenExecute(editCall('dry.js', { cwd: proj, session_id: 's-dry' }), { env, dryRun: true });
    assert.strictEqual(dry.warn, false);
    const afterDry = pg.evaluatePlanThenExecute(editCall('dry2.js', { cwd: proj, session_id: 's-dry' }), { env, dryRun: true });
    assert.strictEqual(afterDry.distinctFiles.length, 1);
    dry.commit();
    const afterCommit = pg.evaluatePlanThenExecute(editCall('dry2.js', { cwd: proj, session_id: 's-dry' }), { env, dryRun: true });
    assert.strictEqual(afterCommit.distinctFiles.length, 2);
  });

  it('wires into hook-pre-tool-use.js end-to-end and emits additionalContext on 3rd edit without denying', (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    const hookEnv = {
      ...env,
      THUMBGATE_FEEDBACK_DIR: path.join(env.HOME, '.thumbgate'),
      THUMBGATE_STATE_DIR: path.join(env.HOME, '.thumbgate'),
    };
    const runHook = (file) => {
      const res = spawnSync(process.execPath, [HOOK, '--with-gate-check'], {
        cwd: proj,
        env: hookEnv,
        input: JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: file, old_string: 'x', new_string: 'y' },
          cwd: proj,
          session_id: 'hook-e2e',
        }),
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      return JSON.parse(String(res.stdout || '{}').trim());
    };

    assert.strictEqual((runHook('one.js').hookSpecificOutput || {}).additionalContext, undefined);
    assert.strictEqual((runHook('two.js').hookSpecificOutput || {}).additionalContext, undefined);
    const third = runHook('three.js');
    assert.ok(third.hookSpecificOutput, 'expected hookSpecificOutput on 3rd edit');
    assert.notStrictEqual(third.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(third.hookSpecificOutput.additionalContext, /\[THUMBGATE:plan-then-execute\]/);
    assert.ok(fs.existsSync(ledgerFile));

    // A pendingAsk call does NOT record the file in the plan-then-execute ledger
    const preload = path.join(env.HOME, 'ask-preload.cjs');
    const baselinePath = JSON.stringify(require.resolve('../scripts/security-baseline'));
    fs.writeFileSync(preload, `require(${baselinePath}).evaluateSecurityBaseline = () => ({ decision: 'ask', top: { gate: 'confirm', message: 'Check edit' } });\n`);
    const askEnv = { ...hookEnv };
    delete askEnv.CLAUDE_PLUGIN_ROOT;
    delete askEnv.THUMBGATE_HOOK_PAIRED;
    const askRes = spawnSync(process.execPath, ['--require', preload, HOOK], {
      cwd: proj,
      env: askEnv,
      input: JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'four-pending.js', old_string: 'x', new_string: 'y' },
        cwd: proj,
        session_id: 'hook-e2e',
      }),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.strictEqual(askRes.status, 0, askRes.stderr);
    const askOut = JSON.parse(String(askRes.stdout || '{}').trim());
    assert.strictEqual(askOut.hookSpecificOutput.permissionDecision, 'ask');
    const savedLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    const entry = Object.values(savedLedger.sessions)[0];
    assert.strictEqual(entry.files.length, 3);
    assert.ok(!entry.files.some((f) => f.endsWith('four-pending.js')));
  });
});
