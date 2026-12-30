'use strict';

/**
 * Is ThumbGate installed as a Claude Code plugin, and what does the plugin wire?
 *
 * A plugin install writes nothing into .claude/settings.json hooks or .mcp.json: Claude Code loads the hooks from the
 * plugin's hooks/hooks.json and the MCP server from .claude-plugin/plugin.json. So `doctor` must not read the absence
 * of those settings entries as "not installed" and tell a plugin user to run `thumbgate init`.
 *
 * Active means either the ThumbGate plugin is enabled in a Claude settings file (enabledPlugins "thumbgate@<marketplace>")
 * or this copy of ThumbGate is itself the plugin (CLAUDE_PLUGIN_ROOT points here, or it lives in Claude's plugin cache).
 * What the plugin wires is read from this copy's own plugin manifest and hooks file, never assumed.
 */

const fs = require('node:fs');
const path = require('node:path');

const PKG_ROOT = path.join(__dirname, '..');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function settingsFiles(projectRoot, homeDir) {
  const files = [];
  if (homeDir) files.push(path.join(homeDir, '.claude', 'settings.json'));
  if (projectRoot) {
    files.push(path.join(projectRoot, '.claude', 'settings.json'));
    files.push(path.join(projectRoot, '.claude', 'settings.local.json'));
  }
  return files;
}

// Claude Code precedence: local beats project beats user, and `false` in a higher file switches the plugin off.
// `settingsFiles` lists lowest precedence first, so a later file overwrites an earlier one. Returns the file that
// leaves a ThumbGate plugin id on, or null.
function enabledInSettings(projectRoot, homeDir) {
  const effective = new Map();
  for (const file of settingsFiles(projectRoot, homeDir)) {
    const enabled = readJson(file)?.enabledPlugins;
    if (!enabled || typeof enabled !== 'object') continue;
    for (const [id, on] of Object.entries(enabled)) {
      if (/^thumbgate@/i.test(id)) effective.set(id, { on: on === true, file });
    }
  }
  return [...effective.values()].find((entry) => entry.on)?.file || null;
}

function realOrResolved(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

/** True when this copy of ThumbGate is the Claude Code plugin itself (its hooks and MCP server run from here). */
function runningAsPlugin(env = process.env, pkgRoot = PKG_ROOT) {
  const root = path.resolve(pkgRoot);
  if (env.CLAUDE_PLUGIN_ROOT) {
    const pluginRoot = path.resolve(env.CLAUDE_PLUGIN_ROOT);
    if (pluginRoot === root || realOrResolved(pluginRoot) === realOrResolved(root)) return true;
  }
  return root.split(path.sep).join('/').includes('/.claude/plugins/');
}

function hookCommands(hooksConfig, event) {
  const entries = hooksConfig?.hooks?.[event];
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []))
    .map((hook) => [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].filter(Boolean).join(' '));
}

// What this copy's plugin manifest wires: the gate-check PreToolUse hook, the claim-stop-check Stop hook, the MCP server.
function pluginWiring(pkgRoot = PKG_ROOT) {
  const manifest = readJson(path.join(pkgRoot, '.claude-plugin', 'plugin.json'));
  if (!manifest) return { manifest: false, preToolUse: false, stop: false, mcpServer: false };
  const hooksPath = typeof manifest.hooks === 'string' ? path.join(pkgRoot, manifest.hooks) : path.join(pkgRoot, 'hooks', 'hooks.json');
  const hooksConfig = readJson(hooksPath);
  return {
    manifest: true,
    preToolUse: hookCommands(hooksConfig, 'PreToolUse').some((cmd) => /\bgate-check\b/.test(cmd)),
    stop: hookCommands(hooksConfig, 'Stop').some((cmd) => /\b(claim-stop-check|hook-stop-anti-claim)\b/.test(cmd)),
    mcpServer: Boolean(manifest.mcpServers && manifest.mcpServers.thumbgate),
  };
}

function thumbgatePluginState({ projectRoot = process.cwd(), homeDir = null, env = process.env, pkgRoot = PKG_ROOT } = {}) {
  const enabledIn = enabledInSettings(projectRoot, homeDir || env.HOME || env.USERPROFILE || null);
  const self = runningAsPlugin(env, pkgRoot);
  const wiring = pluginWiring(pkgRoot);
  const active = Boolean((enabledIn || self) && wiring.manifest);
  return {
    active,
    source: enabledIn ? 'enabledPlugins' : (self ? 'plugin-copy' : null),
    enabledIn,
    preToolUse: active && wiring.preToolUse,
    stop: active && wiring.stop,
    mcpServer: active && wiring.mcpServer,
  };
}

module.exports = { thumbgatePluginState, pluginWiring, hookCommands, runningAsPlugin };
