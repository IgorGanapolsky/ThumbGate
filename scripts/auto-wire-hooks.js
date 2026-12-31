#!/usr/bin/env node
'use strict';

/**
 * auto-wire-hooks.js — Auto-wire PreToolUse hooks into AI agent settings.
 *
 * Detects the AI agent (claude-code, codex, gemini, antigravity) and injects ThumbGate gate
 * hooks into the agent's settings file. Preserves existing hooks.
 *
 * Usage:
 *   node scripts/auto-wire-hooks.js --agent claude-code
 *   node scripts/auto-wire-hooks.js                      # auto-detect
 *   node scripts/auto-wire-hooks.js --dry-run             # preview only
 */

const fs = require('fs');
const path = require('path');
const {
  cacheUpdateHookCommand,
  claimStopHookCommand,
  codexCacheUpdateHookCommand,
  codexObserveToolResultHookCommand,
  observeToolResultHookCommand,
  toolResultScanHookCommand,
  codexPreToolHookCommand,
  codexSessionStartHookCommand,
  codexStatuslineCommand,
  codexUserPromptHookCommand,
  preToolHookCommand,
  sessionStartHookCommand,
  antigravityNotesHookCommand,
  skillShellHookCommand,
  statuslineCommand,
  userPromptHookCommand,
  cursorShellGateHookCommand,
  isPinnedCursorShellGateCommand,
  cursorCliHookCommand,
  isDisposableCheckout,
} = require('./hook-runtime');
const { installShim, prepareRuntime, shimInstalled, shimPath } = require('./install-shim');

function getHome() {
  return process.env.HOME || process.env.USERPROFILE || '';
}

// Bash|Shell stays an exact alternative. The teams clause is a regex so a
// successful Teams send is observed on PostToolUse, and the same matcher
// watches PostToolUseFailure because a non-zero shell exit never arrives
// on PostToolUse.
const SCAN_TOOL_RESULT_MATCHER = '^(?:WebFetch|WebSearch|Bash|Shell|bash)$|^mcp__';
const OBSERVE_TOOL_MATCHER = '^(?:Bash|Shell|bash)$|teams.*(send|reply|post_message)';

// --- Hook definitions ---
// Built on demand, never at module load: the commands depend on whether the stable shim at
// ~/.thumbgate/bin/thumbgate-hook exists, and wireClaudeHooks installs it just before wiring.
// Built at load time, a first install wired hooks pinned to `thumbgate@<init version>`, which
// never update (2026-11-25, docs/decisions/2026-11-24-revenue-funnel-activation.md loop 3).
// PreSkillShellCommand (Claude Code 2.1.332) sees skill load-time shell commands. Older
// versions warn about the key on every start, so wire it only for 2.1.332+ (=1/=0 forces).
const SKILL_SHELL_MIN_CLAUDE = [2, 1, 332];
let cachedClaudeVersion;

function parseClaudeVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1, 4).map(Number) : null;
}

function versionAtLeast(version, minimum) {
  if (!version) return false;
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  return true;
}

