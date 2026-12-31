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
  const pg = require('../scripts/plan-gate');
  const { evaluateGateCheck } = require('../scripts/gate-check-core');

  function makeEnv(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-14-'));
    const proj = path.join(dir, 'repo');
    fs.mkdirSync(proj, { recursive: true });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ledgerFile = path.join(dir, 'plan-then-execute.json');
    return {
      dir, proj, ledgerFile,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, THUMBGATE_PLAN_LEDGER_FILE: ledgerFile, THUMBGATE_FEEDBACK_DIR: path.join(dir, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(dir, '.thumbgate'), THUMBGATE_NO_TELEMETRY: '1' },
    };
  }

  const editCall = (filePath, opts = {}) => ({
    tool_name: opts.tool_name || 'Edit',
    tool_input: opts.tool_input || { file_path: filePath, old_string: 'a', new_string: 'b' },
    session_id: opts.session_id !== undefined ? opts.session_id : 'sess-tg14',
    ...opts,
  });

  it('stays silent for 1-2 files and warns on 3rd unplanned file, re-warning every +3 files', (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    const r1 = pg.evaluatePlanThenExecute(editCall('src/a.js', { cwd: proj }), { env });
    assert.strictEqual(r1.warn, false);
    assert.strictEqual(r1.deny, false);
    assert.strictEqual(r1.distinctFiles.length, 1);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/a.js', { cwd: proj }), { env }).distinctFiles.length, 1);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/b.js', { cwd: proj }), { env }).warn, false);
    const r3 = pg.evaluatePlanThenExecute(editCall('src/c.js', { cwd: proj }), { env });
    assert.strictEqual(r3.warn, true);
    assert.match(r3.message, /\[THUMBGATE:plan-then-execute\].*3 files/);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/d.js', { cwd: proj }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('src/e.js', { cwd: proj }), { env }).warn, false);
    const r6 = pg.evaluatePlanThenExecute(editCall('src/f.js', { cwd: proj }), { env });
    assert.strictEqual(r6.warn, true);
    assert.match(r6.message, /6 files/);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(ledgerFile).mode & 0o777, 0o600);
  });

  it('handles harness aliases and apply_patch multi-file patches against input cwd', (t) => {
    const { proj, env } = makeEnv(t);
    const patch = '*** Begin Patch\n*** Update File: lib/one.js\n+1\n*** Update File: lib/two.js\n+2\n*** Add File: lib/three.js\n+3\n*** End Patch';
    const res = pg.evaluatePlanThenExecute({ tool_name: 'apply_patch', tool_input: { command: patch }, cwd: proj, session_id: 'sess-patch' }, { env });
    assert.strictEqual(res.warn, true);
    assert.strictEqual(res.distinctFiles.length, 3);
    assert.ok(res.distinctFiles.every((f) => f.startsWith(path.resolve(proj))));
  });

  it('suppresses warning for PLAN.md, plan artifacts, planning tools, and stated plans across tool_result reminders', (t) => {
    const { dir, proj, env } = makeEnv(t);
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Refactor three files' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Plan:\n1. Update a.js\n2. Update b.js\n3. Update c.js and run tests.' }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }, { type: 'text', text: '<system-reminder>ThumbGate note</system-reminder>' }] } }),
    ].join('\n') + '\n');
    for (const f of ['a.js', 'b.js', 'c.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, transcript_path: transcript }), { env }).warn, false);

    const transcriptTool = path.join(dir, 'transcript-tool.jsonl');
    fs.writeFileSync(transcriptTool, [
      JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'Do task' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'TodoWrite', input: {} }] } }),
    ].join('\n') + '\n');
    for (const f of ['x.js', 'y.js', 'z.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 'sess-tool', transcript_path: transcriptTool }), { env }).warn, false);

    fs.writeFileSync(path.join(proj, 'PLAN.md'), '# Plan\n\n## Status\nACTIVE\n\n- Step 1\n');
    for (const f of ['p1.js', 'p2.js', 'p3.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 'sess-planmd' }), { env }).warn, false);
    fs.writeFileSync(path.join(proj, 'PLAN.md'), '# Plan\n\n## Status: **COMPLETE**\n');
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c1.js', { cwd: proj, session_id: 'sess-done' }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c2.js', { cwd: proj, session_id: 'sess-done' }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('c3.js', { cwd: proj, session_id: 'sess-done' }), { env }).warn, true);
    fs.rmSync(path.join(proj, 'PLAN.md'));

    const mixed = pg.evaluatePlanThenExecute({
      tool_name: 'MultiEdit',
      tool_input: { edits: [{ file_path: 'docs/designs/tg14.md' }, { file_path: 'src/m1.js' }, { file_path: 'src/m2.js' }, { file_path: 'src/m3.js' }] },
      cwd: proj,
      session_id: 'sess-mixed',
    }, { env });
    assert.strictEqual(mixed.warn, false);
    assert.strictEqual(mixed.distinctFiles.length, 3);
  });

  it('rejects false plan signals and preserves unclosed tags/fences', () => {
    for (const bad of [
      '<system-reminder>Plan: 1. Do X\n2. Do Y</system-reminder>',
      '```\nPlan:\n- Step 1\n- Step 2\n```',
      'Plan:\n',
      'No plan: I will edit three files now.',
      'I skipped the implementation plan: edit a, b, c',
      'Errors found:\n- Type mismatch in a.js\n- Missing export in b.js',
    ]) assert.strictEqual(pg.hasStatedPlanInText(bad), false);
    for (const good of [
      "Here's my short plan:\n1. Update plan-gate.js\n2. Update tests",
      '## Approach\nUpdate the gate and run node --test',
      'Literal `unclosed <system-reminder> mention\nPlan: update a.js, b.js, c.js cleanly.',
    ]) assert.strictEqual(pg.hasStatedPlanInText(good), true);
  });

  it('resets across new human prompts, preserves state on >256 KiB tail loss, and isolates subagent agent_id', (t) => {
    const { dir, proj, env } = makeEnv(t);
    const transcript = path.join(dir, 'turns.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'turn-1', message: { role: 'user', content: 'Task one' } }) + '\n');
    pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, transcript_path: transcript }), { env });
    pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, transcript_path: transcript }), { env });

    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(270000) }] } }) + '\n');
    const r3 = pg.evaluatePlanThenExecute(editCall('c.js', { cwd: proj, transcript_path: transcript }), { env });
    assert.strictEqual(r3.warn, true);
    assert.strictEqual(r3.distinctFiles.length, 3);

    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', isSidechain: true, uuid: 'sub-1', message: { role: 'user', content: 'Subagent' } }) + '\n');
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('d.js', { cwd: proj, transcript_path: transcript }), { env }).distinctFiles.length, 4);

    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'turn-2', message: { role: 'user', content: 'Task two' } }) + '\n');
    const rReset = pg.evaluatePlanThenExecute(editCall('e.js', { cwd: proj, transcript_path: transcript }), { env });
    assert.strictEqual(rReset.warn, false);
    assert.strictEqual(rReset.distinctFiles.length, 1);

    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('sub1.js', { cwd: proj, agent_id: 'subagent-1', transcript_path: transcript }), { env }).distinctFiles.length, 1);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('f.js', { cwd: proj, transcript_path: transcript }), { env }).distinctFiles.length, 2);
  });

  it('self-heals corrupt ledger, respects opt-out/minFiles/dryRun/sessionless, and skips unknown id', (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    fs.writeFileSync(ledgerFile, '{not valid json');
    assert.strictEqual(pg.sessionKeyOf({ session_id: 'unknown', conversation_id: 'conv-1' }, proj), `conv-1::${path.resolve(proj)}`);
    for (const f of ['1.js', '2.js', '3.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj }), { env: { ...env, THUMBGATE_PLAN_THEN_EXECUTE: 'off' } }).warn, false);

    const env4 = { ...env, THUMBGATE_PLAN_MIN_FILES: '4' };
    for (const f of ['1.js', '2.js', '3.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's4' }), { env: env4 }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('4.js', { cwd: proj, session_id: 's4' }), { env: env4 }).warn, true);

    for (const f of ['a.js', 'b.js', 'c.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: '' }), { env }).warn, false);
    assert.strictEqual(pg.evaluatePlanThenExecute({ tool_name: 'MultiEdit', tool_input: { edits: [{ file_path: 'a.js' }, { file_path: 'b.js' }, { file_path: 'c.js' }] }, cwd: proj }, { env }).warn, true);

    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('dry.js', { cwd: proj, session_id: 's-dry' }), { env, dryRun: true }).distinctFiles.length, 1);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('dry2.js', { cwd: proj, session_id: 's-dry' }), { env, dryRun: true }).distinctFiles.length, 1);
  });

  it('wires into gate-check-core.js evaluateGateCheck and emits additionalContext on 3rd edit without mutating on deny', async (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    const runGate = async (toolInput, extra = {}) => JSON.parse(await evaluateGateCheck({
      tool_name: extra.tool_name || 'Edit',
      tool_input: toolInput,
      cwd: proj,
      session_id: 'gate-e2e',
      ...extra,
    }, { env, skipBaselineUpsell: true }));

    assert.strictEqual(((await runGate({ file_path: 'one.js', old_string: 'x', new_string: 'y' })).hookSpecificOutput || {}).additionalContext, undefined);
    assert.strictEqual(((await runGate({ file_path: 'two.js', old_string: 'x', new_string: 'y' })).hookSpecificOutput || {}).additionalContext, undefined);
    const three = await runGate({ file_path: 'three.js', old_string: 'x', new_string: 'y' });
    assert.notStrictEqual(three.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(three.hookSpecificOutput.additionalContext, /\[THUMBGATE:plan-then-execute\]/);
    assert.ok(fs.existsSync(ledgerFile));

    const denied = await runGate({ file_path: '.claude/settings.json', old_string: 'x', new_string: 'y' });
    assert.strictEqual(denied.hookSpecificOutput.permissionDecision, 'deny');
    const entry = Object.values(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).sessions)[0];
    assert.strictEqual(entry.files.length, 3);
    assert.ok(!entry.files.some((f) => f.endsWith('settings.json')));
  });

  it('handles per-call tool_input.cwd, Codex turn_id resets, minFiles > 100, stale PLAN.md, and hotfix/sibling bypasses', async (t) => {
    const { proj, ledgerFile, env } = makeEnv(t);
    fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: 's-cwd' }), { env }).distinctFiles.length, 1);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('a.js', { cwd: proj, session_id: 's-cwd', tool_input: { file_path: 'a.js', cwd: 'sub', old_string: 'a', new_string: 'b' } }), { env }).distinctFiles.length, 2);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('b.js', { cwd: proj, session_id: 's-cwd' }), { env }).warn, true);

    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('docs/plans/t1.md', { cwd: proj, session_id: 's-turn', turn_id: 'turn-A' }), { env }).warn, false);
    for (const [f, n] of [['t1.js', 1], ['t2.js', 2]]) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-turn', turn_id: 'turn-B' }), { env }).distinctFiles.length, n);
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('t3.js', { cwd: proj, session_id: 's-turn', turn_id: 'turn-B' }), { env }).warn, true);

    const env101 = { ...env, THUMBGATE_PLAN_MIN_FILES: '101' };
    for (let i = 1; i <= 100; i += 1) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(`f${i}.js`, { cwd: proj, session_id: 's-101' }), { env: env101 }).warn, false);
    const r101 = pg.evaluatePlanThenExecute(editCall('f101.js', { cwd: proj, session_id: 's-101' }), { env: env101 });
    assert.strictEqual(r101.warn, true);
    assert.strictEqual(r101.distinctFiles.length, 101);

    const stalePlan = path.join(proj, 'PLAN.md');
    fs.writeFileSync(stalePlan, '# Plan\n\n## Status\nACTIVE\n');
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stalePlan, oldTime, oldTime);
    for (const f of ['s1.js', 's2.js']) pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-stale' }), { env });
    assert.strictEqual(pg.evaluatePlanThenExecute(editCall('s3.js', { cwd: proj, session_id: 's-stale' }), { env }).warn, true);
    fs.rmSync(stalePlan);

    const hotfixEnv = { ...env, THUMBGATE_HOTFIX_BYPASS: '1' };
    for (const f of ['h1.js', 'h2.js', 'h3.js']) {
      const res = JSON.parse(await evaluateGateCheck({ tool_name: 'Edit', tool_input: { file_path: f, old_string: 'a', new_string: 'b' }, cwd: proj, session_id: 's-hotfix' }, { env: hotfixEnv, skipBaselineUpsell: true }));
      assert.strictEqual((res.hookSpecificOutput || {}).additionalContext || '', '');
    }
    assert.ok(!Object.keys(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).sessions).some((k) => k.startsWith('s-hotfix::')));
  });

  it('normalizes Codex response_item transcripts and persists planning evidence on non-edit calls before tail loss', (t) => {
    const { dir, proj, env } = makeEnv(t);
    const codexTranscript = path.join(dir, 'codex-plan.jsonl');
    fs.writeFileSync(codexTranscript, [
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-31T18:00:00Z', payload: { type: 'message', role: 'user', id: 'cu1', content: [{ type: 'input_text', text: 'Update three files' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-31T18:00:01Z', payload: { type: 'message', role: 'assistant', id: 'ca1', content: [{ type: 'output_text', text: 'Plan:\n1. Update a.js\n2. Update b.js\n3. Update c.js.' }] } }),
    ].join('\n') + '\n');
    for (const f of ['a.js', 'b.js', 'c.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-codex-text', transcript_path: codexTranscript }), { env }).warn, false);

    const codexTool = path.join(dir, 'codex-tool.jsonl');
    fs.writeFileSync(codexTool, [
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-31T18:01:00Z', payload: { type: 'message', role: 'user', id: 'cu2', content: [{ type: 'input_text', text: 'Update three files' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-31T18:01:01Z', payload: { type: 'function_call', name: 'update_plan', arguments: '{}' } }),
    ].join('\n') + '\n');
    for (const f of ['x.js', 'y.js', 'z.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-codex-tool', transcript_path: codexTool }), { env }).warn, false);

    const todoTx = path.join(dir, 'todo-tail.jsonl');
    fs.writeFileSync(todoTx, [JSON.stringify({ type: 'user', uuid: 'tu-1', message: { role: 'user', content: 'Refactor three files' } }), JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'TodoWrite', input: {} }] } })].join('\n') + '\n');
    pg.evaluatePlanThenExecute({ tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Step 1' }] }, cwd: proj, session_id: 's-todo-tail', turn_id: 'turn-stable', transcript_path: todoTx }, { env });
    fs.appendFileSync(todoTx, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'z'.repeat(270000) }] } }) + '\n');
    for (const f of ['m1.js', 'm2.js', 'm3.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-todo-tail', turn_id: 'turn-stable', transcript_path: todoTx }), { env }).warn, false);

    const fastTx = path.join(dir, 'fast-path.jsonl');
    fs.writeFileSync(fastTx, [JSON.stringify({ type: 'user', uuid: 'fp-1', message: { role: 'user', content: 'Edit three files' } }), JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Plan:\n1. Edit a.js\n2. Edit b.js\n3. Edit c.js' }] } })].join('\n') + '\n');
    const { decideReadOnly } = require('../scripts/read-only-fast-path');
    assert.strictEqual(decideReadOnly({ tool_name: 'Read', tool_input: { file_path: path.join(proj, 'a.js') }, cwd: proj, session_id: 's-fast', transcript_path: fastTx }, env), '{}');
    fs.appendFileSync(fastTx, JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r2', content: 'q'.repeat(270000) }] } }) + '\n');
    for (const f of ['a.js', 'b.js', 'c.js']) assert.strictEqual(pg.evaluatePlanThenExecute(editCall(f, { cwd: proj, session_id: 's-fast', transcript_path: fastTx }), { env }).warn, false);
  });
});
