'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { extractAffectedFiles, parseGitPathspec } = require('../scripts/gates-engine.js');

function git(repo, args) {
  execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'ignore', 'ignore'] });
}

// A repo with a large dirty tree, mirroring a checkout shared by several agents.
function makeDirtyRepo(noiseCount) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pathspec-'));
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git(repo, ['add', 'seed.txt']);
  git(repo, ['commit', '-m', 'init']);

  for (let i = 0; i < noiseCount; i++) {
    fs.writeFileSync(path.join(repo, `noise${i}.txt`), `dirty${i}\n`);
  }
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'a\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'b\n');
  return repo;
}

test('git add with an explicit pathspec reports only the declared paths', () => {
  const repo = makeDirtyRepo(200);
  const { files } = extractAffectedFiles('Bash', {
    command: 'git add -- src/a.js src/b.js',
    cwd: repo,
  });
  assert.deepEqual(files.sort(), ['src/a.js', 'src/b.js']);
});

test('git add pathspec scope is unaffected by unrelated dirty files', () => {
  const small = extractAffectedFiles('Bash', {
    command: 'git add src/a.js',
    cwd: makeDirtyRepo(10),
  });
  const large = extractAffectedFiles('Bash', {
    command: 'git add src/a.js',
    cwd: makeDirtyRepo(500),
  });
  assert.deepEqual(small.files, ['src/a.js']);
  assert.deepEqual(large.files, ['src/a.js'], 'working-tree size must not change the declared scope');
});

test('git add with a directory pathspec reports files under that directory only', () => {
  const repo = makeDirtyRepo(50);
  const { files } = extractAffectedFiles('Bash', { command: 'git add src/', cwd: repo });
  assert.deepEqual(files.sort(), ['src/a.js', 'src/b.js']);
});

test('broad git add still reports the whole working tree', () => {
  const repo = makeDirtyRepo(20);
  for (const command of ['git add .', 'git add -A', 'git add -u']) {
    const { files } = extractAffectedFiles('Bash', { command, cwd: repo });
    assert.ok(files.length > 20, `${command} must keep full-tree scope (got ${files.length})`);
  }
});

test('compound commands only contribute the add pathspec', () => {
  const repo = makeDirtyRepo(30);
  const { files } = extractAffectedFiles('Bash', {
    command: 'git add src/a.js && echo done',
    cwd: repo,
  });
  assert.deepEqual(files, ['src/a.js']);
});

test('unresolvable pathspecs stay conservative', () => {
  for (const command of ['git add "$FILES"', 'git add src/*.js', 'git add -p src/a.js']) {
    assert.equal(parseGitPathspec(command, 'add').broad, true, `${command} must be treated as broad`);
  }
});

test('flag values and prefixes do not leak into the pathspec', () => {
  const repo = makeDirtyRepo(30);
  for (const command of [
    `cd ${repo} && git add src/a.js`,
    'git add --chmod=+x src/a.js',
    'git add "src/a.js"',
  ]) {
    const { files } = extractAffectedFiles('Bash', { command, cwd: repo });
    assert.deepEqual(files, ['src/a.js'], command);
  }
});

test('multiple explicit paths are all reported', () => {
  const repo = makeDirtyRepo(30);
  const { files } = extractAffectedFiles('Bash', {
    command: 'git add src/a.js noise0.txt',
    cwd: repo,
  });
  assert.deepEqual(files.sort(), ['noise0.txt', 'src/a.js']);
});

// This previously returned [] — global options between `git` and the subcommand defeated the
// detection regex, so the scope gates saw no files and raised no violation. Now canonicalized.
// Full bypass coverage lives in tests/git-global-option-bypass.test.js.
test('git -C form is detected and scoped', () => {
  const repo = makeDirtyRepo(10);
  const { files } = extractAffectedFiles('Bash', {
    command: `git -C ${repo} add src/a.js`,
    cwd: repo,
  });
  assert.deepEqual(files, ['src/a.js']);
});

// js/polynomial-redos: stripping trailing slashes with /\/+$/ backtracks polynomially on a
// long run of slashes. The pathspec comes straight off the pending command, so stalling the
// gate is itself a way to defeat it.
test('a pathological pathspec does not stall the gate', () => {
  const repo = makeDirtyRepo(5);
  const evil = `a${'/'.repeat(200000)}x`;
  const started = Date.now();
  extractAffectedFiles('Bash', { command: `git add -- ${evil}`, cwd: repo });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `pathspec scoping took ${elapsed}ms — expected linear-time handling`);
});

