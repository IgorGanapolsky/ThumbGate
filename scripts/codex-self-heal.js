'use strict';

const fs = require('fs');
const path = require('path');
const { wireCodexHooks, isThumbgateCodexCommand } = require('./auto-wire-hooks');

function codexDir(homeDir, env = process.env) {
  return env.CODEX_HOME || path.join(homeDir, '.codex');
}

function codexConfigPath(homeDir, env = process.env) {
  return path.join(codexDir(homeDir, env), 'config.json');
}

function shouldAttemptCodexSelfHeal(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || '';
  if (!homeDir) return false;
  if (env.THUMBGATE_DISABLE_CODEX_SELF_HEAL === '1') return false;
  return fs.existsSync(codexDir(homeDir, env));
}

// Repair only what was set up: ThumbGate's MCP server or one of its hooks. Removal takes both out, so it stays removed.
function codexHasThumbGate(dir) {
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } };
  if (/^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(["']?)thumbgate\1[ \t]*[\].]/im.test(read('config.toml'))) return true;
  return ['hooks.json', 'config.json'].some((name) => {
    try {
      return Object.values(JSON.parse(read(name)).hooks || {}).flat()
        .flatMap((group) => group?.hooks || [])
        .some((hook) => isThumbgateCodexCommand(hook?.command));
    } catch { return false; }
  });
}

// An uninstall leaves a do-nothing launcher for sessions still running. Only a new install replaces it, not a repair.
function uninstalled(homeDir) {
  try {
    return fs.readFileSync(path.join(homeDir, '.thumbgate', 'bin', 'thumbgate-hook'), 'utf8').includes('# thumbgate-uninstalled-noop-stub');
  } catch { return false; }
}

function repairCodexHooks(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || '';
  if (!shouldAttemptCodexSelfHeal({ env, homeDir })) {
    return { changed: false, skipped: true, reason: 'codex-not-detected' };
  }

  if (uninstalled(homeDir)) return { changed: false, skipped: true, reason: 'thumbgate-uninstalled' };

  const settingsPath = options.settingsPath || codexConfigPath(homeDir, env);
  if (!codexHasThumbGate(path.dirname(settingsPath))) return { changed: false, skipped: true, reason: 'thumbgate-not-registered' };
  try {
    // No runtime download here: this runs at MCP start, and the server must answer at once.
    const result = wireCodexHooks({ settingsPath, dryRun: options.dryRun, fetchRuntime: false });
    // Codex skips a new or changed hook until the person trusts it, so say so. stderr: stdout carries the MCP protocol.
    if (result.changed && !options.dryRun) process.stderr.write('[thumbgate] Codex hooks were updated. Open Codex and run /hooks to trust them; until then they do not run.\n');
    return result;
  } catch (error) {
    return { changed: false, skipped: true, reason: 'repair-failed', error };
  }
}

module.exports = {
  codexConfigPath,
  repairCodexHooks,
  shouldAttemptCodexSelfHeal,
};
