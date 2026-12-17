'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

// gates-engine destructures execFileSync when it loads, so the spy goes in before the first require.
const spawned = [];
const originalExecFileSync = childProcess.execFileSync;
childProcess.execFileSync = function spy(binary, ...rest) {
  spawned.push(binary);
  return originalExecFileSync.call(this, binary, ...rest);
};
const { resolveRepoRoot, computeExecutableHash } = require('../scripts/gates-engine');
childProcess.execFileSync = originalExecFileSync;

function countSpawns(binary, fn) {
  const before = spawned.filter((b) => b === binary).length;
  fn();
  return spawned.filter((b) => b === binary).length - before;
}

test('resolveRepoRoot resolves standard repos without spawning git and notices a new repository', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-root-cache-')));
  const nested = path.join(dir, 'pkg');
  fs.mkdirSync(nested);
  childProcess.execFileSync('git', ['init', '-q'], { cwd: dir });
  assert.equal(countSpawns('git', () => assert.equal(resolveRepoRoot({ cwd: nested }), dir)), 0, 'pure-fs fast path avoids spawning git');
  const spawns = countSpawns('git', () => {
    for (let i = 0; i < 10; i += 1) assert.equal(resolveRepoRoot({ cwd: nested }), dir);
  });
  assert.equal(spawns, 0, 'repeat lookups must come from the cache');

  // A nested repository changes the answer; the stamp must catch it.
  childProcess.execFileSync('git', ['init', '-q'], { cwd: nested });
  assert.equal(resolveRepoRoot({ cwd: nested }), nested);
});

test('outside any git repository a hook spawns no git at all (scorecard bar 7, 2 Dec 2026)', () => {
  // On the owner's Mac each gate-check from a folder with no .git spawned git five times (about 110 ms).
  const { resolveLocalProject, outsideAnyRepo } = require('../scripts/project-identity');
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
  // Use the first temp root that really is outside every repository.
  const base = [os.tmpdir(), '/tmp', '/var/tmp'].find((d) => { try { return fs.statSync(d).isDirectory() && outsideAnyRepo(d); } catch { return false; } });
  if (!base) Object.entries(saved).forEach(([k, v]) => { if (v !== undefined) process.env[k] = v; });
  assert.ok(base, 'needs a temp folder outside every git repository (os.tmpdir(), /tmp or /var/tmp)');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'tg-no-repo-')));
  try {
    let identity;
    const prev = process.cwd();
    process.chdir(dir); // resolveRepoRoot also tries process.cwd()
    try {
      assert.equal(countSpawns('git', () => {
        assert.equal(resolveRepoRoot({ cwd: dir }), null);
        identity = resolveLocalProject(dir);
      }), 0, 'no git spawns outside a repository');
    } finally { process.chdir(prev); }
    assert.equal(identity.identitySource, 'local');
    assert.match(identity.projectKey, /^local_/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  }
});

