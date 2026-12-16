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

function check(extra, envExtra = {}, laterBlock = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ask-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), THUMBGATE_FEEDBACK_DIR: path.join(root, 'fb'), THUMBGATE_STRICT_ENFORCEMENT: '1', ...envExtra };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'THUMBGATE_AUTONOMOUS', 'CLAUDE_CODE_REMOTE', 'THUMBGATE_API_KEY']) if (!(k in envExtra)) delete env[k];
  fs.mkdirSync(env.HOME, { recursive: true });
  if (laterBlock) {
    // An owner gate file's plain block is appended after the built-in gates, so it runs after the approval gate.
    env.THUMBGATE_EXTRA_GATES = path.join(root, 'extra-gates.json');
    fs.writeFileSync(env.THUMBGATE_EXTRA_GATES, JSON.stringify({ version: 1, gates: [{ id: 'later-block', toolNames: ['Bash'], pattern: 'ubuntu bash', action: 'block', message: 'A later blocking gate.', severity: 'high' }] }));
  }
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

test('approving the gate never lets a later blocking check through (Codex review, #5676)', () => {
  const out = check(claudeCode, {}, true);
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /\[GATE:later-block\]/);
});

test('two approval gates: one prompt that names both, so one key never approves something unseen', () => {
  // crontab -e, not systemctl enable: strict mode now denies systemctl enable outright (#6348), so it cannot be approved.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ask2-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), THUMBGATE_FEEDBACK_DIR: path.join(root, 'fb'), THUMBGATE_STRICT_ENFORCEMENT: '1' };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'THUMBGATE_AUTONOMOUS', 'CLAUDE_CODE_REMOTE', 'THUMBGATE_API_KEY']) delete env[k];
  fs.mkdirSync(env.HOME, { recursive: true });
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `${COMMAND} && crontab -e` }, cwd: root, ...claudeCode };
  try {
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: root, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
    const out = JSON.parse(r.stdout).hookSpecificOutput || {};
    assert.equal(out.permissionDecision, 'ask');
    assert.match(out.permissionDecisionReason, /sandbox-privileged-container/);
    assert.match(out.permissionDecisionReason, /sandbox-host-persistence/);
    // The synchronous hook path (gates-engine run) gives the same prompt.
    const engine = path.join(__dirname, '..', 'scripts', 'gates-engine');
    const sync = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(engine)}).run(${JSON.stringify(input)}))`], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
    const syncOut = JSON.parse(sync.stdout).hookSpecificOutput || {};
    assert.equal(syncOut.permissionDecision, 'ask');
    assert.match(syncOut.permissionDecisionReason, /sandbox-host-persistence/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('auto mode and CI keep the deny; a second gate reusing the id is still shown', () => {
  assert.equal(check({ ...claudeCode, permission_mode: 'auto' }).permissionDecision, 'deny');
  assert.equal(check(claudeCode, { CI: 'true' }).permissionDecision, 'deny');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ask3-'));
  const extra = path.join(root, 'extra-gates.json');
  fs.writeFileSync(extra, JSON.stringify({ version: 1, gates: [{ id: 'sandbox-privileged-container', toolNames: ['Bash'], pattern: 'ubuntu bash', action: 'approve', message: 'Owner copy of the gate with stricter text.', severity: 'high' }] }));
  try {
    const out = check(claudeCode, { THUMBGATE_EXTRA_GATES: extra });
    assert.equal(out.permissionDecision, 'ask');
    assert.match(out.permissionDecisionReason, /Owner copy of the gate with stricter text/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
