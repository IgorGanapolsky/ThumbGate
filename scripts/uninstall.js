#!/usr/bin/env node
'use strict';

/**
 * `thumbgate uninstall`: take ThumbGate out of Claude Code (and Cursor) without touching anything else.
 *
 * Removes every hook entry whose command mentions thumbgate, a ThumbGate status line and the ThumbGate MCP server from
 *   ~/.claude/settings.json, ~/.claude/settings.local.json, <project>/.claude/settings.json,
 *   <project>/.claude/settings.local.json, <project>/.cursor/hooks.json, ~/.cursor/hooks.json, <project>/.mcp.json and Cursor's mcp.json.
 * Other hooks, other settings and your lessons are kept. `.thumbgate/` is listed so you can delete it yourself.
 *
 * It is meant to be run by you in a terminal. Run from inside an agent, ThumbGate's own guard denies it, on purpose.
 *
 *   thumbgate uninstall            remove the hooks and status line
 *   thumbgate uninstall --dry-run  show what would change
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const MENTIONS_THUMBGATE = /thumbgate/i;
const NOOP_STUB_MARKER = '# thumbgate-uninstalled-noop-stub';
const NOOP_HOOK_STUB = `#!/bin/sh\n${NOOP_STUB_MARKER}\n# Placed by \`thumbgate uninstall\` so running agent sessions do not fail until restarted.\nexit 0\n`;
// Only CLI-owned `com.thumbgate.*` LaunchAgents are removed by default; user business routines under
// `com.iganapolsky.thumbgate.*` are preserved unless `--include-routines` is explicitly passed.
const THUMBGATE_LAUNCHAGENT_RE = /^com\.thumbgate\..+\.plist$/i;
const PERSONAL_ROUTINE_LAUNCHAGENT_RE = /^com\.iganapolsky\.thumbgate\..+\.plist$/i;
const KIRO_HOOK_FILE_RE = /^thumbgate(?:\.json|-[\w.-]+\.(?:c?js|mjs|sh))$/i;
const UNINSTALL_AGENT_ALIASES = Object.assign(Object.create(null), {
  claude: 'claude', 'claude-code': 'claude', claudecode: 'claude',
  cursor: 'cursor',
  kiro: 'kiro',
  codex: 'codex',
  gemini: 'gemini', 'gemini-cli': 'gemini',
  antigravity: 'antigravity',
});
const SUPPORTED_UNINSTALL_AGENTS = ['claude', 'cursor', 'kiro', 'codex', 'gemini', 'antigravity'];

function normalizeUninstallAgents(agents) {
  if (agents === null || agents === undefined) return null;
  const raw = agents instanceof Set ? [...agents] : (Array.isArray(agents) ? agents : [agents]);
  const list = raw
    .flatMap((v) => String(v === null || v === undefined ? '' : v).split(','))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) {
    throw new Error(`Missing value for --agent. Supported: ${SUPPORTED_UNINSTALL_AGENTS.join(', ')}`);
  }
  const resolved = new Set();
  for (const item of list) {
    const canonical = Object.prototype.hasOwnProperty.call(UNINSTALL_AGENT_ALIASES, item) ? UNINSTALL_AGENT_ALIASES[item] : null;
    if (!canonical) throw new Error(`Unknown --agent "${item}". Supported: ${SUPPORTED_UNINSTALL_AGENTS.join(', ')}`);
    resolved.add(canonical);
  }
  return resolved;
}

// What launches ThumbGate's MCP server: the thumbgate package or CLI as its own word (thumbgate serve,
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

function candidateFiles({ home, projectDir, agents = null }) {
  const scope = agents instanceof Set ? agents : normalizeUninstallAgents(agents);
  const want = (name) => !scope || scope.has(name);
  const files = [];
  if (want('claude')) {
    files.push(
      path.join(home, '.claude', 'settings.json'),
      path.join(home, '.claude', 'settings.local.json'),
      path.join(projectDir, '.claude', 'settings.json'),
      path.join(projectDir, '.claude', 'settings.local.json'),
    );
  }
  if (!scope || (scope.has('claude') && scope.has('codex') && scope.has('cursor'))) {
    files.push(path.join(projectDir, '.mcp.json'));
  }
  if (want('cursor')) {
    files.push(
      path.join(projectDir, '.cursor', 'hooks.json'),
      path.join(home, '.cursor', 'hooks.json'),
      path.join(projectDir, '.cursor', 'mcp.json'),
      path.join(home, '.cursor', 'mcp.json'),
    );
  }
  if (want('gemini')) files.push(path.join(home, '.gemini', 'settings.json'));
  if (want('antigravity')) {
    files.push(
      path.join(home, '.gemini', 'config', 'hooks.json'),
      path.join(projectDir, '.agents', 'hooks.json'),
    );
  }
  if (want('codex')) {
    files.push(
      path.join(codexHomeFor(home), 'hooks.json'),
      path.join(codexHomeFor(home), 'config.json'),
    );
  }
  if (want('kiro')) {
    files.push(
      path.join(projectDir, '.kiro', 'settings', 'mcp.json'),
      path.join(home, '.kiro', 'settings', 'mcp.json'),
    );
  }
  return files.filter((file, i, all) => all.indexOf(file) === i);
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

function thumbgateLaunchAgents({ home, includeRoutines = false }) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  try {
    const entries = fs.readdirSync(dir);
    const matched = entries.filter((name) => THUMBGATE_LAUNCHAGENT_RE.test(name) || (includeRoutines && PERSONAL_ROUTINE_LAUNCHAGENT_RE.test(name)));
    const keptRoutines = includeRoutines ? [] : entries.filter((name) => PERSONAL_ROUTINE_LAUNCHAGENT_RE.test(name));
    return {
      remove: matched.map((name) => path.join(dir, name)),
      keptRoutines: keptRoutines.map((name) => path.join(dir, name)),
    };
  } catch {
    return { remove: [], keptRoutines: [] };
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
const TOML_SECTION_HEADER = /^[ \t]*\[{1,2}[ \t]*((?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')(?:[ \t]*\.[ \t]*(?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'))*)[ \t]*\]{1,2}[ \t\r]*(?:#.*)?$/m;
const TOML_KEY_PART = /[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g;

// Outside a multiline string: what opens one, what hides a bracket, and the brackets. Inside one: what ends it.
const TOML_TOKEN = /"""|'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#.*|[[\]{}]/g;
const TOML_STRING_END = { '"""': /\\.|"{3,}/g, "'''": /'{3,}/g };

// The text before the first header, then one entry per table. A header quoted inside a multiline string or an
// array is text, not a table; text that leaves one of those open is not edited.
function tomlSections(text) {
  const sections = [''];
  let open = '';
  let depth = 0;
  for (const line of String(text).split(/(?<=\n)/)) {
    if (!open && !depth && TOML_SECTION_HEADER.test(line)) {
      sections.push(line);
      continue;
    }
    sections[sections.length - 1] += line;
    let at = 0;
    while (at < line.length) {
      const pattern = open ? TOML_STRING_END[open] : TOML_TOKEN;
      pattern.lastIndex = at;
      const found = pattern.exec(line);
      if (!found) break;
      at = pattern.lastIndex;
      const [token] = found;
      if (open) {
        if (token[0] !== '\\') open = '';
      } else if (token === '"""' || token === "'''") open = token;
      else if (token === '[' || token === '{') depth += 1;
      else if (token === ']' || token === '}') depth -= 1;
    }
  }
  if (open || depth) throw new Error('unclosed string or bracket');
  return sections;
}

// Codex keeps its MCP registration in TOML. Drop ThumbGate's tables (and their sub-tables); keep the rest.
function stripThumbGateToml(text) {
  const { tomlRunValues, tomlHookRunsThumbGate } = require('./auto-wire-hooks');
  const sections = tomlSections(text);
  // The first line only: the text before the first table may quote a header further down.
  const header = (section) => (TOML_SECTION_HEADER.exec(section.split('\n', 1)[0]) || [])[1] || '';
  const keys = (section) => (header(section).match(TOML_KEY_PART) || []).map((key) => key.replace(/^(["'])(.*)\1$/, '$2'));
  const serverName = (section) => (keys(section)[0] === 'mcp_servers' ? keys(section)[1] : undefined);
  const ourServers = new Set(sections.filter((section) => {
    const name = serverName(section);
    // Only the server's own table says what it launches: a sub-table such as env holds values.
    return name && (MENTIONS_THUMBGATE.test(name) || (keys(section).length === 2 && launchesThumbGate(tomlRunValues(section))));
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

function uninstall({ dryRun = false, home = homeDir(), projectDir = process.cwd(), agents = null, includeRoutines = false } = {}) {
  const { isThumbgateCodexCommand, saveHookFile, saveTextFile } = require('./auto-wire-hooks');
  const scope = normalizeUninstallAgents(agents);
  const want = (name) => !scope || scope.has(name);
  const changes = [];
  const codexHooks = path.join(codexHomeFor(home), 'hooks.json');
  const codexToml = path.join(codexHomeFor(home), 'config.toml');
  if (want('codex') && fs.existsSync(codexToml)) {
    // Removing the MCP server also stops its startup self-heal from wiring the hooks again.
    try {
      const { next, removed } = stripThumbGateToml(fs.readFileSync(codexToml, 'utf8'));
      if (removed.length) {
        if (!dryRun) saveTextFile(codexToml, next);
        changes.push({ file: codexToml, removed });
      }
    } catch (error) {
      changes.push({ file: codexToml, removed: [], failed: true, error: `could not be updated, left as is (${error.message})` });
    }
  }
  for (const file of candidateFiles({ home, projectDir, agents: scope })) {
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
  if (want('kiro')) {
    for (const kiroFile of kiroArtifactFiles({ home, projectDir })) {
      if (!dryRun) {
        try { fs.unlinkSync(kiroFile); } catch { continue; }
      }
      changes.push({ file: kiroFile, removed: ['kiro-hook-or-steering'] });
    }
  }

  // Finding 10: unload & remove CLI-owned LaunchAgents only during full (unscoped) uninstall.
  // Personal routines (`com.iganapolsky.thumbgate.*`) are kept unless `--include-routines` is explicitly passed.
  const isRealHome = path.resolve(home) === path.resolve(os.homedir());
  const la = scope ? { remove: [], keptRoutines: [] } : thumbgateLaunchAgents({ home, includeRoutines });
  for (const plist of la.remove) {
    if (!dryRun) {
      if (process.platform === 'darwin' && isRealHome && typeof process.getuid === 'function') {
        try { cp.spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { stdio: 'ignore', timeout: 5000 }); } catch { /* best-effort */ }
      }
      try { fs.unlinkSync(plist); } catch { continue; }
    }
    changes.push({ file: plist, removed: ['launchagent'] });
  }

  // Finding 9: replace the local hook runner with an executable no-op stub only during a full uninstall
  // (a scoped `--agent kiro` uninstall must leave `~/.thumbgate/bin/thumbgate-hook` intact for other agents).
  const hookRunner = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
  let noopStubPlaced = false;
  if (!scope && fs.existsSync(hookRunner) && !isNoopStub(hookRunner)) {
    if (!dryRun) {
      fs.writeFileSync(hookRunner, NOOP_HOOK_STUB, { mode: 0o755 });
      try { fs.chmodSync(hookRunner, 0o755); } catch { /* best-effort */ }
    }
    noopStubPlaced = true;
    changes.push({ file: hookRunner, removed: ['hook-runner (replaced with no-op exit-0 stub until agent restart)'] });
  }

  const leftovers = [path.join(projectDir, '.thumbgate'), path.join(home, '.thumbgate')].filter((p) => fs.existsSync(p));
  return { dryRun, changes, leftovers, noopStubPlaced, agents: scope ? [...scope] : null, keptRoutines: la.keptRoutines };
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
  if (result.keptRoutines && result.keptRoutines.length) {
    lines.push(`Kept ${result.keptRoutines.length} personal LaunchAgent routine(s) (${result.keptRoutines.map((p) => path.basename(p)).join(', ')}). Pass --include-routines to remove them.`);
  }
  if (result.leftovers.length) {
    lines.push(`Your lessons and logs are still in: ${result.leftovers.join(', ')}. Delete those folders to remove them.`);
  }
  return lines.join('\n');
}