function installedClaudeVersion() {
  if (cachedClaudeVersion !== undefined) return cachedClaudeVersion;
  cachedClaudeVersion = null;
  try {
    const { spawnSync } = require('child_process');
    const result = spawnSync('claude', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    if (result.status === 0) cachedClaudeVersion = parseClaudeVersion(result.stdout);
  } catch {
    cachedClaudeVersion = null;
  }
  return cachedClaudeVersion;
}

function claudeSupportsSkillShellHook(env = process.env) {
  const flag = String(env.THUMBGATE_SKILL_SHELL_HOOK || '').trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  return versionAtLeast(installedClaudeVersion(), SKILL_SHELL_MIN_CLAUDE);
}

function skillShellHookDefinition() {
  return { matcher: '.*', hooks: [{ type: 'command', command: skillShellHookCommand() }], legacyPattern: /\bskill-shell-gate\b/ };
}

function claudeHooks() {
  return {
    ...(claudeSupportsSkillShellHook() ? { PreSkillShellCommand: skillShellHookDefinition() } : {}),
    PreToolUse: {
      matcher: '.*',
      // GHSA-8rxm-722f-5g35: fail closed on crash/missing/invalid output. Omit a short hook timeout here
      // because ~/.thumbgate/bin/thumbgate-hook may run cold-cache bootstrap (up to 240s npm install in
      // scripts/install-shim.js) and a short timeout would trip CHANNEL_FAIL for 60 minutes.
      hooks: [{ type: 'command', command: preToolHookCommand(), onFailure: 'block' }],
    },
    UserPromptSubmit: {
      hooks: [{ type: 'command', command: userPromptHookCommand() }],
    },
    PostToolUse: [
      {
        matcher: 'mcp__thumbgate__feedback_stats|mcp__thumbgate__dashboard',
        hooks: [{ type: 'command', command: cacheUpdateHookCommand() }],
        legacyPattern: /(hook-thumbgate-cache-updater|cache-update\b)/,
      },
      {
        matcher: OBSERVE_TOOL_MATCHER,
        hooks: [{ type: 'command', command: observeToolResultHookCommand() }],
        legacyPattern: /observe-tool-result\b/,
      },
      {
        // Report-only prompt-injection flag on fetched pages, search results and MCP results (never blocks).
        matcher: SCAN_TOOL_RESULT_MATCHER,
        hooks: [{ type: 'command', command: toolResultScanHookCommand() }],
        legacyPattern: /tool-result-scan\b/,
      },
    ],
    PostToolUseFailure: {
      matcher: OBSERVE_TOOL_MATCHER,
      hooks: [{ type: 'command', command: observeToolResultHookCommand() }],
      legacyPattern: /observe-tool-result\b/,
    },
    SessionStart: {
      hooks: [{ type: 'command', command: sessionStartHookCommand() }],
    },
    Stop: {
      hooks: [{ type: 'command', command: claimStopHookCommand() }],
    },
  };
}

const CODEX_HOOKS = {
  PreToolUse: {
    matcher: '.*',
    hooks: [{ type: 'command', command: codexPreToolHookCommand() }],
  },
  UserPromptSubmit: {
    hooks: [{ type: 'command', command: codexUserPromptHookCommand() }],
  },
  PostToolUse: [
    {
      matcher: 'mcp__thumbgate__feedback_stats|mcp__thumbgate__dashboard',
      hooks: [{ type: 'command', command: codexCacheUpdateHookCommand() }],
      legacyPattern: /(hook-thumbgate-cache-updater|cache-update\b)/,
    },
    {
      matcher: OBSERVE_TOOL_MATCHER,
      hooks: [{ type: 'command', command: codexObserveToolResultHookCommand() }],
      legacyPattern: /observe-tool-result\b/,
    },
  ],
  SessionStart: {
    hooks: [{ type: 'command', command: codexSessionStartHookCommand() }],
  },
};

// --- Agent detection ---

function detectAgent(flagAgent) {
  if (flagAgent) {
    const normalized = flagAgent.toLowerCase().replace(/[_\s]/g, '-');
    if (['claude-code', 'claude'].includes(normalized)) return 'claude-code';
    if (['codex'].includes(normalized)) return 'codex';
    if (['gemini', 'gemini-cli'].includes(normalized)) return 'gemini';
    if (['antigravity', 'agy'].includes(normalized)) return 'antigravity';
    if (['forge', 'forgecode', 'forge-code'].includes(normalized)) return 'forge';
    if (['cursor'].includes(normalized)) return 'cursor';
    return null;
  }

  // Auto-detect by checking for config files
  const home = getHome();
  if (fs.existsSync(path.join(home, '.claude'))) return 'claude-code';
  if (fs.existsSync(codexHomeDir())) return 'codex';
  if (fs.existsSync(path.join(home, '.gemini'))) return 'gemini';
  if (fs.existsSync(path.join(process.cwd(), 'forge.yaml'))) return 'forge';
  if (fs.existsSync(path.join(process.cwd(), '.cursor'))) return 'cursor';
  return null;
}

// --- Cursor wiring ---
// Cursor uses .cursor/mcp.json in the project root. We write the ThumbGate MCP
// server config there so Cursor picks up the server on next restart. Cursor's
// native hook model is different from Claude Code's — we rely on the MCP
// server's PreToolUse-equivalent enforcement via the gate-check tool.

function cursorMcpConfigPath() {
  return path.join(process.cwd(), '.cursor', 'mcp.json');
}

function cursorHooksJsonPath() {
  return path.join(getHome(), '.cursor', 'hooks.json');
}

function isStaleCursorGateCheckHook(entry) {
  const command = String(entry?.command || '');
  return command.includes('thumbgate') && command.includes('gate-check');
}

const CURSOR_LOOP_HOOKS = [
  // Hard deny on preToolUse too, the way Claude Code's PreToolUse does (Cursor review, 2026-12-01). Shell only here:
  // MCP calls already go through beforeMCPExecution. Not failClosed: an older cached runtime without this subcommand
  // must not stop every tool call; beforeShellExecution stays failClosed.
  { lifecycle: 'preToolUse', subcommand: 'cursor-pretool', args: ' --shell-only', extra: { timeout: 10 } },
  { lifecycle: 'beforeSubmitPrompt', subcommand: 'cursor-prompt', extra: { timeout: 10 } },
  { lifecycle: 'beforeMCPExecution', subcommand: 'cursor-mcp-gate', extra: { timeout: 10, failClosed: true } },
  { lifecycle: 'afterShellExecution', subcommand: 'cursor-record', extra: { timeout: 10 } },
  { lifecycle: 'afterMCPExecution', subcommand: 'cursor-record', extra: { timeout: 10 } },
  { lifecycle: 'afterAgentResponse', subcommand: 'cursor-record', extra: { timeout: 10 } },
  { lifecycle: 'stop', subcommand: 'cursor-stop', extra: { timeout: 15, loop_limit: 1 } },
];

// Match by subcommand, not the exact command: the source checkout, the shim and `npx thumbgate@x` all spell it
// differently, and a second copy of the same hook would place every hold twice.
function isThumbgateLoopHook(entry, subcommand) {
  const command = String((entry && entry.command) || '');
  return /thumbgate|cli\.js/i.test(command) && new RegExp(`\\s["']?${subcommand}["']?(\\s|$)`).test(command);
}

function wireCursorBeforeShellGate(options = {}) {
  const hooksPath = options.cursorHooksPath || cursorHooksJsonPath();
  const command = cursorShellGateHookCommand();
  const hookEntry = { command, timeout: 10, failClosed: true };
  const added = [];

  let existing = { hooks: { beforeShellExecution: [] }, version: 1 };
  if (fs.existsSync(hooksPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    } catch {
      return { changed: false, error: `Could not parse ${hooksPath}`, settingsPath: hooksPath, added: [] };
    }
  }
  if (!existing.hooks) existing.hooks = {};
  if (!Array.isArray(existing.hooks.beforeShellExecution)) {
    existing.hooks.beforeShellExecution = [];
  }

  const beforeShell = existing.hooks.beforeShellExecution;
  const isStale = (entry) => isStaleCursorGateCheckHook(entry) || isPinnedCursorShellGateCommand(entry && entry.command);
  const staleRemoved = beforeShell.filter(isStale);
  if (staleRemoved.length > 0) {
    existing.hooks.beforeShellExecution = beforeShell.filter((entry) => !isStale(entry));
    for (const entry of staleRemoved) {
      const why = isPinnedCursorShellGateCommand(entry.command) ? 'replaced install-pinned shell gate' : 'removed stale gate-check';
      added.push({ lifecycle: `beforeShellExecution (${why})`, command: entry.command });
    }
  }

  const alreadyWired = existing.hooks.beforeShellExecution.some((entry) => isThumbgateLoopHook(entry, 'cursor-gate'));
  if (!alreadyWired) {
    existing.hooks.beforeShellExecution.unshift(hookEntry);
    added.unshift({ lifecycle: 'beforeShellExecution', command });
  }

  // Installs from before AGENT-3667 have our entry without failClosed; Cursor lets a crashed or timed-out hook through
  // unless failClosed is true, so upgrade the entry in place.
  let upgradedFailClosed = false;
  for (const entry of existing.hooks.beforeShellExecution) {
    if (isThumbgateLoopHook(entry, 'cursor-gate') && entry.failClosed !== true) {
      entry.failClosed = true;
      upgradedFailClosed = true;
      added.push({ lifecycle: 'beforeShellExecution (failClosed set)', command });
    }
  }

  // The rest of the feedback loop: a typed thumbs-down/up reaches ThumbGate before the next tool call
  // (beforeSubmitPrompt), MCP chat sends go through the same holds and send rules (beforeMCPExecution), and the
  // claim gate sees what this turn ran and said (after* + stop). Without these a Cursor thumbs-down holds nothing.
  let loopAdded = 0;
  for (const spec of CURSOR_LOOP_HOOKS) {
    const command = cursorCliHookCommand(spec.subcommand) + (spec.args || '');
    if (!Array.isArray(existing.hooks[spec.lifecycle])) existing.hooks[spec.lifecycle] = [];
    if (existing.hooks[spec.lifecycle].some((entry) => isThumbgateLoopHook(entry, spec.subcommand))) continue;
    existing.hooks[spec.lifecycle].push({ command, ...spec.extra });
    added.push({ lifecycle: spec.lifecycle, command });
    loopAdded += 1;
  }

  const changed = staleRemoved.length > 0 || !alreadyWired || upgradedFailClosed || loopAdded > 0;
  if (!changed) {
    return { changed: false, settingsPath: hooksPath, added: [] };
  }

  if (options.dryRun) {
    return { changed: true, dryRun: true, settingsPath: hooksPath, added };
  }

  const dir = path.dirname(hooksPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + '\n');
  return { changed: true, settingsPath: hooksPath, added };
}

function wireCursorHooks(options = {}) {
  const launcherFailed = installLauncher(options);
  if (launcherFailed) return launcherFailed;
  const mcpPath = cursorMcpConfigPath();
  const dir = path.dirname(mcpPath);
  const thumbgateServer = {
    command: 'thumbgate',
    args: ['serve'],
  };

  let existing = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      if (!existing.mcpServers) existing.mcpServers = {};
    } catch {
      return { changed: false, error: `Could not parse ${mcpPath}` };
    }
  }

  const before = JSON.stringify(existing.mcpServers.thumbgate || null);
  existing.mcpServers.thumbgate = thumbgateServer;
  const after = JSON.stringify(existing.mcpServers.thumbgate);

  const addedEntry = {
    lifecycle: 'mcpServers.thumbgate',
    command: `${thumbgateServer.command} ${thumbgateServer.args.join(' ')}`,
  };

  const shellGateOpts = {
    ...options,
    cursorHooksPath: options.cursorHooksPath,
  };

  if (options.dryRun) {
    const shellGate = wireCursorBeforeShellGate(shellGateOpts);
    const mcpChanged = before !== after;
  return {
      changed: mcpChanged || shellGate.changed,
      dryRun: true,
      settingsPath: shellGate.settingsPath && shellGate.settingsPath !== mcpPath
        ? `${mcpPath}, ${shellGate.settingsPath}`
        : mcpPath,
      added: (mcpChanged ? [addedEntry] : []).concat(shellGate.added || []),
      shellGate,
    };
  }

  if (before === after) {
    const shellGate = wireCursorBeforeShellGate(shellGateOpts);
    if (shellGate.changed) {
      return {
        changed: true,
        settingsPath: shellGate.settingsPath || mcpPath,
        added: shellGate.added || [],
        shellGate,
      };
    }
    return { changed: false, settingsPath: mcpPath, added: [] };
  }

  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n');
  const shellGate = wireCursorBeforeShellGate(shellGateOpts);
  const combinedAdded = [addedEntry].concat(shellGate.added || []);
  const settingsPath = shellGate.settingsPath && shellGate.settingsPath !== mcpPath
    ? `${mcpPath}, ${shellGate.settingsPath}`
    : mcpPath;
  return {
    changed: true,
    settingsPath,
    added: combinedAdded,
    shellGate,
  };
}

// --- Claude Code wiring ---

// Claude Code loads user-wide hooks from ~/.claude/settings.json. It does not read
// ~/.claude/settings.local.json (only <project>/.claude/settings.local.json), which is
// where init used to write them, so a default install's hooks never ran. Checked
// 2026-11-25 with Claude Code 2.1.332: a SessionStart hook in ~/.claude/settings.json
// ran, and the same hook in ~/.claude/settings.local.json did not.
function claudeSettingsPath() {
  return path.join(getHome(), '.claude', 'settings.json');
}

function claudeLegacyLocalSettingsPath() {
  return path.join(getHome(), '.claude', 'settings.local.json');
}

// Remove ThumbGate hooks from the old ~/.claude/settings.local.json so they are not
// left behind once they live in ~/.claude/settings.json. Other entries are kept.
function migrateLegacyLocalClaudeHooks(legacyPath, hookDefs, dryRun) {
  const legacy = loadJsonFile(legacyPath);
  if (!legacy || !legacy.hooks || typeof legacy.hooks !== 'object') return 0;
  let removed = 0;
  for (const { lifecycle, pattern, command } of hookDefs) {
    const entries = legacy.hooks[lifecycle];
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((entry) => {
      const entryHooks = Array.isArray(entry && entry.hooks) ? entry.hooks : [];
      const isThumbGate = entryHooks.some((hook) => {
        const cmd = hook && typeof hook.command === 'string' ? hook.command : '';
        return cmd === command || pattern.test(cmd) || /thumbgate/i.test(cmd);
      });
      return !isThumbGate;
    });
    removed += entries.length - kept.length;
    if (kept.length) legacy.hooks[lifecycle] = kept;
    else delete legacy.hooks[lifecycle];
  }
  if (removed && !dryRun) {
    if (Object.keys(legacy.hooks).length === 0) delete legacy.hooks;
    fs.writeFileSync(legacyPath, JSON.stringify(legacy, null, 2) + '\n');
  }
  return removed;
}

