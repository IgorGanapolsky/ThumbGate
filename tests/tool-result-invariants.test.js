'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const { scanToolResult } = require('../scripts/tool-result-defender');
const {
  checkToolResultSemantics,
  formatSemanticHookOutput,
  resolveJsonPath,
  SEMANTIC_LOG,
} = require('../scripts/tool-result-invariants');

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('flags hidden HTTP 200 ok:false / success:false / errors / isError in report-only mode and logs redacted audit entry', () => {
  const home = tmpDir('tg-sem-home-');
  const fakeKey = `sk_live_${'A1b2C3d4E5f6G7h8I9j0K1l2'}`;
  const out = scanToolResult({
    tool_name: 'mcp__billing__sync',
    tool_response: {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Upstream rejected ${fakeKey}` }) }],
    },
  }, { HOME: home, THUMBGATE_SECRET_SCAN: '0' });

  assert.equal(out.decision, undefined, 'default mode must stay report-only');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(out.hookSpecificOutput.updatedToolOutput, undefined, 'never rewrites tool output');
  assert.match(out.hookSpecificOutput.additionalContext, /result-ok-false/);
  assert.ok(!out.hookSpecificOutput.additionalContext.includes(fakeKey), 'must not echo secret values');

  const logLines = fs.readFileSync(path.join(home, '.thumbgate', SEMANTIC_LOG), 'utf8').trim().split('\n');
  assert.equal(logLines.length, 1);
  assert.ok(!logLines[0].includes(fakeKey), 'audit log must redact secrets');
  const logged = JSON.parse(logLines[0]);
  assert.equal(logged.tool, 'mcp__billing__sync');
  assert.equal(logged.findings[0].rule, 'result-ok-false');

  const errArr = scanToolResult({
    tool_name: 'mcp__crm__query',
    tool_response: { success: false, errors: [{ message: 'Invalid cursor' }] },
  }, { HOME: tmpDir('tg-sem-home-') });
  assert.match(errArr.hookSpecificOutput.additionalContext, /result-success-false/);
  assert.match(errArr.hookSpecificOutput.additionalContext, /result-errors-array/);

  const isErr = scanToolResult({
    tool_name: 'mcp__crm__write',
    tool_response: { isError: true, content: [{ type: 'text', text: 'Failed to update row' }] },
  }, { HOME: tmpDir('tg-sem-home-') });
  assert.match(isErr.hookSpecificOutput.additionalContext, /result-is-error/);
});

test('flags exit-0 command failure lines while passing genuinely successful outputs silently', () => {
  const env = { HOME: tmpDir('tg-sem-home-') };
  const deployFail = scanToolResult({
    tool_name: 'Bash',
    tool_input: { command: 'npm run deploy' },
    tool_response: 'Building bundle...\nDeployment failed: healthcheck returned 503\n',
  }, env);
  assert.equal(deployFail.decision, undefined);
  assert.match(deployFail.hookSpecificOutput.additionalContext, /exit0-deployment-failed/);

  const migFail = scanToolResult({
    tool_name: 'Bash',
    tool_input: { command: 'npm run migrate' },
    tool_response: 'Applying 004_users.sql\nERROR: relation "users" does not exist\n',
  }, env);
  assert.match(migFail.hookSpecificOutput.additionalContext, /exit0-error-prefix/);

  assert.deepEqual(scanToolResult({
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: 'All 42 tests passed with 0 errors and no failures.',
  }, env), {});

  assert.deepEqual(scanToolResult({
    tool_name: 'mcp__db__query',
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ ok: true, rows: [{ id: 1 }] }) }] },
  }, env), {});

  // Read/WebFetch documentation mentioning ERROR: must not false-positive.
  assert.deepEqual(scanToolResult({
    tool_name: 'Read',
    tool_response: 'Example log format:\nERROR: connection refused\n',
  }, env), {});
});

test('evaluates declared .thumbgate/invariants.json (jsonPath, minRows, notContains, verifyWith) and ignores malformed files with a warning', () => {
  const home = tmpDir('tg-sem-home-');
  const project = tmpDir('tg-sem-proj-');
  fs.mkdirSync(path.join(project, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(project, '.thumbgate', 'invariants.json'), JSON.stringify({
    invariants: [
      {
        id: 'db-rows-nonempty',
        tool: 'mcp__db__*',
        expect: {
          jsonPath: [
            { path: 'status', equals: 'ok' },
            { path: 'deprecatedFlag', exists: false },
          ],
          minRows: 1,
          verifyWith: { tool: 'mcp__db__count', description: 'Confirm row count' },
        },
      },
      {
        id: 'deploy-no-rollback',
        tool: 'Bash',
        commandPattern: 'deploy|release',
        expect: {
          notContains: ['ROLLBACK_TRIGGERED'],
        },
      },
    ],
  }, null, 2));

  // Failing invariant
  const badRows = scanToolResult({
    cwd: project,
    tool_name: 'mcp__db__select',
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ status: 'stale', rows: [], deprecatedFlag: true }) }] },
  }, { HOME: home });
  assert.equal(badRows.decision, undefined, 'default mode stays report-only');
  assert.match(badRows.hookSpecificOutput.additionalContext, /db-rows-nonempty/);
  assert.match(badRows.hookSpecificOutput.additionalContext, /expected "ok" but got "stale"/);
  assert.match(badRows.hookSpecificOutput.additionalContext, /expected to be absent/);
  assert.match(badRows.hookSpecificOutput.additionalContext, /expected at least 1 row\(s\) but observed 0/);
  assert.match(badRows.hookSpecificOutput.additionalContext, /Verify with: mcp__db__count - Confirm row count/);

  // Passing invariant
  assert.deepEqual(scanToolResult({
    cwd: project,
    tool_name: 'mcp__db__select',
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', rows: [{ id: 1 }] }) }] },
  }, { HOME: home }), {});

  // Bash commandPattern + notContains
  const badDeploy = scanToolResult({
    cwd: project,
    tool_name: 'Bash',
    tool_input: { command: 'scripts/deploy.sh prod' },
    tool_response: 'Step 1 ok\nROLLBACK_TRIGGERED\n',
  }, { HOME: home });
  assert.match(badDeploy.hookSpecificOutput.additionalContext, /deploy-no-rollback/);

  // Non-matching Bash command ignores deploy-no-rollback
  assert.deepEqual(scanToolResult({
    cwd: project,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
    tool_response: 'modified: ROLLBACK_TRIGGERED.md\n',
  }, { HOME: home }), {});

  // Malformed invariants.json -> ignored with report-only warning, never throws
  const brokenProject = tmpDir('tg-sem-broken-');
  fs.mkdirSync(path.join(brokenProject, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(brokenProject, '.thumbgate', 'invariants.json'), '{not valid json');
  const warnOut = scanToolResult({
    cwd: brokenProject,
    tool_name: 'mcp__db__select',
    tool_response: { ok: true, rows: [1] },
  }, { HOME: home, THUMBGATE_STRICT_ENFORCEMENT: '1' });
  assert.equal(warnOut.decision, undefined, 'malformed config warning must never hard-block');
  assert.match(warnOut.hookSpecificOutput.additionalContext, /Malformed \.thumbgate\/invariants\.json/);
});

test('strict mode emits blocking PostToolUse decision; THUMBGATE_SEMANTIC_SCAN=0 disables; CLI stays fast and safe', () => {
  const home = tmpDir('tg-sem-home-');
  const strictOut = scanToolResult({
    tool_name: 'mcp__api__call',
    tool_response: { ok: false, error: 'quota exceeded' },
  }, { HOME: home, THUMBGATE_STRICT_ENFORCEMENT: '1' });
  assert.equal(strictOut.decision, 'block');
  assert.match(strictOut.reason, /result-ok-false/);
  assert.match(strictOut.hookSpecificOutput.additionalContext, /strict block/);

  assert.deepEqual(scanToolResult({
    tool_name: 'mcp__api__call',
    tool_response: { ok: false, error: 'quota exceeded' },
  }, { HOME: home, THUMBGATE_SEMANTIC_SCAN: '0' }), {});

  // Prototype-pollution path guard
  assert.deepEqual(resolveJsonPath({ a: 1 }, '__proto__.polluted'), { found: false, value: undefined });
  assert.deepEqual(resolveJsonPath({ a: { b: [10, 20] } }, '$.a.b.1'), { found: true, value: 20 });

  // End-to-end CLI check via tool-result-scan
  const env = { ...process.env, HOME: home, THUMBGATE_NO_UPDATE_CHECK: '1' };
  const start = Date.now();
  const run = spawnSync(process.execPath, [CLI, 'tool-result-scan'], {
    input: JSON.stringify({ tool_name: 'mcp__api__call', tool_response: { ok: false } }),
    encoding: 'utf8',
    env,
  });
  assert.equal(run.status, 0);
  const parsed = JSON.parse(run.stdout);
  assert.match(parsed.hookSpecificOutput.additionalContext, /result-ok-false/);
  assert.equal(parsed.decision, undefined);
  assert.ok(Date.now() - start < 5000, 'CLI PostToolUse scan stays responsive');

  // Direct API latency budget check
  const directStart = Date.now();
  const res = checkToolResultSemantics({ tool_name: 'Bash', tool_response: 'ok\n'.repeat(5000) }, { HOME: home });
  assert.deepEqual(formatSemanticHookOutput(res, 'Bash'), {});
  assert.ok(Date.now() - directStart < 50, 'in-process semantic check stays within PostToolUse budget');
});
