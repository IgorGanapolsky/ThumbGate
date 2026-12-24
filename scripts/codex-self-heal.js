'use strict';

const fs = require('fs');
const path = require('path');
const { wireCodexHooks } = require('./auto-wire-hooks');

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

function repairCodexHooks(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || '';
  if (!shouldAttemptCodexSelfHeal({ env, homeDir })) {
    return { changed: false, skipped: true, reason: 'codex-not-detected' };
  }

  const settingsPath = options.settingsPath || codexConfigPath(homeDir, env);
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