function claudeSharedSettingsPath() {
  return path.join(getHome(), '.claude', 'settings.json');
}

function loadJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function hookAlreadyPresent(hookArray, command) {
  if (!Array.isArray(hookArray)) return false;
  return hookArray.some(
    (entry) =>
      Array.isArray(entry.hooks) &&
      entry.hooks.some((h) => h.command === command)
  );
}

/**
 * pruneStaleFileHooks — Remove hook entries whose command references a shell
 * script path that no longer exists on disk.
 *
 * Only paths that look like file references (contain a `/` or `\`, or end with
 * `.sh`) are checked.  Pure command strings (node calls, npx invocations, etc.)
 * are left untouched.
 *
 * @param {Array}  hookArray  - The array of hook-entry objects for one lifecycle.
 * @param {string} [baseDir]  - Directory used to resolve relative paths
 *                              (defaults to process.cwd()).
 * @returns {{ hooks: Array, removedPaths: string[] }}
 */
// Shell-style variable expansion limited to the env vars Claude Code
// documents for hook commands (CLAUDE_PROJECT_DIR), plus other process env
// vars. Surrounding ASCII quotes are stripped first so tokens like
// `"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh` resolve correctly.
function expandShellToken(token, resolveBase) {
  let s = token;
  if (s.startsWith('"') && s.includes('"', 1)) {
    s = s.slice(1, s.indexOf('"', 1)) + s.slice(s.indexOf('"', 1) + 1);
  } else if (s.startsWith("'") && s.includes("'", 1)) {
    s = s.slice(1, s.indexOf("'", 1)) + s.slice(s.indexOf("'", 1) + 1);
  }
  // `python3 ~/.claude/hooks/x.py`: the shell expands ~ to the home folder. Without this the file reads as missing
  // and init deleted a person's working hook (standing-orders.py, 27 Nov 2026).
  if (s === '~' || s.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
    if (home) s = path.join(home, s.slice(1));
  }
  const lookup = (name) => (name === 'CLAUDE_PROJECT_DIR'
    ? process.env.CLAUDE_PROJECT_DIR || resolveBase
    : process.env[name]);
  s = s.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, n) => {
    const v = lookup(n);
    return v == null ? `\${${n}}` : v;
  });
  s = s.replace(/\$([A-Za-z_]\w*)/g, (_, n) => {
    const v = lookup(n);
    return v == null ? `$${n}` : v;
  });
  return s;
}

// Returns the raw (unexpanded) script-path token if the command points at a
// missing script file, else null. Anything that doesn't look like a file
// reference, or contains unresolved $VAR after expansion, returns null —
// caller treats null as "keep the hook" (err on the side of NOT pruning).
const SCRIPT_INTERPRETERS = new Set(['node', 'nodejs', 'sh', 'bash', 'zsh', 'python', 'python3']);

function staleHookPath(command, resolveBase) {
  if (!command) return null;
  const tokens = command.trim().split(/\s+/);
  let rawFirstToken = tokens[0];
  let runsScript = false;
  // `node /gone/script.js`: the interpreter is never a path, so check the script it runs.
  // Without this a hook that points at a deleted worktree survives every cleanup and breaks
  // each tool call (23 Nov 2026, ThumbGate-main-live).
  if (SCRIPT_INTERPRETERS.has(path.basename(rawFirstToken))) {
    // -c / -e / -p / --eval / --print run inline code, not a script file.
    let script = null;
    for (const token of tokens.slice(1)) {
      if (/^(-[cep]|--eval|--print)$/.test(token)) return null;
      if (!token.startsWith('-')) { script = token; break; }
    }
    if (!script) return null;
    rawFirstToken = script;
    runsScript = true;
  }
  const firstToken = expandShellToken(rawFirstToken, resolveBase);
  const looksLikePath =
    runsScript ||
    firstToken.includes('/') ||
    firstToken.includes('\\') ||
    firstToken.endsWith('.sh');
  if (!looksLikePath) return null;
  if (firstToken.includes('$')) return null;
  // ~otheruser/... is another account's home: never decide that is missing.
  if (firstToken.startsWith('~')) return null;
  const resolved = path.isAbsolute(firstToken)
    ? firstToken
    : path.resolve(resolveBase, firstToken);
  return fs.existsSync(resolved) ? null : rawFirstToken;
}

function pruneStaleFileHooks(hookArray, baseDir) {
  if (!Array.isArray(hookArray)) {
    return { hooks: [], removedPaths: [] };
  }
  const resolveBase = baseDir || process.cwd();
  const removedPaths = [];
  const hooks = hookArray.filter((entry) => {
    const entryHooks = Array.isArray(entry && entry.hooks) ? entry.hooks : [];
    for (const hook of entryHooks) {
      const command = hook && typeof hook.command === 'string' ? hook.command : '';
      const stale = staleHookPath(command, resolveBase);
      if (stale !== null) {
        removedPaths.push(stale);
        return false;
      }
    }
    return true;
  });
  return { hooks, removedPaths };
}

function hookDefinitionList(hookDefOrList) {
  return Array.isArray(hookDefOrList) ? hookDefOrList : [hookDefOrList];
}

function pruneLegacyHookEntries(hookArray, expectedCommand, legacyPattern) {
  if (!Array.isArray(hookArray)) {
    return { hooks: [], removed: false };
  }

  let removed = false;
  const isLegacy = (hook) => {
    const command = hook && typeof hook.command === 'string' ? hook.command : '';
    return command !== expectedCommand && legacyPattern.test(command);
  };
  const hooks = [];
  for (const entry of hookArray) {
    const entryHooks = Array.isArray(entry && entry.hooks) ? entry.hooks : [];
    if (!entryHooks.some(isLegacy)) {
      hooks.push(entry);
      continue;
    }
    removed = true;
    // Drop only ThumbGate's old command; a group shared with another tool keeps that tool's commands.
    const others = entryHooks.filter((hook) => !isLegacy(hook));
    if (others.length) hooks.push({ ...entry, hooks: others });
  }

  return { hooks, removed };
}

