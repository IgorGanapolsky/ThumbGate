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
const NOOP_STUB_MARKER = '# thumbgate-uninstalled-noop-stub';
const NOOP_HOOK_STUB = `#!/bin/sh\n${NOOP_STUB_MARKER}\n# Placed by \`thumbgate uninstall\` so running agent sessions do not fail until restarted.\nexit 0\n`;
const THUMBGATE_LAUNCHAGENT_RE = /^com\.(?:thumbgate|iganapolsky\.thumbgate)\..+\.plist$/i;
const KIRO_HOOK_FILE_RE = /^thumbgate(?:\.json|-[\w.-]+\.(?:c?js|mjs|sh))$/i;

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
  const [named, ...located] = THUMBGATE_LAUNCHER;
  if (parts.some((part) => located.some((re) => re.test(part)) || (/\s/.test(part) && named.test(part)))) return true;
  // The name on its own counts only where a program or package goes: `--repo thumbgate` is another server's value.
  const [command = '', ...args] = parts;
  const runner = /(?:^|[\\/])(?:npx|bunx|pnpx|npm|pnpm|yarn)(?:\.cmd)?$/i.test(command);
  const pkg = runner ? args.find((arg) => !/^(?:-|(?:exec|dlx|x)$)/.test(arg)) : undefined;
  return [command, pkg].some((part) => part && named.test(part));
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
    // Gemini CLI, and the hooks file the Antigravity app, CLI and IDE share.
    path.join(home, '.gemini', 'settings.json'),
    path.join(home, '.gemini', 'config', 'hooks.json'),
    // Codex hooks, and the config.json older releases wrote them (and the status line) into.
    path.join(codexHomeFor(home), 'hooks.json'),
    path.join(codexHomeFor(home), 'config.json'),
    // MCP registrations matter: a ThumbGate MCP server that still starts would re-wire the hooks (self-heal).
    path.join(projectDir, '.mcp.json'),
    path.join(projectDir, '.cursor', 'mcp.json'),
    path.join(home, '.cursor', 'mcp.json'),
    path.join(projectDir, '.kiro', 'settings', 'mcp.json'),
    path.join(home, '.kiro', 'settings', 'mcp.json'),
  ].filter((file, i, all) => all.indexOf(file) === i);
}

function kiroArtifactFiles({ home, projectDir }) {
  const found = [];
  for (const dir of [path.join(home, '.kiro', 'hooks'), path.join(projectDir, '.kiro', 'hooks')]) {
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (KIRO_HOOK_FILE_RE.test(entry)) found.push(path.join(dir, entry));
      }
    } catch { /* directory absent */ }
  }
  for (const steering of [
    path.join(projectDir, '.kiro', 'steering', 'thumbgate.md'),
    path.join(home, '.kiro', 'steering', 'thumbgate.md'),
    path.join(projectDir, '.kiro', 'steering', 'thumbgate-lessons.md'),
    path.join(home, '.kiro', 'steering', 'thumbgate-lessons.md'),
  ]) {
    if (fs.existsSync(steering)) found.push(steering);
  }
  return found.filter((file, i, all) => all.indexOf(file) === i);
}

