'use strict';

const fs = require('fs');
const path = require('path');
const {
  isSourceCheckout,
  publishedCliAvailable,
} = require('./mcp-config');
const { publishedCliShellCommand } = require('./published-cli');
const { shimInstalled, shimPath } = require('./install-shim');

const PKG_ROOT = path.join(__dirname, '..');

function packageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  return pkg.version;
}

function shellQuote(value) {
  return JSON.stringify(String(value));
}

// A linked git worktree (or anything under .thumbgate-worktrees) is deleted after merge.
// A hook that points inside one breaks every tool call once it is gone (23 Nov 2026).
function isDisposableCheckout(root) {
  const normalized = String(root).split(path.sep).join('/');
  if (normalized.includes('/.thumbgate-worktrees/') || normalized.includes('/worktrees/')) return true;
  try {
    return fs.statSync(path.join(root, '.git')).isFile();
  } catch {
    return false;
  }
}

function resolveCliCommand(subcommand) {
  // Source checkout: direct node command for development, but never from a disposable
  // worktree. Those get the stable launcher at ~/.thumbgate/bin/thumbgate-hook.
  if (isSourceCheckout(PKG_ROOT)) {
    if (isDisposableCheckout(PKG_ROOT)) {
      return `${shellQuote(shimPath())} ${subcommand}`;
    }
    return `node ${shellQuote(path.join(PKG_ROOT, 'bin', 'cli.js'))} ${subcommand}`;
  }
  // Prefer stable shim — always resolves @latest, survives version bumps
  if (shimInstalled()) {
    return `${shellQuote(shimPath())} ${subcommand}`;
  }
  return publishedCliShellCommand(packageVersion(), [subcommand]);
}

function resolveCodexCliCommand(subcommand) {
  // Global hooks use @latest so worktree cleanup cannot strand them.
  if (isSourceCheckout(PKG_ROOT) && process.env.THUMBGATE_CODEX_USE_SOURCE_RUNTIME === '1') {
    return `node ${shellQuote(path.join(PKG_ROOT, 'bin', 'cli.js'))} ${subcommand}`;
  }
  return publishedCliShellCommand('latest', [subcommand]);
}

// Register the names at load time for uninstall, but choose each launcher at
// call time. The installer can create the shim after this module loads.
const names = new Set();
function hook(name, resolve = resolveCliCommand) {
  names.add(name);
  return () => resolve(name);
}

function isPinnedCursorShellGateCommand(command) {
  return /cursor-shell-gate\.js/.test(String(command || ''));
}

module.exports = {
  packageVersion,
  publishedHookCommandsAvailable: publishedCliAvailable,
  resolveCliCommand,
  resolveCodexCliCommand,
  buildPortableHookCommand: resolveCliCommand,
  buildCodexPortableHookCommand: resolveCodexCliCommand,
  cursorCliHookCommand: resolveCliCommand,
  isPinnedCursorShellGateCommand,
  isDisposableCheckout,
  preToolHookCommand: hook('gate-check'),
  userPromptHookCommand: hook('hook-auto-capture'),
  sessionStartHookCommand: hook('session-start'),
  cacheUpdateHookCommand: hook('cache-update'),
  claimStopHookCommand: hook('claim-stop-check'),
  observeToolResultHookCommand: hook('observe-tool-result'),
  toolResultScanHookCommand: hook('tool-result-scan'),
  skillShellHookCommand: hook('skill-shell-gate'),
  statuslineCommand: hook('statusline-render'),
  verifyStopHookCommand: hook('verify-stop'),
  cursorShellGateHookCommand: hook('cursor-gate'),
  codexPreToolHookCommand: hook('gate-check', resolveCodexCliCommand),
  codexUserPromptHookCommand: hook('hook-auto-capture', resolveCodexCliCommand),
  codexSessionStartHookCommand: hook('session-start', resolveCodexCliCommand),
  codexCacheUpdateHookCommand: hook('cache-update', resolveCodexCliCommand),
  codexObserveToolResultHookCommand: hook('observe-tool-result', resolveCodexCliCommand),
  codexStatuslineCommand: hook('statusline-render', resolveCodexCliCommand),
};
module.exports.hookSubcommands = Object.freeze([...names]);