// A ThumbGate status line whose script no longer exists (a deleted worktree, an old install) renders nothing, and
// settings.local.json wins over settings.json. Repoint only that dead ThumbGate entry; any other status line stays.
function statusLineScriptMissing(command) {
  const home = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
  // Quoted arguments stay whole, so "/Users/x/My Projects/thumbgate/bin/cli.js" is one path.
  const paths = (String(command || '').match(/"[^"]*"|'[^']*'|\S+/g) || [])
    .map((token) => token.replace(/^['"]|['"]$/g, ''))
    .filter((token) => /^(?:~\/|\$HOME\/|\/)/.test(token) && /\.(?:js|mjs|cjs|sh)$|\/thumbgate(?:-hook)?$/.test(token))
    .map((token) => token.replace(/^(?:~|\$HOME)(?=\/)/, home));
  return paths.length > 0 && paths.some((p) => !fs.existsSync(p));
}

// Which ThumbGate version a status line or hook command runs: `thumbgate@1.2.3`, or the package.json above a script path.
// Returns null when the command names no ThumbGate install it can read (a bare `thumbgate` on PATH, say).
function thumbgateVersionForCommand(command) {
  const text = String(command || '');
  const pinned = text.match(/thumbgate@(\d+\.\d+\.\d+[\w.-]*)/);
  if (pinned) return pinned[1];
  const home = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^['"]|['"]$/g, '').replace(/^(?:~|\$HOME)(?=\/)/, home);
    if (!/^\//.test(token) || !/thumbgate/i.test(token)) continue;
    let dir = path.dirname(token);
    for (let i = 0; i < 4 && dir !== path.dirname(dir); i += 1, dir = path.dirname(dir)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === 'thumbgate' && pkg.version) return pkg.version;
      } catch { /* keep walking up */ }
    }
  }
  return null;
}

function repairDeadStatusLine(settingsPath, desiredStatusLine, dryRun) {
  const settings = loadJsonFile(settingsPath);
  const command = settings && settings.statusLine && settings.statusLine.command;
  if (!command || command === desiredStatusLine || !/thumbgate/i.test(command) || !statusLineScriptMissing(command)) return false;
  settings.statusLine = { ...settings.statusLine, type: 'command', command: desiredStatusLine };
  if (!dryRun) {
    // Write beside the file, then rename: a failed write leaves the existing settings untouched.
    const tmp = `${settingsPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
      fs.renameSync(tmp, settingsPath);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
      throw error;
    }
  }
  return true;
}

function syncClaudeStatusLine(settingsPath, desiredStatusLine, dryRun) {
  let repaired = false;
  try { repaired = repairDeadStatusLine(path.join(path.dirname(settingsPath), 'settings.local.json'), desiredStatusLine, dryRun); } catch { /* best effort */ }
  const settings = loadJsonFile(settingsPath) || {};
  if (settings.statusLine && settings.statusLine.command === desiredStatusLine) {
    return repaired;
  }

  settings.statusLine = { type: 'command', command: desiredStatusLine };
  if (!dryRun) {
    const dir = path.dirname(settingsPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }
  return true;
}

/**
 * claudeProjectSettingsPath — returns the project-level .claude/settings.json
 * path relative to the given base directory (defaults to CWD).
 */
function claudeProjectSettingsPath(baseDir) {
  return path.join(baseDir || process.cwd(), '.claude', 'settings.json');
}

/**
 * pruneStaleHooksInFile — reads a settings file, removes any hook entries that
 * reference missing shell script files, and writes the file back if changed.
 *
 * @param {string}  filePath - Absolute path to the settings JSON file.
 * @param {string}  baseDir  - Base directory for resolving relative script paths.
 * @param {boolean} dryRun   - When true, changes are computed but not persisted.
 * @returns {{ changed: boolean, removedPaths: string[] }}
 */
function pruneStaleHooksInFile(filePath, baseDir, dryRun) {
  const settings = loadJsonFile(filePath);
  if (!settings || !settings.hooks || typeof settings.hooks !== 'object') {
    return { changed: false, removedPaths: [] };
  }

  const allRemovedPaths = [];
  let changed = false;

  for (const lifecycle of Object.keys(settings.hooks)) {
    const { hooks, removedPaths } = pruneStaleFileHooks(settings.hooks[lifecycle], baseDir);
    if (removedPaths.length > 0) {
      settings.hooks[lifecycle] = hooks;
      allRemovedPaths.push(...removedPaths);
      changed = true;
    }
  }

  if (changed && !dryRun) {
    fs.writeFileSync(filePath, JSON.stringify(settings, null, 2) + '\n');
  }

  return { changed, removedPaths: allRemovedPaths };
}

// The hook commands every host gets call ~/.thumbgate/bin/thumbgate-hook, so install it before resolving them. Without it
// they fall back to `npm exec thumbgate@<version>`, and a version that only shipped through the GitHub release channel is
// not on npm: the hook fails and the agent runs the command anyway. So a launcher that cannot be installed is an error, and
// nothing is wired. Source checkouts use direct node commands; worktree checkouts get hooks that call the launcher.
// Codex hooks call the launcher from a stable source checkout too (`always`): a missing one is installed there and a
// working one is left alone. The exit-0 stub that uninstall leaves behind checks nothing, so it is replaced.
// Returns null, or the result the caller returns when the launcher could not be installed.
function launcherWorks() {
  try {
    return shimInstalled() && !fs.readFileSync(shimPath(), 'utf8').includes('# thumbgate-uninstalled-noop-stub');
  } catch {
    return false;
  }
}

function installLauncher({ dryRun = false, always = false, fetchRuntime = true } = {}) {
  const sourceRoot = path.join(__dirname, '..');
  const stableCheckout = require('./mcp-config').isSourceCheckout(sourceRoot) && !isDisposableCheckout(sourceRoot);
  if (dryRun || (stableCheckout && !always)) return null;
  try {
    if (!stableCheckout || !launcherWorks()) installShim();
  } catch (err) {
    return { changed: false, added: [], launcherFailed: true, error: `could not install the hook launcher (${err.message}). No hooks were added, so nothing is protected yet. Make ~/.thumbgate writable, then run this again.` };
  }
  // Fetch the runtime now. Left to the first hook, the download (about 30 seconds) outlasts Cursor's 10-second hook
  // limit, and the launcher then blocks every shell command for an hour. The repair at MCP start skips this: the server
  // must answer at once.
  if (fetchRuntime && !prepareRuntime().ok) {
    return { changed: false, added: [], launcherFailed: true, error: 'could not download the ThumbGate runtime. No hooks were added, so nothing is protected yet. Check your connection, then run this again.' };
  }
  // The hooks run the cached runtime, so a newer package than the runtime means init must refresh it
  // (it used to print "already configured" and leave the runtime behind). Detached, opt-out with
  // THUMBGATE_NO_AUTO_UPDATE=1.
  try {
    require('./runtime-auto-update').refreshRuntimeOnInit({ packageVersion: require('../package.json').version });
  } catch {
    // Best effort: the shim's daily check and the MCP path still catch up.
  }
  return null;
}

const PLUGIN_SKIP_MESSAGE = 'ThumbGate skipped adding its hooks and MCP server because the ThumbGate Claude plugin is already installed and provides them. This is not an error. To wire them here anyway, run again with THUMBGATE_INIT_WITH_PLUGIN=1.';

function upgradeHookMatcher(entries, hookCommand, desiredMatcher, hookItems) {
  if (!Array.isArray(entries) || !desiredMatcher) return false;
  let changed = false;
  const detached = [];
  for (const group of entries) {
    if (!group || !Array.isArray(group.hooks)) continue;
    const matchIdx = group.hooks.findIndex((h) => h && h.command === hookCommand);
    if (matchIdx === -1 || group.matcher === desiredMatcher) continue;
    if (group.hooks.length === 1) {
      group.matcher = desiredMatcher;
    } else {
      const [moved] = group.hooks.splice(matchIdx, 1);
      detached.push(moved);
    }
    changed = true;
  }
  if (detached.length > 0) {
    entries.push({ matcher: desiredMatcher, hooks: detached.length ? detached : hookItems });
  }
  return changed;
}

// Plugin installed: leave every plugin-provided hook alone and add only the checks the plugin does not ship
// (the skill-shell check and the tool-result scanner, compared by command against hooks/hooks.json).
function wireMissingPluginHooks(options) {
  const base = { changed: false, agent: 'claude-code', skipped: 'plugin-installed', message: PLUGIN_SKIP_MESSAGE };
  const wanted = [];
  if (claudeSupportsSkillShellHook()) wanted.push(['PreSkillShellCommand', skillShellHookDefinition()]);
  wanted.push(['PostToolUse', { matcher: SCAN_TOOL_RESULT_MATCHER, hooks: [{ type: 'command', command: toolResultScanHookCommand() }] }]);
  const settingsPath = claudeSettingsPath();
  const settings = loadJsonFile(settingsPath) || {};
  settings.hooks = settings.hooks || {};
  const added = [];
  for (const [lifecycle, def] of wanted) {
    const command = def.hooks[0].command;
    if (hookAlreadyPresent(settings.hooks[lifecycle], command)) {
      if (upgradeHookMatcher(settings.hooks[lifecycle], command, def.matcher, def.hooks)) {
        added.push({ lifecycle, command });
      }
      continue;
    }
    settings.hooks[lifecycle] = settings.hooks[lifecycle] || [];
    settings.hooks[lifecycle].push(def.matcher ? { matcher: def.matcher, hooks: def.hooks } : { hooks: def.hooks });
    added.push({ lifecycle, command });
  }
  if (added.length === 0) return base;
  // The hook commands run the standalone runtime, which a plugin-only machine may not have yet.
  const launcherFailure = installLauncher({ dryRun: options.dryRun || false, fetchRuntime: options.fetchRuntime });
  if (launcherFailure) return launcherFailure;
  if (!options.dryRun) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }
  return { ...base, changed: true, settingsPath, added, message: `${PLUGIN_SKIP_MESSAGE} Added only ${added.map((a) => a.lifecycle).join(' and ')}, which the plugin does not include.` };
}

function wireClaudeHooks(options) {
  const settingsPath = options.settingsPath || claudeSettingsPath();
  const sharedSettingsPath = options.sharedSettingsPath || claudeSharedSettingsPath();
  const projectSettingsPath =
    options.projectSettingsPath || claudeProjectSettingsPath(options.projectDir);
  const dryRun = options.dryRun || false;
  const projectDir = options.projectDir || process.cwd();

  const launcherFailed = installLauncher({ dryRun, fetchRuntime: options.fetchRuntime });
  if (launcherFailed) return launcherFailed;

  const desiredStatusLine = statuslineCommand();

  // --- Step 0: clean up stale hooks from BOTH settings locations ---
  const staleWarnings = [];

  // User-level: ~/.claude/settings.json (or the explicit settingsPath)
  const userStale = pruneStaleHooksInFile(settingsPath, projectDir, dryRun);
  for (const p of userStale.removedPaths) {
    const msg = `Removed stale hook referencing missing file: ${p}`;
    console.warn(msg);
    staleWarnings.push({ file: settingsPath, path: p });
  }

  // Project-level: $CWD/.claude/settings.json (takes precedence for some events)
  if (fs.existsSync(projectSettingsPath)) {
    const projStale = pruneStaleHooksInFile(projectSettingsPath, projectDir, dryRun);
    for (const p of projStale.removedPaths) {
      const msg = `Removed stale hook referencing missing file: ${p}`;
      console.warn(msg);
      staleWarnings.push({ file: projectSettingsPath, path: p });
    }
  }

  let settings = loadJsonFile(settingsPath) || {};
  settings.hooks = settings.hooks || {};

  const added = [];
  const legacyPatterns = {
    PreToolUse: /(generate-pretool-hook\.sh|\bgate-check\b)/,
    UserPromptSubmit: /(hook-auto-capture\.sh|hook-auto-capture\b)/,
    PostToolUse: /(hook-thumbgate-cache-updater|cache-update\b)/,
    SessionStart: /(thumbgate_session_start\.sh|session-start\b)/,
    Stop: /(hook-stop-anti-claim\.js|claim-stop-check\b)/,
  };

  let migratedLegacyHooks = 0;
  if (!options.settingsPath) {
    const defs = [];
    for (const [lifecycle, hookDefOrList] of Object.entries(claudeHooks())) {
      for (const hookDef of hookDefinitionList(hookDefOrList)) {
        const pattern = hookDef.legacyPattern || legacyPatterns[lifecycle];
        if (pattern) defs.push({ lifecycle, pattern, command: hookDef.hooks[0].command });
      }
    }
    migratedLegacyHooks = migrateLegacyLocalClaudeHooks(claudeLegacyLocalSettingsPath(), defs, dryRun);
  }
  const migrationNote = migratedLegacyHooks
    ? [{ lifecycle: 'migration', command: `removed ${migratedLegacyHooks} ThumbGate hook(s) from ~/.claude/settings.local.json, which Claude Code does not read` }]
    : [];

  for (const [lifecycle, hookDefOrList] of Object.entries(claudeHooks())) {
    for (const hookDef of hookDefinitionList(hookDefOrList)) {
      const hookCommand = hookDef.hooks[0].command;
      const legacyPattern = hookDef.legacyPattern || legacyPatterns[lifecycle];
      const pruned = pruneLegacyHookEntries(settings.hooks[lifecycle], hookCommand, legacyPattern);
      settings.hooks[lifecycle] = pruned.hooks;
      if (pruned.removed) {
        added.push({ lifecycle, command: `${hookCommand} (replaced legacy ThumbGate hook)` });
      }

      if (hookAlreadyPresent(settings.hooks[lifecycle], hookCommand)) {
        // GHSA-8rxm-722f-5g35: upgrade existing Claude PreToolUse hooks in place so crashed, missing,
        // or invalid-output hooks fail closed ("onFailure": "block").
        const desiredHook = hookDef.hooks[0];
        if (desiredHook.onFailure) {
          let upgraded = false;
          for (const group of settings.hooks[lifecycle] || []) {
            for (const h of group.hooks || []) {
              if (h && h.command === hookCommand && h.onFailure !== desiredHook.onFailure) {
                h.onFailure = desiredHook.onFailure;
                upgraded = true;
              }
            }
          }
          if (upgraded) {
            added.push({ lifecycle: `${lifecycle} (onFailure: block set)`, command: hookCommand });
          }
        }
        if (upgradeHookMatcher(settings.hooks[lifecycle], hookCommand, hookDef.matcher, hookDef.hooks)) {
          added.push({ lifecycle: `${lifecycle} (matcher updated)`, command: hookCommand });
        }
        continue;
      }

      settings.hooks[lifecycle] = settings.hooks[lifecycle] || [];
      const entry = { hooks: hookDef.hooks };
      if (hookDef.matcher) {
        entry.matcher = hookDef.matcher;
      }
      settings.hooks[lifecycle].push(entry);
      added.push({ lifecycle, command: hookCommand });
    }
  }

  if (added.length === 0) {
    if (!settings.statusLine || settings.statusLine.command !== desiredStatusLine) {
      if (!dryRun) {
        const dir = path.dirname(settingsPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      }
      settings.statusLine = { type: 'command', command: desiredStatusLine };
      if (!dryRun) {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      }
      const addedEntries = [{ lifecycle: 'statusLine', command: desiredStatusLine }, ...migrationNote];
      if (syncClaudeStatusLine(sharedSettingsPath, desiredStatusLine, dryRun)) {
        addedEntries.push({ lifecycle: 'statusLine', command: `${desiredStatusLine} (synced ~/.claude/settings.json)` });
      }
      return { changed: true, settingsPath, added: addedEntries };
    }
    const sharedStatusChanged = syncClaudeStatusLine(sharedSettingsPath, desiredStatusLine, dryRun);
    return {
      changed: sharedStatusChanged || migrationNote.length > 0,
      settingsPath,
      added: [
        ...(sharedStatusChanged ? [{ lifecycle: 'statusLine', command: `${desiredStatusLine} (synced ~/.claude/settings.json)` }] : []),
        ...migrationNote,
      ],
    };
  }

  settings.statusLine = { type: 'command', command: desiredStatusLine };

  if (!dryRun) {
    const dir = path.dirname(settingsPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }

  if (syncClaudeStatusLine(sharedSettingsPath, desiredStatusLine, dryRun)) {
    added.push({ lifecycle: 'statusLine', command: `${desiredStatusLine} (synced ~/.claude/settings.json)` });
  }
  added.push(...migrationNote);

  return { changed: true, settingsPath, added };
}

// --- Codex wiring ---

function codexHomeDir() {
  return process.env.CODEX_HOME || path.join(getHome(), '.codex');
}

function codexConfigPath() {
  return path.join(codexHomeDir(), 'config.json');
}

// ThumbGate's own commands, current and past, per event. Only these are replaced or removed.
const CODEX_LEGACY_PATTERNS = {
  PreToolUse: /(generate-pretool-hook\.sh|\bgate-check\b)/,
  UserPromptSubmit: /(hook-auto-capture\.sh|hook-auto-capture\b)/,
  PostToolUse: /(hook-thumbgate-cache-updater|cache-update\b)/,
  SessionStart: /(thumbgate_session_start\.sh|thumbgate\S*\s+session-start\b)/,
};

// Old ThumbGate script names that do not say which program runs them.
// The whole file name, so another tool's script that merely contains one of these is left alone.
const CODEX_LEGACY_SCRIPTS = /(^|[\\/])(hook-thumbgate-cache-updater(\.js)?|thumbgate_session_start\.sh)$/;

// Another tool may have its own gate-check or cache-update: replace a command only when it is ThumbGate's.
function codexLegacyHook(pattern, current) {
  return { test: (command) => withoutSettings(command) !== current && isThumbgateCodexCommand(command, pattern) };
}

// A command in Codex's hooks.json is ThumbGate's to replace or remove only when every part of it is ThumbGate (or the
// shell housekeeping around it). One that also runs another tool stays.
const SHELL_HOUSEKEEPING = /^(\[|\[\[|test|mkdir|true|false|exit|:|cd|\d+)$/;
function runsCodexLegacyScript(words) {
  const [program = '', ...args] = words.filter((word) => !/^(\w+=.*|exec|env)$/s.test(word));
  const script = /(^|[\\/])(node|bash|sh)$/.test(program) ? args.find((arg) => !arg.startsWith('-')) : program;
  return CODEX_LEGACY_SCRIPTS.test(script || '');
}
function isThumbgateCodexCommand(command, pattern) {
  // `$(...)` or backticks run something else first, so the line is not ThumbGate's alone.
  if (/\$\(|`/.test(command)) return false;
  const parts = shellCommands(command).filter((words) => words.length);
  // A line handed to `sh -c` is held to the same rule: every part of it, not just one.
  const ours = (words) => {
    const run = programOf(words);
    const shell = run && (run.name === 'bash' || run.name === 'sh') ? shellTarget(run.args) : null;
    if (shell?.inline) return isThumbgateCodexCommand(shell.target, pattern);
    return runsThumbgate(words, pattern) || runsCodexLegacyScript(words);
  };
  return parts.some((words) => ours(words) && (!pattern || pattern.test(words.join(' '))))
    && parts.every((words) => ours(words) || SHELL_HOUSEKEEPING.test(words[0]));
}
// The same command with only settings in front of it (THUMBGATE_STRICT_ENFORCEMENT=1 ...) is the person's, and current.
const withoutSettings = (command) => String(command || '').replace(/^\s*(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"';&|]*)\s+)+/, '');

// Codex reads hooks from hooks.json (or [hooks] in config.toml), never config.json.
// Write the documented file next to config.json.
function wireCodexHooksJson(configPath, dryRun) {
  const hooksPath = path.join(path.dirname(configPath), 'hooks.json');
  const config = readHookFile(hooksPath);
  if (!config) return { hooksPath, changed: false, error: unreadableHookFile(hooksPath).error };
  config.hooks = config.hooks || {};
  // A list would take the new events as properties that saving drops.
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
    return { hooksPath, changed: false, error: `${hooksPath} has a "hooks" field that is not an object, so it was left alone. Fix it, then run init again.` };
  }
  const notAList = Object.keys(CODEX_HOOKS).find((event) => config.hooks[event] !== undefined && !Array.isArray(config.hooks[event]));
  if (notAList) {
    return { hooksPath, changed: false, error: `${hooksPath} has a "${notAList}" hook that is not a list, so it was left alone. Fix it, then run init again.` };
  }
  const added = [];
  for (const [lifecycle, defs] of Object.entries(CODEX_HOOKS)) {
    for (const hookDef of hookDefinitionList(defs)) {
      added.push(...upsertCodexHook(config.hooks, lifecycle, hookDef, codexLegacyHook(hookDef.legacyPattern || CODEX_LEGACY_PATTERNS[lifecycle], hookDef.hooks[0].command)));
    }
  }
  // Atomic: a write that stops half way must not take other tools' hooks with it.
  try {
    if (added.length && !dryRun) saveHookFile(hooksPath, config);
  } catch (error) {
    return { hooksPath, changed: false, error: `could not write ${hooksPath} (${error.message}), so no Codex hooks were added.` };
  }
  return { hooksPath, changed: added.length > 0, added };
}

// Releases up to 1.104.1 wrote the hooks into config.json too. Take ThumbGate's back out; keep everything else.
function pruneCodexConfigJsonHooks(config) {
  if (!config.hooks || typeof config.hooks !== 'object') return false;
  let changed = false;
  for (const [lifecycle, defs] of Object.entries(CODEX_HOOKS)) {
    for (const hookDef of hookDefinitionList(defs)) {
      const pattern = hookDef.legacyPattern || CODEX_LEGACY_PATTERNS[lifecycle];
      // The whole command is judged, as in hooks.json: one that also runs another tool stays.
      const pruned = pruneLegacyHookEntries(config.hooks[lifecycle], null, codexLegacyHook(pattern, null));
      if (!pruned.removed) continue;
      changed = true;
      if (pruned.hooks.length) config.hooks[lifecycle] = pruned.hooks;
      else delete config.hooks[lifecycle];
    }
  }
  if (Object.keys(config.hooks).length === 0) delete config.hooks;
  return changed;
}

function codexTomlConfigPath(configPath = codexConfigPath()) {
  return path.join(path.dirname(configPath), 'config.toml');
}


// One table and its keys, up to the next header, indented or not.
const CODEX_USER_PROMPT_TABLE = /^\[hooks\.user_prompt_submit\]\n(?:^(?![ \t]*\[).*(?:\n|$))*/m;

// What a TOML table runs: the strings of its `command` and `args`. Comments are dropped first, so a note that mentions
// ThumbGate (or one written above the next table) counts for nothing.
const TOML_COMMENT_OR_STRING = /("(?:\\.|[^"\\\n])*"|'[^'\n]*')|#[^\n]*/g;
const TOML_COMMAND = /^[ \t]*command[ \t]*=[ \t]*("(?:\\.|[^"\\\n])*"|'[^'\n]*')/m;
const TOML_ARGS_START = /^[ \t]*args[ \t]*=[ \t]*\[/m;
const TOML_STRING_OR_END = /"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\]/g;

function tomlRunValues(section) {
  const bare = section.replace(TOML_COMMENT_OR_STRING, (all, quoted) => quoted || '');
  const value = (quoted) => {
    if (quoted[0] === "'") return quoted.slice(1, -1);
    try { return JSON.parse(quoted); } catch { return quoted.slice(1, -1); }
  };
  const command = TOML_COMMAND.exec(bare);
  const start = TOML_ARGS_START.exec(bare);
  const args = [];
  if (start) {
    for (const [token] of bare.slice(start.index + start[0].length).matchAll(TOML_STRING_OR_END)) {
      if (token === ']') break;
      args.push(value(token));
    }
  }
  return { command: command ? value(command[1]) : '', args };
}

// A [hooks.*] table is ThumbGate's when what it runs is ThumbGate, not when it only mentions the name.
function tomlHookRunsThumbGate(section) {
  const { command, args } = tomlRunValues(section);
  // `-c` is a shell's option; another program's arguments never make its table ThumbGate's.
  const shell = /(^|[\\/])(ba|z)?sh(\.exe)?$/i.test(command);
  const script = shell && /^-\w*c$/.test(args[0] || '') ? args[1] : [command, ...args].join(' ');
  return isThumbgateCodexCommand(script);
}

function codexUserPromptTomlBlock() {
  const hookCommand = codexUserPromptHookCommand();
  return `[hooks.user_prompt_submit]\ncommand = "sh"\nargs = ["-lc", ${JSON.stringify(hookCommand)}]\n`;
}

function upsertCodexUserPromptToml(configPath, dryRun = false) {
  const tomlPath = codexTomlConfigPath(configPath);
  const current = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
  const canonicalBlock = codexUserPromptTomlBlock();
  const sectionRegex = CODEX_USER_PROMPT_TABLE;
  const existingMatch = sectionRegex.exec(current);
  let next;

  if (existingMatch) {
    const existingBlock = existingMatch[0];
    // Someone else's hook in this table is theirs: a TOML table cannot be declared twice, so leave it.
    if (existingBlock === canonicalBlock || !tomlHookRunsThumbGate(existingBlock)) {
      return { changed: false, settingsPath: tomlPath };
    }
    next = current.replace(sectionRegex, canonicalBlock);
  } else {
    const prefix = current.trimEnd();
    next = `${prefix}${prefix ? '\n\n' : ''}${canonicalBlock}`;
  }

  if (!dryRun) {
    const dir = path.dirname(tomlPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tomlPath, next.endsWith('\n') ? next : `${next}\n`);
  }

  return { changed: true, settingsPath: tomlPath };
}

function writeJsonFile(filePath, payload, dryRun) {
  if (dryRun) {
    return;
  }

  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n');
}

function upsertCodexHook(configHooks, lifecycle, hookDef, legacyPattern) {
  const hookCommand = hookDef.hooks[0].command;
  const pruned = pruneLegacyHookEntries(configHooks[lifecycle], hookCommand, legacyPattern);
  configHooks[lifecycle] = pruned.hooks;

  const added = [];
  if (pruned.removed) {
    added.push({ lifecycle, command: `${hookCommand} (replaced legacy ThumbGate hook)` });
  }

  if (configHooks[lifecycle].some((group) => (group?.hooks || []).some((hook) => withoutSettings(hook?.command) === hookCommand))) {
    return added;
  }

  const entry = { hooks: hookDef.hooks };
  if (hookDef.matcher) {
    entry.matcher = hookDef.matcher;
  }

  configHooks[lifecycle] = configHooks[lifecycle] || [];
  configHooks[lifecycle].push(entry);
  added.push({ lifecycle, command: hookCommand });
  return added;
}

function syncCodexStatusLine(config, desiredStatusLine) {
  if (config.statusLine && config.statusLine.command === desiredStatusLine) {
    return false;
  }

  config.statusLine = { type: 'command', command: desiredStatusLine };
  return true;
}

// A developer's override runs the Codex hooks from this checkout, so there is no launcher to install or download.
function codexRunsFromSource() {
  return process.env.THUMBGATE_CODEX_USE_SOURCE_RUNTIME === '1' && require('./mcp-config').isSourceCheckout(path.join(__dirname, '..'));
}

function wireCodexHooks(options) {
  const launcherFailed = codexRunsFromSource() ? null : installLauncher({ ...options, always: true });
  if (launcherFailed) return launcherFailed;
  const configPath = options.settingsPath || codexConfigPath();
  const dryRun = options.dryRun || false;
  const desiredStatusLine = codexStatuslineCommand();
  const hooksJson = wireCodexHooksJson(configPath, dryRun);
  if (hooksJson.error) return { changed: false, settingsPath: hooksJson.hooksPath, added: [], error: hooksJson.error };
  const tomlResult = upsertCodexUserPromptToml(configPath, dryRun); // after the refusal above, so a refusal changes nothing

  // A config.json that does not parse is left as it is: writing it back would drop everything in it.
  const config = readHookFile(configPath);
  const pruned = Boolean(config) && pruneCodexConfigJsonHooks(config);
  const statusChanged = Boolean(config) && syncCodexStatusLine(config, desiredStatusLine);
  // Atomic, like hooks.json: a write that stops half way must not take the rest of the profile with it.
  if ((pruned || statusChanged) && !dryRun) saveHookFile(configPath, config);

  const added = [...hooksJson.added];
  if (statusChanged) added.push({ lifecycle: 'statusLine', command: desiredStatusLine });
  if (tomlResult.changed) {
    added.push({ lifecycle: 'UserPromptSubmit', command: `${codexUserPromptHookCommand()} (${tomlResult.settingsPath})` });
  }
  const changed = pruned || statusChanged || tomlResult.changed || hooksJson.changed;
  return { changed, settingsPath: configPath, hooksJsonPath: hooksJson.hooksPath, added };
}

// --- Gemini wiring ---

function geminiSettingsPath() {
  return path.join(getHome(), '.gemini', 'settings.json');
}

const GATE_CHECK_COMMAND = /(generate-pretool-hook\.sh|\bgate-check\b)/;
const AUTO_CAPTURE_COMMAND = /(hook-auto-capture\.sh|hook-auto-capture\b)/;

// Another tool may have a subcommand called gate-check too: a command is ours only when the program it runs is ThumbGate's
// (the thumbgate program or package, a script only ThumbGate ships, or the bin/cli.js of a ThumbGate checkout, which may sit
// in a folder of any name). "thumbgate" in an argument (--profile=thumbgate) or elsewhere in a path proves nothing.
const THUMBGATE_NAME = /^thumbgate(-hook)?(@[^\\/]*)?(\.(cmd|ps1|exe))?$/i;
const THUMBGATE_SCRIPT = /(^|[\\/])(generate-pretool-hook\.sh|hook-auto-capture\.sh|thumbgate(@[^\\/]*)?[\\/]+bin[\\/]+cli\.js)$/i;
const PACKAGE_RUNNER_OPTIONS_WITH_VALUE = /^(--prefix|--package|-p|--registry|--cache|--userconfig)$/;
const NODE_OPTIONS_WITH_VALUE = /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file)$/;

/** The commands in a shell line, each as its words with the quotes taken off. */
function shellCommands(line) {
  const commands = [[]];
  for (const [, operator, word] of line.matchAll(/(&&|\|\||[;|&\n])|((?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"';|&])+)/g)) {
    if (operator) commands.push([]);
    else commands.at(-1).push(word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double, single) => double ?? single));
  }
  return commands;
}

function isThumbgateScript(script) {
  if (THUMBGATE_NAME.test(script.split(/[\\/]+/).pop()) || THUMBGATE_SCRIPT.test(script)) return true;
  if (!/(^|[\\/])bin[\\/]+cli\.js$/.test(script)) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(script), '..', 'package.json'), 'utf8')).name === 'thumbgate';
  } catch { return false; }
}