test('trailing slashes are stripped from directory pathspecs', () => {
  const repo = makeDirtyRepo(20);
  const { files } = extractAffectedFiles('Bash', { command: 'git add src///', cwd: repo });
  assert.deepEqual(files.sort(), ['src/a.js', 'src/b.js']);
});

test('quoted paths with spaces are parsed as a single pathspec', () => {
  const parsed = parseGitPathspec('git add -- "my dir/file.js"', 'add');
  assert.equal(parsed.broad, false);
  assert.deepEqual(parsed.paths, ['my dir/file.js']);
});

test('git commit narrows to an explicit pathspec after --', () => {
  const repo = makeDirtyRepo(40);
  git(repo, ['add', 'src/a.js', 'src/b.js']);
  const scoped = extractAffectedFiles('Bash', {
    command: 'git commit -m "msg" -- src/a.js',
    cwd: repo,
  });
  assert.deepEqual(scoped.files, ['src/a.js']);

  // Without a pathspec the staged set still defines the scope.
  const staged = extractAffectedFiles('Bash', { command: 'git commit -m "msg"', cwd: repo });
  assert.deepEqual(staged.files.sort(), ['src/a.js', 'src/b.js']);
});

test('a commit message containing a path is not treated as a pathspec', () => {
  const repo = makeDirtyRepo(10);
  git(repo, ['add', 'src/a.js']);
  const { files } = extractAffectedFiles('Bash', {
    command: 'git commit -m "refactor src/b.js handling"',
    cwd: repo,
  });
  assert.deepEqual(files, ['src/a.js']);
});

// ---------------------------------------------------------------------------
// P1 findings raised on PR #3036 by chatgpt-codex-connector and greptile-apps,
// both of which ran executable repros against real git. All five were real.
// ---------------------------------------------------------------------------

function makeRepoWithTree() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p1-'));
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'test']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'my dir'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'root.txt'), 'r\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'a\n');
  fs.writeFileSync(path.join(repo, 'my dir', 'file.js'), 'm\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'root.txt'), 'r2\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'a2\n');
  fs.writeFileSync(path.join(repo, 'my dir', 'file.js'), 'm2\n');
  return repo;
}

// A pathspec is relative to the SHELL's cwd, not the repo root. With cwd=/repo/src,
// `git add a.js` stages src/a.js — reporting `a.js` made the gates evaluate the wrong path,
// so a protected src/a.js change could pass.
test('P1: pathspec resolves against the command working directory', () => {
  const repo = makeRepoWithTree();
  const { files } = extractAffectedFiles('Bash', {
    command: 'git add a.js',
    cwd: path.join(repo, 'src'),
  });
  assert.deepEqual(files, ['src/a.js']);
});

test('P1: a leading cd is followed when resolving the pathspec', () => {
  const repo = makeRepoWithTree();
  const { files } = extractAffectedFiles('Bash', { command: 'cd src && git add a.js', cwd: repo });
  assert.deepEqual(files, ['src/a.js']);
});

// gitglossary(7): an exclude-only pathspec applies as though no pathspec were supplied, so
// `git add ':(exclude)root.txt'` stages everything else. Treating the magic as a literal
// filename let it evade task-scope and protected-file checks entirely.
test('P1: git pathspec magic falls back to broad scope', () => {
  const repo = makeRepoWithTree();
  for (const command of [
    "git add ':(exclude)root.txt'",
    'git add :(icase)README',
    'git add :!root.txt',
    'git add :/',
  ]) {
    assert.equal(parseGitPathspec(command, 'add').broad, true, command);
  }
  const { files } = extractAffectedFiles('Bash', {
    command: "git add ':(exclude)root.txt'",
    cwd: repo,
  });
  assert.ok(files.length >= 3, `exclude-only magic must widen scope, got ${JSON.stringify(files)}`);
});

// `git add my\ dir/file.js` — the tokenizer kept the backslash and split at the escaped
// space, producing two fictional paths.
test('P1: backslash-escaped spaces stay one pathspec', () => {
  const repo = makeRepoWithTree();
  const { files } = extractAffectedFiles('Bash', {
    command: 'git add my\\ dir/file.js',
    cwd: repo,
  });
  assert.deepEqual(files, ['my dir/file.js']);
});

