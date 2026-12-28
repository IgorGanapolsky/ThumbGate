'use strict';

// `init --project` must write Claude Code hooks into the repo, and plain `init`
// must write them machine-wide to ~/.claude/settings.json. Before 2026-11-25 init
// ignored --project and always wrote ~/.claude/settings.local.json, a file Claude
// Code does not read, so the hooks never ran.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-scope-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return { root, home, repo };
}

function runInit(box, extraArgs) {
  const env = { ...process.env, HOME: box.home, USERPROFILE: box.home, THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  execFileSync(process.execPath, [CLI, 'init', '--agent', 'claude-code', ...extraArgs], {
    cwd: box.repo,
    env,
    stdio: 'pipe',
    timeout: 120000,
  });
}

function hasPreToolUse(file) {
  if (!fs.existsSync(file)) return false;
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Boolean(settings.hooks && Array.isArray(settings.hooks.PreToolUse) && settings.hooks.PreToolUse.length > 0);
}

test('init --project writes Claude Code hooks to <repo>/.claude/settings.json only', () => {
  const box = sandbox();
  try {
    runInit(box, ['--project']);
    assert.equal(hasPreToolUse(path.join(box.repo, '.claude', 'settings.json')), true);
    assert.equal(hasPreToolUse(path.join(box.home, '.claude', 'settings.local.json')), false);
    assert.equal(hasPreToolUse(path.join(box.home, '.claude', 'settings.json')), false);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('plain init writes Claude Code hooks to ~/.claude/settings.json, the file Claude Code reads', () => {
  const box = sandbox();
  try {
    runInit(box, []);
    assert.equal(hasPreToolUse(path.join(box.home, '.claude', 'settings.json')), true);
    assert.equal(hasPreToolUse(path.join(box.home, '.claude', 'settings.local.json')), false);
    assert.equal(hasPreToolUse(path.join(box.repo, '.claude', 'settings.json')), false);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('re-running init moves ThumbGate hooks out of the unread ~/.claude/settings.local.json and keeps other hooks', () => {
  const box = sandbox();
  try {
    const legacy = path.join(box.home, '.claude', 'settings.local.json');
    fs.writeFileSync(legacy, JSON.stringify({
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        PreToolUse: [
          { matcher: '.*', hooks: [{ type: 'command', command: 'node "/old/thumbgate/bin/cli.js" gate-check' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] },
        ],
      },
    }));
    runInit(box, []);
    const after = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    assert.deepEqual(after.permissions, { allow: ['Bash(ls)'] });
    assert.equal(after.hooks.PreToolUse.length, 1);
    assert.equal(after.hooks.PreToolUse[0].hooks[0].command, 'my-own-hook.sh');
    assert.equal(hasPreToolUse(path.join(box.home, '.claude', 'settings.json')), true);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('init --agent antigravity --project writes <repo>/.agents/hooks.json and touches nothing under ~/.gemini or ~/.thumbgate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-init-project-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  try {
    const projectHooks = path.join(repo, '.agents', 'hooks.json');
    const existingOther = { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] };
    fs.mkdirSync(path.dirname(projectHooks), { recursive: true });
    fs.writeFileSync(projectHooks, JSON.stringify({ 'my-linter': existingOther }, null, 2));

    // --dry-run writes nothing anywhere.
    execFileSync(process.execPath, [CLI, 'init', '--agent', 'antigravity', '--project', '--dry-run'], {
      cwd: repo, env, stdio: 'pipe', timeout: 120000,
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(projectHooks, 'utf8')), { 'my-linter': existingOther });
    assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
    assert.equal(fs.existsSync(path.join(home, '.thumbgate')), false);

    // Real init --agent antigravity --project writes workspace .agents/hooks.json and preserves other entries.
    execFileSync(process.execPath, [CLI, 'init', '--agent', 'antigravity', '--project'], {
      cwd: repo, env, stdio: 'pipe', timeout: 120000,
    });
    const written = JSON.parse(fs.readFileSync(projectHooks, 'utf8'));
    assert.deepEqual(written['my-linter'], existingOther);
    assert.equal(written.thumbgate.PreToolUse[0].matcher, '*');
    assert.equal(written.thumbgate.PreToolUse[0].hooks[0].command, 'thumbgate gate-check');
    assert.equal(written.thumbgate.PreInvocation[0].command, 'thumbgate antigravity-notes');
    assert.equal(fs.existsSync(path.join(home, '.gemini')), false, 'must not touch ~/.gemini');
    assert.equal(fs.existsSync(path.join(home, '.thumbgate')), false, 'must not touch ~/.thumbgate');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('init --agent antigravity without --project keeps default user-level ~/.gemini/config/hooks.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-init-default-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1' };
  delete env.THUMBGATE_FEEDBACK_DIR;
  try {
    execFileSync(process.execPath, [CLI, 'init', '--agent', 'antigravity', '--wire-hooks'], {
      cwd: repo, env, stdio: 'pipe', timeout: 120000,
    });
    const userHooks = path.join(home, '.gemini', 'config', 'hooks.json');
    assert.equal(fs.existsSync(userHooks), true);
    assert.equal(fs.existsSync(path.join(repo, '.agents', 'hooks.json')), false);
    const parsed = JSON.parse(fs.readFileSync(userHooks, 'utf8'));
    assert.match(parsed.thumbgate.PreToolUse[0].hooks[0].command, /gate-check/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
