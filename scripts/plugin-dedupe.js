#!/usr/bin/env node
'use strict';

// Older ThumbGate installs wired hooks and an MCP server into Claude Code's settings files. The Claude plugin ships
// the same hooks and MCP server (`plugin:thumbgate:thumbgate`) itself, so with both present every command is checked
// twice and every ThumbGate MCP tool loads twice (possibly from two versions). This module:
//   1. Auto-wires or repairs ThumbGate's statusLine on plugin session-start when no statusLine is configured
//      (the plugin manifest cannot declare statusLine, so plugin-only users otherwise never see 👍/👎 + Dashboard).
//   2. Detects duplicate hooks (settings*.json) and duplicate standalone MCP servers (~/.claude.json, .mcp.json).
//   3. Removes those duplicate entries on `thumbgate migrate-to-plugin` while keeping .bak copies and statusLine.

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

/**
 * True when the plugin is installed AND switched on in a Claude settings file (user or this project), so its hooks and
 * MCP server really run here. An installed but disabled plugin protects nothing, so init must still wire ThumbGate.
 */
function pluginActive(home = homeDir(), projectDir = process.cwd()) {
  if (!pluginInstalled(home)) return false;
  try {
    return Boolean(require('./plugin-install').thumbgatePluginState({ projectRoot: projectDir, homeDir: home }).enabledIn);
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

function writeJsonAtomic(file, data, { backupNow = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backupNow !== null && fs.existsSync(file)) {
    fs.copyFileSync(file, `${file}.bak-${backupNow}`);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw err;
  }
}

function resolvePluginStatusLineCommand(env = process.env) {
  const pluginRoot = env && typeof env.CLAUDE_PLUGIN_ROOT === 'string' ? env.CLAUDE_PLUGIN_ROOT.trim() : '';
  if (pluginRoot) {
    const cli = path.join(pluginRoot, 'bin', 'cli.js');
    if (fs.existsSync(cli)) {
      const quoted = cli.includes(' ') ? `"${cli}"` : cli;
      return `node ${quoted} statusline-render`;
    }
  }
  return require('./hook-runtime').statuslineCommand();
}

function redactPath(filePath, { home = homeDir(), projectDir = process.cwd() } = {}) {
  if (!filePath || typeof filePath !== 'string') return '';
  const resolved = path.resolve(filePath);
  const resolvedHome = home ? path.resolve(home) : '';
  if (resolvedHome && (resolved === resolvedHome || resolved.startsWith(`${resolvedHome}${path.sep}`))) {
    return `~${resolved.slice(resolvedHome.length).replace(/\\/g, '/')}`;
  }
  const resolvedProj = projectDir ? path.resolve(projectDir) : '';
  if (resolvedProj && (resolved === resolvedProj || resolved.startsWith(`${resolvedProj}${path.sep}`))) {
    return `<project>${resolved.slice(resolvedProj.length).replace(/\\/g, '/')}`;
  }
  return path.basename(resolved);
}

/**
 * True only when a statusLine command is ThumbGate-owned (CLI `thumbgate statusline-render`,
 * `.../thumbgate.../bin/cli.js statusline-render`, a `bin/cli.js statusline-render` whose package.json
 * is `thumbgate`, or a ThumbGate statusline script) — never a user's own script that merely happens to
 * live under a folder or flag containing "thumbgate".
 */
function isThumbGateStatusLineCommand(command) {
  const text = String(command || '').trim();
  if (!text) return false;
  if (/(?:^|[\s'"])(?:@[\w.-]+\/)?thumbgate(?:@[^\s'"]*)?\s+statusline(?:-render)?(?:\s|$)/i.test(text)) return true;
  if (/(?:^|[\s'"])(?:[^\s'"]*[\\/])?(?:\.thumbgate|thumbgate(?:[-@][^\s'"\\/]*)?)[\\/](?:[^\s'"]*[\\/])?bin[\\/]cli\.js['"]?\s+statusline(?:-render)?(?:\s|$)/i.test(text)) return true;
  if (/(?:^|[\s'"])(?:[^\s'"]*[\\/])?(?:\.thumbgate|thumbgate(?:[-@][^\s'"\\/]*)?)[\\/](?:[^\s'"]*[\\/])?(?:hook-)?statusline\.(?:js|mjs|cjs|sh)(?:['"]|\s|$)/i.test(text)) return true;
  // Also recognize a ThumbGate source/worktree checkout whose folder name does not contain "thumbgate".
  const cliMatch = text.match(/(?:^|\s)(?:"([^"]+bin[\\/]cli\.js)"|'([^']+bin[\\/]cli\.js)'|(\S+bin[\\/]cli\.js))\s+statusline(?:-render)?(?:\s|$)/i);
  if (cliMatch) {
    const cliPath = cliMatch[1] || cliMatch[2] || cliMatch[3];
    try {
      const pkgPath = path.join(path.dirname(path.dirname(cliPath)), 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && pkg.name === 'thumbgate') return true;
    } catch { /* fall through */ }
  }
  return false;
}

/**
 * Read-only classification of Claude Code's effective statusLine setting across
 * ~/.claude/settings.local.json (higher precedence) and ~/.claude/settings.json.
 */
function inspectStatusLine({ home = homeDir() } = {}) {
  const claudeDir = path.join(home, '.claude');
  const localPath = path.join(claudeDir, 'settings.local.json');
  const sharedPath = path.join(claudeDir, 'settings.json');
  const { statusLineScriptMissing } = require('./auto-wire-hooks');

  for (const file of [localPath, sharedPath]) {
    let settings = null;
    try {
      if (!fs.existsSync(file)) continue;
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const existingCmd = settings && settings.statusLine && typeof settings.statusLine.command === 'string'
      ? settings.statusLine.command.trim()
      : '';
    if (!existingCmd) continue;
    const displayFile = redactPath(file, { home });
    if (isThumbGateStatusLineCommand(existingCmd)) {
      return {
        status: statusLineScriptMissing(existingCmd) ? 'broken-thumbgate' : 'thumbgate',
        file: displayFile,
        rawFile: file,
      };
    }
    return { status: 'custom', file: displayFile, rawFile: file };
  }
  return { status: 'missing', file: null, rawFile: null };
}

/**
 * Ensure Claude Code's statusLine is wired when ThumbGate runs as a plugin so users actually see
 * 👍/👎 counts and the Dashboard link. Never overwrites a user's own (non-ThumbGate) statusLine
 * and respects settings.local.json precedence over settings.json.
 */
function ensurePluginStatusLine({ home = homeDir(), env = process.env, command, dryRun = false, now = Date.now() } = {}) {
  if (env && env.THUMBGATE_NO_STATUSLINE === '1') return { changed: false, reason: 'opt-out', notice: null };
  const isPlugin = Boolean(env && env.CLAUDE_PLUGIN_ROOT) || pluginInstalled(home);
  if (!isPlugin) return { changed: false, reason: 'no-plugin', notice: null };

  const claudeDir = path.join(home, '.claude');
  const sharedPath = path.join(claudeDir, 'settings.json');
  const localPath = path.join(claudeDir, 'settings.local.json');
  const desired = command || resolvePluginStatusLineCommand(env);
  const { statusLineScriptMissing } = require('./auto-wire-hooks');

  for (const file of [localPath, sharedPath]) {
    let settings = null;
    try {
      if (!fs.existsSync(file)) continue;
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const existingCmd = settings && settings.statusLine && typeof settings.statusLine.command === 'string'
      ? settings.statusLine.command.trim()
      : '';
    if (!existingCmd) continue;
    // The first file with statusLine (local wins over shared) is authoritative: repair only a dead
    // ThumbGate-owned statusLine; leave custom or healthy status lines untouched.
    if (isThumbGateStatusLineCommand(existingCmd) && existingCmd !== desired && statusLineScriptMissing(existingCmd)) {
      const next = { ...settings, statusLine: { ...settings.statusLine, type: 'command', command: desired } };
      if (!dryRun) writeJsonAtomic(file, next, { backupNow: now });
      const displayFile = redactPath(file, { home });
      return {
        changed: true,
        repaired: true,
        file,
        displayFile,
        command: desired,
        notice: `ThumbGate repaired a missing statusLine script in ${displayFile}. Restart Claude Code once to see 👍/👎 counts and the Dashboard link.`,
      };
    }
    return { changed: false, reason: 'already-set', notice: null };
  }

  let base = {};
  try {
    if (fs.existsSync(sharedPath)) base = JSON.parse(fs.readFileSync(sharedPath, 'utf8')) || {};
  } catch {
    return { changed: false, reason: 'unreadable-settings', notice: null };
  }
  const next = { ...base, statusLine: { type: 'command', command: desired } };
  if (!dryRun) writeJsonAtomic(sharedPath, next, { backupNow: fs.existsSync(sharedPath) ? now : null });
  return {
    changed: true,
    added: true,
    file: sharedPath,
    displayFile: redactPath(sharedPath, { home }),
    command: desired,
    notice: 'ThumbGate added its status line (👍/👎 counts and Dashboard link) to ~/.claude/settings.json. Restart Claude Code once to see it.',
  };
}

/**
 * Redacted MCP server transport metadata only — never prints raw command arguments,
 * environment values, or endpoint URLs/query strings in diagnostics.
 */
function describeMcpEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'configured';
  if (typeof entry.command === 'string' && entry.command.trim()) {
    const bin = path.basename(entry.command.trim().replace(/^['"]|['"]$/g, ''));
    return bin ? `stdio:${bin}` : 'stdio';
  }
  const rawUrl = typeof entry.url === 'string' ? entry.url : (typeof entry.serverUrl === 'string' ? entry.serverUrl : '');
  if (rawUrl.trim()) {
    const scheme = rawUrl.trim().match(/^([a-z][a-z0-9+.-]*):/i);
    return scheme ? `remote:${scheme[1].toLowerCase()}` : 'remote:redacted';
  }
  return 'configured';
}

/**
 * Find standalone `mcpServers.thumbgate` entries in ~/.claude.json (user & project scopes) and
 * <projectDir>/.mcp.json configured alongside the plugin's built-in `plugin:thumbgate:thumbgate`.
 */
function findDuplicateMcpServers({ home = homeDir(), projectDir = process.cwd() } = {}) {
  const out = [];
  const claudeJson = path.join(home, '.claude.json');
  const claudeDisplay = redactPath(claudeJson, { home, projectDir });
  try {
    if (fs.existsSync(claudeJson)) {
      const data = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
      const removed = [];
      const next = JSON.parse(JSON.stringify(data));
      if (next && next.mcpServers && typeof next.mcpServers === 'object') {
        for (const key of Object.keys(next.mcpServers)) {
          if (/^thumbgate$/i.test(key)) {
            removed.push({ scope: 'user', key, transport: describeMcpEntry(next.mcpServers[key]) });
            delete next.mcpServers[key];
          }
        }
      }
      if (next && next.projects && typeof next.projects === 'object') {
        const resolvedProj = path.resolve(projectDir);
        for (const [projPath, projCfg] of Object.entries(next.projects)) {
          if (path.resolve(projPath) !== resolvedProj) continue;
          if (projCfg && projCfg.mcpServers && typeof projCfg.mcpServers === 'object') {
            for (const key of Object.keys(projCfg.mcpServers)) {
              if (/^thumbgate$/i.test(key)) {
                removed.push({ scope: 'project', key, transport: describeMcpEntry(projCfg.mcpServers[key]) });
                delete projCfg.mcpServers[key];
              }
            }
          }
        }
      }
      if (removed.length) {
        out.push({
          file: claudeJson,
          displayFile: claudeDisplay,
          entries: removed,
          removed: removed.map((r) => `mcpServers.${r.key} (${r.scope}, ${r.transport})`),
          next,
        });
      }
    }
  } catch { /* unreadable ~/.claude.json is left alone */ }

  const projectMcp = path.join(projectDir, '.mcp.json');
  const projectMcpDisplay = redactPath(projectMcp, { home, projectDir });
  try {
    if (fs.existsSync(projectMcp)) {
      const data = JSON.parse(fs.readFileSync(projectMcp, 'utf8'));
      if (data && data.mcpServers && typeof data.mcpServers === 'object') {
        const next = JSON.parse(JSON.stringify(data));
        const removed = [];
        for (const key of Object.keys(next.mcpServers)) {
          if (/^thumbgate$/i.test(key)) {
            removed.push({ scope: 'project-mcp', key, transport: describeMcpEntry(next.mcpServers[key]) });
            delete next.mcpServers[key];
          }
        }
        if (removed.length) {
          out.push({
            file: projectMcp,
            displayFile: projectMcpDisplay,
            entries: removed,
            removed: removed.map((r) => `mcpServers.${r.key} (${r.scope}, ${r.transport})`),
            next,
          });
        }
      }
    }
  } catch { /* unreadable .mcp.json is left alone */ }

  return out;
}

/** Old ThumbGate hook and MCP entries in Claude Code settings: [{ file, removed, next }]. Never throws. */
function findDuplicates({ home = homeDir(), projectDir = process.cwd() } = {}) {
  const out = [];
  for (const file of settingsFiles(home, projectDir)) {
    try {
      if (!fs.existsSync(file)) continue;
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { next, removed } = stripThumbGate(settings);
      // Keep the status line (the plugin has none): put it back if strip removed it.
      if (settings.statusLine && !next.statusLine) next.statusLine = settings.statusLine;
      const hooksOnly = removed.filter((r) => !r.startsWith('statusLine:'));
      if (hooksOnly.length) out.push({ file, removed: hooksOnly, next });
    } catch { /* unreadable settings are left alone */ }
  }
  return out;
}

/** One line for session start when the plugin and standalone hooks or MCP server are both configured, else null. */
function duplicateNotice(opts = {}) {
  const home = opts.home || homeDir();
  if (!pluginInstalled(home)) return null;
  const projectDir = opts.projectDir || process.cwd();
  const dupHooks = findDuplicates({ home, projectDir });
  const dupMcp = findDuplicateMcpServers({ home, projectDir });
  if (!dupHooks.length && !dupMcp.length) return null;
  if (dupHooks.length && dupMcp.length) {
    return 'ThumbGate is configured as a plugin and also has older hooks + a standalone MCP server entry, which can run hooks and load MCP tools twice. '
      + 'To keep the plugin only, run in a terminal: thumbgate migrate-to-plugin (in Claude Code: ! thumbgate migrate-to-plugin).';
  }
  if (dupMcp.length) {
    const sample = dupMcp[0].entries[0];
    return `Duplicate ThumbGate MCP configuration: plugin:thumbgate:thumbgate is installed alongside standalone mcpServers.${sample.key} (${sample.scope}, ${sample.transport}) in ${dupMcp[0].displayFile}, which can load ThumbGate tools twice. `
      + 'To keep the plugin only, run: claude mcp remove thumbgate (or thumbgate migrate-to-plugin).';
  }
  return 'ThumbGate is installed as a plugin and also as older hooks in your Claude Code settings, so each command is checked twice. '
    + 'To keep the plugin only, run in a terminal: thumbgate migrate-to-plugin (in Claude Code: ! thumbgate migrate-to-plugin).';
}

function migrate({ dryRun = false, force = false, home = homeDir(), projectDir = process.cwd(), now = Date.now() } = {}) {
  if (!force && !pluginInstalled(home)) {
    return { ok: false, reason: 'The ThumbGate plugin is not installed, so nothing was removed. Install it first: /plugin install thumbgate@thumbgate-marketplace', changes: [] };
  }
  const changes = [];
  const allTargets = [
    ...findDuplicates({ home, projectDir }),
    ...findDuplicateMcpServers({ home, projectDir }),
  ];
  for (const { file, removed, next } of allTargets) {
    if (!dryRun) {
      writeJsonAtomic(file, next, { backupNow: now });
    }
    changes.push({ file, removed });
  }
  return { ok: true, dryRun, changes };
}

function formatReport(result) {
  if (!result.ok) return result.reason;
  if (!result.changes.length) return 'No older ThumbGate hooks or duplicate MCP servers found next to the plugin. Nothing to do.';
  const lines = [];
  for (const c of result.changes) {
    lines.push(`${result.dryRun ? 'Would remove' : 'Removed'} from ${c.file}:`);
    for (const r of c.removed) lines.push(`  - ${r}`);
  }
  lines.push('', result.dryRun ? 'Run again without --dry-run to apply.' : 'A .bak copy of each file was kept. Restart Claude Code so only the plugin runs.');
  return lines.join('\n');
}

module.exports = {
  pluginInstalled,
  pluginActive,
  isThumbGateStatusLineCommand,
  inspectStatusLine,
  ensurePluginStatusLine,
  findDuplicateMcpServers,
  findDuplicates,
  duplicateNotice,
  migrate,
  formatReport,
};
