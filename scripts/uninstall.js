#!/usr/bin/env node
'use strict';

/**
 * Run thumbgate uninstall --dry-run to preview. Confirm thumbgate uninstall in
 * your own terminal. Agents may only preview. Noninteractive use requires --yes.
 * Checks user and project .claude/settings{,.local}.json, .cursor/hooks.json,
 * .cursor/mcp.json and the project's .mcp.json for ThumbGate hooks, status line
 * and MCP registration. Keeps lessons, unrelated commands and ambiguous hooks.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { publishedCliArgs, publishedCliShellCommand } = require('./published-cli');

const MENTIONS_THUMBGATE = /thumbgate/i;

// A filesystem server pointing at a folder named ThumbGate is not a launcher.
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
    path.join(home, '.cursor', 'hooks.json'),
    // A live MCP server can rewire the hooks.
    path.join(projectDir, '.mcp.json'),
    path.join(projectDir, '.cursor', 'mcp.json'),
    path.join(home, '.cursor', 'mcp.json'),
  ].filter((file, i, all) => all.indexOf(file) === i);
}

// Avoid loading installer dependencies for MCP-only settings.
let hookNames;
function knownHook(id) {
  hookNames ??= new Set([
    ...require('./hook-runtime').hookSubcommands,
    ...require('./auto-wire-hooks').CURSOR_LOOP_HOOKS.map(spec => spec.subcommand),
  ]);
  return hookNames.has(id);
}

// Read the manifest as data. Null means the missing checkout is ambiguous.
function sourceOwnership(root, hookIds) {
  try {
    const file = path.join(root, 'package.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return pkg?.name === 'thumbgate' && pkg.bin?.thumbgate === 'bin/cli.js';
  } catch (err) {
    // A moved checkout has no manifest. Require either the package name or
    // distinct generated hooks pointing to that same missing launcher.
    if (err.code !== 'ENOENT' || fs.existsSync(root)) return false;
    return path.basename(root).toLowerCase() === 'thumbgate' || hookIds.size > 1 ? true : null;
  }
}

// Parse only complete installer invocations, including cloud-setup's checkout scope.
function sourceHook(command) {
  if (typeof command !== 'string') return;
  const match = /^(node|bash) ("(?:[^"\\]|\\.)*")(.*)$/.exec(command);
  if (!match) return;
  const [, runner, quoted, args] = match;
  let file;
  try { file = JSON.parse(quoted); } catch { return; }
  if (quoted !== JSON.stringify(file) || /[$\x60"\r\n]/.test(file)) return;
  const paths = path.isAbsolute(file) ? path : path.win32;
  const root = paths.dirname(paths.dirname(file));
  if (!paths.isAbsolute(root)) return;
  if (runner === 'node' && file === paths.join(root, 'bin', 'cli.js')) {
    const id = args === ' cursor-pretool --shell-only' ? 'cursor-pretool' : args.slice(1);
    if (args.startsWith(' ') && knownHook(id)) return { root, id };
    return;
  }

  const name = paths.basename(file);
  if (file !== paths.join(root, 'scripts', name)) return;
  if (runner === 'node' && name === 'reply-discipline-gates.js') {
    for (const mode of ['pre', 'stop']) {
      if (args === ' ' + mode + ' --only-under="' + root + '"') return { root, id: name + mode };
    }
    return;
  }
  const legacy = runner === 'node'
    ? { 'cursor-shell-gate.js': 'cursor-gate', 'hook-stop-anti-claim.js': 'claim-stop-check' }
    : { 'generate-pretool-hook.sh': 'gate-check', 'hook-auto-capture.sh': 'hook-auto-capture', 'thumbgate_session_start.sh': 'session-start' };
  if (!args && Object.hasOwn(legacy, name)) return { root, id: legacy[name] };
}

function sourceCommands(settings, unconfirmed) {
  const owned = new Map([['bash scripts/thumbgate_session_start.sh', 'session-start']]);
  const entries = Object.values(settings.hooks || {}).filter(Array.isArray).flat();
  const groups = new Map();
  for (const command of [...entries, settings.statusLine].flatMap(hookCommands)) {
    const hook = sourceHook(command);
    if (!hook) continue;
    const { root, id } = hook;
    // Retain support for Windows npm cache paths in portable settings.
    if (!path.isAbsolute(root)) {
      if (root.endsWith('\\node_modules\\thumbgate')) owned.set(command, id);
      continue;
    }
    if (!groups.has(root)) groups.set(root, new Map());
    groups.get(root).set(command, id);
  }
  for (const [root, hooks] of groups) {
    const ownedSource = root === path.dirname(__dirname) || sourceOwnership(root, new Set(hooks.values()));
    if (ownedSource === null) unconfirmed.push(root);
    if (ownedSource) {
      for (const [command, id] of hooks) owned.set(command, id);
    }
  }
  return owned;
}

function hookId(command, home, sources) {
  if (typeof command !== 'string') return;
  if (sources.has(command)) return sources.get(command);
  const shellOnly = command.endsWith(' --shell-only');
  const text = shellOnly ? command.slice(0, -' --shell-only'.length) : command;
  const split = text.lastIndexOf(' ');
  const subcommand = text.slice(split + 1).replace(/^"([\w-]+)"$/, '$1');
  if (!knownHook(subcommand) || (shellOnly && subcommand !== 'cursor-pretool')) return;

  const launcher = text.slice(0, split);
  if (/^\/(?:[\w.+-]+\/)*thumbgate$/.test(launcher) ||
      /^"\/(?:[\w.+ -]+\/)*thumbgate"$/.test(launcher)) return subcommand;
  const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  if (launcher === JSON.stringify(shim) || launcher === shim) return subcommand;
  if (/^(?:node )?~\/\.thumbgate\/bin\/thumbgate-hook$/.test(launcher)) return subcommand;
  if (/^(?:npx (?:(?:-y|--yes) )?)?thumbgate(?:@[\w.+-]+)?$/.test(launcher)) return subcommand;

  if (launcher === 'npx --yes --package thumbgate@latest thumbgate') return subcommand;

  // Early installers quoted each launcher argument, then appended a bare hook name.
  if (/^npx "--yes" "--package" "thumbgate@[\w.+-]+" "thumbgate"$/.test(launcher)) return subcommand;

  // Verify both sides of the generated npm fallback, including its pinned version.
  const version = launcher.match(/"thumbgate@([\w.+-]+)" "--" "thumbgate"$/);
  if (!version) return;
  const prefixDir = path.join(home, '.thumbgate', 'runtime');
  const legacyArgs = publishedCliArgs(version[1], [], { prefixDir });
  const legacy = 'mkdir -p ' + JSON.stringify(prefixDir) + ' && exec npm ' + legacyArgs.map(arg => JSON.stringify(arg)).join(' ');
  if (launcher === legacy || text === publishedCliShellCommand(version[1], [subcommand]) ||
    text === publishedCliShellCommand(version[1], [subcommand], { prefixDir })) return subcommand;
}

function hookCommands(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const nested = Array.isArray(entry.hooks) ? entry.hooks.map((h) => (h && h.command) || '') : [];
  return [entry.command || '', ...nested].filter(Boolean);
}

// Return a new settings object. Report ambiguous hooks without deleting them.
function stripThumbGate(settings, { home = homeDir(), replaces } = {}) {
  const unconfirmed = [];
  const sources = sourceCommands(settings, unconfirmed);
  const next = JSON.parse(JSON.stringify(settings));
  const removed = [];
  if (next.hooks && typeof next.hooks === 'object') {
    for (const [event, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const kept = [];
      for (const entry of entries) {
        const matched = hookCommands(entry).filter((command) => {
          const id = hookId(command, home, sources);
          return id && (!replaces || replaces(event, id, entry.matcher));
        });
        if (!matched.length) {
          kept.push(entry);
          continue;
        }
        for (const cmd of matched) removed.push(`${event}: ${cmd}`);
        if (Array.isArray(entry.hooks)) {
          // A shared matcher survives with its other commands intact.
          entry.hooks = entry.hooks.filter((hook) => !matched.includes(hook && hook.command));
          if (matched.includes(entry.command)) delete entry.command;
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
  const status = next.statusLine?.command;
  if (!replaces && (status === 'bash ~/.thumbgate/statusline.sh' || hookId(status, home, sources))) {
    removed.push(`statusLine: ${next.statusLine.command}`);
    delete next.statusLine;
  }
  return { next, removed, unconfirmed };
}

function uninstall({ dryRun = false, home = homeDir(), projectDir = process.cwd() } = {}) {
  const changes = [];
  const unconfirmed = [];
  for (const file of candidateFiles({ home, projectDir })) {
    if (!fs.existsSync(file)) continue;
    let settings;
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      changes.push({ file, removed: [], error: `not valid JSON, left as is (${error.message})` });
      continue;
    }
    const { next, removed, unconfirmed: stale } = stripThumbGate(settings, { home });
    if (stale.length) unconfirmed.push(file);
    if (!removed.length) continue;
    if (!dryRun) fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    changes.push({ file, removed });
  }
  const leftovers = [path.join(projectDir, '.thumbgate'), path.join(home, '.thumbgate')].filter((p) => fs.existsSync(p));
  return { dryRun, changes, leftovers, unconfirmed };
}

function formatReport(result) {
  const lines = [];
  const verb = result.dryRun ? 'Would remove' : 'Removed';
  if (!result.changes.length) lines.push('No ThumbGate hooks or status line found in Claude Code or Cursor settings.');
  for (const file of result.unconfirmed || []) {
    lines.push(`Kept an unverified hook pointing to a missing checkout in ${file}.`);
  }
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
