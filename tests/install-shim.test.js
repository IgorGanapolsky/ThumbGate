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

  test('slow path installs the SHA-256-checked release channel tarball before falling back to npx', () => {
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { shimContent } = require('../scripts/install-shim');
    const content = shimContent();
    assert.ok(content.includes('channel-github'), 'should read the GitHub release channel');
    assert.ok(content.includes('--proto =https'), 'channel downloads are https only');
    assert.ok(content.includes('THUMBGATE_UPDATE_CHANNEL'), 'should honour the channel opt-out');
    assert.ok(content.includes('"$GOT" != "$WANT"') && content.includes('"$WANT" != "$POINTER"'), 'should compare the tarball hash with both published hashes');
    assert.ok(content.indexOf('if channel_install; then') < content.indexOf('exec npx --yes'), 'channel comes before npx');
  });

  test('with the channel unreachable the shim falls back to npx', () => {
    const { spawnSync } = require('child_process');
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    const shim = installShim();
    const bin = path.join(tmpDir, 'fakebin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 22\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho npx-fallback\n', { mode: 0o755 });
    const r = spawnSync('bash', [shim, 'gate-check'], { env: { ...process.env, HOME: tmpDir, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.match(r.stdout, /npx-fallback/);
  });

  test('a tarball whose hash does not match the published hash is never installed', () => {
    const { spawnSync } = require('child_process');
    delete require.cache[require.resolve('../scripts/install-shim')];
    const { installShim } = require('../scripts/install-shim');
    const shim = installShim();
    const bin = path.join(tmpDir, 'fakebin2');
    fs.mkdirSync(bin);
    const sha = 'a'.repeat(64);
    // curl writes latest.txt, a tarball and a .sha256 file whose value differs from the tarball's real hash.
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; https://*) url="$1";; esac; shift; done\ncase "$url" in *latest.txt) echo "9.9.9 ${sha}" > "$out";; *.sha256) echo "${sha}" > "$out";; *) echo tampered > "$out";; esac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho npm-was-called >> "$HOME/npm-calls"\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho npx-fallback\n', { mode: 0o755 });
    const r = spawnSync('bash', [shim, 'gate-check'], { env: { ...process.env, HOME: tmpDir, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.match(r.stdout, /npx-fallback/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'npm-calls')), false, 'npm must not install an unverified tarball');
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