/** The program one command runs (past settings, exec, timeout and the like) and its arguments, or null. */
function programOf(words) {
  const start = words.findIndex((word) => !/^(\w+=.*|exec|env|command|nohup|time|timeout|\d+[smh]?)$/s.test(word));
  if (start < 0) return null;
  const [program, ...args] = words.slice(start);
  return { program, args, name: program.split(/[\\/]+/).pop().replace(/\.(cmd|exe)$/i, '').toLowerCase() };
}

/** What a bash or sh call runs: `inline` is a line of its own (-c), otherwise a script file. */
function shellTarget(args) {
  // Only the words before the script are the shell's own options; what follows the script is passed to it.
  let inline = false;
  let i = 0;
  for (; /^[-+]./.test(args[i] || ''); i += 1) {
    if (/^-[a-z]+$/.test(args[i]) && args[i].includes('c')) inline = true; // -c, -lc, -ic
    if (/^([-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(args[i])) i += 1; // this option takes the next word
  }
  if (args[i] === '--' || args[i] === '-') i += 1;
  return { inline, target: args[i] || '' };
}

function runsThumbgate(words, pattern) {
  const run = programOf(words);
  if (!run) return false;
  const { program, args, name } = run;
  if (name === 'node') return isThumbgateScript(args.find((arg, i) => !arg.startsWith('-') && !NODE_OPTIONS_WITH_VALUE.test(args[i - 1])) || '');
  if (name === 'bash' || name === 'sh') {
    const { inline, target } = shellTarget(args);
    return inline ? isThumbgateCommand(target, pattern) : isThumbgateScript(target);
  }
  if (['npx', 'bunx', 'npm', 'pnpm', 'pnpx', 'yarn'].includes(name)) {
    // The first word that is neither a runner option nor its value names what is run.
    for (let i = 0; i < args.length; i += 1) {
      if (PACKAGE_RUNNER_OPTIONS_WITH_VALUE.test(args[i])) i += 1;
      else if (!args[i].startsWith('-') && !['exec', 'dlx'].includes(args[i])) return /^thumbgate(@[^\\/]*)?$/i.test(args[i]);
    }
    return false;
  }
  return isThumbgateScript(program);
}

/** True when one part of the line runs ThumbGate and, given a pattern, that same part matches it. */
function isThumbgateCommand(command, pattern) {
  return shellCommands(command).some((words) => runsThumbgate(words, pattern) && (!pattern || pattern.test(words.join(' '))));
}
function isThumbgateHook(hook, pattern) {
  return typeof hook?.command === 'string' && isThumbgateCommand(hook.command, pattern);
}

function hasThumbgateHook(groups, pattern) {
  return Array.isArray(groups) && groups.some((group) => Array.isArray(group?.hooks) && group.hooks.some((hook) => isThumbgateHook(hook, pattern)));
}

/**
 * Drop ThumbGate's commands under one event, except `keep`. A group shared with the user's own command keeps that
 * command; a group or event left empty is removed. Returns whether anything changed.
 */
function removeThumbgateCommands(hooks, event, pattern, keep = null) {
  if (!Array.isArray(hooks[event])) return false;
  const isOurs = (hook) => hook?.command !== keep && isThumbgateHook(hook, pattern);
  let changed = false;
  const kept = [];
  for (const group of hooks[event]) {
    if (!Array.isArray(group?.hooks) || !group.hooks.some(isOurs)) { kept.push(group); continue; }
    changed = true;
    const others = group.hooks.filter((hook) => !isOurs(hook));
    if (others.length) kept.push({ ...group, hooks: others });
  }
  if (kept.length) hooks[event] = kept;
  else delete hooks[event];
  return changed || kept.length === 0;
}

/** The file's settings, {} when it is missing or empty, or null when it exists and does not parse (Gemini CLI allows comments). */
function readHookFile(settingsPath) {
  if (!fs.existsSync(settingsPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8').trim() || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function unreadableHookFile(settingsPath) {
  return { changed: false, settingsPath, added: [], error: `${settingsPath} is not plain JSON, so it was left alone. Remove any comments or fix it, then run init again.` };
}

/** Where a link whose file does not exist yet points, so the file is created there; any other path as it is. */
function linkTarget(file) {
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { return file; }
}

/** Written beside the file and renamed over it, so a full disk or a crash cannot cost the person their settings. */
function saveHookFile(settingsPath, settings) {
  saveTextFile(settingsPath, JSON.stringify(settings, null, 2) + '\n');
}

function saveTextFile(filePath, text) {
  const exists = fs.existsSync(filePath);
  const target = exists ? fs.realpathSync(filePath) : linkTarget(filePath); // a dotfiles symlink stays a symlink
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, exists ? { mode: 0o600 } : undefined);
    if (exists) fs.chmodSync(tmp, fs.statSync(target).mode);
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

// Gemini CLI has its own event names. Releases up to 1.104.0 wrote Claude Code's (PreToolUse, UserPromptSubmit) here:
// Gemini prints `Invalid hook event name: "PreToolUse"`, skips the hook, and nothing was ever checked.
const GEMINI_HOOKS = [
  { event: 'BeforeTool', stale: 'PreToolUse', pattern: GATE_CHECK_COMMAND, matcher: '.*', command: preToolHookCommand },
  { event: 'BeforeAgent', stale: 'UserPromptSubmit', pattern: AUTO_CAPTURE_COMMAND, command: userPromptHookCommand },
];

function wireGeminiHooks(options) {
  const launcherFailed = installLauncher(options);
  if (launcherFailed) return launcherFailed;
  const settingsPath = options.settingsPath || geminiSettingsPath();
  const settings = readHookFile(settingsPath);
  if (!settings) return unreadableHookFile(settingsPath);
  settings.hooks = settings.hooks || {};
  const added = [];
  let changed = false;

  for (const { event, stale, pattern, matcher, command: buildCommand } of GEMINI_HOOKS) {
    const command = buildCommand();
    // The automatic repair only moves hooks the person has: it adds none they removed, and leaves one that already runs as
    // they set it up, settings in front of it included.
    const skip = options.repairOnly && (!hasThumbgateHook(settings.hooks[stale], pattern) || hasThumbgateHook(settings.hooks[event], pattern));
    if (removeThumbgateCommands(settings.hooks, stale, pattern)) changed = true;
    if (skip) continue;
    if (removeThumbgateCommands(settings.hooks, event, pattern, command)) changed = true;
    settings.hooks[event] = settings.hooks[event] || [];
    if (!hookAlreadyPresent(settings.hooks[event], command)) {
      settings.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] });
      added.push({ lifecycle: event, command });
      changed = true;
    }
  }

  if (changed && !options.dryRun) saveHookFile(settingsPath, settings);
  // A repair moves only what the person had, so a changed file does not always hold the gate.
  return { changed, settingsPath, added, gated: hasThumbgateHook(settings.hooks.BeforeTool, GATE_CHECK_COMMAND) };
}

// --- Antigravity wiring ---
// hooks.json maps a hook name to its events; ThumbGate owns only the "thumbgate" entry. The app, the CLI (agy) and the
// IDE all read this user-level file. Only the tool gate is wired: Antigravity has no hook for a prompt being typed.

function antigravityHooksPath() {
  return path.join(getHome(), '.gemini', 'config', 'hooks.json');
}

function antigravityProjectHooksPath(projectDir = process.cwd()) {
  return path.join(projectDir, '.agents', 'hooks.json');
}

function wireAntigravityHooks(options = {}) {
  const isProject = Boolean(options.project);
  if (!isProject) {
    const launcherFailed = installLauncher(options);
    if (launcherFailed) return launcherFailed;
  }
  const settingsPath = options.settingsPath || (isProject ? antigravityProjectHooksPath(options.projectDir) : antigravityHooksPath());
  const settings = readHookFile(settingsPath);
  if (!settings) return unreadableHookFile(settingsPath);
  const command = isProject ? 'thumbgate gate-check' : preToolHookCommand();
  const notes = isProject ? 'thumbgate antigravity-notes' : antigravityNotesHookCommand();
  const desired = {
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 30 }] }],
    PreInvocation: [{ type: 'command', command: notes, timeout: 10 }], // this event takes no matcher: a flat list
  };
  if (JSON.stringify(settings.thumbgate) === JSON.stringify(desired)) return { changed: false, settingsPath, added: [] };
  settings.thumbgate = desired;
  if (!options.dryRun) saveHookFile(settingsPath, settings);
  return { changed: true, settingsPath, added: [{ lifecycle: 'PreToolUse', command }, { lifecycle: 'PreInvocation', command: notes }] };
}

