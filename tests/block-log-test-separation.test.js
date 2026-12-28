'use strict';

// Fixture-only tests proving self-test fixtures (fire-test probe, boundary-check, demo,
// and test:true / THUMBGATE_TEST_FIXTURE=1 calls) stay out of blocks.log so blocks.log
// shows real blocks only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const blockLog = require('../scripts/block-log');
const { fireTest, buildPayload } = require('../scripts/fire-test-probe');
const { weeklyLoopLine } = require('../scripts/weekly-loop-line');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-block-sep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    THUMBGATE_BLOCK_LOG: path.join(dir, '.thumbgate', 'blocks.log'),
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_NO_AUTO_UPDATE: '1',
  };
  delete env.THUMBGATE_SANDBOX_EVAL;
  delete env.THUMBGATE_TEST_FIXTURE;
  delete env.THUMBGATE_DEMO;
  delete env.THUMBGATE_TEST_BLOCK_LOG;
  return { dir, env };
}

test('self-test fixtures route to test-blocks.log; blocks.log contains real blocks only', (t) => {
  const { env } = sandbox(t);

  // Real block goes to blocks.log.
  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'force-push',
    host: 'claude-code',
    tool: 'Bash',
    what: 'git push --force origin main',
    reason: 'real force push blocked',
    sessionId: 'sess-real-1',
  }, { env });

  // Fixture blocks via test:true, env flag, demo flag, and known probe session ids go to test-blocks.log.
  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'rm-rf-home',
    host: 'claude-code',
    tool: 'Bash',
    what: 'rm -rf ~',
    reason: 'fixture explicit test:true',
    test: true,
  }, { env });

  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'rm-rf-home',
    host: 'claude-code',
    tool: 'Bash',
    what: 'rm -rf ~',
    reason: 'fixture probe session',
    sessionId: 'thumbgate-fire-probe',
  }, { env });

  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'canary-file',
    host: 'claude-code',
    tool: 'Read',
    what: '/tmp/decoy',
    reason: 'fixture boundary check',
    sessionId: 'boundary-check',
  }, { env });

  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'force-push',
    host: 'claude-code',
    tool: 'Bash',
    what: 'git push --force origin main',
    reason: 'fixture env var',
  }, { env: { ...env, THUMBGATE_TEST_FIXTURE: '1' } });

  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'demo-gate',
    host: 'claude-code',
    tool: 'Bash',
    what: 'rm -rf node_modules',
    reason: 'quickstart demo',
  }, { env: { ...env, THUMBGATE_DEMO: '1' } });

  // Test-fixture timeout must not pollute real fail-open counts.
  blockLog.appendBlockLine({
    decision: 'timeout',
    gate: 'hook-budget',
    host: 'claude-code',
    tool: 'Bash',
    what: 'rm -rf ~',
    reason: 'synthetic timeout',
    test: true,
  }, { env });

  const realLines = blockLog.readBlockLog({ env });
  const testLines = blockLog.readTestBlockLog({ env });

  assert.equal(realLines.length, 1, `blocks.log must contain only the 1 real block, got: ${realLines.join('\n')}`);
  assert.match(realLines[0], /force-push/);
  assert.match(realLines[0], /real force push blocked/);
  assert.equal(testLines.length, 6, 'all 6 fixture events must be written to test-blocks.log');
  assert.equal(blockLog.readFailOpenCounts({ env }).total, 0, 'test-fixture timeouts must not inflate fail-open counts');

  // weeklyLoopLine reads blocks.log only and counts 1 real block, not the fixture denies.
  const summary = weeklyLoopLine({
    blockLogPath: blockLog.blockLogPath(env),
    autoGatesPath: path.join(path.dirname(blockLog.blockLogPath(env)), 'auto-promoted-gates.json'),
  });
  assert.equal(summary, 'This week: 1 blocked, 0 rules created from your thumbs-downs.');
});

test('end to end: doctor --fire-test denies the canary through the real hook without writing to blocks.log', (t) => {
  const { dir, env } = sandbox(t);
  const project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const hookCommand = `"${process.execPath}" "${cli}" gate-check`;
  fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand }] }],
    },
  }));

  // Seed one real block first.
  blockLog.appendBlockLine({
    decision: 'block',
    gate: 'force-push',
    host: 'claude-code',
    tool: 'Bash',
    what: 'git push --force origin main',
    reason: 'real block before fire-test',
    sessionId: 'sess-real-before',
  }, { env });

  // Run the real fire-test probe against the real gate-check CLI hook.
  assert.equal(buildPayload(project).test, true);
  const report = fireTest(project, { env });
  assert.equal(report.verdict, 'firing', JSON.stringify(report));

  // blocks.log still shows ONLY the real block; the canary deny landed in test-blocks.log.
  const realLines = blockLog.readBlockLog({ env });
  assert.equal(realLines.length, 1, `fire-test must not append to blocks.log; got:\n${realLines.join('\n')}`);
  assert.match(realLines[0], /real block before fire-test/);
  assert.doesNotMatch(realLines[0], /rm -rf ~/);

  const testLines = blockLog.readTestBlockLog({ env });
  assert.ok(testLines.length >= 1, 'fire-test canary deny should be recorded in test-blocks.log');
  assert.match(testLines.join('\n'), /rm -rf ~/);
});

test('logHookVerdict routes test:true and fire-probe payloads to test-blocks.log', (t) => {
  const { env } = sandbox(t);
  const denyOutput = JSON.stringify({
    decision: 'block',
    reason: '[GATE:rm-rf-home] blocked',
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: '[GATE:rm-rf-home] blocked',
    },
  });

  blockLog.logHookVerdict({
    host: 'claude-code',
    input: { session_id: 'sess-real', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } },
    output: denyOutput,
    env,
  });
  blockLog.logHookVerdict({
    host: 'claude-code',
    input: { session_id: 'sess-any', test: true, tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } },
    output: denyOutput,
    env,
  });
  blockLog.logHookVerdict({
    host: 'claude-code',
    input: { session_id: 'thumbgate-fire-probe', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } },
    output: denyOutput,
    env,
  });

  assert.equal(blockLog.readBlockLog({ env }).length, 1);
  assert.equal(blockLog.readTestBlockLog({ env }).length, 2);
});
