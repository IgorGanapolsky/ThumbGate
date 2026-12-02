'use strict';

// #5622 (2 Dec 2026): a clean commit from a git worktree under macOS /private/tmp was refused as "Commit scan
// incomplete". /private/tmp is reached through the /tmp symlink, so these tests put the worktree behind a symlink
// the same way. The fake key is assembled at run time so this file holds no secret-shaped literal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { scanStagedForCommit, git } = require('../scripts/staged-secret-gate');

const FAKE_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');

function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wt-scan-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const run = (args, cwd = repo) => cp.execFileSync('git', args, { cwd, stdio: 'pipe' });
  run(['init', '-q']);
  run(['config', 'user.email', 'test@example.invalid']);
  run(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  run(['add', 'a.txt']);
  run(['commit', '-q', '-m', 'init']);
  // private/tmp -> tmp, like macOS: the worktree is created and used through the symlinked path.
  fs.mkdirSync(path.join(root, 'tmp'));
  fs.mkdirSync(path.join(root, 'private'));
  fs.symlinkSync(path.join(root, 'tmp'), path.join(root, 'private', 'tmp'));
  const wt = path.join(root, 'private', 'tmp', 'wt');
  run(['worktree', 'add', '-q', wt, '-b', 'side']);
  return { root, repo, wt, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a clean commit from a worktree under a symlinked /private/tmp passes the scan', () => {
  const w = world();
  try {
    fs.appendFileSync(path.join(w.wt, 'a.txt'), 'two\n');
    cp.execFileSync('git', ['add', 'a.txt'], { cwd: w.wt });
    for (const [cwd, command] of [
      [w.wt, 'git commit -m "clean change"'],
      [w.repo, `cd ${w.wt} && git commit -m "clean change"`],
      [w.repo, `git -C ${w.wt} commit -m "clean change"`],
      [w.wt, 'git add -A && git commit -m "clean change"'],
    ]) {
      assert.equal(scanStagedForCommit('Bash', { command }, cwd), null, command);
    }
  } finally { w.done(); }
});

test('a planted fake key in the same worktree is still refused', () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, 'config.js'), `module.exports = { key: '${FAKE_KEY}' };\n`);
    cp.execFileSync('git', ['add', 'config.js'], { cwd: w.wt });
    const res = scanStagedForCommit('Bash', { command: 'git commit -m "add config"' }, w.wt);
    assert.ok(res && res.detected);
    assert.ok(res.findings.some((f) => f.id !== 'staged_scan_incomplete' && f.path === 'config.js'));
    assert.ok(!res.findings.some((f) => f.id === 'staged_scan_incomplete'));
  } finally { w.done(); }
});

function fakeSpawn(behaviour) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ args, opts });
    return behaviour(args, opts, calls.length);
  };
  return { spawn, calls };
}

test('git that cannot start is still incomplete (a chained command may create the folder), and the reason says why', () => {
  const enoent = fakeSpawn(() => ({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }));
  const res = git(['diff', '--cached'], path.join(os.tmpdir(), 'tg-missing-folder-5622'), { spawn: enoent.spawn });
  assert.equal(res.incomplete, true);
  assert.match(res.cause, /ENOENT/);
  assert.match(res.cause, /folder missing/);
});

test('the scan turns off the file-system monitor and takes no optional locks', () => {
  const seen = fakeSpawn(() => ({ status: 0, stdout: '' }));
  git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn });
  assert.ok(seen.calls[0].args.includes('core.fsmonitor=false'));
  assert.equal(seen.calls[0].opts.env.GIT_OPTIONAL_LOCKS, '0');
  assert.ok(seen.calls[0].opts.timeout <= 20000);
});

test('a real time out is still incomplete, names its cause, and does not advise splitting the commit', () => {
  const w = world();
  try {
    fs.appendFileSync(path.join(w.wt, 'a.txt'), 'two\n');
    cp.execFileSync('git', ['add', 'a.txt'], { cwd: w.wt });
    const timedOut = fakeSpawn(() => ({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }));
    const res = git(['diff', '--cached'], w.wt, { spawn: timedOut.spawn });
    assert.equal(res.incomplete, true);
    assert.match(res.cause, /ran out of time: ETIMEDOUT, \d+ ms, git diff, folder exists/);
    // Through the real scan with a 1 s budget already spent: incomplete, with retry advice.
    const prev = process.env.THUMBGATE_COMMIT_SCAN_MS;
    process.env.THUMBGATE_COMMIT_SCAN_MS = '1000';
    try {
      const full = scanStagedForCommit('Bash', { command: 'git commit -m x' }, w.wt);
      if (full) assert.doesNotMatch(full.findings.find((f) => f.id === 'staged_scan_incomplete').reason, /smaller parts/);
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_COMMIT_SCAN_MS; else process.env.THUMBGATE_COMMIT_SCAN_MS = prev;
    }
  } finally { w.done(); }
});
