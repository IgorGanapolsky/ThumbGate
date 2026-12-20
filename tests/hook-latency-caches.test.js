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

// ---------------------------------------------------------------------------------------------
// Guardrail latency regression guards (Anthropic, "Reducing latency": measure first, then remove
// redundant work and keep slow loads off the fast path). The checks below are deterministic counts,
// so a loaded CI runner cannot flake them; the wall-clock ceiling is deliberately generous and only
// catches a large regression such as a new synchronous subprocess, network call or heavy import.
// ---------------------------------------------------------------------------------------------

function latencySandbox() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-latency-')));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (args) => childProcess.execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['-c', 'user.email=bench@example.com', '-c', 'user.name=bench', 'commit', '-q', '--allow-empty', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# bench\n');
  // A fresh install retrains the intervention policy on its first audit write, and that retraining loads the gates
  // engine. Seed a current policy so the trace shows only what the decision itself loads.
  fs.mkdirSync(path.join(repo, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.thumbgate', 'intervention-policy.json'), '{}\n');
  const preload = path.join(home, 'trace.cjs');
  fs.writeFileSync(preload, [
    "const cp = require('node:child_process');",
    "const fs = require('node:fs');",
    "let gitSpawns = 0;",
    "for (const fn of ['execFileSync', 'spawnSync', 'execSync', 'execFile', 'spawn', 'exec']) {",
    "  const orig = cp[fn];",
    "  cp[fn] = function (cmd, ...rest) { if (/(^|[\\\\/])git(\\.exe)?$/.test(String(cmd))) gitSpawns += 1; return orig.call(this, cmd, ...rest); };",
    "}",
    "process.on('exit', () => {",
    "  const loaded = Object.keys(require.cache).map((p) => p.replace(/\\\\/g, '/'));",
    "  fs.writeFileSync(process.env.TG_LATENCY_TRACE, JSON.stringify({ gitSpawns, gatesEngine: loaded.some((p) => p.endsWith('/scripts/gates-engine.js')), modules: loaded.length }));",
    "});",
  ].join('\n'));
  return { home, repo, preload };
}

function runTracedHook(box, args, payload) {
  const trace = path.join(box.home, `trace-${Math.random().toString(16).slice(2)}.json`);
  const env = {
    ...process.env,
    HOME: box.home,
    THUMBGATE_HOME: path.join(box.home, '.thumbgate'),
    CLAUDE_PLUGIN_ROOT: path.join(__dirname, '..'),
    TG_LATENCY_TRACE: trace,
    NODE_OPTIONS: `--require ${box.preload}`,
  };
  delete env.CI;
  for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET/.test(key)) delete env[key];
  const started = process.hrtime.bigint();
  const res = childProcess.spawnSync(process.execPath, args, { cwd: box.repo, env, input: JSON.stringify(payload), encoding: 'utf8' });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { status: res.status, stdout: res.stdout, ms, trace: JSON.parse(fs.readFileSync(trace, 'utf8')) };
}

const LATENCY_ROOT = path.join(__dirname, '..');
const PLUGIN_HOOK = path.join(LATENCY_ROOT, 'scripts', 'hook-pre-tool-use.js');
const GATE_CHECK = [path.join(LATENCY_ROOT, 'bin', 'cli.js'), 'gate-check', '--defer-financial'];

test('a read-only call through the plugin hook does not load the gates engine', () => {
  const box = latencySandbox();
  try {
    for (const payload of [
      { tool_name: 'Read', tool_input: { file_path: path.join(box.repo, 'README.md') } },
      { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
    ]) {
      const run = runTracedHook(box, [PLUGIN_HOOK], { session_id: 'latency', hook_event_name: 'PreToolUse', cwd: box.repo, ...payload });
      assert.equal(run.status, 0);
      assert.equal(JSON.parse(run.stdout || '{}').decision, undefined, 'read-only call stays allowed');
      assert.equal(run.trace.gatesEngine, false, `${payload.tool_name} must be answered before the gates engine loads`);
    }
    // A call that is not read-only still runs the hard floor, which needs the gates engine.
    const write = runTracedHook(box, [PLUGIN_HOOK], { session_id: 'latency', hook_event_name: 'PreToolUse', cwd: box.repo, tool_name: 'Bash', tool_input: { command: 'npm test' } });
    assert.equal(write.trace.gatesEngine, true, 'non-read-only calls still load the gates engine');
  } finally {
    fs.rmSync(box.home, { recursive: true, force: true });
  }
});

test('repeated read-only git queries inside one gate-check spawn git once per distinct query', () => {
  const box = latencySandbox();
  try {
    // Before the per-process cache, one `git commit` gate-check in a repository spawned git about 20 times
    // and a force push about 12 times, mostly the same upstream/branch-diff question asked again.
    const commit = runTracedHook(box, GATE_CHECK, { session_id: 'latency', hook_event_name: 'PreToolUse', cwd: box.repo, tool_name: 'Bash', tool_input: { command: 'git commit -m x' } });
    assert.equal(commit.status, 0);
    assert.ok(commit.trace.gitSpawns <= 12, `git commit gate-check spawned git ${commit.trace.gitSpawns} times (limit 12)`);
    const push = runTracedHook(box, GATE_CHECK, { session_id: 'latency', hook_event_name: 'PreToolUse', cwd: box.repo, tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
    assert.equal(push.status, 0);
    assert.match(push.stdout, /"permissionDecision":"deny"/, 'force push stays denied');
    assert.ok(push.trace.gitSpawns <= 8, `force-push gate-check spawned git ${push.trace.gitSpawns} times (limit 8)`);
  } finally {
    fs.rmSync(box.home, { recursive: true, force: true });
  }
});

test('PreToolUse hook processes stay under a generous latency ceiling', () => {
  const box = latencySandbox();
  try {
    // Measured medians on main were 90-450 ms per hook process; 3000 ms leaves room for a busy shared CI runner.
    const ceilingMs = 3000;
    const payloads = [
      { tool_name: 'Read', tool_input: { file_path: path.join(box.repo, 'README.md') } },
      { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      { tool_name: 'Bash', tool_input: { command: 'git commit -m x' } },
      { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
    ];
    for (const args of [[PLUGIN_HOOK], GATE_CHECK]) {
      for (const payload of payloads) {
        const full = { session_id: 'latency', hook_event_name: 'PreToolUse', cwd: box.repo, ...payload };
        runTracedHook(box, args, full); // warm the filesystem cache
        const samples = [];
        for (let i = 0; i < 5; i += 1) samples.push(runTracedHook(box, args, full).ms);
        samples.sort((a, b) => a - b);
        const median = samples[Math.floor(samples.length / 2)];
        assert.ok(median < ceilingMs, `${path.basename(args[0])} ${payload.tool_name} ${JSON.stringify(payload.tool_input)} median ${median.toFixed(0)} ms >= ${ceilingMs} ms`);
      }
    }
  } finally {
    fs.rmSync(box.home, { recursive: true, force: true });
  }
});
