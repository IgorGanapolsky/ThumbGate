'use strict';
// The stdio server saves a task scope and a separate hook process enforces it:
// they share state through the disk, not through any environment variable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

const ROOT = path.join(__dirname, '..');

function callServer(env, cwd, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'adapters', 'mcp', 'server-stdio.js')], { env, cwd });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`server timed out: ${out.slice(-400)}`)); }, 45000);
    child.stdout.on('data', (d) => {
      out += d;
      if (calls.every((c) => out.includes(`"id":${c.id}`))) { clearTimeout(timer); child.kill(); resolve(out); }
    });
    child.on('error', reject);
    for (const c of calls) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...c })}\n`);
  });
}

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'init');
}

test('a scope saved by a stdio server is enforced by a separate hook process, per project', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-proc-'));
  const env = { ...process.env, HOME: dir, THUMBGATE_STATE_DIR: path.join(dir, 'state'), THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'), THUMBGATE_STRICT_ENFORCEMENT: '1' };
  for (const key of ['THUMBGATE_SESSION_AGENT', 'THUMBGATE_AGENT_ID', 'THUMBGATE_SESSION_ID', 'CLAUDE_SESSION_ID',
    'THUMBGATE_SESSION_AGENT_GENERATED', 'CLAUDE_PLUGIN_ROOT', 'THUMBGATE_HOOK_PAIRED']) delete env[key];
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  makeRepo(repoA);
  makeRepo(repoB);
  fs.mkdirSync(path.join(repoA, 'deep', 'er'), { recursive: true });
  const worktree = path.join(dir, 'wt-a');
  git(repoA, 'worktree', 'add', '-q', worktree);
  const link = path.join(dir, 'link-a');
  fs.symlinkSync(repoA, link);
  try {
    const out = await callServer(env, repoA, [
      { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { id: 2, method: 'tools/call', params: { name: 'set_task_scope', arguments: { taskId: 'proc', allowedPaths: ['src/**'], allowedSystems: ['Slack'] } } },
      { id: 3, method: 'tools/call', params: { name: 'get_scope_state', arguments: {} } },
    ]);
    assert.match(out, /allowedSystems/, 'set_task_scope should echo the saved list');
    const readBack = out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m && m.id === 3);
    assert.match(JSON.stringify(readBack), /slack/, 'get_scope_state in the same server must read the scope it just saved');
    const hook = (cwd, tool) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook-pre-tool-use.js')], {
      env, cwd, encoding: 'utf8', timeout: 60000,
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'claude-own-session', tool_name: tool, tool_input: {} }),
    });
    const text = (r) => `${r.stdout}${r.stderr}`;
    // The same project from a subfolder, a symlink and a git worktree reaches the same scope.
    for (const cwd of [repoA, path.join(repoA, 'deep', 'er'), link, worktree]) {
      const denied = hook(cwd, 'mcp__Stripe__send_money');
      assert.match(text(denied), /task-scope-system-not-allowed/, `cwd=${cwd} stdout=${denied.stdout} stderr=${denied.stderr}`);
      assert.doesNotMatch(text(hook(cwd, 'mcp__Slack__post_message')), /task-scope-system-not-allowed/);
    }
    // A different project does not see this project's limit.
    assert.doesNotMatch(text(hook(repoB, 'mcp__Stripe__send_money')), /task-scope-system-not-allowed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