// --- ForgeCode wiring ---

function forgeConfigPath() {
  return path.join(process.cwd(), 'forge.yaml');
}

function wireForgeHooks(options) {
  const dryRun = options.dryRun || false;
  const launcherFailed = installLauncher({ dryRun });
  if (launcherFailed) return launcherFailed;

  const preToolCmd = preToolHookCommand();
  const userPromptCmd = userPromptHookCommand();

  // ForgeCode uses YAML config (forge.yaml). We write a JSON-based hooks
  // sidecar file (.thumbgate/forge-hooks.json) and append skill entries to
  // forge.yaml if they are not already present.
  const hooksPath = options.settingsPath || path.join(path.dirname(forgeConfigPath()), '.thumbgate', 'forge-hooks.json');
  let existing = loadJsonFile(hooksPath) || {};
  existing.hooks = existing.hooks || {};

  const added = [];

  if (!hookAlreadyPresent(existing.hooks.PreToolUse, preToolCmd)) {
    existing.hooks.PreToolUse = existing.hooks.PreToolUse || [];
    existing.hooks.PreToolUse.push({
      matcher: '.*',
      hooks: [{ type: 'command', command: preToolCmd }],
    });
    added.push({ lifecycle: 'PreToolUse', command: preToolCmd });
  }

  if (!hookAlreadyPresent(existing.hooks.UserPromptSubmit, userPromptCmd)) {
    existing.hooks.UserPromptSubmit = existing.hooks.UserPromptSubmit || [];
    existing.hooks.UserPromptSubmit.push({
      hooks: [{ type: 'command', command: userPromptCmd }],
    });
    added.push({ lifecycle: 'UserPromptSubmit', command: userPromptCmd });
  }

  if (added.length === 0) {
    return { changed: false, settingsPath: hooksPath, added: [] };
  }

  if (!dryRun) {
    const dir = path.dirname(hooksPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + '\n');
  }

  return { changed: true, settingsPath: hooksPath, added };
}

