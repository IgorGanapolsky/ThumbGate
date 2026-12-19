'use strict';

// Cover for the enforcement provenance check.
//
// The check exists because a guard installed from a CLOSED, unmerged pull
// request enforced globally for two days undetected. The first version of the
// check missed it: the hook command wrapped its path in double quotes and the
// extractor only matched whitespace-delimited paths. A provenance check with a
// blind spot over the exact case it was written for is worse than none, so the
// quoting forms are pinned here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  scriptPathsFrom,
  collectHooks,
  resolvePath,
  trackedOnDefaultBranch,
  audit,
} = require('../scripts/enforcement-provenance-check.js');

test('script paths are extracted regardless of quoting', () => {
  const cases = [
    ['node /opt/a/guard.js', '/opt/a/guard.js'],
    ['node "/opt/a/guard.js"', '/opt/a/guard.js'],
    ["node '/opt/a/guard.js'", '/opt/a/guard.js'],
    ['bash scripts/verify.sh', 'scripts/verify.sh'],
    ['env FLAG=1 node "/opt/a/guard.js"', '/opt/a/guard.js'],
    ['node ~/.runtime/bin/guard.js', '~/.runtime/bin/guard.js'],
  ];
  for (const [command, expected] of cases) {
    assert.ok(
      scriptPathsFrom(command).includes(expected),
      `failed to extract ${expected} from: ${command}`,
    );
  }
});

test('a command with no script reference yields nothing', () => {
  assert.deepEqual(scriptPathsFrom('echo hello'), []);
  assert.deepEqual(scriptPathsFrom(''), []);
  assert.deepEqual(scriptPathsFrom(undefined), []);
});

test('hooks are collected across every event with matcher and command', () => {
  const settings = {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node "/x/g.js"' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'bash s/t.sh' }] }],
    },
  };
  const found = collectHooks(settings);
  assert.equal(found.length, 2);
  assert.equal(found[0].event, 'PreToolUse');
  assert.equal(found[0].matcher, '.*');
  assert.equal(found[1].matcher, '(any)');
});

test('malformed settings do not throw', () => {
  assert.deepEqual(collectHooks(null), []);
  assert.deepEqual(collectHooks({}), []);
  assert.deepEqual(collectHooks({ hooks: { PreToolUse: [] } }), []);
});

test('a path outside the repository is never considered reviewed', () => {
  const outside = path.join(os.tmpdir(), 'definitely-outside-the-repo.js');
  assert.equal(
    trackedOnDefaultBranch(process.cwd(), outside, 'origin/main'),
    false,
    'files outside the repository cannot be on the default branch',
  );
});

test('a file tracked on the default branch is considered reviewed', () => {
  const tracked = path.join(process.cwd(), 'package.json');
  assert.ok(fs.existsSync(tracked));
  assert.equal(trackedOnDefaultBranch(process.cwd(), tracked, 'origin/main'), true);
});

test('home-relative paths resolve against the home directory', () => {
  assert.equal(resolvePath('~/a/b.js', '/repo'), path.join(os.homedir(), 'a/b.js'));
  assert.equal(resolvePath('s/t.js', '/repo'), path.join('/repo', 's/t.js'));
  assert.equal(resolvePath('/abs/t.js', '/repo'), '/abs/t.js');
});

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-provenance-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: repo, stdio: 'ignore' });
  git('init');
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, 'guard.js'), '// approved fixture\n');
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ command: 'node guard.js' }] }] },
  }));
  git('add', 'guard.js');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture');
  return repo;
}

test('audit verifies the bytes of a configured script, not just its name', (t) => {
  const repo = fixture(t);
  const clean = audit(repo, 'HEAD', { home: repo });
  assert.equal(clean.verified, 1);
  assert.deepEqual(clean.problems, []);
  fs.writeFileSync(path.join(repo, 'guard.js'), '// different fixture bytes\n');
  const changed = audit(repo, 'HEAD', { home: repo });
  assert.equal(changed.verified, 0);
  assert.equal(changed.problems.length, 1);
  assert.match(changed.problems[0].why, /differs from/);
});

test('an unresolved reference revision and zero inspected scripts are not a pass', (t) => {
  const repo = fixture(t);
  const cli = path.resolve(__dirname, '../scripts/enforcement-provenance-check.js');
  function run(ref) {
    return require('node:child_process').spawnSync(process.execPath, [cli], {
      cwd: repo, env: { ...process.env, HOME: repo, THUMBGATE_DEFAULT_BRANCH: ref }, encoding: 'utf8',
    });
  }
  assert.equal(run('HEAD').status, 0);
  const missing = run('refs/heads/not-present');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /could not resolve/i);
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{}');
  const empty = run('HEAD');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no script references/i);
});

test('a symlink is not direct evidence of the reviewed script bytes', (t) => {
  const repo = fixture(t);
  fs.renameSync(path.join(repo, 'guard.js'), path.join(repo, 'other.js'));
  fs.symlinkSync('other.js', path.join(repo, 'guard.js'));
  const result = audit(repo, 'HEAD', { home: repo });
  assert.equal(result.verified, 0);
  assert.match(result.problems[0].why, /not a regular in-repository file/i);
});
