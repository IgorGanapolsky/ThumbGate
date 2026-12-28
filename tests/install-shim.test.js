'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

describe('install-shim', () => {
  let tmpDir;
  let originalHome;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-shim-test-'));
    originalHome = process.env.HOME;
    process.env.HOME = tmpDir;
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('installShim creates executable shim at ~/.thumbgate/bin/thumbgate-hook', () => {
    // Re-require after setting HOME so paths resolve to tmpDir
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');

    const result = installShim();
    assert.ok(fs.existsSync(result), 'shim file should exist');
    const stat = fs.statSync(result);
    assert.ok((stat.mode & 0o111) !== 0, 'shim should be executable');
    assert.ok(result.endsWith('thumbgate-hook'), 'shim path should end with thumbgate-hook');
  });

  test('shim content contains bash shebang and exec calls', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');

    const content = shimContent();
    assert.ok(content.startsWith('#!/usr/bin/env bash'), 'should have bash shebang');
    assert.ok(content.includes('exec "$RUNTIME_BIN" "$@"'), 'should exec runtime binary');
    assert.ok(!content.includes('thumbgate@latest'), 'must not ask the npm registry for latest');
    assert.ok(!content.includes('npx'), 'must not fall back to npx');
    assert.ok(content.includes('install.sh'), 'should tell the person how to install');
  });

  // Runs the installed shim with stub curl, npm and npx on PATH (real node and bash). `curl` serves latest.txt saying
  // `version` and `pointer`, a .sha256 file saying `shaFile`, and a tarball whose real hash is `real`. The npm stub
  // creates a package under --prefix whose bin prints runtime-ran and whose better-sqlite3 loads unless nativeOk is false.
  function stubs({ pointer, shaFile, version = '99.0.0', nativeOk = true, npmDelay = 0 } = {}) {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    const shim = installShim();
    const bin = path.join(tmpDir, 'fakebin');
    fs.mkdirSync(bin, { recursive: true });
    const real = require('crypto').createHash('sha256').update('tarball\n').digest('hex');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; https://*) url="$1";; esac; shift; done\ncase "$url" in *latest.txt) echo "${version} ${pointer || real}" > "$out";; *.sha256) echo "${shaFile || real}" > "$out";; *) echo tarball > "$out";; esac\n`, { mode: 0o755 });
    const native = nativeOk ? 'mkdir -p "$d/node_modules/thumbgate/node_modules/better-sqlite3"; echo "module.exports = class { close() {} };" > "$d/node_modules/thumbgate/node_modules/better-sqlite3/index.js"' : ':';
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "$1" >> "$HOME/npm-calls"\nwhile [ $# -gt 0 ]; do case "$1" in --prefix) d="$2"; shift;; esac; shift; done\nsleep ${npmDelay}\nmkdir -p "$d/node_modules/.bin" "$d/node_modules/thumbgate"\necho '{"name":"thumbgate"}' > "$d/node_modules/thumbgate/package.json"\n${native}\nprintf '#!/bin/sh\\necho runtime-ran\\n' > "$d/node_modules/.bin/thumbgate"; chmod +x "$d/node_modules/.bin/thumbgate"\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho npx-fallback\n', { mode: 0o755 });
    return { shim, env: { ...process.env, HOME: tmpDir, PATH: `${bin}:${process.env.PATH}`, THUMBGATE_SHIM_WAIT_SECS: '3', THUMBGATE_FAIL_MODE: 'closed', THUMBGATE_UPDATE_CHANNEL: '1' } };
  }
  function runShim(opts = {}) {
    const { spawnSync } = require('child_process');
    const { shim, env } = stubs(opts);
    if (opts.pre) opts.pre(tmpDir);
    return spawnSync('bash', [shim, 'gate-check'], { env, encoding: 'utf8' });
  }
  const npmCalls = () => (fs.existsSync(path.join(tmpDir, 'npm-calls')) ? fs.readFileSync(path.join(tmpDir, 'npm-calls'), 'utf8').trim().split('\n').length : 0);
  const rt = (...p) => path.join(tmpDir, '.thumbgate', 'runtime', ...p);

  test('the channel address is fixed in the shim and not read from the environment', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');
    const content = shimContent();
    assert.match(content, /https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/releases\/download\/channel-github/);
    assert.doesNotMatch(content, /CHANNEL_BASE_URL/, 'no environment override of the download host');
    assert.ok(content.includes('--proto =https'), 'channel downloads are https only');
    assert.ok(content.includes('THUMBGATE_UPDATE_CHANNEL'), 'should honour the channel opt-out');
    assert.ok(content.indexOf('if channel_install; then') < content.indexOf('could not install the release build'), 'channel comes before the install hint');
  });

  test('a verified channel build is installed into the runtime dir and run', () => {
    const r = runShim({});
    assert.match(r.stdout, /runtime-ran/);
    assert.equal(fs.existsSync(rt('node_modules', '.bin', 'thumbgate')), true);
    assert.equal(fs.existsSync(rt('rt')), false, 'no nested rt directory');
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-install.lockfile')), false, 'lock released');
    assert.deepEqual(fs.readdirSync(path.join(tmpDir, '.thumbgate')).filter((n) => n.startsWith('shim-stage')), [], 'no stage left');
  });

  function concurrentHook() {
    const { execFile } = require('node:child_process');
    const { shim, env } = stubs({ npmDelay: 2 });
    // Leave time for both native probes under CI load. A failed hook reads stdin.
    env.THUMBGATE_SHIM_WAIT_SECS = '8';
    return () => new Promise((resolve, reject) => {
      const child = execFile('bash', [shim, 'gate-check'], { env, timeout: 15000 },
        (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin.end();
    });
  }

  test('two hooks starting together install once and both run the channel build', () => {
    const run = concurrentHook();
    return Promise.all([run(), run()]).then(([a, b]) => {
      assert.match(a, /runtime-ran/);
      assert.match(b, /runtime-ran/);
      assert.deepEqual(fs.readFileSync(path.join(tmpDir, 'npm-calls'), 'utf8').trim().split('\n'), ['install'], 'one installer');
      assert.equal(fs.existsSync(rt('rt')), false, 'the loser never created a directory the winner then moved into');
      assert.equal(fs.existsSync(rt('node_modules', '.bin', 'thumbgate')), true);
    });
  });

  test('two hooks install once where mkdir reports success to both of them', () => {
    const run = concurrentHook();
    // uutils mkdir 0.10.0 (Ubuntu 26.04) returns 0 when another process creates the folder at the same moment.
    fs.writeFileSync(path.join(tmpDir, 'fakebin', 'mkdir'), '#!/bin/sh\nif [ $# -eq 1 ]; then /bin/mkdir "$1" 2>/dev/null || [ -d "$1" ]; else exec /bin/mkdir "$@"; fi\n', { mode: 0o755 });
    return Promise.all([run(), run()]).then(([a, b]) => {
      assert.match(a, /runtime-ran/);
      assert.match(b, /runtime-ran/);
      assert.equal(npmCalls(), 1, 'one installer');
      assert.equal(fs.existsSync(rt('rt')), false, 'no second runtime inside the first');
    });
  });

  test('a hook that starts a second after the installer began still waits for it', () => {
    const run = concurrentHook();
    const first = run();
    return new Promise((r) => setTimeout(r, 1000)).then(() => run()).then(async (late) => {
      assert.match(late, /runtime-ran/, 'the late hook runs the channel build, not npx');
      assert.match(await first, /runtime-ran/);
      assert.equal(npmCalls(), 1);
    });
  });

  test('a hook that observed the attempt stamp can run after the installer releases its lock', async () => {
    const run = concurrentHook();
    // Hold the second stamp lookup until the first hook has published and unlocked.
    fs.writeFileSync(path.join(tmpDir, 'fakebin', 'find'), `#!/bin/sh
if [ "$1" = "$HOME/.thumbgate/channel-fail" ] && [ -f "$1" ]; then
  /usr/bin/find "$@"
  i=0
  while [ -e "$HOME/.thumbgate/channel-install.lockfile" ] && [ "$i" -lt 160 ]; do sleep 0.05; i=$((i+1)); done
else
  exec /usr/bin/find "$@"
fi
`, { mode: 0o755 });
    const first = run();
    for (let i = 0; i < 100 && !npmCalls(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(npmCalls(), 1);
    const [a, b] = await Promise.all([first, run()]);
    assert.match(a, /runtime-ran/);
    assert.match(b, /runtime-ran/);
    assert.equal(npmCalls(), 1);
  });

  test('a hook that loses the lock never deletes it', () => {
    const r = runShim({ pre: (h) => { fs.writeFileSync(path.join(h, '.thumbgate', 'channel-install.lockfile'), ''); } });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-install.lockfile')), true, 'the holder lock survives');
    assert.equal(npmCalls(), 0);
    assert.equal(fs.existsSync(rt()), false, 'no runtime dir created for the winner to nest into');
  });

  test('only one hook may reclaim a stale lock while another is replacing it', () => {
    const lock = path.join(tmpDir, '.thumbgate', 'channel-install.lockfile');
    const r = runShim({ pre: () => {
      fs.writeFileSync(lock, '');
      const old = new Date(Date.now() - 30 * 60 * 1000);
      fs.utimesSync(lock, old, old);
      fs.writeFileSync(lock + '.reap', '');
    } });
    assert.equal(npmCalls(), 0, 'a second reaper must not begin installation');
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(lock + '.reap'), true);
    assert.match(r.stderr, /install\.sh/);
  });

  test('locks left by a killed installer and a killed reaper expire', () => {
    const lock = path.join(tmpDir, '.thumbgate', 'channel-install.lockfile');
    const r = runShim({ pre: () => {
      const old = new Date(Date.now() - 30 * 60 * 1000);
      for (const dir of [lock, lock + '.reap']) {
        fs.writeFileSync(dir, '');
        fs.utimesSync(dir, old, old);
      }
    } });
    assert.match(r.stdout, /runtime-ran/);
    assert.equal(npmCalls(), 1);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(lock + '.reap'), false);
  });

  test('an expired lock is reclaimed even while the pause stamp is fresh', () => {
    const r = runShim({ pre: (h) => {
      const dir = path.join(h, '.thumbgate'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'channel-fail'), '');
      const l = path.join(dir, 'channel-install.lockfile'); fs.writeFileSync(l, '');
      const old = new Date(Date.now() - 30 * 60 * 1000); fs.utimesSync(l, old, old);
    } });
    // The stamp is fresh and no lock is held after reclaiming it, so the pause applies: npx, quickly, no 45 second wait.
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-install.lockfile')), false, 'the dead lock was removed');
  });

  test('a lock folder left by an older hook does not hold up the install', () => {
    const r = runShim({ pre: (h) => fs.mkdirSync(path.join(h, '.thumbgate', 'channel-install.lock')) });
    assert.match(r.stdout, /runtime-ran/);
    assert.equal(npmCalls(), 1);
  });

  test('with the channel unreachable the shim stops with an install hint, says so and pauses channel tries', () => {
    const r = runShim({ version: 'not-a-version' });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.match(r.stderr, /release channel build not installed/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-fail')), true, 'a failure stamp pauses retries');
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-install.lockfile')), false, 'the lock is released');
    const again = require('child_process').spawnSync('bash', [path.join(tmpDir, '.thumbgate', 'bin', 'thumbgate-hook'), 'x'], { env: stubs({}).env, encoding: 'utf8' });
    assert.match(again.stderr, /install\.sh/, 'the pause sends the next call straight to the install hint');
    assert.equal(npmCalls(), 0);
  });

  test('a version string with look-alike separators is refused', () => {
    const r = runShim({ version: '1x99y2' });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(npmCalls(), 0);
  });

  test('a tarball whose hash does not match the published hash is never installed', () => {
    const r = runShim({ pointer: 'a'.repeat(64), shaFile: 'a'.repeat(64) });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(npmCalls(), 0, 'npm must not install an unverified tarball');
  });

  test('latest.txt and the .sha256 file disagreeing is refused even when the bytes match one of them', () => {
    const real = require('crypto').createHash('sha256').update('tarball\n').digest('hex');
    const r = runShim({ pointer: real, shaFile: 'b'.repeat(64) });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(npmCalls(), 0);
  });

  test('a build older than the one that wrote the shim is refused', () => {
    const r = runShim({ version: '0.0.1' });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(npmCalls(), 0);
  });

  test('an existing runtime directory is never replaced', () => {
    const r = runShim({ pre: (h) => { fs.mkdirSync(path.join(h, '.thumbgate', 'runtime', 'keep'), { recursive: true }); } });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(fs.existsSync(rt('keep')), true, 'existing contents survive');
    assert.equal(npmCalls(), 0);
  });

  test('an empty runtime dir created by another process during the install is filled, never removed', () => {
    const marker = path.join(tmpDir, 'mid-install-inode');
    const r = runShim({ pre: (h) => {
      const npm = path.join(h, 'fakebin', 'npm');
      fs.renameSync(npm, npm + '-real');
      fs.writeFileSync(npm, `#!/bin/sh\nmkdir -p "$HOME/.thumbgate/runtime"\nls -di "$HOME/.thumbgate/runtime" > "${marker}"\nexec "${npm}-real" "$@"\n`, { mode: 0o755 });
    } });
    assert.match(r.stdout, /runtime-ran/, 'the install finished and ran although the dir appeared meanwhile');
    // A state writer that just ran mkdir must still find its directory when it writes.
    assert.equal(String(fs.statSync(rt()).ino), fs.readFileSync(marker, 'utf8').trim().split(/\s+/)[0], 'the same directory is still there');
    assert.equal(fs.existsSync(rt('node_modules', '.bin', 'thumbgate')), true);
    assert.equal(fs.existsSync(rt('rt')), false, 'no nested rt directory');
  });

  test('a broken install is still refused when an empty runtime dir also appears mid-install', () => {
    const r = runShim({ nativeOk: false, pre: (h) => {
      const npm = path.join(h, 'fakebin', 'npm');
      fs.renameSync(npm, npm + '-real');
      fs.writeFileSync(npm, `#!/bin/sh\nmkdir -p "$HOME/.thumbgate/runtime"\nexec "${npm}-real" "$@"\n`, { mode: 0o755 });
    } });
    assert.doesNotMatch(r.stdout, /runtime-ran/, 'a runtime whose native module does not load is never run');
    assert.equal(r.status, 2, 'the tool call stays blocked');
    assert.ok(npmCalls() >= 1, 'the install was attempted');
    assert.equal(fs.existsSync(rt('node_modules', '.bin', 'thumbgate')), false, 'nothing broken was installed');
  });

  test('a runtime dir holding only ThumbGate state files gets the runtime installed, and the state files are kept', () => {
    const r = runShim({ pre: (h) => {
      const rt = path.join(h, '.thumbgate', 'runtime');
      fs.mkdirSync(rt, { recursive: true });
      fs.writeFileSync(path.join(rt, 'active-project.json'), '{"projectDir":"/tmp/p"}');
      fs.writeFileSync(path.join(rt, 'statusline-context.json'), '{"a":1}');
    } });
    assert.match(r.stdout, /runtime-ran/, 'state files alone are not an install, so the runtime is installed and run');
    assert.equal(fs.readFileSync(rt('active-project.json'), 'utf8'), '{"projectDir":"/tmp/p"}', 'active-project state survives');
    assert.equal(fs.readFileSync(rt('statusline-context.json'), 'utf8'), '{"a":1}', 'statusline state survives');
    assert.equal(fs.readdirSync(path.join(tmpDir, '.thumbgate')).filter((n) => n.startsWith('runtime-state.')).length, 0, 'no state backup left behind');
  });

  test('a failed install over a state-only runtime dir puts the state files back', () => {
    const r = runShim({ version: '0.0.1', pre: (h) => {
      const rt = path.join(h, '.thumbgate', 'runtime');
      fs.mkdirSync(rt, { recursive: true });
      fs.writeFileSync(path.join(rt, 'active-project.json'), '{"projectDir":"/tmp/p"}');
    } });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(fs.readFileSync(rt('active-project.json'), 'utf8'), '{"projectDir":"/tmp/p"}', 'state restored after a failed install');
    assert.equal(fs.existsSync(rt('node_modules')), false);
  });

  test('a state-only runtime dir keeps its inode and a state file rewritten during the install', () => {
    const marker = path.join(tmpDir, 'dir-inode');
    const r = runShim({ pre: (h) => {
      const rt = path.join(h, '.thumbgate', 'runtime');
      fs.mkdirSync(rt, { recursive: true });
      fs.writeFileSync(path.join(rt, 'active-project.json'), '{"projectDir":"/old"}');
      fs.writeFileSync(marker, String(fs.statSync(rt).ino));
    } });
    assert.match(r.stdout, /runtime-ran/);
    assert.equal(String(fs.statSync(rt()).ino), fs.readFileSync(marker, 'utf8'), 'runtime dir itself is never replaced');
    assert.equal(fs.readFileSync(rt('active-project.json'), 'utf8'), '{"projectDir":"/old"}');
  });

  test('a runtime dir with a package.json but no binary is still left alone', () => {
    const r = runShim({ pre: (h) => {
      const rt = path.join(h, '.thumbgate', 'runtime');
      fs.mkdirSync(rt, { recursive: true });
      fs.writeFileSync(path.join(rt, 'package.json'), '{}');
    } });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(npmCalls(), 0);
    assert.equal(fs.existsSync(rt('package.json')), true);
  });

  test('a symlinked runtime directory is left alone', () => {
    const target = path.join(tmpDir, 'pinned');
    const r = runShim({ pre: (h) => { fs.mkdirSync(target); fs.mkdirSync(path.join(h, '.thumbgate'), { recursive: true }); fs.symlinkSync(target, path.join(h, '.thumbgate', 'runtime')); } });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(fs.lstatSync(rt()).isSymbolicLink(), true);
    assert.deepEqual(fs.readdirSync(target), []);
  });

  test('a runtime whose native module does not load is not installed', () => {
    const r = runShim({ nativeOk: false });
    assert.match(r.stderr, /install\.sh/);
    assert.equal(r.stdout.includes('npx-fallback'), false);
    assert.equal(fs.existsSync(rt('node_modules', '.bin', 'thumbgate')), false);
  });

  test('shimInstalled returns false when no shim exists', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimInstalled } = require('../scripts/install-shim');

    assert.equal(shimInstalled(), false);
  });

  test('shimInstalled returns true after installShim', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim, shimInstalled } = require('../scripts/install-shim');

    installShim();
    assert.equal(shimInstalled(), true);
  });

  test('shim never upgrades itself through the npm registry', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');

    const content = shimContent();
    assert.doesNotMatch(content, /npm install/, 'no registry installs');
    assert.doesNotMatch(content, /THUMBGATE_SHIM_AUTO_UPDATE/, 'the registry upgrade toggle is gone');
    assert.ok(content.includes('>/dev/null 2>&1'), 'the daily background check stays silent');
  });

  test('hook-runtime uses shim path when shim is installed (non-source-checkout)', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    installShim();

    // Stub isSourceCheckout to return false (simulates npm-installed package)
    delete require.cache[require.resolve('../scripts/mcp-config')];
    const mcpConfig = require('../scripts/mcp-config');
    const origIsSource = mcpConfig.isSourceCheckout;
    mcpConfig.isSourceCheckout = () => false;

    // Clear hook-runtime cache so it picks up the new shim state
    delete require.cache[require.resolve('../scripts/hook-runtime')];
    const { resolveCliCommand } = require('../scripts/hook-runtime');

    try {
      const command = resolveCliCommand('gate-check');
      assert.ok(
        command.includes('thumbgate-hook') && command.includes('gate-check'),
        `Expected shim-based command, got: ${command}`,
      );
    } finally {
      mcpConfig.isSourceCheckout = origIsSource;
    }
  });

  test('fail mode: a missing runtime blocks gate-check by default, read-only tools pass, THUMBGATE_FAIL_MODE=open opts out (issue #6338)', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    const shim = installShim();
    const { spawnSync } = require('child_process');
    const run = (args, extra) => spawnSync('bash', [shim, ...args], {
      env: { PATH: process.env.PATH, HOME: tmpDir, THUMBGATE_UPDATE_CHANNEL: '0', ...extra },
      encoding: 'utf8',
    });
    const runIn = (args, extra, input) => spawnSync('bash', [shim, ...args], {
      env: { PATH: process.env.PATH, HOME: tmpDir, THUMBGATE_UPDATE_CHANNEL: '0', ...extra }, input, encoding: 'utf8',
    });
    const bashCall = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
    const readCall = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } });
    const closed = runIn(['gate-check'], {}, bashCall);
    assert.equal(closed.status, 2, 'default is fail-closed: exit 2, which Claude Code treats as a block');
    assert.match(closed.stderr, /blocking this tool call/);
    assert.equal(runIn(['gate-check'], {}, readCall).status, 0, 'a read-only tool still passes so the agent can report the repair');
    assert.equal(runIn(['gate-check'], { THUMBGATE_FAIL_MODE: 'closed' }, bashCall).status, 2);
    assert.equal(runIn(['gate-check'], { THUMBGATE_FAIL_MODE: 'open' }, bashCall).status, 1, 'THUMBGATE_FAIL_MODE=open opts out');
    assert.equal(run(['status'], {}).status, 1, 'only gate-check is blocked');
  });
});

