'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runDiff, makeSandbox, sandboxEnv, buildInput } = require('../scripts/gate-verdict-diff');
const { daemonEnabled, socketPath, askDaemon, contextKey, waitForDaemon, stopDaemon, runDirTrusted } = require('../scripts/gate-daemon-client');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const skipWindows = process.platform === 'win32' ? 'Unix sockets only; the daemon is off on Windows' : false;

test('daemon is opt-in and off on Windows', () => {
  assert.equal(daemonEnabled({}), false);
  assert.equal(daemonEnabled({ THUMBGATE_GATE_DAEMON: '0' }), false);
  assert.equal(daemonEnabled({ THUMBGATE_GATE_DAEMON: '1' }), process.platform !== 'win32');
});

test('every corpus verdict through the daemon is byte-identical to a cold process', { skip: skipWindows }, async () => {
  const report = await runDiff({ against: 'daemon' });
  assert.equal(report.decisionMismatches, 0, JSON.stringify(report.fingerprints));
  assert.equal(report.matched, report.total, JSON.stringify(report.fingerprints));
  // Every call must really have gone through the daemon, not the cold fallback.
  assert.equal(report.daemonServed, report.total);
});

test('with no daemon running, gate-check answers cold, then starts a private daemon', { skip: skipWindows }, async () => {
  const box = makeSandbox('fallback');
  const runDir = path.join(box.base, 'run');
  const env = { ...sandboxEnv(box), THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: runDir, THUMBGATE_GATE_DAEMON_IDLE_MS: '60000' };
  try {
    const call = { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } };
    const input = JSON.stringify(buildInput(call, box));
    const first = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env, input, encoding: 'utf8' });
    assert.match(first.stdout, /"permissionDecision":"deny"/);
    assert.ok(await waitForDaemon(env), 'daemon should start after a cold answer');

    const dirMode = fs.statSync(runDir).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fs.statSync(socketPath(env)).mode & 0o077, 0);

    const second = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env, input, encoding: 'utf8' });
    // Same verdict; the reason now also counts the first block, as a second cold call would.
    assert.match(second.stdout, /"permissionDecision":"deny"/);
    assert.match(second.stdout, /blocked 1×/);
    // A call from another HOME (so another state dir) must not be answered by this daemon.
    const otherEnv = { ...env, HOME: path.join(box.base, 'other-home') };
    const refused = await askDaemon({ input: buildInput(call, box), env: otherEnv, cwd: box.proj }, socketPath(env));
    assert.equal(refused, null);

    const stats = await stopDaemon(env);
    assert.equal(stats.served, 1);
    assert.equal(stats.refused, 1);
  } finally {
    await stopDaemon(env);
    fs.rmSync(box.base, { recursive: true, force: true });
  }
});

test('daemon context key follows HOME, state dirs, project and ThumbGate settings', () => {
  const base = { HOME: '/h', CLAUDE_PROJECT_DIR: '/p' };
  assert.equal(contextKey(base, '/x'), contextKey({ ...base }, '/y'));
  assert.notEqual(contextKey(base), contextKey({ ...base, HOME: '/h2' }));
  assert.notEqual(contextKey(base), contextKey({ ...base, XDG_STATE_HOME: '/s' }));
  assert.notEqual(contextKey(base), contextKey({ ...base, CLAUDE_PROJECT_DIR: '/q' }));
  assert.notEqual(contextKey(base), contextKey({ ...base, THUMBGATE_HOOKS_ENFORCE: '1' }));
  assert.notEqual(contextKey({ HOME: '/h' }, '/a'), contextKey({ HOME: '/h' }, '/b'));
});

