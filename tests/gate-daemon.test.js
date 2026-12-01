'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runDiff, makeSandbox, sandboxEnv, buildInput } = require('../scripts/gate-verdict-diff');
const { daemonEnabled, socketPath, askDaemon, contextKey, waitForDaemon, stopDaemon } = require('../scripts/gate-daemon-client');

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