test('the no-git fast path still finds a repository through a symlink and a bare repository (PR 5560 review)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-link-')));
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    childProcess.execFileSync('git', ['init', '-q'], { cwd: repo });
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    const link = path.join(outside, 'link');
    fs.symlinkSync(path.join(repo, 'src'), link);
    const { outsideAnyRepo } = require('../scripts/project-identity');
    assert.equal(outsideAnyRepo(link), false, 'a symlink into a repo is judged by its target');
    assert.equal(resolveRepoRoot({ cwd: link }), repo);
    const bare = path.join(root, 'bare.git');
    childProcess.execFileSync('git', ['init', '-q', '--bare', bare]);
    assert.equal(outsideAnyRepo(bare), false, 'a bare repository is a repository');
    if (!fs.existsSync(path.join(path.dirname(root), '.git'))) assert.equal(outsideAnyRepo(outside), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('computeExecutableHash finds commands on PATH without spawning which', () => {
  let hash;
  assert.equal(countSpawns('which', () => { hash = computeExecutableHash('node --version'); }), 0);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(computeExecutableHash('__nonexistent_binary_xyz_123__'), null);
});

test('interventionPolicyStale retrains when the model is missing or old, not on every event', () => {
  const { interventionPolicyStale } = require('../scripts/audit-trail');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-policy-stale-'));
  assert.equal(interventionPolicyStale(dir), true, 'missing model trains right away');
  const model = path.join(dir, 'intervention-policy.json');
  fs.writeFileSync(model, '{}');
  assert.equal(interventionPolicyStale(dir), false, 'fresh model is reused');
  assert.equal(interventionPolicyStale(dir, Date.now() + 6 * 60 * 1000), true, 'old model retrains');
  const saved = process.env.THUMBGATE_POLICY_RETRAIN_MS;
  process.env.THUMBGATE_POLICY_RETRAIN_MS = '0';
  try {
    assert.equal(interventionPolicyStale(dir), true, '0 restores retrain-on-every-event');
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_POLICY_RETRAIN_MS; else process.env.THUMBGATE_POLICY_RETRAIN_MS = saved;
  }
});

test('project identity is reused from the disk cache by a new process', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-home-'));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-repo-')));
  childProcess.execFileSync('git', ['init', '-q'], { cwd: repo });
  childProcess.execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/identity-cache.git'], { cwd: repo });
  const script = `
    const cp = require('node:child_process');
    const orig = cp.execFileSync; let n = 0;
    cp.execFileSync = function (b, ...r) { if (b === 'git') n += 1; return orig.call(this, b, ...r); };
    const { resolveLocalProject } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'project-identity'))});
    const id = resolveLocalProject(${JSON.stringify(repo)}, { machineId: 'test' });
    process.stdout.write(JSON.stringify({ n, key: id.projectKey }));
  `;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const first = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  const second = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.ok(first.n > 0);
  assert.equal(second.n, 0, 'second process must not spawn git');
  assert.equal(second.key, first.key);

  // Changing the remote changes the stamp, so the cache is not served.
  childProcess.execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/example/other.git'], { cwd: repo });
  const third = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.ok(third.n > 0);
  assert.notEqual(third.key, first.key);
});

test('project identity is not persisted when git config uses an include', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-inc-home-'));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-inc-repo-')));
  childProcess.execFileSync('git', ['init', '-q'], { cwd: repo });
  const included = path.join(repo, 'remote.inc');
  fs.writeFileSync(included, '[remote "origin"]\n\turl = https://github.com/example/first.git\n');
  childProcess.execFileSync('git', ['config', 'include.path', included], { cwd: repo });
  const script = `
    const { resolveLocalProject } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'project-identity'))});
    process.stdout.write(resolveLocalProject(${JSON.stringify(repo)}, { machineId: 'test' }).projectName);
  `;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const first = childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  fs.writeFileSync(included, '[remote "origin"]\n\turl = https://github.com/example/second.git\n');
  const second = childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.notEqual(first, second, 'an included remote change must not be served from the disk cache');
});

test('git file lists are not reused across evaluations', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-staged-')));
  childProcess.execFileSync('git', ['init', '-q'], { cwd: dir });
  const { extractAffectedFiles } = require('../scripts/gates-engine');
  const input = { command: 'git commit -m x', cwd: dir };
  assert.deepEqual(extractAffectedFiles('Bash', input).files, []);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'policy\n');
  childProcess.execFileSync('git', ['add', 'AGENTS.md'], { cwd: dir });
  assert.ok(extractAffectedFiles('Bash', input).files.some((f) => f.endsWith('AGENTS.md')), 'newly staged file must be seen');
});