// --- Dispatcher ---

function wireHooks(options) {
  const agent = detectAgent(options.agent);
  if (!agent) {
    return {
      error: 'Could not detect AI agent. Use --agent=claude-code|codex|gemini|antigravity|forge|cursor',
      agent: null,
      changed: false,
    };
  }

  let result;
  switch (agent) {
    case 'claude-code': {
      // The Claude plugin already ships these hooks and the MCP server. Wiring them again would check every
      // command twice and register the tools twice (mcp__thumbgate__* next to mcp__plugin_thumbgate_thumbgate__*),
      // so a saved "always allow" would cover only one of them. The plugin ships no PreSkillShellCommand hook and no tool-result
      // scanner, so those two are still wired here (nothing runs twice).
      if (process.env.THUMBGATE_INIT_WITH_PLUGIN !== '1' && !options.settingsPath) {
        let pluginPresent = false;
        try { pluginPresent = require('./plugin-dedupe').pluginActive(undefined, options.projectDir || process.cwd()); } catch { /* best effort */ }
        if (pluginPresent) return wireMissingPluginHooks(options);
      }
      result = wireClaudeHooks(options);
      break;
    }
    case 'codex':
      result = wireCodexHooks(options);
      break;
    case 'gemini':
      result = wireGeminiHooks(options);
      break;
    case 'antigravity':
      result = wireAntigravityHooks(options);
      break;
    case 'forge':
      result = wireForgeHooks(options);
      break;
    case 'cursor':
      result = wireCursorHooks(options);
      break;
    default:
      return { error: `Unsupported agent: ${agent}`, agent, changed: false };
  }

  return { ...result, agent };
}

