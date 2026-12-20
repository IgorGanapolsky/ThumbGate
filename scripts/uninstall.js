#!/usr/bin/env node
'use strict';

/**
 * `npx thumbgate uninstall`: take ThumbGate out of Claude Code (and Cursor) without touching anything else.
 *
 * Removes every hook entry whose command mentions thumbgate, a ThumbGate status line and the ThumbGate MCP server from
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
    // Kiro (finding 8): PreToolUse bridge hooks + MCP; uninstall must remove them or Kiro fails closed.
    path.join(home, '.kiro', 'hooks', 'thumbgate.json'),
    path.join(projectDir, '.kiro', 'hooks', 'thumbgate.json'),
    path.join(home, '.kiro', 'settings', 'mcp.json'),
    path.join(projectDir, '.kiro', 'settings', 'mcp.json'),
  ].filter((file, i, all) => all.indexOf(file) === i);
}

function hookCommands(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const nested = Array.isArray(entry.hooks) ? entry.hooks.map((h) => (h && h.command) || '') : [];
  return [entry.command || '', ...nested].filter(Boolean);
}

function isThumbGateStatusLine(command) {
  const text = String(command || '').trim();
  if (!text) return false;
  if (MENTIONS_THUMBGATE.test(text)) return true;
  const cliMatch = text.match(/(?:^|\s)(?:"([^"]+bin[\\/]cli\.js)"|'([^']+bin[\\/]cli\.js)'|(\S+bin[\\/]cli\.js))\s+statusline(?:-render)?(?:\s|$)/i);
  if (!cliMatch) return false;
  const cliPath = cliMatch[1] || cliMatch[2] || cliMatch[3];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(cliPath)), 'package.json'), 'utf8'));
    return Boolean(pkg && pkg.name === 'thumbgate');
  } catch {
    return false;
  }
}

// Returns { next, removed } without mutating the input.
function stripThumbGate(settings) {
  const next = JSON.parse(JSON.stringify(settings));
  const removed = [];
  if (next.hooks && typeof next.hooks === 'object') {
    for (const [event, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const kept = [];
      for (const entry of entries) {
        const commands = hookCommands(entry);
        if (commands.some((cmd) => MENTIONS_THUMBGATE.test(cmd))) {
          if (Array.isArray(entry.hooks) && entry.hooks.some((h) => !MENTIONS_THUMBGATE.test((h && h.command) || ''))) {
            // A matcher group shared with someone else's hook: keep the group, drop only ours.
            const ours = entry.hooks.filter((h) => MENTIONS_THUMBGATE.test((h && h.command) || ''));
            kept.push({ ...entry, hooks: entry.hooks.filter((h) => !MENTIONS_THUMBGATE.test((h && h.command) || '')) });
            for (const h of ours) removed.push(`${event}: ${h.command}`);
          } else {
            for (const cmd of commands) removed.push(`${event}: ${cmd}`);
          }
        } else {
          kept.push(entry);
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
  if (next.statusLine && isThumbGateStatusLine(next.statusLine.command)) {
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
    const { next, removed } = stripThumbGate(settings);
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

// No reinstall push (finding 9): a person removing ThumbGate gets a clean exit, not a sales line.
const REINSTALL_LINE = '';
const STUB = '#!/bin/sh\n# ThumbGate uninstalled: no-op stub until restart. Safe to delete.\nexit 0\n';
function writeNoopStubs(home) {
  const dir = path.join(home, '.thumbgate', 'stubs');
  try { fs.mkdirSync(dir, { recursive: true });
    for (const n of ['thumbgate-pretool-bridge.cjs','hook-pre-tool-use.js','hook-post-tool-use.js']) fs.writeFileSync(path.join(dir,n), STUB, {mode:0o755});
    return dir; } catch { return null; }
}
// Human-confirmed uninstall (finding 10): one TTY confirmation writes a short-lived audited marker;
// gates-engine then allows removal-only commands (npm uninstall, bootout, hook/shim removal) and nothing else.
function writeUninstallMarker(home) {
  const dir = path.join(home, '.thumbgate'); fs.mkdirSync(dir, { recursive: true });
  const marker = { confirmedBy: 'human-tty', at: new Date().toISOString(), expiresAt: Date.now() + 30*60*1000, scope: 'removal-only' };
  fs.writeFileSync(path.join(dir, 'uninstall-confirmed.json'), JSON.stringify(marker, null, 2));
  fs.appendFileSync(path.join(dir, 'uninstall-audit.log'), `${marker.at} human-confirmed uninstall (removal-only, 30m)\n`);
  return marker;
}

/**
 * The command-line flow: preview first, then ask (default No). `--yes` skips the question for scripts; with no terminal
 * and no `--yes` it refuses, so nothing removes every hook silently.
 * @returns {Promise<{code: number, removed: boolean}>}
 */
async function runUninstall({ argv = process.argv, home, projectDir = process.cwd(), stdin = process.stdin, stdout = process.stdout, ask } = {}) {
  const out = (text) => stdout.write(`${text}\n`);
  const opts = home ? { home, projectDir } : { projectDir };
  const dryRun = argv.includes('--dry-run');
  const yes = argv.includes('--yes') || argv.includes('-y');
  const preview = uninstall({ ...opts, dryRun: true });
  const nothingToRemove = !preview.changes.some((c) => c.removed && c.removed.length);
  if (dryRun || nothingToRemove || !yes) out(formatReport(preview));
  if (dryRun || nothingToRemove) return { code: 0, removed: false };
  if (!yes) {
    out('');
    if (!(stdin && stdin.isTTY) && !ask) {
      out('Nothing was removed. Run this in your own terminal to confirm, or add --yes to remove without a question.');
      return { code: 1, removed: false };
    }
    const answer = ask ? await ask('Remove ThumbGate hooks? [y/N] ') : await new Promise((resolve) => {
      const rl = require('readline').createInterface({ input: stdin, output: stdout });
      rl.question('Remove ThumbGate hooks? [y/N] ', (a) => { rl.close(); resolve(a); });
    });
    if (!/^\s*y(es)?\s*$/i.test(String(answer || ''))) {
      out('Nothing was removed.');
      return { code: 0, removed: false };
    }
  }
  writeUninstallMarker(opts.home || homeDir());
  const result = uninstall({ ...opts });
  writeNoopStubs(opts.home || homeDir());
  out(formatReport(result));
  out('No-op stubs left until restart. Restart Claude Code to finish.');
  return { code: 0, removed: true };
}

module.exports = { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate, runUninstall, REINSTALL_LINE, writeNoopStubs, writeUninstallMarker };

if (require.main === module) {
  runUninstall().then((r) => { process.exitCode = r.code; });
}