test('prepareRuntime installs once, keeps an existing runtime and reports a failure', () => {
  const { prepareRuntime } = require('../scripts/install-shim');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prepare-'));
  const shim = path.join(dir, 'bin', 'thumbgate-hook');
  const runtimeBin = path.join(dir, 'runtime-bin');
  const failStamp = path.join(dir, 'channel-fail');
  fs.writeFileSync(failStamp, '');
  let runs = 0;
  const install = () => { runs += 1; fs.writeFileSync(runtimeBin, ''); return { status: 0 }; };
  const base = { env: {}, platform: 'linux', shim, runtimeBin };

  assert.deepEqual(prepareRuntime({ ...base, run: () => ({ status: 1 }) }), { ok: false, ran: true });
  assert.equal(fs.existsSync(failStamp), false, 'an old failure does not block a new try');
  for (const skip of [{ platform: 'win32' }, { env: { CI: 'true' } }, { env: { THUMBGATE_UPDATE_CHANNEL: '0' } }]) {
    assert.deepEqual(prepareRuntime({ ...base, ...skip, run: install }), { ok: true, ran: false });
  }
  assert.deepEqual(prepareRuntime({ ...base, run: install }), { ok: true, ran: true });
  assert.deepEqual(prepareRuntime({ ...base, run: install }), { ok: true, ran: false }, 'an existing runtime is kept');
  assert.equal(runs, 1);
});