function parseFlags(argv) {
  const flags = {};
  for (const arg of argv) {
    if (arg === '--dry-run') flags.dryRun = true;
    if (arg === '--help' || arg === '-h') flags.help = true;
    if (arg === '--wire-hooks') flags.wireHooks = true;
    if (arg === '--project') flags.project = true;
    if (arg.startsWith('--agent=')) flags.agent = arg.slice('--agent='.length);
    if (arg.startsWith('--agent') && !arg.includes('=')) {
      const idx = argv.indexOf(arg);
      if (idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) {
        flags.agent = argv[idx + 1];
      }
    }
  }
  return flags;
}

// --- Exports ---

module.exports = {
  repairDeadStatusLine,
  statusLineScriptMissing,
  thumbgateVersionForCommand,
  CURSOR_LOOP_HOOKS,
  isThumbgateLoopHook,
  detectAgent,
  wireHooks,
  wireClaudeHooks,
  wireCursorBeforeShellGate,
  wireCodexHooks,
  wireGeminiHooks,
  isThumbgateCommand,
  isThumbgateCodexCommand,
  tomlHookRunsThumbGate,
  tomlRunValues,
  saveHookFile,
  saveTextFile,
  wireAntigravityHooks,
  wireForgeHooks,
  hookAlreadyPresent,
  loadJsonFile,
  parseFlags,
  claudeSettingsPath,
  claudeSharedSettingsPath,
  claudeProjectSettingsPath,
  codexConfigPath,
  codexTomlConfigPath,
  upsertCodexUserPromptToml,
  geminiSettingsPath,
  antigravityHooksPath,
  antigravityProjectHooksPath,
  syncClaudeStatusLine,
  forgeConfigPath,
  pruneStaleFileHooks,
  staleHookPath,
  pruneStaleHooksInFile,
  claudeHooks,
  claudeSupportsSkillShellHook,
  skillShellHookDefinition,
  parseClaudeVersion,
  versionAtLeast,
  SKILL_SHELL_MIN_CLAUDE,
  preToolHookCommand,
  claimStopHookCommand,
  userPromptHookCommand,
  sessionStartHookCommand,
};
// Read at access time so the commands reflect whether the shim exists now.
Object.defineProperty(module.exports, 'CLAUDE_HOOKS', { enumerable: true, get: claudeHooks });

const USAGE = `Usage: node scripts/auto-wire-hooks.js [--agent=<claude-code|codex|gemini|antigravity|forge|cursor>] [--project] [--dry-run] [--help]

  --project   write workspace hooks where supported (e.g. .agents/hooks.json for antigravity)
  --dry-run   print the entries that would be written; write nothing
  --help, -h  print this text; write nothing
`;

if (require.main === module) {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const result = wireHooks(flags);

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }

  if (!result.changed) {
    console.log(`Hooks already wired for ${result.agent} at ${result.settingsPath}`);
  } else {
    const prefix = flags.dryRun ? '[DRY RUN] Would add' : 'Added';
    console.log(`${prefix} hooks for ${result.agent}:`);
    for (const h of result.added) {
      console.log(`  ${h.lifecycle}: ${h.command}`);
    }
    console.log(`  Settings: ${result.settingsPath}`);
  }
}
