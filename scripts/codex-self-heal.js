'use strict';

const fs = require('fs');
const path = require('path');
const { wireCodexHooks } = require('./auto-wire-hooks');

function codexDir(homeDir) {
  return path.join(homeDir, '.codex');
}

function codexConfigPath(homeDir) {
  return path.join(codexDir(homeDir), 'config.json');
}

function shouldAttemptCodexSelfHeal(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || '';
  if (!homeDir) return false;
  if (env.THUMBGATE_DISABLE_CODEX_SELF_HEAL === '1') return false;
  return fs.existsSync(codexDir(homeDir));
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

  const settingsPath = options.settingsPath || codexConfigPath(homeDir);
  try {
    // No runtime download here: this runs at MCP start, and the server must answer at once.
    return wireCodexHooks({ settingsPath, dryRun: options.dryRun, fetchRuntime: false });
  } catch (error) {
    return { changed: false, skipped: true, reason: 'repair-failed', error };
  }
}

module.exports = {
  codexConfigPath,
  repairCodexHooks,
  shouldAttemptCodexSelfHeal,
};
