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
    assert.ok(content.includes('thumbgate@latest'), 'should reference @latest for auto-update');
    assert.ok(content.includes('npx --yes'), 'should use npx fallback');
  });

  // Runs the installed shim with stub curl, npm, node-free tools on PATH. `curl` serves a tarball whose real hash is
  // `served`, a .sha256 file saying `shaFile` and a latest.txt saying `pointer`.
  function runShim({ pointer, shaFile, version = '99.0.0', npmBody = 'mkdir -p "$2/node_modules/.bin" && : > "$2/node_modules/.bin/thumbgate" && chmod +x "$2/node_modules/.bin/thumbgate"', pre } = {}) {
    const { spawnSync } = require('child_process');
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    const shim = installShim();
    const bin = path.join(tmpDir, 'fakebin');
    fs.mkdirSync(bin, { recursive: true });
    const real = require('crypto').createHash('sha256').update('tarball\n').digest('hex');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; https://*) url="$1";; esac; shift; done\ncase "$url" in *latest.txt) echo "${version} ${pointer || real}" > "$out";; *.sha256) echo "${shaFile || real}" > "$out";; *) echo tarball > "$out";; esac\n`, { mode: 0o755 });
    // npm stub: `npm install --prefix DIR ... pkg.tgz` creates DIR/node_modules/.bin/thumbgate that prints runtime-ran.
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho call >> "$HOME/npm-calls"\nwhile [ $# -gt 0 ]; do case "$1" in --prefix) d="$2"; shift;; esac; shift; done\nmkdir -p "$d/node_modules/.bin" "$d/node_modules/thumbgate"\nprintf '#!/bin/sh\\necho runtime-ran\\n' > "$d/node_modules/.bin/thumbgate"; chmod +x "$d/node_modules/.bin/thumbgate"\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho npx-fallback\n', { mode: 0o755 });
    // node stub is not used: the real node runs, but better-sqlite3 is absent from the stub package, so tests set THUMBGATE_TEST_NATIVE to skip nothing; see native test below.
    if (pre) pre(tmpDir);
    return spawnSync('bash', [shim, 'gate-check'], { env: { ...process.env, HOME: tmpDir, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  }

  test('the channel address is fixed in the shim and not read from the environment', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');
    const content = shimContent();
    assert.ok(content.includes('https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github'));
    assert.doesNotMatch(content, /CHANNEL_BASE_URL/, 'no environment override of the download host');
    assert.ok(content.includes('--proto =https'), 'channel downloads are https only');
    assert.ok(content.includes('THUMBGATE_UPDATE_CHANNEL'), 'should honour the channel opt-out');
    assert.ok(content.indexOf('if channel_install; then') < content.indexOf('exec npx --yes'), 'channel comes before npx');
  });

  test('with the channel unreachable the shim falls back to npx and pauses channel tries', () => {
    const r = runShim({ version: 'not-a-version' });
    assert.match(r.stdout, /npx-fallback/);
    assert.match(r.stderr, /release channel not used/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-fail')), true, 'a failure stamp pauses retries');
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'channel-install.lock')), false, 'the lock is released');
  });

  test('a tarball whose hash does not match the published hash is never installed', () => {
    const r = runShim({ pointer: 'a'.repeat(64), shaFile: 'a'.repeat(64) });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false, 'npm must not install an unverified tarball');
  });

  test('latest.txt and the .sha256 file disagreeing is refused even when the bytes match one of them', () => {
    const real = require('crypto').createHash('sha256').update('tarball\n').digest('hex');
    const r = runShim({ pointer: real, shaFile: 'b'.repeat(64) });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false);
  });

  test('a build older than the one that wrote the shim is refused', () => {
    const r = runShim({ version: '0.0.1' });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false);
  });

  test('an existing runtime directory is never replaced', () => {
    const r = runShim({ pre: (h) => { fs.mkdirSync(path.join(h, '.thumbgate', 'runtime', 'keep'), { recursive: true }); } });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'runtime', 'keep')), true, 'existing contents survive');
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false);
  });

  test('a symlinked runtime directory is left alone', () => {
    const target = path.join(tmpDir, 'pinned');
    const r = runShim({ pre: (h) => { fs.mkdirSync(target); fs.mkdirSync(path.join(h, '.thumbgate'), { recursive: true }); fs.symlinkSync(target, path.join(h, '.thumbgate', 'runtime')); } });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.lstatSync(path.join(tmpDir, '.thumbgate', 'runtime')).isSymbolicLink(), true);
  });

  test('a held lock sends other hooks straight to npx', () => {
    const r = runShim({ pre: (h) => { fs.mkdirSync(path.join(h, '.thumbgate', 'channel-install.lock'), { recursive: true }); } });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false);
  });

  test('a runtime whose native module does not load is not installed', () => {
    // The stub package has no better-sqlite3, so the native check fails and nothing is moved into place.
    const r = runShim({});
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.thumbgate', 'runtime', 'node_modules', '.bin', 'thumbgate')), false);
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

  test('shim makes background upgrades opt-in instead of default self-mutation', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');

    const content = shimContent();
    assert.ok(content.includes('THUMBGATE_SHIM_AUTO_UPDATE'), 'should gate background upgrades behind an env toggle');
    assert.ok(content.includes('nohup npm install'), 'should retain an explicit opt-in upgrade path');
    assert.doesNotMatch(content, /if \[ -x "\$RUNTIME_BIN" \]; then\n\s*\( nohup npm install/, 'fast path must not upgrade unconditionally');
    assert.ok(content.includes('>/dev/null 2>&1'), 'background upgrade should be silent');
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
});
