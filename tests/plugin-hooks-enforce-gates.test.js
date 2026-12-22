'use strict';

// A plugin-only install (no `thumbgate init`) must deny what `thumbgate gate-check` denies. The plugin's
// hook-pre-tool-use.js only enforces the hard floor and lessons, so hooks/hooks.json also runs gate-check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');

test('hooks/hooks.json runs gate-check on every PreToolUse call', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const group = hooks.PreToolUse.find((g) => g.matcher === '.*');
  const argLists = group.hooks.map((h) => h.args || []);
  assert.ok(argLists.some((a) => a[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && a[1] === 'gate-check' && a.includes('--defer-financial')));
  for (const hook of group.hooks) {
    assert.equal(hook.onFailure, 'block', 'GHSA-8rxm-722f-5g35: PreToolUse hook must fail closed');
    assert.ok(typeof hook.timeout === 'number' && hook.timeout > 0 && hook.timeout <= 30);
  }
});

test('--defer-financial leaves the single-use payment reservation to hook-pre-tool-use.js', () => {
  const { finalizeFinancialAuthorization } = require('../scripts/gates-engine');
  const call = { tool_name: 'mcp__payments__create_payment', tool_input: { amount: 100 } };
  assert.equal(finalizeFinancialAuthorization({ ...call, thumbgate_defer_financial: true }), null);
  // Without the flag the finalizer runs its normal path and does not return null for an unapproved payment.
  assert.notEqual(finalizeFinancialAuthorization(call), null);
});

test('the plugin gate-check command denies a force push from a bare directory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plug-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plug-cwd-'));
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: ['git', 'push', '--force'].join(' ') } });
  const out = cp.execFileSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'gate-check', '--defer-financial'], {
    cwd,
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1' },
  });
  const decision = JSON.parse(out.split('\n').find((l) => l.startsWith('{'))).hookSpecificOutput;
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /GATE:force-push/);
});
