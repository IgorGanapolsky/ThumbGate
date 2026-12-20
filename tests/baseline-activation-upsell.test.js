'use strict';

// Verify security-baseline denies emit first_block activation and Pro/Team upsells without false fires on overrides or warn-only skill scans.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { evaluateGateCheck } = require('../scripts/gate-check-core');

function mkEnv(prefix, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(dir, '.thumbgate');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    USER: 'testuser',
    THUMBGATE_FEEDBACK_DIR: stateDir,
    THUMBGATE_STATE_DIR: stateDir,
    THUMBGATE_NO_TELEMETRY: '1',
    ...extra,
  };
  for (const key of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TRAVIS', 'CIRCLECI', 'JENKINS_URL', 'CODEBUILD_BUILD_ID', 'THUMBGATE_API_KEY', 'THUMBGATE_NO_RATE_LIMIT', 'THUMBGATE_NO_UPSELL']) {
    delete env[key];
  }
  return { dir, stateDir, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('security-baseline deny records first_block activation marker and attaches Pro/Team upsell systemMessage', async () => {
  const { dir, stateDir, env, cleanup } = mkEnv('tg-base-upsell-');
  try {
    const out = await evaluateGateCheck(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'pulumi destroy --yes' },
        cwd: dir,
        session_id: 'sess-baseline-1',
      },
      { env, upsellOptions: { exempt: () => 'under-cap', stateDir } },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /\[GATE:tg-sec-infra-destroy\]/);

    // Activation marker written for the security-baseline deny
    const markerPath = path.join(stateDir, 'activation-recorded.json');
    assert.ok(fs.existsSync(markerPath), 'expected activation-recorded.json to be written on security-baseline deny');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.event, 'first_block');
    assert.equal(marker.gateId, 'tg-sec-infra-destroy');

    // Upsell systemMessage attached with specific baseline phrase and checkout link
    assert.ok(typeof parsed.systemMessage === 'string' && parsed.systemMessage.length > 0, 'expected upsell systemMessage');
    assert.match(parsed.systemMessage, /an infrastructure destroy command/);
    assert.match(parsed.systemMessage, /https:\/\/thumbgate\.ai\/checkout\/pro\?utm_source=cli&utm_medium=first_block&utm_campaign=first_block_upsell&utm_content=tg-sec-infra-destroy/);
    assert.match(parsed.systemMessage, /Team is \$24\/user\/month/);
  } finally {
    cleanup();
  }
});

test('security-baseline deny respects THUMBGATE_NO_UPSELL=1 while still recording activation marker', async () => {
  const { dir, stateDir, env, cleanup } = mkEnv('tg-base-noupsell-');
  env.THUMBGATE_NO_UPSELL = '1';
  try {
    const out = await evaluateGateCheck(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'pulumi destroy --yes' },
        cwd: dir,
        session_id: 'sess-baseline-2',
      },
      { env, upsellOptions: { exempt: () => 'under-cap', stateDir } },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(parsed.systemMessage, undefined);
    assert.ok(fs.existsSync(path.join(stateDir, 'activation-recorded.json')));
  } finally {
    cleanup();
  }
});

test('publicGateId keeps baseline tg-sec-* IDs for PostHog attribution instead of collapsing to custom', () => {
  const { publicGateId } = require('../scripts/cli-telemetry');
  assert.equal(publicGateId('tg-sec-infra-destroy'), 'tg-sec-infra-destroy');
  assert.equal(publicGateId('tg-sec-agent-self-unblock'), 'tg-sec-agent-self-unblock');
  assert.equal(publicGateId('tg-sec-custom-user-gate'), 'custom');
});

test('overridden baseline rule does not write first_block activation or consume upsell cooldown', async () => {
  const { dir, stateDir, env, cleanup } = mkEnv('tg-base-override-');
  const { disableRule } = require('../scripts/admin-override').dashboard;
  disableRule({ gateId: 'tg-sec-infra-apply', ttlMs: 60 * 60 * 1000, env });
  try {
    const out = await evaluateGateCheck(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'tofu apply -auto-approve' },
        cwd: dir,
        session_id: 'sess-baseline-3',
      },
      { env, upsellOptions: { exempt: () => 'under-cap', stateDir } },
    );
    const parsed = JSON.parse(out);
    assert.notEqual(parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(parsed.systemMessage, undefined);
    assert.equal(fs.existsSync(path.join(stateDir, 'activation-recorded.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'first-block-upsell.json')), false);
  } finally {
    cleanup();
  }
});

test('warn-only skill-shell-gate evaluation does not emit first_block or consume upsell cooldown', async () => {
  const { dir, stateDir, env, cleanup } = mkEnv('tg-base-skillwarn-');
  const { runSkillShellGate } = require('../scripts/skill-shell-gate');
  try {
    const res = await runSkillShellGate(
      {
        hook_event_name: 'PreSkillShellCommand',
        command_name: 'test-skill',
        tool_input: { command: 'pulumi destroy --yes' },
        cwd: dir,
      },
      {
        env,
        logPath: path.join(stateDir, 'skill-shell.jsonl'),
        evaluate: (preInput, evalOpts) => evaluateGateCheck(preInput, { ...evalOpts, upsellOptions: { exempt: () => 'under-cap', stateDir } }),
      },
    );
    assert.match(res.systemMessage || '', /warn-only/i);
    assert.equal(fs.existsSync(path.join(stateDir, 'activation-recorded.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'first-block-upsell.json')), false);
  } finally {
    cleanup();
  }
});

test('enforced skill-shell-gate preserves the evaluator upsell systemMessage', async () => {
  const { dir, stateDir, env, cleanup } = mkEnv('tg-base-skillenforce-', { THUMBGATE_SKILL_SHELL_GATE: 'enforce' });
  const { runSkillShellGate } = require('../scripts/skill-shell-gate');
  try {
    const res = await runSkillShellGate(
      {
        hook_event_name: 'PreSkillShellCommand',
        command_name: 'test-skill',
        tool_input: { command: 'pulumi destroy --yes' },
        cwd: dir,
      },
      {
        env,
        logPath: path.join(stateDir, 'skill-shell.jsonl'),
        evaluate: (preInput, evalOpts) => evaluateGateCheck(preInput, { ...evalOpts, upsellOptions: { exempt: () => 'under-cap', stateDir } }),
      },
    );
    assert.equal(res.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(res.systemMessage || '', /https:\/\/thumbgate\.ai\/checkout\/pro/);
  } finally {
    cleanup();
  }
});

test('postActivationEvent refuses cleartext remote http:// when an account key is present', async () => {
  const { postActivationEvent } = require('../scripts/activation-tracker');
  const refused = await postActivationEvent('http://example.com/v1/activation/event', 'tg_live_secret_key', { event: 'first_block' }, true);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'refused_insecure_api_url');
});
