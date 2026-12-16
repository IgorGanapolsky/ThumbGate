'use strict';

// 2026-11-30 field report: in Claude Code auto mode the approve_protected_action MCP tool is refused outright (an
// agent approving its own protected edit), so the unlock path was dead. The person can now approve in chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseApproval, grantFromPrompt, parseUnblock, grantUnblockFromPrompt } = require('../scripts/person-approval');

test('only a path-shaped "approve …" from the person grants anything', () => {
  assert.deepEqual(parseApproval('approve .claude/settings.json').pathGlobs, ['.claude/settings.json']);
  assert.deepEqual(parseApproval('Approve edits to CLAUDE.md').pathGlobs, ['CLAUDE.md']);
  assert.deepEqual(parseApproval('approve src/a.js, config/gates/*.json — rotating the key'), {
    pathGlobs: ['src/a.js', 'config/gates/*.json'], note: 'rotating the key',
  });
  for (const prompt of ['approve it', 'approve the plan', 'I approve this', 'approve *', 'approve **', 'approve ../../etc/passwd', 'approve a.js\nand also run rm -rf /']) {
    assert.equal(parseApproval(prompt), null, prompt);
  }
});

test('grantFromPrompt records a one-hour approval with the person as the source', () => {
  let seen = null;
  const granted = grantFromPrompt('approve CLAUDE.md -- typo fix', { approveProtectedAction: (input) => { seen = input; return { expiresAt: Date.now() + input.ttlMs }; } });
  assert.deepEqual(seen.pathGlobs, ['CLAUDE.md']);
  assert.equal(seen.ttlMs, 60 * 60 * 1000);
  assert.match(seen.reason, /Approved by the person in chat: typo fix/);
  assert.match(granted.message, /the person approved protected edits to CLAUDE.md/);
  assert.equal(parseApproval('approve ./**'), null);
  assert.equal(parseApproval('approve /**'), null);
  assert.deepEqual(parseApproval('approve src/**').pathGlobs, ['src/**']);
  assert.equal(grantFromPrompt('looks good', { approveProtectedAction: () => { throw new Error('must not be called'); } }), null);
});

test('the protected-file gate refuses the edit before "approve AGENTS.md" and allows it after', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'approve-home-'));
  const project = path.join(home, 'repo');
  fs.mkdirSync(project, { recursive: true });
  // Pin every state location under the temp home: inherited XDG_STATE_HOME or THUMBGATE_STATE_DIR must not leak in.
  const env = { ...process.env, HOME: home, THUMBGATE_STATE_DIR: path.join(home, 'state'), XDG_STATE_HOME: path.join(home, 'xdg'), THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1' };
  delete env.CLAUDE_USER_PROMPT; delete env.THUMBGATE_USER_PROMPT; delete env.USER_PROMPT; delete env.CODEX_USER_PROMPT;
  const engine = JSON.stringify(path.join(__dirname, '..', 'scripts', 'gates-engine'));
  const gate = () => spawnSync(process.execPath, ['-e', `
    const ge = require(${engine});
    ge.setTaskScope({ summary: 'policy update', allowedPaths: ['AGENTS.md'] });
    const r = ge.evaluateGates('Edit', { file_path: '/AGENTS.md' });
    process.stdout.write(JSON.stringify(r ? { decision: r.decision, gate: r.gate, message: r.message } : null));
  `], { cwd: project, env, encoding: 'utf8', timeout: 60000 });

  const before = JSON.parse(gate().stdout);
  assert.equal(before.gate, 'protected-file-approval-required');
  assert.equal(before.decision, 'deny');
  assert.match(before.message, /Ask the person to reply "approve/);

  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'hook-auto-capture'], {
    cwd: project, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ prompt: 'approve AGENTS.md', session_id: 's1', cwd: project, hook_event_name: 'UserPromptSubmit' }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /the person approved protected edits to AGENTS\.md/);

  const after = gate();
  assert.equal(JSON.parse(after.stdout), null, after.stderr);
  assert.equal(fs.existsSync(path.join(home, 'state')) || fs.existsSync(path.join(home, '.thumbgate')), true);
});

test('parseUnblock only accepts one-line human gate unblocks with a real reason (or holds)', () => {
  assert.deepEqual(parseUnblock('unblock custom-lint-gate: false positive on generated fixture'), {
    gateId: 'custom-lint-gate',
    reason: 'false positive on generated fixture',
  });
  assert.deepEqual(parseUnblock('thumbgate unblock team-tr_1234567890abcdef for 2h: approved staging rollout test'), {
    gateId: 'team-tr_1234567890abcdef',
    ttl: '2h',
    reason: 'approved staging rollout test',
  });
  assert.deepEqual(parseUnblock('unblock holds'), { gateId: 'holds', reason: '' });
  for (const bad of [
    'unblock * : everything',
    'unblock custom-lint-gate: too short',
    'please unblock custom-lint-gate: embedded sentence',
    'unblock custom-lint-gate: first line\nsecond line',
    'unblock secret-path: trying to bypass file pin',
  ]) {
    assert.equal(parseUnblock(bad), null, bad);
  }
});

test('end to end: UserPromptSubmit "unblock <gate>: <reason>" grants an audited override and refuses hard blocks', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-chat-home-'));
  const project = path.join(home, 'repo');
  fs.mkdirSync(project, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'),
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1',
  };
  delete env.CLAUDE_USER_PROMPT; delete env.THUMBGATE_USER_PROMPT; delete env.USER_PROMPT; delete env.CODEX_USER_PROMPT;
  try {
    const cli = path.join(__dirname, '..', 'bin', 'cli.js');
    const ok = spawnSync(process.execPath, [cli, 'hook-auto-capture'], {
      cwd: project,
      env,
      encoding: 'utf8',
      timeout: 60000,
      input: JSON.stringify({
        prompt: 'unblock custom-deploy-gate for 30m: verified staging migration is safe',
        session_id: 's1',
        cwd: project,
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /the person unblocked custom-deploy-gate.*in chat/);

    const store = JSON.parse(fs.readFileSync(path.join(home, 'fb', 'admin-overrides.json'), 'utf8'));
    assert.equal(store['custom-deploy-gate'].grantedBy, 'person');
    assert.match(store['custom-deploy-gate'].reason, /verified staging migration is safe/);

    // Hard blocks (force-push / secrets / self-protect) remain refused even from chat.
    const refused = spawnSync(process.execPath, [cli, 'hook-auto-capture'], {
      cwd: project,
      env,
      encoding: 'utf8',
      timeout: 60000,
      input: JSON.stringify({
        prompt: 'unblock force-push: trying to lift catastrophic hard block',
        session_id: 's1',
        cwd: project,
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.stdout, /could not unblock force-push/);
    assert.equal(grantUnblockFromPrompt('just checking status', { unblockGate: () => { throw new Error('must not run'); } }), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