test('the client never talks to a run dir or socket it does not trust', { skip: skipWindows }, async () => {
  const box = makeSandbox('untrusted');
  const call = { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } };
  const input = JSON.stringify(buildInput(call, box));
  try {
    // A run dir open to other users: answer cold, start nothing.
    const openDir = path.join(box.base, 'open-run');
    fs.mkdirSync(openDir, { mode: 0o755 });
    fs.chmodSync(openDir, 0o755);
    const env = { ...sandboxEnv(box), THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: openDir };
    const out = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env, input, encoding: 'utf8' });
    assert.match(out.stdout, /"permissionDecision":"deny"/);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(fs.readdirSync(openDir).filter((n) => n.endsWith('.sock')), []);
    assert.equal(runDirTrusted(openDir), false);

    // A symlinked run dir is refused even when its target is private.
    const target = path.join(box.base, 'private');
    fs.mkdirSync(target, { mode: 0o700 });
    const link = path.join(box.base, 'link-run');
    fs.symlinkSync(target, link);
    assert.equal(runDirTrusted(link), false);
    const linkEnv = { ...env, THUMBGATE_RUN_DIR: link };
    assert.equal(await askDaemon({ input: buildInput(call, box), env: linkEnv, cwd: box.proj }, socketPath(linkEnv)), null);
  } finally {
    fs.rmSync(box.base, { recursive: true, force: true });
  }
});

test('a daemon that takes a request and never answers is quarantined, and the call answers cold', { skip: skipWindows }, async () => {
  const box = makeSandbox('stuck');
  const runDir = path.join(box.base, 'run');
  fs.mkdirSync(runDir, { mode: 0o700 });
  const env = { ...sandboxEnv(box), THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: runDir, THUMBGATE_GATE_DAEMON_TIMEOUT_MS: '300' };
  const sock = socketPath(env);
  const stuck = net.createServer(() => { /* accept, never reply */ });
  await new Promise((r) => stuck.listen(sock, r));
  try {
    const call = { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } };
    const out = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env, input: JSON.stringify(buildInput(call, box)), encoding: 'utf8' });
    assert.match(out.stdout, /"permissionDecision":"deny"/);
    // The stuck socket's name was released, and the client started a fresh daemon under it.
    assert.ok(await waitForDaemon(env), 'a fresh daemon should take the name');
    const stats = await stopDaemon(env);
    assert.equal(stats.served, 0);
  } finally {
    stuck.close();
    await stopDaemon(env);
    fs.rmSync(box.base, { recursive: true, force: true });
  }
});

test('concurrent requests to one daemon get the same decisions as one cold process each', { skip: skipWindows }, async () => {
  const box = makeSandbox('concurrent');
  const runDir = path.join(box.base, 'run');
  const env = { ...sandboxEnv(box), THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: runDir };
  const calls = [
    { tool_name: 'Read', tool_input: { file_path: path.join(box.proj, 'README.md') } },
    { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } },
    { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
    { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
    { tool_name: 'Bash', tool_input: { command: 'git status' } },
    { tool_name: 'Bash', tool_input: { command: 'git reset --hard HEAD~5' } },
  ];
  const decision = (out) => (/"permissionDecision":"(\w+)"/.exec(String(out)) || [])[1] || 'allow';
  try {
    spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env, input: JSON.stringify(buildInput(calls[2], box)), encoding: 'utf8' });
    assert.ok(await waitForDaemon(env));
    const warm = await Promise.all(calls.map((c) => askDaemon({ input: buildInput(c, box), env, cwd: box.proj }, socketPath(env))));
    const coldEnv = { ...env, THUMBGATE_GATE_DAEMON: '0' };
    const cold = calls.map((c) => spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: box.proj, env: coldEnv, input: JSON.stringify(buildInput(c, box)), encoding: 'utf8' }).stdout);
    assert.deepEqual(warm.map(decision), cold.map(decision));
    assert.ok(warm.map(decision).includes('deny'));
  } finally {
    await stopDaemon(env);
    fs.rmSync(box.base, { recursive: true, force: true });
  }
});

test('the daemon notices a changed source file it has loaded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fresh-'));
  const file = path.join(dir, 'mod.js');
  fs.writeFileSync(file, 'module.exports = 1;\n');
  try {
    require(file);
    const { codeIsFresh } = require('../scripts/gate-daemon');
    const t = Date.now() + 10_000;
    assert.equal(codeIsFresh(t), true); // records what is loaded now
    fs.writeFileSync(file, 'module.exports = 22;\n');
    assert.equal(codeIsFresh(t + 2000), false);
  } finally {
    delete require.cache[file];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