test('a stuck install is stopped with everything it started', { skip: process.platform === 'win32' }, () => {
  const { prepareRuntime } = require('../scripts/install-shim');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stuck-'));
  const shim = path.join(dir, 'bin', 'thumbgate-hook');
  const pidFile = path.join(dir, 'child');
  const lock = path.join(dir, 'channel-install.lock');
  const stage = path.join(dir, 'shim-stage.abc123');
  fs.mkdirSync(path.dirname(shim));
  // Like the launcher: a TERM trap that cannot run until the foreground child ends.
  fs.writeFileSync(shim, `#!/usr/bin/env bash\ntrap 'exit 143' TERM\nmkdir ${JSON.stringify(lock)} ${JSON.stringify(stage)}\nbash -c 'echo $$ > "$0"; exec sleep 30' ${JSON.stringify(pidFile)}\n`, { mode: 0o755 });
  const started = Date.now();
  assert.deepEqual(prepareRuntime({ env: { PATH: process.env.PATH }, shim, runtimeBin: path.join(dir, 'none'), timeout: 1500 }), { ok: false, ran: true });
  assert.ok(Date.now() - started < 15000, 'init does not wait for the stuck child');
  const child = Number(fs.readFileSync(pidFile, 'utf8'));
  const state = () => { try { process.kill(child, 0); return /\nState:\s+Z/.test(fs.readFileSync(`/proc/${child}/status`, 'utf8')) ? 'gone' : 'alive'; } catch { return 'gone'; } };
  for (let i = 0; i < 40 && state() === 'alive'; i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.equal(state(), 'gone');
  assert.equal(fs.existsSync(lock), false, 'the next try does not wait for a dead installer');
  assert.equal(fs.existsSync(stage), false, 'the partial download is removed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a timed-out wait leaves another installer\'s lock and download alone', { skip: process.platform === 'win32' }, () => {
  const { prepareRuntime } = require('../scripts/install-shim');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-other-'));
  const shim = path.join(dir, 'bin', 'thumbgate-hook');
  const theirs = ['channel-install.lock', 'shim-stage.theirs'].map((name) => path.join(dir, name));
  for (const d of [path.dirname(shim), ...theirs]) fs.mkdirSync(d);
  fs.writeFileSync(shim, '#!/usr/bin/env bash\nexec sleep 30\n', { mode: 0o755 });
  assert.deepEqual(prepareRuntime({ env: { PATH: process.env.PATH }, shim, runtimeBin: path.join(dir, 'none'), timeout: 500 }), { ok: false, ran: true });
  assert.deepEqual(theirs.map((d) => fs.existsSync(d)), [true, true]);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('when the runtime cannot be downloaded', () => {
  const { spawnSync } = require('node:child_process');
  let tmpDir;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-no-runtime-')); });
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const repo = path.join(__dirname, '..');

  // Runs as an installed package (not a source checkout) whose runtime download always fails.
  function runInstalled(args) {
    const stub = path.join(tmpDir, 'stub.js');
    const calls = path.join(tmpDir, 'downloads');
    fs.writeFileSync(stub, [
      "const path = require('node:path');",
      "const fs = require('node:fs');",
      'const repo = process.env.TG_STUB_REPO;',
      'const calls = process.env.TG_STUB_CALLS;',
      "require(path.join(repo, 'scripts', 'mcp-config')).isSourceCheckout = () => false;",
      "require(path.join(repo, 'scripts', 'install-shim')).prepareRuntime = () => { fs.appendFileSync(calls, 'x'); return { ok: false, ran: true }; };",
      "require(path.join(repo, 'scripts', 'runtime-auto-update')).refreshRuntimeOnInit = () => {};",
    ].join('\n'));
    const cwd = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(cwd), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    const result = spawnSync(process.execPath, ['-r', stub, ...args], {
      cwd, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, PATH: '/usr/bin:/bin', TG_STUB_REPO: repo, TG_STUB_CALLS: calls, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1' },
    });
    return { ...result, all: `${result.stdout}${result.stderr}`, downloads: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').length : 0 };
  }
  const claudeHooks = () => {
    const file = path.join(tmpDir, '.claude', 'settings.json');
    return fs.existsSync(file) ? JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).hooks || {}) : '{}';
  };

  for (const args of [['init'], ['init', '--agent', 'claude-code']]) {
    test(`${args.join(' ')} fails, adds no hooks and does not say it is initialized`, () => {
      const r = runInstalled([path.join(repo, 'bin', 'cli.js'), ...args]);
      assert.equal(r.status, 1, r.all);
      assert.match(r.all, /could not download the ThumbGate runtime/);
      assert.doesNotMatch(r.all, /initialized\.|Claude Code: already configured/);
      assert.equal(claudeHooks(), '{}');
      assert.equal(r.downloads, 1, 'the download is tried once');
    });
  }

  test('a failed init still keeps .thumbgate/ out of git', () => {
    fs.mkdirSync(path.join(tmpDir, 'project'), { recursive: true });
    spawnSync('git', ['init', '-q', path.join(tmpDir, 'project')]);
    runInstalled([path.join(repo, 'bin', 'cli.js'), 'init', '--agent', 'claude-code']);
    assert.match(fs.readFileSync(path.join(tmpDir, 'project', '.gitignore'), 'utf8'), /\.thumbgate\//);
  });

  for (const [command, claim] of [['quick-start', /Enforcement setup complete/], ['install', /Success!|already configured\./], ['cloud-setup', /Claude Code hooks: (already )?wired/]]) {
    test(`${command} fails and does not claim success`, () => {
      const r = runInstalled([path.join(repo, 'bin', 'cli.js'), command]);
      assert.equal(r.status, 1, r.all);
      assert.match(r.all, /could not download the ThumbGate runtime/);
      assert.doesNotMatch(r.all, claim);
    });
  }

  test('the repair at MCP start moves the hooks without downloading', () => {
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] } }));
    const r = runInstalled(['-e', `require(${JSON.stringify(path.join(repo, 'scripts', 'claude-self-heal'))}).repairUnreadClaudeHooks()`]);
    assert.equal(r.status, 0, r.all);
    assert.equal(r.downloads, 0);
    assert.match(claudeHooks(), /thumbgate-hook/);
  });
});