function thumbgateLaunchAgents({ home }) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  try {
    return fs.readdirSync(dir)
      .filter((name) => THUMBGATE_LAUNCHAGENT_RE.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function isNoopStub(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').includes(NOOP_STUB_MARKER);
  } catch {
    return false;
  }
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
function stripThumbGate(settings, isOurs = (command) => MENTIONS_THUMBGATE.test(command)) {
  const next = JSON.parse(JSON.stringify(settings));
  const removed = [];
  if (next.hooks && typeof next.hooks === 'object') {
    for (const [event, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const kept = [];
      for (const entry of entries) {
        const commands = hookCommands(entry);
        if (commands.some((cmd) => isOurs(cmd))) {
          if (Array.isArray(entry.hooks) && entry.hooks.some((h) => !isOurs((h && h.command) || ''))) {
            // A matcher group shared with someone else's hook: keep the group, drop only ours.
            const ours = entry.hooks.filter((h) => isOurs((h && h.command) || ''));
            kept.push({ ...entry, hooks: entry.hooks.filter((h) => !isOurs((h && h.command) || '')) });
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
  // Antigravity's hooks.json maps a hook name to its events; init owns the "thumbgate" name there.
  if (next.thumbgate && Array.isArray(next.thumbgate.PreToolUse)) {
    for (const entry of next.thumbgate.PreToolUse) for (const cmd of hookCommands(entry)) removed.push(`PreToolUse: ${cmd}`);
    delete next.thumbgate;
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

// A TOML table header: bare or quoted keys joined by dots, with optional spaces.
const TOML_KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;
const TOML_PATH = String.raw`${TOML_KEY}(?:[ \t]*\.[ \t]*${TOML_KEY})*`;
const TOML_HEADER = String.raw`[ \t]*\[{1,2}[ \t]*(${TOML_PATH})[ \t]*\]{1,2}[ \t\r]*(?:#.*)?$`;
const TOML_SECTION_HEADER = new RegExp(`^${TOML_HEADER}`, 'm');
// The same header without its capture group: split() would put a captured name into the list of sections.
const TOML_SECTION_START = new RegExp(`^(?=${TOML_HEADER.replace(`(${TOML_PATH})`, () => `(?:${TOML_PATH})`)})`, 'm');
const TOML_KEY_PART = new RegExp(TOML_KEY, 'g');

// What a TOML table runs: the strings of its `command` and `args`. Comments are dropped first, so a note that mentions
// ThumbGate (or one written above the next table) counts for nothing. A value this cannot read is not ThumbGate's.
const TOML_STRING = String.raw`"(?:\\.|[^"\\\n])*"|'[^'\n]*'`;
function tomlRunValues(section) {
  const bare = section.replace(new RegExp(`(${TOML_STRING})|#[^\\n]*`, 'g'), (all, quoted) => quoted || '');
  const value = (quoted) => {
    if (quoted[0] === "'") return quoted.slice(1, -1);
    try { return JSON.parse(quoted); } catch { return quoted.slice(1, -1); }
  };
  const command = new RegExp(String.raw`^[ \t]*command[ \t]*=[ \t]*(${TOML_STRING})`, 'm').exec(bare);
  const args = new RegExp(String.raw`^[ \t]*args[ \t]*=[ \t]*\[((?:\s*(?:${TOML_STRING})\s*,?)*)\s*\]`, 'm').exec(bare);
  return {
    command: command ? value(command[1]) : '',
    args: args ? (args[1].match(new RegExp(TOML_STRING, 'g')) || []).map(value) : [],
  };
}

// A [hooks.*] table is ThumbGate's when what it runs is ThumbGate, not when it only mentions the name.
function tomlHookRunsThumbGate(section) {
  const { command, args } = tomlRunValues(section);
  const script = /^-\w*c$/.test(args[0] || '') ? args[1] : [command, ...args].join(' ');
  return require('./auto-wire-hooks').isThumbgateCodexCommand(script);
}

// Codex keeps its MCP registration in TOML. Drop ThumbGate's tables (and their sub-tables); keep the rest.
function stripThumbGateToml(text) {
  const sections = String(text).split(TOML_SECTION_START);
  const header = (section) => (TOML_SECTION_HEADER.exec(section) || [])[1] || '';
  const keys = (section) => (header(section).match(TOML_KEY_PART) || []).map((key) => key.replace(/^(["'])(.*)\1$/, '$2'));
  const serverName = (section) => (keys(section)[0] === 'mcp_servers' ? keys(section)[1] : undefined);
  const ourServers = new Set(sections.filter((section) => {
    const name = serverName(section);
    return name && (MENTIONS_THUMBGATE.test(name) || launchesThumbGate(tomlRunValues(section)));
  }).map(serverName));
  const removed = [];
  const next = sections.filter((section) => {
    const ours = ourServers.has(serverName(section))
      || (keys(section)[0] === 'hooks' && keys(section).length > 1 && tomlHookRunsThumbGate(section));
    if (ours) removed.push(`[${header(section)}]`);
    return !ours;
  }).join('');
  return { next, removed };
}

// CODEX_HOME belongs to the real home only, so a run against another home never edits the real Codex config.
function codexHomeFor(home) {
  const custom = path.resolve(home) === path.resolve(homeDir()) && process.env.CODEX_HOME;
  return custom || path.join(home, '.codex');
}

function uninstall({ dryRun = false, home = homeDir(), projectDir = process.cwd() } = {}) {
  const { isThumbgateCodexCommand, saveHookFile } = require('./auto-wire-hooks');
  const changes = [];
  const codexHooks = path.join(codexHomeFor(home), 'hooks.json');
  const codexToml = path.join(codexHomeFor(home), 'config.toml');
  if (fs.existsSync(codexToml)) {
    // Removing the MCP server also stops its startup self-heal from wiring the hooks again.
    try {
      const { next, removed } = stripThumbGateToml(fs.readFileSync(codexToml, 'utf8'));
      if (removed.length) {
        if (!dryRun) fs.writeFileSync(codexToml, next);
        changes.push({ file: codexToml, removed });
      }
    } catch (error) {
      changes.push({ file: codexToml, removed: [], failed: true, error: `could not be updated, left as is (${error.message})` });
    }
  }
  for (const file of candidateFiles({ home, projectDir })) {
    if (!fs.existsSync(file)) continue;
    let settings;
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      changes.push({ file, removed: [], error: `not valid JSON, left as is (${error.message})` });
      continue;
    }
    // Codex's two files are held to the whole command: one that also runs another tool stays.
    const isCodexFile = file === codexHooks || file === path.join(codexHomeFor(home), 'config.json');
    const { next, removed } = stripThumbGate(settings, isCodexFile ? isThumbgateCodexCommand : undefined);
    if (!removed.length) continue;
    try {
      if (!dryRun) saveHookFile(file, next);
      changes.push({ file, removed });
    } catch (error) {
      changes.push({ file, removed: [], failed: true, error: `could not be updated, left as is (${error.message})` });
    }
  }

  // Finding 8: remove Kiro hook definitions, bridge scripts, and steering files cleanly.
  for (const kiroFile of kiroArtifactFiles({ home, projectDir })) {
    if (!dryRun) {
      try { fs.unlinkSync(kiroFile); } catch { continue; }
    }
    changes.push({ file: kiroFile, removed: ['kiro-hook-or-steering'] });
  }

  // Finding 10: unload & remove ThumbGate-owned macOS LaunchAgents in one step.
  const isRealHome = path.resolve(home) === path.resolve(os.homedir());
  for (const plist of thumbgateLaunchAgents({ home })) {
    if (!dryRun) {
      if (process.platform === 'darwin' && isRealHome && typeof process.getuid === 'function') {
        try { cp.spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { stdio: 'ignore', timeout: 5000 }); } catch { /* best-effort */ }
      }
      try { fs.unlinkSync(plist); } catch { continue; }
    }
    changes.push({ file: plist, removed: ['launchagent'] });
  }

  // Finding 9: replace the local hook runner with an executable no-op stub so an already-running
  // Claude Code / Cursor / Kiro session (which caches hook paths in memory) does not fail every tool call before restart.
  const hookRunner = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  let noopStubPlaced = false;
  if (fs.existsSync(hookRunner) && !isNoopStub(hookRunner)) {
    if (!dryRun) {
      fs.writeFileSync(hookRunner, NOOP_HOOK_STUB, { mode: 0o755 });
      try { fs.chmodSync(hookRunner, 0o755); } catch { /* best-effort */ }
    }
    noopStubPlaced = true;
    changes.push({ file: hookRunner, removed: ['hook-runner (replaced with no-op exit-0 stub until agent restart)'] });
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
  lines.push('Restart Claude Code (or Cursor / Kiro) so running sessions drop cached hook paths.');
  if (result.noopStubPlaced) {
    lines.push(result.dryRun
      ? 'A no-op exit-0 stub would be placed at ~/.thumbgate/bin/thumbgate-hook so running sessions do not error before restart.'
      : 'Placed a no-op exit-0 stub at ~/.thumbgate/bin/thumbgate-hook so your running session will not error before you restart.');
  }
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
  return { code: result.changes.some((c) => c.failed) ? 1 : 0, removed: true };
}

module.exports = { uninstall, stripThumbGate, formatReport, candidateFiles, launchesThumbGate, runUninstall, REINSTALL_LINE };

if (require.main === module) {
  runUninstall().then((r) => { process.exitCode = r.code; });
}
