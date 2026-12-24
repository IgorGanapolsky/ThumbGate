'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const {
  parseWorktreePaths,
  publishedCliAvailable,
  portableMcpEntry,
  codexAutoUpdateCliEntry,
  codexAutoUpdateMcpEntry,
  localMcpEntry,
  resolveMcpEntry,
  resolveLocalServerPath,
  resolveStableSourceRoot,
  isSourceCheckout,
} = require('../scripts/mcp-config');

describe('mcp-config', () => {
  it('parseWorktreePaths extracts worktree lines from porcelain output', () => {
    const raw = 'worktree /home/user/repo\nHEAD abc123\nbranch refs/heads/main\n\nworktree /home/user/repo-wt\nHEAD def456\n';
    const result = parseWorktreePaths(raw);
    assert.deepStrictEqual(result, ['/home/user/repo', '/home/user/repo-wt']);
  });

  it('parseWorktreePaths returns empty array for empty input', () => {
    assert.deepStrictEqual(parseWorktreePaths(''), []);
    assert.deepStrictEqual(parseWorktreePaths(null), []);
  });

  function assertLocalLauncher(entry, subcommand = 'serve') {
    assert.strictEqual(entry.command, 'sh');
    assert.deepStrictEqual(entry.args.slice(0, 1), ['-lc']);
    const command = entry.args[1];
    assert.ok(command.includes('[ -x "$HOME/.local/bin/thumbgate" ]'));
    assert.ok(command.includes(`exec "$HOME/.local/bin/thumbgate" '${subcommand}'`));
    assert.ok(command.includes(`exec thumbgate '${subcommand}'`));
    assert.match(command, /exit 2/);
    assert.doesNotMatch(command, /thumbgate@|\b(?:curl|wget)\b|node_modules/);
  }

  it('portableMcpEntry selects the local launcher across versions', () => {
    assertLocalLauncher(portableMcpEntry('1.2.3'));
    assert.deepStrictEqual(portableMcpEntry('1.2.3'), portableMcpEntry('2.0.0'));
  });

  it('Codex starts the local MCP server without downloading a runtime', () => {
    assertLocalLauncher(codexAutoUpdateMcpEntry());
  });

  it('resolveMcpEntry uses a local launcher for published external installs', () => {
    process.env.THUMBGATE_PUBLISH_STATE = 'published';
    process.env.THUMBGATE_PUBLISHED_CLI_STATE = 'available';
    try {
      const entry = resolveMcpEntry({
        pkgRoot: path.resolve(__dirname, '..'),
        pkgVersion: '1.2.3',
        scope: 'project',
        targetDir: path.join(path.sep, 'tmp', 'external-thumbgate-consumer'),
      });

      assertLocalLauncher(entry);
    } finally {
      delete process.env.THUMBGATE_PUBLISH_STATE;
      delete process.env.THUMBGATE_PUBLISHED_CLI_STATE;
    }
  });

  it('resolveMcpEntry uses a local launcher outside source checkouts', () => {
    const pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-non-source-'));
    try {
      const entry = resolveMcpEntry({
        pkgRoot,
        pkgVersion: '1.2.3',
        scope: 'project',
        targetDir: pkgRoot,
      });

      assertLocalLauncher(entry);
    } finally {
      fs.rmSync(pkgRoot, { recursive: true, force: true });
    }
  });
  it('codexAutoUpdateCliEntry supports hook commands with the same fast-start policy', () => {
    assertLocalLauncher(codexAutoUpdateCliEntry(['gate-check']), 'gate-check');
  });

  it('localMcpEntry returns node command pointing to server-stdio.js', () => {
    const pkgRoot = '/fake/root';
    const entry = localMcpEntry(pkgRoot);
    assert.strictEqual(entry.command, 'node');
    assert.ok(entry.args[0].endsWith('server-stdio.js'));
  });

  it('isSourceCheckout returns true for repo with .git', () => {
    const pkgRoot = path.resolve(__dirname, '..');
    assert.strictEqual(isSourceCheckout(pkgRoot), true);
  });

  it('resolveStableSourceRoot falls back safely when pkgRoot is omitted', () => {
    const stableRoot = resolveStableSourceRoot();
    assert.ok(typeof stableRoot === 'string' && stableRoot.length > 0);
    assert.ok(path.isAbsolute(stableRoot));
  });

  it('publishedCliAvailable respects the explicit availability override', () => {
    process.env.THUMBGATE_PUBLISHED_CLI_STATE = 'available';
    try {
      assert.equal(publishedCliAvailable('0.9.10'), true);
    } finally {
      delete process.env.THUMBGATE_PUBLISHED_CLI_STATE;
    }
  });
});
