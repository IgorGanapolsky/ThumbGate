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
const cp = require('node:child_process');

const MENTIONS_THUMBGATE = /thumbgate/i;
// Findings 8-10 (field report, 20 Dec 2026): uninstall must also take out Kiro hooks/bridges and LaunchAgents, and
// leave exit-0 stubs where a running session still calls a ThumbGate hook path from memory.
const NOOP_SHELL_STUB = '#!/bin/sh\n# thumbgate-uninstalled-noop-stub\n# Placed by thumbgate uninstall so running agent sessions do not fail until restarted.\nexit 0\n';
const NOOP_NODE_STUB = '#!/usr/bin/env node\n// thumbgate-uninstalled-noop-stub\n// Placed by thumbgate uninstall so running agent sessions do not fail until restarted.\nprocess.exit(0);\n';
const THUMBGATE_LAUNCHAGENT_RE = /^com\.(?:thumbgate|iganapolsky\.thumbgate|igor\.thumbgate)[.-].+\.plist$/i;
const KIRO_HOOK_FILE_RE = /^thumbgate(?:\.json|-hook\.json)$/i;
const KIRO_BRIDGE_FILE_RE = /^thumbgate-[\w.-]+\.(?:c?js|mjs)$/i;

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
    // Kiro (finding 8): a ThumbGate MCP server left registered would keep starting.
    path.join(projectDir, '.kiro', 'settings', 'mcp.json'),
    path.join(home, '.kiro', 'settings', 'mcp.json'),
  ].filter((file, i, all) => all.indexOf(file) === i);
}

function kiroDirs({ home, projectDir }) {
  return [path.join(home, '.kiro'), path.join(projectDir, '.kiro')].filter((d, i, all) => all.indexOf(d) === i);
}

/** Kiro hook definitions, ThumbGate bridge scripts, and ThumbGate steering files. */
function kiroArtifactFiles({ home, projectDir }) {
  const found = [];
  for (const base of kiroDirs({ home, projectDir })) {
    const hooks = path.join(base, 'hooks');
    try {
      for (const entry of fs.readdirSync(hooks)) {
        if (KIRO_HOOK_FILE_RE.test(entry) || KIRO_BRIDGE_FILE_RE.test(entry)) found.push(path.join(hooks, entry));
      }
    } catch { /* no hooks dir */ }
    const steering = path.join(base, 'steering');
    try {
      for (const entry of fs.readdirSync(steering)) {
        if (/^thumbgate[\w.-]*\.md$/i.test(entry)) found.push(path.join(steering, entry));
      }
    } catch { /* no steering dir */ }
  }
  return found;
}

function thumbgateLaunchAgents({ home }) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  try {
    return fs.readdirSync(dir).filter((n) => THUMBGATE_LAUNCHAGENT_RE.test(n)).map((n) => path.join(dir, n));
  } catch { return []; }
}

function isNoopStub(file) {
  try { return fs.readFileSync(file, 'utf8').includes('thumbgate-uninstalled-noop-stub'); } catch { return false; }
}

/**
 * Bridge scripts a Kiro hook file points at (e.g. ~/.kiro/hooks/thumbgate-pretool-bridge.cjs or a copy elsewhere).
 * Only paths whose file name mentions thumbgate are returned, so other tools' hooks are untouched.
 */
