'use strict';

// Regression test for Skydive 2026-12-20 PostHog/Clarity audit finding:
// Security-baseline denies (tg-sec-*) were bypassing reportFirstBlockActivation() and withFirstBlockUpsell(),
// causing 0 joined first_block events and 0 upsell lines on modern v1.102+/v1.103+ installs.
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
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.THUMBGATE_API_KEY;
  delete env.THUMBGATE_NO_RATE_LIMIT;
  delete env.THUMBGATE_NO_UPSELL;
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
