'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function shellQuote(value) {
  return JSON.stringify(String(value));
}

function runtimePrefixDir(prefixDir) {
  return prefixDir || path.join(os.homedir(), '.thumbgate', 'runtime');
}

// For GENERATED SHELL COMMANDS only. Shell command strings land in shared, committed config
// (.mcp.json entries, hook command lines), so expanding os.homedir() at generation time bakes
// the generating machine's home into files other machines execute — /Users/alice/.thumbgate
// fails with a permission error on bob's machine. shellQuote uses double quotes, so a literal
// $HOME expands at RUNTIME on whichever machine runs the command. Non-shell consumers
// (execFileSync paths) must keep using runtimePrefixDir, which returns a real filesystem path.
const SHELL_RUNTIME_PREFIX = '$HOME/.thumbgate/runtime';
// Written by `thumbgate init` (scripts/install-shim.js). It installs the SHA-256-checked GitHub release, never npm's frozen one.
const SHELL_LAUNCHER = '$HOME/.thumbgate/bin/thumbgate-hook';
// The line scripts/uninstall.js writes into its no-op stub (a test keeps the two equal).
const NOOP_MARKER = '# thumbgate-uninstalled-noop-stub';

function installedRuntimeBin(prefixDir) {
  return path.join(runtimePrefixDir(prefixDir), 'node_modules', '.bin', 'thumbgate');
}

function publishedCliArgs(pkgVersion, commandArgs = [], options = {}) {
  return [
    'exec',
    '--prefix',
    runtimePrefixDir(options.prefixDir),
    '--yes',
    '--package',
    `thumbgate@${pkgVersion}`,
    '--',
    'thumbgate',
    ...commandArgs,
  ];
}

function publishedCliShellCommand(pkgVersion, commandArgs = [], options = {}) {
  // Default to the runtime-expanded $HOME form; an explicit options.prefixDir (tests,
  // throwaway prefixes) is honoured verbatim.
  const prefixDir = options.prefixDir || SHELL_RUNTIME_PREFIX;
  const runtimeBin = installedRuntimeBin(prefixDir);
  const escapedArgs = commandArgs.map(shellQuote).join(' ');
  const fastPath = `[ -x ${shellQuote(runtimeBin)} ] && exec ${shellQuote(runtimeBin)}${escapedArgs ? ` ${escapedArgs}` : ''}`;
  const installPath = `mkdir -p ${shellQuote(prefixDir)} && exec npm ${publishedCliArgs(pkgVersion, commandArgs, { prefixDir }).map(shellQuote).join(' ')}`;
  // Only the MCP server starts through the launcher. A hook has a deadline and must block when it cannot check a call;
  // the launcher can spend minutes installing and, for most hook names, exits 1, which some agents let through.
  if (options.prefixDir || commandArgs[0] !== 'serve') return `${fastPath} || ${installPath}`;
  // `thumbgate uninstall` leaves a no-op at this path, so an uninstalled launcher must not count as a server.
  const launcher = `[ -x ${shellQuote(SHELL_LAUNCHER)} ] && ! grep -q ${shellQuote(NOOP_MARKER)} ${shellQuote(SHELL_LAUNCHER)} && exec ${shellQuote(SHELL_LAUNCHER)}${escapedArgs ? ` ${escapedArgs}` : ''}`;
  return `${fastPath} || ${launcher} || ${installPath}`;
}

function runPublishedCli(pkgVersion, commandArgs = [], options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-published-cli-'));
  const prefixDir = path.join(tmpDir, 'runtime');
  try {
    fs.mkdirSync(prefixDir, { recursive: true });
    return execFileSync('npm', publishedCliArgs(pkgVersion, commandArgs, { prefixDir }), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: options.timeout || 8000,
      cwd: tmpDir,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runPublishedCliHelp(pkgVersion, options = {}) {
  return runPublishedCli(pkgVersion, ['help'], options);
}

module.exports = {
  publishedCliArgs,
  publishedCliShellCommand,
  installedRuntimeBin,
  runtimePrefixDir,
  runPublishedCli,
  runPublishedCliHelp,
};