test('project identity is reused across processes with static includeIf and invalidates on included-file edits', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-incif-home-'));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-identity-incif-repo-')));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  childProcess.execFileSync('git', ['init', '-q'], { cwd: repo });
  childProcess.execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/incif-repo.git'], { cwd: repo });
  const incWork = path.join(home, '.gitconfig-work');
  fs.writeFileSync(incWork, '[user]\n\tname = Example\n');
  fs.writeFileSync(
    path.join(home, '.gitconfig'),
    `[includeIf "gitdir:${repo}/"]\n\tpath = ~/.gitconfig-work\n[includeIf "hasconfig:remote.*.url:https://github.com/example/**"]\n\tpath = ~/.gitconfig-missing\n`
  );
  const script = `
    const cp = require('node:child_process');
    const orig = cp.execFileSync; let n = 0;
    cp.execFileSync = function (b, ...r) { if (b === 'git') n += 1; return orig.call(this, b, ...r); };
    const { resolveLocalProject } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'project-identity'))});
    const id = resolveLocalProject(${JSON.stringify(repo)}, { machineId: 'test' });
    process.stdout.write(JSON.stringify({ n, key: id.projectKey }));
  `;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const first = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  const second = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.ok(first.n > 0);
  assert.equal(second.n, 0, 'second process reuses disk cache even with gitdir/hasconfig includeIf');
  assert.equal(second.key, first.key);

  // Editing an included file invalidates the cache immediately (even same byte length).
  fs.writeFileSync(incWork, '[user]\n\tname = Changed\n');
  const third = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.ok(third.n > 0, 'editing an included config file invalidates the cache');

  // Dynamic onbranch: includeIf fails closed and never persists to disk cache.
  fs.writeFileSync(path.join(home, '.gitconfig'), '[includeIf "onbranch:main"]\n\tpath = ~/.gitconfig-work\n');
  const fourth = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  const fifth = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.ok(fourth.n > 0 && fifth.n > 0, 'onbranch includeIf fails closed without disk persistence');
});

test('evaluateOperationalIntegrity skipUnusedGitChecks avoids git spawns on non-publish calls while preserving publish blockers', (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-oi-fast-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  childProcess.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  childProcess.execFileSync('git', ['add', 'package.json'], { cwd: repo });
  childProcess.execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'init'], { cwd: repo });

  const script = `
    const cp = require('node:child_process');
    let n = 0;
    for (const fn of ['execFileSync', 'spawnSync']) {
      const orig = cp[fn];
      cp[fn] = function (...args) {
        if (String(args[0] || '').endsWith('git')) n += 1;
        return orig.apply(this, args);
      };
    }
    const { evaluateOperationalIntegrity } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'operational-integrity'))});
    const benign = evaluateOperationalIntegrity({ repoPath: ${JSON.stringify(repo)}, command: 'echo hello', changedFiles: [], skipUnusedGitChecks: true });
    const benignSpawns = n;
    const publish = evaluateOperationalIntegrity({ repoPath: ${JSON.stringify(repo)}, command: 'npm publish', changedFiles: [], skipUnusedGitChecks: true });
    process.stdout.write(JSON.stringify({ benignOk: benign.ok, benignSpawns, publishOk: publish.ok, publishBlockers: publish.blockers.map((b) => b.code) }));
  `;
  const res = JSON.parse(childProcess.execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
  assert.equal(res.benignOk, true);
  assert.equal(res.benignSpawns, 0, 'benign command with skipUnusedGitChecks must spawn 0 git processes');
  assert.equal(res.publishOk, false, 'publish command must still enforce governance blockers');
  assert.ok(res.publishBlockers.includes('missing_branch_governance'));
});

test('a copied platform UUID cache is not trusted on another machine (PR 5560 review)', () => {
  const { readPlatformUuidCache, writePlatformUuidCache } = require('../scripts/project-identity');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uuid-'));
  try {
    const file = path.join(dir, 'cache', 'platform-uuid');
    const uuid = '12345678-1234-1234-1234-123456789ABC';
    writePlatformUuidCache(file, uuid);
    assert.equal(readPlatformUuidCache(file), uuid, 'the machine that wrote it reads it back');
    // Same host name, same contents, different file: what a copy of ~/.thumbgate to another Mac looks like.
    const copy = path.join(dir, 'copy-platform-uuid');
    fs.copyFileSync(file, copy);
    assert.equal(fs.readFileSync(copy, 'utf8'), fs.readFileSync(file, 'utf8'));
    assert.equal(readPlatformUuidCache(copy), null, 'a copied cache misses, so ioreg is asked again');
    fs.writeFileSync(path.join(dir, 'bare'), uuid);
    assert.equal(readPlatformUuidCache(path.join(dir, 'bare')), null, 'an unbound cache is never trusted');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
