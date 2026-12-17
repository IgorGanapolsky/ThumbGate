#!/usr/bin/env node
'use strict';

// Remove only the hooks the Claude plugin replaces. Keep status lines and independent checks.
//
//   thumbgate migrate-to-plugin            remove the old hooks and MCP entry (a .bak copy of each file is kept)
//   thumbgate migrate-to-plugin --dry-run  show what would change
//
// Run it yourself in a terminal (in Claude Code, type ! before it): ThumbGate's own guard denies settings edits by an agent.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripThumbGate } = require('./uninstall');

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

/** True when Claude Code has the ThumbGate plugin installed and not disabled. */
function pluginInstalled(home = homeDir()) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    const plugins = data.plugins || data;
    return Object.keys(plugins).some((k) => /^thumbgate@/.test(k) && (Array.isArray(plugins[k]) ? plugins[k].length > 0 : Boolean(plugins[k])));
  } catch {
    return false;
  }
}

function settingsFiles(home, projectDir) {
  return [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(projectDir, '.claude', 'settings.json'),
    path.join(projectDir, '.claude', 'settings.local.json'),
  ].filter((f, i, all) => all.indexOf(f) === i);
}

function pluginReplaces(event, id, matcher) {
  const groups = require('../hooks/hooks.json').hooks[event];
  return Array.isArray(groups) && groups.some((g) =>
    (!g.matcher || g.matcher === '.*' || g.matcher === matcher) &&
    g.hooks.some(({ args }) => args?.[0]?.endsWith('/bin/cli.js') && args[1] === id));
}

/** Old ThumbGate hook and MCP entries in Claude Code settings: [{ file, removed, next }]. Never throws. */
function findDuplicates({ home = homeDir(), projectDir = process.cwd() } = {}) {
  const out = [];
  for (const file of settingsFiles(home, projectDir)) {
    try {
      if (!fs.existsSync(file)) continue;
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { next, removed } = stripThumbGate(settings, { home, replaces: pluginReplaces });
      if (removed.length) out.push({ file, removed, next });
    } catch { /* unreadable settings are left alone */ }
  }
  return out;
}

/** One line for session start when the plugin and old hooks are both active, else null. */
function duplicateNotice(opts = {}) {
  const home = opts.home || homeDir();
  if (!pluginInstalled(home)) return null;
  const dup = findDuplicates({ home, projectDir: opts.projectDir || process.cwd() });
  if (!dup.length) return null;
  return 'ThumbGate is installed as a plugin and also as older hooks in your Claude Code settings, so each command is checked twice. '
    + 'To keep the plugin only, run in a terminal: thumbgate migrate-to-plugin (in Claude Code: ! thumbgate migrate-to-plugin).';
}

function migrate({ dryRun = false, force = false, home = homeDir(), projectDir = process.cwd(), now = Date.now() } = {}) {
  if (!force && !pluginInstalled(home)) {
    return { ok: false, reason: 'The ThumbGate plugin is not installed, so nothing was removed. Install it first: /plugin install thumbgate@thumbgate-marketplace', changes: [] };
  }
  const changes = [];
  for (const { file, removed, next } of findDuplicates({ home, projectDir })) {
    if (!dryRun) {
      fs.copyFileSync(file, `${file}.bak-${now}`);
      fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    }
    changes.push({ file, removed });
  }
  return { ok: true, dryRun, changes };
}

function formatReport(result) {
  if (!result.ok) return result.reason;
  if (!result.changes.length) return 'No older ThumbGate hooks found next to the plugin. Nothing to do.';
  const lines = [];
  for (const c of result.changes) {
    lines.push(`${result.dryRun ? 'Would remove' : 'Removed'} from ${c.file}:`);
    for (const r of c.removed) lines.push(`  - ${r}`);
  }
  lines.push('', result.dryRun ? 'Run again without --dry-run to apply.' : 'A .bak copy of each file was kept. Restart Claude Code so only the plugin\'s hooks run.');
  return lines.join('\n');
}

module.exports = { pluginInstalled, findDuplicates, duplicateNotice, migrate, formatReport };
