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

const { scanStagedForCommit, git, incompleteReason, scanBudgetMs } = require('../scripts/staged-secret-gate');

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
  git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 0, deadline: 20000 });
  assert.ok(seen.calls[0].args.includes('core.fsmonitor=false'));
  assert.equal(seen.calls[0].opts.env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(seen.calls[0].opts.timeout, 10000, 'one call still stops at 10 s (Cursor allows a hook 10 s)');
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
    assert.doesNotMatch(incompleteReason([res.cause]), /smaller parts/);
  } finally { w.done(); }
});

test('the scan shares one time budget: each call gets the time left, and a spent budget is incomplete', () => {
  const seen = fakeSpawn(() => ({ status: 0, stdout: '' }));
  git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 10000, deadline: 17000 });
  assert.equal(seen.calls[0].opts.timeout, 7000, 'a later call gets only what is left');
  const spent = git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 17000, deadline: 17000 });
  assert.equal(seen.calls.length, 1, 'git is not started once the budget is spent');
  assert.equal(spent.incomplete, true);
  assert.match(spent.cause, /scan time budget of [\d.]+ s used up/);
  assert.doesNotMatch(incompleteReason([spent.cause]), /smaller parts/);
  assert.match(incompleteReason(['over 500 untracked files']), /smaller parts/);
  assert.match(incompleteReason(['a.bin is over 16 MB', spent.cause]), /a\.bin is over 16 MB; scan time budget/, 'every cause is named');
  const missing = incompleteReason(['git stopped: ENOENT, 1 ms, git diff, folder missing (/x/~a/repo)']);
  assert.match(missing, /literal path/);
  assert.doesNotMatch(missing, /retry it/, 'a retry cannot help a folder the shell has to expand');
});

test('the budget setting stays under the host hook time-out', () => {
  assert.equal(scanBudgetMs({}), 20000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '30000' }), 30000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '120000' }), 50000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '5' }), 20000);
});

test('a lone commit into a shell-expanded folder (~user, glob, braces) is not skipped as missing', () => {
  const w = world();
  try {
    for (const operand of ['~nobody-tg/repo', `${w.root}/private/tmp/w*`, `${w.root}/private/tmp/{wt}`]) {
      const res = scanStagedForCommit('Bash', { command: `git -C ${operand} commit -m x` }, w.repo);
      assert.ok(res && res.findings.some((f) => f.id === 'staged_scan_incomplete'), operand);
    }
    // A plain missing folder in a lone commit still fails by itself and is not refused.
    assert.equal(scanStagedForCommit('Bash', { command: `git -C ${w.root}/nope commit -m x` }, w.repo), null);
  } finally { w.done(); }
});

test('scanStagedForCommit shares the budget across its git calls (a slow git uses it up)', (t) => {
  const w = world();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slow-git-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 2\n');
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const saved = { PATH: process.env.PATH, MS: process.env.THUMBGATE_COMMIT_SCAN_MS };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.THUMBGATE_COMMIT_SCAN_MS = '1000';
  try {
    const started = Date.now();
    const res = scanStagedForCommit('Bash', { command: 'git commit -a -m x' }, w.wt);
    const reason = res.findings.find((f) => f.id === 'staged_scan_incomplete').reason;
    // The first call (rev-parse in baseTree) times out and its cause is dropped (listed in the doc's Risks).
    assert.match(reason, /scan time budget of 1 s used up/, 'later calls find the budget spent instead of getting their own');
    assert.ok(Date.now() - started < 3000, 'the whole scan stays near the 1 s budget');
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.MS === undefined) delete process.env.THUMBGATE_COMMIT_SCAN_MS; else process.env.THUMBGATE_COMMIT_SCAN_MS = saved.MS;
    w.done();
  }
});

// Final readiness review: a full output buffer (ENOBUFS) is a size cause, and the combined message keeps both parts.
test('a full git output buffer gets "smaller parts" advice', () => {
  const full = fakeSpawn(() => ({ error: Object.assign(new Error('buffer'), { code: 'ENOBUFS' }) }));
  const res = git(['diff', '--cached'], process.cwd(), { spawn: full.spawn, now: () => 0, deadline: 20000 });
  assert.match(res.cause, /^over 16 MB of changes: ENOBUFS/);
  assert.match(incompleteReason([res.cause]), /smaller parts/);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: 'abc' }), 20000);
});

test('a found secret plus an unfinished scan keeps the secret advice and adds the cause', () => {
  const { buildSecretGuardResult } = require('../scripts/gates-engine');
  const res = buildSecretGuardResult({ findings: [
    { id: 'aws_access_key', label: 'AWS access key', source: 'staged-commit', path: 'config.js' },
    { id: 'staged_scan_incomplete', label: 'Commit scan incomplete', source: 'staged-commit', path: null, reason: incompleteReason(['scan time budget of 20 s used up']) },
  ] }, { toolName: 'Bash', toolInput: { command: 'git commit -m x' } });
  assert.match(res.message, /^Blocked because the action appears to expose secret material/);
  assert.match(res.message, /Remove the value/);
  assert.match(res.message, /could not finish checking this commit for secrets/);
});
