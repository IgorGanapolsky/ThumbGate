'use strict';

// An approval gate's pending deny becomes Claude Code's own permission prompt (one key to approve), only where
// Claude Code shows that prompt to a person. Approval gates only hold a call in strict mode (warn-by-default otherwise). Real gate path: `thumbgate gate-check` in a child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const COMMAND = 'docker run --privileged -it ubuntu bash';

function check(extra, envExtra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ask-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), THUMBGATE_FEEDBACK_DIR: path.join(root, 'fb'), THUMBGATE_STRICT_ENFORCEMENT: '1', ...envExtra };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'THUMBGATE_AUTONOMOUS', 'CLAUDE_CODE_REMOTE', 'THUMBGATE_API_KEY']) if (!(k in envExtra)) delete env[k];
  fs.mkdirSync(env.HOME, { recursive: true });
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: COMMAND }, cwd: root, ...extra };
  try {
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: root, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
    return JSON.parse(r.stdout).hookSpecificOutput || {};
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const claudeCode = { transcript_path: '/home/x/.claude/projects/p/s.jsonl', permission_mode: 'default' };

test('Claude Code in a prompting mode gets a one-key approval prompt', () => {
  const out = check(claudeCode);
  assert.equal(out.permissionDecision, 'ask');
  assert.match(out.permissionDecisionReason, /\[GATE:sandbox-privileged-container\] APPROVAL REQUIRED/);
});

test('no prompt shown (bypass mode, non-Claude agent, opt-out) keeps the deny', () => {
  assert.equal(check({ ...claudeCode, permission_mode: 'bypassPermissions' }).permissionDecision, 'deny');
  assert.equal(check({}).permissionDecision, 'deny');
  assert.equal(check(claudeCode, { THUMBGATE_APPROVAL_PROMPT: '0' }).permissionDecision, 'deny');
});
