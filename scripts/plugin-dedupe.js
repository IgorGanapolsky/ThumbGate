#!/usr/bin/env node
'use strict';

// Plugin migration keeps independent hooks. Preview with migrate-to-plugin --dry-run.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripThumbGate } = require('./uninstall');

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

// A user hook may apply outside this project. Only one unambiguous,
// user-wide installation can replace it. Read plugin files as data.
function installedHooks(home, projectDir) {
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const data = read(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
    const plugins = data.plugins || data;
    const keys = Object.keys(plugins).filter(k => k.startsWith('thumbgate@'));
    if (keys.length !== 1) return;
    const key = keys[0];
    const installs = plugins[key];
    if (!Array.isArray(installs) || installs.length !== 1 || installs[0].scope !== 'user') return;
    const root = installs[0].installPath;
    if (!path.isAbsolute(root) || !fs.statSync(path.join(root, 'bin', 'cli.js')).isFile()) return;
    for (const file of settingsFiles(home, projectDir)) {
      if (fs.existsSync(file) && read(file).enabledPlugins?.[key] === false) return;
    }
    const { hooks } = read(path.join(root, 'hooks', 'hooks.json'));
    if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) return { hooks, root };
  } catch { return; }
}

function pluginInstalled(home = homeDir(), projectDir = process.cwd()) {
  return Boolean(installedHooks(home, projectDir));
}

function settingsFiles(home, projectDir) {
  return [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(projectDir, '.claude', 'settings.json'),
    path.join(projectDir, '.claude', 'settings.local.json'),
  ].filter((f, i, all) => all.indexOf(f) === i);
}

// Earlier plugins advertised the same Stop command but ran only one gate.
// Keep the user's check unless the launcher and both gates match, without
// executing plugin code. A different build can be checked again after update.
function sameStopChecks(root) {
  try {
    return ['bin/cli.js', 'scripts/claim-gate-stop.js', 'scripts/hook-stop-anti-claim.js'].every(file => {
      const installed = path.join(root, file);
      const stat = fs.lstatSync(installed);
      const expected = fs.readFileSync(path.join(__dirname, '..', file));
      return stat.isFile() && stat.size === expected.length && expected.equals(fs.readFileSync(installed));
    });
  } catch { return false; }
}

function pluginReplaces({ hooks, root }, event, id, matcher) {
  if (id === 'claim-stop-check' && !sameStopChecks(root)) return false;
  const groups = hooks[event];
  return Array.isArray(groups) && groups.some((g) =>
    (!g.matcher || g.matcher === '.*' || g.matcher === matcher) &&
    g.hooks.some(({ type, command, args }) => type === 'command' && command === 'node' &&
      Array.isArray(args) && args[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js' && args[1] === id));
}

function findDuplicates({ home = homeDir(), projectDir = process.cwd() } = {}, plugin = installedHooks(home, projectDir)) {
  if (!plugin) return [];
  const out = [];
  for (const file of settingsFiles(home, projectDir)) {
    try {
      if (!fs.existsSync(file)) continue;
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { next, removed } = stripThumbGate(settings, { home, replaces: pluginReplaces.bind(null, plugin) });
      if (removed.length) out.push({ file, removed, next });
    } catch { /* unreadable settings are left alone */ }
  }
  return out;
}

function duplicateNotice(opts = {}) {
  if (!findDuplicates(opts).length) return null;
  return 'The installed ThumbGate plugin duplicates older Claude Code settings. '
    + 'Run thumbgate migrate-to-plugin in a terminal or ! thumbgate migrate-to-plugin in Claude Code.';
}

function migrate({ dryRun = false, force = false, home = homeDir(), projectDir = process.cwd(), now = Date.now() } = {}) {
  const plugin = installedHooks(home, projectDir) || null;
  if (!force && !plugin) {
    return { ok: false, reason: 'Could not verify an active user installation of the ThumbGate plugin. Nothing was removed.', changes: [] };
  }
  const changes = [];
  for (const { file, removed, next } of findDuplicates({ home, projectDir }, plugin)) {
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
  lines.push('', result.dryRun ? 'Run again without --dry-run to apply.' : 'A .bak copy of each file was kept. Restart Claude Code.');
  return lines.join('\n');
}

module.exports = { pluginInstalled, findDuplicates, duplicateNotice, migrate, formatReport };