function parseUninstallFlags(argv = []) {
  const agents = [];
  let hasAgentFlag = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--agent') {
      hasAgentFlag = true;
      const next = i + 1 < argv.length ? String(argv[i + 1] || '') : '';
      if (next && !next.startsWith('-')) { agents.push(next); i += 1; }
      else agents.push('');
    } else if (a.startsWith('--agent=')) {
      hasAgentFlag = true;
      agents.push(a.slice('--agent='.length));
    }
  }
  return {
    dryRun: argv.includes('--dry-run'),
    yes: argv.includes('--yes') || argv.includes('-y'),
    includeRoutines: argv.includes('--include-routines'),
    agents: hasAgentFlag ? agents : null,
  };
}

const REINSTALL_LINE = 'Reinstall any time: curl -fsSL https://thumbgate.ai/install.sh -o tg.sh && sh tg.sh && thumbgate init';

/**
 * The command-line flow: preview first, then ask (default No). `--yes` skips the question for scripts; with no terminal
 * and no `--yes` it refuses, so nothing removes every hook silently.
 * @returns {Promise<{code: number, removed: boolean}>}
 */
async function runUninstall({ argv = process.argv, home, projectDir = process.cwd(), stdin = process.stdin, stdout = process.stdout, ask } = {}) {
  const out = (text) => stdout.write(`${text}\n`);
  const flags = parseUninstallFlags(argv);
  try { normalizeUninstallAgents(flags.agents); } catch (err) { out(err.message); return { code: 1, removed: false }; }
  const opts = { ...(home ? { home } : {}), projectDir, agents: flags.agents, includeRoutines: flags.includeRoutines };
  const dryRun = flags.dryRun;
  const yes = flags.yes;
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

module.exports = {
  uninstall,
  stripThumbGate,
  formatReport,
  candidateFiles,
  launchesThumbGate,
  runUninstall,
  REINSTALL_LINE,
  parseUninstallFlags,
  normalizeUninstallAgents,
  SUPPORTED_UNINSTALL_AGENTS,
};

if (require.main === module) {
  runUninstall().then((r) => { process.exitCode = r.code; });
}