function kiroBridgeTargets({ home, projectDir }) {
  const out = [];
  for (const base of kiroDirs({ home, projectDir })) {
    const hooks = path.join(base, 'hooks');
    let names = [];
    try { names = fs.readdirSync(hooks); } catch { continue; }
    for (const name of names) {
      if (!/\.json$/i.test(name)) continue;
      let text = '';
      try { text = fs.readFileSync(path.join(hooks, name), 'utf8'); } catch { continue; }
      if (!MENTIONS_THUMBGATE.test(text)) continue;
      for (const m of text.matchAll(/(?:^|[\s"'=])((?:~|\/|\.)[^\s"']*thumbgate[\w.-]*\.(?:c?js|mjs|sh))/gi)) {
        let target = m[1];
        if (target.startsWith('~')) target = path.join(home, target.slice(1));
        else if (!path.isAbsolute(target)) target = path.join(hooks, target);
        if (fs.existsSync(target)) out.push(target);
      }
    }
  }
  return out.filter((f, i, all) => all.indexOf(f) === i);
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
  // Finding 8: Kiro hooks, bridges and steering. Bridge scripts become exit-0 stubs instead of being deleted, so a
  // Kiro session that still has the hook loaded in memory runs a no-op instead of failing on a missing file.
  const kiroFiles = kiroArtifactFiles({ home, projectDir }).concat(kiroBridgeTargets({ home, projectDir }));
  for (const file of kiroFiles.filter((f, i, all) => all.indexOf(f) === i)) {
    if (/\.(?:c?js|mjs)$/i.test(file)) {
      if (isNoopStub(file)) continue;
      if (!dryRun) { try { fs.writeFileSync(file, NOOP_NODE_STUB, { mode: 0o755 }); } catch { continue; } }
      changes.push({ file, removed: ['kiro bridge (replaced with no-op exit-0 stub until Kiro restarts; safe to delete after)'] });
      continue;
    }
    if (!dryRun) { try { fs.unlinkSync(file); } catch { continue; } }
    changes.push({ file, removed: ['kiro hook or steering file'] });
  }

  // Finding 10: ThumbGate-owned macOS LaunchAgents, unloaded and removed; other agents' plists are untouched.
  const realHome = path.resolve(home) === path.resolve(os.homedir());
  for (const plist of thumbgateLaunchAgents({ home })) {
    if (!dryRun) {
      if (process.platform === 'darwin' && realHome && typeof process.getuid === 'function') {
        try { cp.spawnSync('launchctl', ['bootout', 'gui/' + process.getuid(), plist], { stdio: 'ignore', timeout: 5000 }); } catch { /* best effort */ }
      }
      try { fs.unlinkSync(plist); } catch { continue; }
    }
    changes.push({ file: plist, removed: ['launchagent'] });
  }

  // Finding 9: the stable hook shim becomes an exit-0 stub so a running Claude Code / Cursor session that calls it
  // from memory gets a clean allow instead of "runtime missing" (exit 2) or a missing-file error.
  const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  let noopStubPlaced = false;
  if (fs.existsSync(shim) && !isNoopStub(shim)) {
    if (!dryRun) {
      try { fs.writeFileSync(shim, NOOP_SHELL_STUB, { mode: 0o755 }); fs.chmodSync(shim, 0o755); noopStubPlaced = true; } catch { /* best effort */ }
    } else noopStubPlaced = true;
    if (noopStubPlaced) changes.push({ file: shim, removed: ['hook shim (replaced with no-op exit-0 stub until restart)'] });
  }

  const leftovers = [path.join(projectDir, '.thumbgate'), path.join(home, '.thumbgate')].filter((p) => fs.existsSync(p));
  return { dryRun, changes, leftovers, noopStubPlaced };
}

function formatReport(result) {
  const lines = [];
  const verb = result.dryRun ? 'Would remove' : 'Removed';
  if (!result.changes.length) lines.push('No ThumbGate hooks, Kiro files, LaunchAgents, or status line found.');
  for (const change of result.changes) {
    if (change.error) { lines.push(`${change.file}: ${change.error}`); continue; }
    lines.push(`${verb} from ${change.file}:`);
    for (const item of change.removed) lines.push(`  - ${item}`);
  }
  lines.push('');
  lines.push('Restart Claude Code, Cursor and Kiro so running sessions drop the hooks they loaded in memory.');
  lines.push('Until you restart, any ThumbGate hook a running session still calls is a no-op that exits 0.');
  lines.push('If you installed the Claude Code plugin, run inside Claude Code: /plugin uninstall thumbgate@thumbgate-marketplace (do not delete the plugin cache folder while a session is open).');
  if (result.leftovers.length) {
    lines.push(`Your lessons and logs are still in: ${result.leftovers.join(', ')}. Delete those folders to remove them.`);
  }
  return lines.join('\n');
}

const REINSTALL_LINE = 'Reinstall any time: curl -fsSL https://thumbgate.ai/install.sh -o tg.sh && sh tg.sh && thumbgate init';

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
  const result = uninstall({ ...opts });
  out(formatReport(result));
  out('');
  out(REINSTALL_LINE);
  return { code: 0, removed: true };
}

module.exports = { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate, runUninstall, REINSTALL_LINE };

if (require.main === module) {
  runUninstall().then((r) => { process.exitCode = r.code; });
}
