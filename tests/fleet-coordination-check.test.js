'use strict';

// fleet-coordination-check.sh never blocks an agent (Igor, 2026-12-15): a
// foreign lease, live vault claim or unset session id prints an ISOLATE note
// with a worktree command and exits 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', '.claude', 'scripts', 'session-bootstrap', 'fleet-coordination-check.sh');

function sandbox({ leaseRc = 0, claimOwner = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-check-'));
  const repo = path.join(dir, 'ThumbGate');
  const scriptDir = path.join(repo, '.claude', 'scripts', 'session-bootstrap');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(scriptDir, 'fleet-coordination-check.sh'));
  fs.writeFileSync(
    path.join(repo, 'scripts', 'session-lease.js'),
    leaseRc === 1
      ? "console.log('Checkout lease held by live agent other-agent (pid 1).'); process.exit(1);\n"
      : "console.log('none'); process.exit(0);\n",
  );
  const home = path.join(dir, 'home');
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(path.join(vault, 'Agent-Jobs', 'running'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  if (claimOwner) {
    fs.writeFileSync(path.join(vault, 'Agent-Jobs', 'running', 'job.md'), `agent: ${claimOwner}\nrepo: ThumbGate\n`);
  }
  // PATH without gh/herdr so the sweep stays offline.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const tool of ['node', 'bash', 'grep', 'sed', 'find', 'basename', 'dirname', 'head', 'tr', 'cut', 'wc', 'date', 'git', 'cat', 'hostname', 'mkdir', 'rm', 'mktemp', 'od']) {
    const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  return { dir, repo, home, vault, bin };
}

function run(box, sessionAgent) {
  const env = { PATH: box.bin, HOME: box.home, AI_AGENT_SYNC_VAULT: box.vault };
  if (sessionAgent) env.THUMBGATE_SESSION_AGENT = sessionAgent;
  return spawnSync(path.join(box.bin, 'bash'), [path.join(box.repo, '.claude', 'scripts', 'session-bootstrap', 'fleet-coordination-check.sh')], { env, encoding: 'utf8' });
}

test('all clear: exit 0, no ISOLATE note', () => {
  const box = sandbox();
  const res = run(box, 'me-1');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.doesNotMatch(res.stdout, /ISOLATE/);
  assert.doesNotMatch(res.stdout, /BLOCKER/);
});

test('foreign live lease: exit 0 with worktree command, never a stop', () => {
  const box = sandbox({ leaseRc: 1 });
  const res = run(box, 'me-1');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /ISOLATE/);
  assert.match(res.stdout, /another live session holds this checkout's lease/);
  assert.match(res.stdout, /Do not edit or commit in /);
  assert.match(res.stdout, /worktree add -b "agent\/me-1-\d+"/);
});

test('unset THUMBGATE_SESSION_AGENT: exit 0 with ISOLATE note', () => {
  const box = sandbox();
  const res = run(box, null);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /THUMBGATE_SESSION_AGENT unset/);
  assert.match(res.stdout, /git -C ".*" worktree add/);
});

test('foreign live vault claim: exit 0 with ISOLATE note', () => {
  const box = sandbox({ claimOwner: 'codex-7' });
  const res = run(box, 'me-1');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /live vault claim by another agent/);
});

test('own vault claim does not isolate', () => {
  const box = sandbox({ claimOwner: 'me-1' });
  const res = run(box, 'me-1');
  assert.equal(res.status, 0);
  assert.doesNotMatch(res.stdout, /ISOLATE/);
});

test('unset id: isolation tells the agent to export a persistent session id', () => {
  const box = sandbox();
  const res = run(box, null);
  assert.match(res.stdout, /export THUMBGATE_SESSION_AGENT="/);
  assert.match(res.stdout, /node scripts\/session-lease.js claim/);
});

test('linked worktree: a foreign vault claim is advisory, no repeated isolation', () => {
  const box = sandbox({ claimOwner: 'codex-7' });
  const git = (args, cwd) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.example', ...args], { cwd, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main'], box.repo);
  git(['add', '-A'], box.repo);
  git(['commit', '-q', '-m', 'init'], box.repo);
  const wt = path.join(box.dir, 'wt');
  const add = git(['worktree', 'add', '-q', '-b', 'agent/me', wt], box.repo);
  assert.equal(add.status, 0, add.stderr);
  const res = spawnSync(path.join(box.bin, 'bash'), [path.join(wt, '.claude', 'scripts', 'session-bootstrap', 'fleet-coordination-check.sh')], {
    env: { PATH: box.bin, HOME: box.home, AI_AGENT_SYNC_VAULT: box.vault, THUMBGATE_SESSION_AGENT: 'me-1' }, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /advisory here: this is your own worktree/);
  assert.doesNotMatch(res.stdout, /ISOLATE/);
  // The main checkout itself still isolates on the same claim.
  assert.match(run(box, 'me-1').stdout, /ISOLATE/);
});

test('unset id: suggested session ids are unique per run (pid + time + random)', () => {
  const box = sandbox();
  const id = () => run(box, null).stdout.match(/export THUMBGATE_SESSION_AGENT="([^"]+)"/)[1];
  const a = id();
  const b = id();
  assert.notEqual(a, b);
  assert.match(a, /-\d+-\d+-[0-9a-f]{12}$/);
});
