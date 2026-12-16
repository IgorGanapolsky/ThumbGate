'use strict';

// 16 Dec 2026 field report: an agent ran `thumbgate unblock` with no gate, only to list what is blocking, and the security
// baseline refused it as a self-unblock. Listing changes nothing and is allowed; naming a gate, holds or any flag that
// changes state stays the person's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function verdict(command) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unblock-list-'));
  const r = spawnSync(process.execPath, [CLI, 'gate-check'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: 's1', cwd: work }),
    encoding: 'utf8',
    cwd: work,
    env: { ...process.env, HOME: work, THUMBGATE_FEEDBACK_DIR: path.join(work, 'fb'), THUMBGATE_STATE_DIR: path.join(work, 'state'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1' },
  });
  const out = JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop() || '{}');
  return (out.hookSpecificOutput || {}).permissionDecision || 'allow';
}

test('listing what blocks you is allowed', () => {
  for (const command of ['thumbgate unblock', 'npx thumbgate unblock', 'thumbgate unblock --json', 'npx thumbgate@latest unblock --json']) {
    assert.equal(verdict(command), 'allow', command);
  }
});

test('anything that relaxes a gate is still refused', () => {
  for (const command of [
    'thumbgate unblock some-gate --reason "why"',
    'npx thumbgate unblock holds',
    'thumbgate unblock --revoke some-gate',
    'thumbgate unblock secret-path .env --reason x',
    'thumbgate unblock --json some-gate',
    'thumbgate unblock && thumbgate unblock some-gate',
  ]) {
    assert.equal(verdict(command), 'deny', command);
  }
});