// `git commit -- <pathspec>` commits tracked files straight from the WORKING TREE. Filtering
// only the cached diff dropped exactly those files.
test('P1: commit pathspec includes unstaged tracked modifications', () => {
  const repo = makeRepoWithTree();
  git(repo, ['add', 'root.txt']);            // root.txt staged; src/a.js modified but not staged
  const scoped = extractAffectedFiles('Bash', {
    command: 'git commit -m x -- src/a.js',
    cwd: repo,
  });
  assert.deepEqual(scoped.files, ['src/a.js'], 'git commits src/a.js from the working tree');

  const staged = extractAffectedFiles('Bash', { command: 'git commit -m x', cwd: repo });
  assert.deepEqual(staged.files, ['root.txt'], 'no pathspec still means the staged set');
});

// An unresolvable `cd` makes every later relative pathspec meaningless. Resolving it against
// the ORIGINAL directory would silently produce a wrong path — the same guess-instead-of-widen
// mistake that let pathspec magic evade scope checks. Found while edge-casing the cd handling.
test('an unresolvable cd widens scope instead of guessing', () => {
  const repo = makeDirtyRepo(30);
  for (const command of ['cd s*c && git add a.js', 'cd $DIR && git add a.js']) {
    const { files } = extractAffectedFiles('Bash', { command, cwd: repo });
    assert.ok(files.length > 20, `${command} must widen (got ${files.length} files)`);
  }
});

test('a resolvable cd still narrows precisely', () => {
  const repo = makeDirtyRepo(30);
  const { files } = extractAffectedFiles('Bash', { command: 'cd src && git add a.js', cwd: repo });
  assert.deepEqual(files, ['src/a.js']);
});

// Second js/polynomial-redos in this PR, same class as the trailing-slash one: the original
// `cd` matcher used /^cd\s+(?:--\s+)?(.+)$/, whose adjacent \s+ groups backtrack polynomially
// on `cd\t\t\t…`. The command comes straight off the pending tool call, so stalling here
// stalls the gate. Parsing is now linear.
test('a pathological cd does not stall the gate', () => {
  const repo = makeDirtyRepo(5);
  const evil = `cd${'\t'.repeat(200000)}x && git add a.js`;
  const started = Date.now();
  extractAffectedFiles('Bash', { command: evil, cwd: repo });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `cd parsing took ${elapsed}ms — expected linear-time handling`);
});

test('cd parsing still handles its real forms', () => {
  const repo = makeDirtyRepo(30);
  const narrow = [
    'cd src && git add a.js',
    'cd -- src && git add a.js',
    'cd\tsrc && git add a.js',
  ];
  for (const command of narrow) {
    assert.deepEqual(extractAffectedFiles('Bash', { command, cwd: repo }).files, ['src/a.js'], command);
  }
  // `cdfoo` is a different command, not `cd` — the pathspec stays repo-relative.
  assert.deepEqual(
    extractAffectedFiles('Bash', { command: 'cdfoo && git add src/a.js', cwd: repo }).files,
    ['src/a.js'],
  );
});

test('git -C a foreign worktree does not count the hook cwd dirty tree (#3522)', () => {
  const hookCwd = makeDirtyRepo(40);
  const target = makeDirtyRepo(0);
  fs.mkdirSync(path.join(target, 'Handoffs'), { recursive: true });
  fs.writeFileSync(path.join(target, 'Handoffs', 'note.md'), 'one file\n');
  git(target, ['add', 'Handoffs/note.md']);

  const previous = process.cwd();
  process.chdir(hookCwd);
  try {
    const commit = extractAffectedFiles('Bash', {
      command: `git -C ${target} commit -m vault-handoff`,
    });
    assert.deepEqual(commit.files, ['Handoffs/note.md']);
    assert.equal(fs.realpathSync(commit.repoRoot), fs.realpathSync(target));

    const viaCd = extractAffectedFiles('Bash', {
      command: `cd ${target} && git commit -m vault-handoff`,
    });
    assert.deepEqual(viaCd.files, ['Handoffs/note.md']);
  } finally {
    process.chdir(previous);
  }
});

test('a leading cd into another checkout names its files relative to that checkout', () => {
  const repo = makeDirtyRepo(0);
  const other = makeDirtyRepo(0);
  for (const target of [other, path.join(os.tmpdir(), 'tg-missing-checkout-xyz')]) {
    const { files } = extractAffectedFiles('Bash', {
      command: `cd ${target}\ngit add .gitignore README.md`,
      cwd: repo,
    });
    assert.deepStrictEqual(files.sort(), ['.gitignore', 'README.md']);
  }
  const back = extractAffectedFiles('Bash', { command: `cd ${path.dirname(repo)} && git add ${path.basename(repo)}/src/a.js`, cwd: repo });
  assert.deepStrictEqual(back.files, ['src/a.js']);
});
