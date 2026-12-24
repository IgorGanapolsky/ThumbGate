'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('node:child_process');

describe('install-shim', () => {
  let tmpDir;
  let originalHome;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-shim-test-'));
    originalHome = process.env.HOME;
    process.env.HOME = tmpDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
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

  // Copy the real shim builder to a fixture install so missing-file tests never touch the checkout.
  function makeFixture({ managed = false, portable = true } = {}) {
    const prefix = path.join(tmpDir, "owner's install");
    const root = managed ? path.join(prefix, 'lib', 'thumbgate', '1.0.0') : path.join(prefix, 'host plugin');
    const builder = path.join(root, 'scripts', 'install-shim.js');
    fs.mkdirSync(path.dirname(builder), { recursive: true });
    fs.copyFileSync(require.resolve('../scripts/install-shim'), builder);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ thumbgatePortable: portable ? 1 : 0 }));
    const { installShim } = require(builder);
    const shim = installShim();
    const cli = path.join(root, 'bin', 'cli.js');
    const launcher = path.join(prefix, 'bin', 'thumbgate');
    function writeCli(file, version) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `console.log(JSON.stringify([${JSON.stringify(version)}, ...process.argv.slice(2)]));`);
    }
    const invoke = (args, extra = {}, input = '') => spawnSync(shim, args, {
      env: { ...process.env, HOME: tmpDir, THUMBGATE_FAIL_MODE: 'closed', ...extra }, input, encoding: 'utf8',
    });
    return { shim, cli, launcher, writeCli, invoke };
  }

  test('the shim uses the recorded Node executable and local files only', () => {
    const { shim, cli, writeCli, invoke } = makeFixture();
    const content = fs.readFileSync(shim, 'utf8');
    assert.ok(content.startsWith('#!/bin/sh'));
    assert.ok(content.includes('exec "$NODE" "$CLI" "$@"'));
    assert.doesNotMatch(content, /\b(?:curl|wget)\b|CHANNEL_BASE_URL|@latest/);
    writeCli(cli, 'local');
    const args = ['gate-check', "it's quoted", '$HOME', ''];
    const result = invoke(args, { PATH: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['local', ...args]);
  });

  test('a managed hook follows an explicit launcher update without rewriting itself', () => {
    const { shim, cli, launcher, writeCli, invoke } = makeFixture({ managed: true });
    const original = fs.readFileSync(shim, 'utf8');
    writeCli(cli, 'old');
    writeCli(launcher, 'current');
    assert.deepEqual(JSON.parse(invoke(['serve']).stdout), ['current', 'serve']);
    writeCli(launcher, 'new');
    assert.deepEqual(JSON.parse(invoke(['gate-check']).stdout), ['new', 'gate-check']);
    assert.equal(fs.readFileSync(shim, 'utf8'), original);
  });

  test('host plugins and unmarked legacy installs stay pinned to their own CLI', () => {
    for (const options of [{}, { managed: true, portable: false }]) {
      const { cli, launcher, writeCli, invoke } = makeFixture(options);
      writeCli(cli, 'pinned');
      writeCli(launcher, 'unrelated');
      assert.deepEqual(JSON.parse(invoke(['gate-check']).stdout), ['pinned', 'gate-check']);
    }
  });

  test('missing runtime leaves existing state, symlinks and locks untouched and does not try PATH', () => {
    const { invoke } = makeFixture();
    const dir = path.join(tmpDir, '.thumbgate');
    const target = path.join(tmpDir, 'legacy');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'state'), 'keep');
    fs.symlinkSync(target, path.join(dir, 'runtime'));
    fs.mkdirSync(path.join(dir, 'channel-install.lock'));
    fs.writeFileSync(path.join(tmpDir, 'thumbgate'), '#!/bin/sh\necho unexpected\n', { mode: 0o755 });
    const before = fs.readdirSync(dir);
    const result = invoke(['gate-check'], { PATH: tmpDir + ':' + process.env.PATH }, '{"tool_name":"Write"}');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /https:\/\/thumbgate\.ai\/install/);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readdirSync(dir), before);
    assert.ok(fs.lstatSync(path.join(dir, 'runtime')).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(target), ['state']);
    assert.equal(fs.readFileSync(path.join(target, 'state'), 'utf8'), 'keep');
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

  test('hook-runtime uses shim path when shim is installed (non-source-checkout)', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    installShim();

    // Stub isSourceCheckout to return false (simulates an installed distribution)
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
    const { invoke: runIn } = makeFixture();
    const bashCall = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
    const readCall = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } });
    const closed = runIn(['gate-check'], {}, bashCall);
    assert.equal(closed.status, 2, 'default is fail-closed: exit 2, which Claude Code treats as a block');
    assert.match(closed.stderr, /blocking this tool call/);
    assert.equal(runIn(['gate-check'], {}, readCall).status, 0, 'a read-only tool still passes so the agent can report the repair');
    assert.equal(runIn(['gate-check'], { THUMBGATE_FAIL_MODE: 'closed' }, bashCall).status, 2);
    assert.equal(runIn(['gate-check'], { THUMBGATE_FAIL_MODE: 'open' }, bashCall).status, 1, 'THUMBGATE_FAIL_MODE=open opts out');
    assert.equal(runIn(['status'], {}).status, 1, 'only gate-check is blocked');
  });
});
