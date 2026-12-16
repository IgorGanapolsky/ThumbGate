#!/usr/bin/env node
'use strict';

/**
 * `npx thumbgate uninstall`: take ThumbGate out of Claude Code (and Cursor) without touching anything else.
 *
 * Removes ThumbGate hook commands, a ThumbGate status line and the ThumbGate MCP server from
 *   ~/.claude/settings.json, ~/.claude/settings.local.json, <project>/.claude/settings.json,
 *   <project>/.claude/settings.local.json, <project>/.cursor/hooks.json, ~/.cursor/hooks.json, <project>/.mcp.json and Cursor's mcp.json.
 * Other hooks, other settings and your lessons are kept. `.thumbgate/` is listed so you can delete it yourself.
 *
 * It is meant to be run by you in a terminal. Run from inside an agent, ThumbGate's own guard denies it, on purpose.
 *
 *   npx thumbgate uninstall            remove the hooks and status line
 *   npx thumbgate uninstall --dry-run  show what would change
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { publishedCliShellCommand } = require('./published-cli');

const MENTIONS_THUMBGATE = /thumbgate/i;

// What launches ThumbGate's MCP server: the thumbgate package or CLI as its own word (npx thumbgate serve,
// thumbgate@latest, .bin/thumbgate), the ~/.thumbgate runtime, or the repo's adapters/mcp/server-stdio.js.
// A path that merely contains a folder named ThumbGate (a filesystem server's root) is not a launcher.
const THUMBGATE_LAUNCHER = [
  /(?:^|[\s'"])(?:@[\w.-]+\/)?thumbgate(?:@[^\s'"]*)?(?=[\s'";|&]|$)/i,
  /node_modules[\\/](?:\.bin[\\/])?(?:@[\w.-]+[\\/])?thumbgate(?![\w-])/i,
  /\.thumbgate[\\/]/i,
  /adapters[\\/]mcp[\\/]server-stdio\.js$/i,
];

function launchesThumbGate(server) {
  if (!server || typeof server !== 'object') return false;
  const parts = [server.command, ...(Array.isArray(server.args) ? server.args : [])].filter((p) => typeof p === 'string');
  return parts.some((part) => THUMBGATE_LAUNCHER.some((re) => re.test(part)));
}

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function candidateFiles({ home, projectDir }) {
  return [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(projectDir, '.claude', 'settings.json'),
    path.join(projectDir, '.claude', 'settings.local.json'),
    path.join(projectDir, '.cursor', 'hooks.json'),
    // init --agent cursor wires the hooks here (scripts/auto-wire-hooks.js cursorHooksJsonPath).
    path.join(home, '.cursor', 'hooks.json'),
    // MCP registrations matter: a ThumbGate MCP server that still starts would re-wire the hooks (self-heal).
    path.join(projectDir, '.mcp.json'),
    path.join(projectDir, '.cursor', 'mcp.json'),
    path.join(home, '.cursor', 'mcp.json'),
  ].filter((file, i, all) => all.indexOf(file) === i);
}

// Match the complete invocation written by hook-runtime.js. A checkout can have any
// name, and another tool in a directory called ThumbGate still belongs to the user.
const SOURCE_CLI = 'node ' + JSON.stringify(path.join(__dirname, '..', 'bin', 'cli.js'));
const HOOK_COMMANDS = new Set([
  'gate-check', 'hook-auto-capture', 'session-start', 'cache-update', 'claim-stop-check',
  'observe-tool-result', 'tool-result-scan', 'skill-shell-gate', 'statusline-render', 'verify-stop',
  'cursor-gate', 'cursor-prompt', 'cursor-mcp-gate', 'cursor-record', 'cursor-stop', 'cursor-pretool',
]);

// Historical hooks pinned scripts to a checkout or an npm cache, which may now be gone.
function isLegacyHook(command) {
  if (command === 'bash scripts/thumbgate_session_start.sh') return true;
  const match = /^(node|bash) (".*")$/.exec(command);
  if (!match) return false;
  let file;
  try { file = JSON.parse(match[2]); } catch { return false; }
  const name = file.split(/[\\/]/).pop();
  const known = match[1] === 'node'
    ? ['cursor-shell-gate.js', 'hook-stop-anti-claim.js']
    : ['generate-pretool-hook.sh', 'hook-auto-capture.sh', 'thumbgate_session_start.sh'];
  return known.includes(name) && (file === path.join(__dirname, name) ||
    file.replace(/\\/g, '/').endsWith('/node_modules/thumbgate/scripts/' + name));
}

function isHookCommand(command, home) {
  if (typeof command !== 'string') return false;
  if (isLegacyHook(command)) return true;
  const shellOnly = command.endsWith(' --shell-only');
  const text = shellOnly ? command.slice(0, -' --shell-only'.length) : command;
  const split = text.lastIndexOf(' ');
  const subcommand = text.slice(split + 1).replace(/^"([\w-]+)"$/, '$1');
  if (!HOOK_COMMANDS.has(subcommand) || (shellOnly && subcommand !== 'cursor-pretool')) return false;

  const launcher = text.slice(0, split);
  const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  if (launcher === SOURCE_CLI || launcher === JSON.stringify(shim) || launcher === shim) return true;
  if (/^(?:node )?~\/\.thumbgate\/bin\/thumbgate-hook$/.test(launcher)) return true;
  if (/^(?:npx (?:(?:-y|--yes) )?)?thumbgate(?:@[\w.+-]+)?$/.test(launcher)) return true;

  // Verify both sides of the generated npm fallback, including its pinned version.
  const version = launcher.match(/"thumbgate@([\w.+-]+)" "--" "thumbgate"$/);
  if (!version) return false;
  const prefixDir = path.join(home, '.thumbgate', 'runtime');
  return text === publishedCliShellCommand(version[1], [subcommand]) ||
    text === publishedCliShellCommand(version[1], [subcommand], { prefixDir });
}

function hookCommands(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const nested = Array.isArray(entry.hooks) ? entry.hooks.map((h) => (h && h.command) || '') : [];
  return [entry.command || '', ...nested].filter(Boolean);
}

// Returns { next, removed } without mutating the input.
function stripThumbGate(settings, { home = homeDir() } = {}) {
  const ours = (command) => isHookCommand(command, home);
  const next = JSON.parse(JSON.stringify(settings));
  const removed = [];
  if (next.hooks && typeof next.hooks === 'object') {
    for (const [event, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const kept = [];
      for (const entry of entries) {
        const commands = hookCommands(entry);
        const matched = commands.filter(ours);
        if (!matched.length) {
          kept.push(entry);
          continue;
        }
        for (const cmd of matched) removed.push(`${event}: ${cmd}`);
        if (Array.isArray(entry.hooks)) {
          // A shared matcher survives with its other commands intact.
          entry.hooks = entry.hooks.filter((hook) => !ours(hook && hook.command));
          if (ours(entry.command)) delete entry.command;
          if (entry.hooks.length || entry.command) kept.push(entry);
        }
      }
      if (kept.length) next.hooks[event] = kept;
      else delete next.hooks[event];
    }
    if (Object.keys(next.hooks).length === 0) delete next.hooks;
  }
  if (next.mcpServers && typeof next.mcpServers === 'object') {
    for (const name of Object.keys(next.mcpServers)) {
      if (MENTIONS_THUMBGATE.test(name) || launchesThumbGate(next.mcpServers[name])) {
        removed.push(`mcpServers.${name}`);
        delete next.mcpServers[name];
      }
    }
  }
  if (next.statusLine && ours(next.statusLine.command)) {
    removed.push(`statusLine: ${next.statusLine.command}`);
    delete next.statusLine;
  }
  return { next, removed };
}

function uninstall({ dryRun = false, home = homeDir(), projectDir = process.cwd() } = {}) {
  const changes = [];
  for (const file of candidateFiles({ home, projectDir })) {
    if (!fs.existsSync(file)) continue;
    let settings;
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      changes.push({ file, removed: [], error: `not valid JSON, left as is (${error.message})` });
      continue;
    }
    const { next, removed } = stripThumbGate(settings, { home });
    if (!removed.length) continue;
    if (!dryRun) fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    changes.push({ file, removed });
  }
  const leftovers = [path.join(projectDir, '.thumbgate'), path.join(home, '.thumbgate')].filter((p) => fs.existsSync(p));
  return { dryRun, changes, leftovers };
}

function formatReport(result) {
  const lines = [];
  const verb = result.dryRun ? 'Would remove' : 'Removed';
  if (!result.changes.length) lines.push('No ThumbGate hooks or status line found in Claude Code or Cursor settings.');
  for (const change of result.changes) {
    if (change.error) { lines.push(`${change.file}: ${change.error}`); continue; }
    lines.push(`${verb} from ${change.file}:`);
    for (const item of change.removed) lines.push(`  - ${item}`);
  }
  lines.push('');
  lines.push('Restart Claude Code (or Cursor) so it reloads its settings.');
  lines.push('If you installed the Claude Code plugin, also run inside Claude Code: /plugin uninstall thumbgate@thumbgate-marketplace');
  if (result.leftovers.length) {
    lines.push(`Your lessons and logs are still in: ${result.leftovers.join(', ')}. Delete those folders to remove them.`);
  }
  return lines.join('\n');
}

module.exports = { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate };

if (require.main === module) {
  const result = uninstall({ dryRun: process.argv.includes('--dry-run') });
  console.log(formatReport(result));
}
