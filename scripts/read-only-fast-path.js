'use strict';

// PreToolUse fast path (field report, 4 Dec 2026: 0.37 s before every tool call, plain file reads included).
//
// A read-only call (Read, Grep, Glob, LS, a plain `ls` / `cat` / `git log`) is answered after the secret and canary
// checks alone, without loading the gates engine (~430 modules). Anything else falls through to the full check:
// any read that touches a secret path or secret text, any shell text that could write, background or chain another
// program, anything naming the agent's own config folders (self-protect), and every call under strict or opt-in
// hard-block settings. THUMBGATE_HOOK_FAST_PATH=0 turns this off.

const fs = require('node:fs');

const READ_ONLY_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'ToolSearch', 'TodoRead',
  'TaskList', 'TaskGet', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
  // Cursor / Codex spellings of the same reads.
  'read_file', 'list_dir', 'grep_search', 'file_search', 'codebase_search', 'glob_file_search',
]);
const SHELL_TOOLS = new Set(['Bash', 'Shell', 'bash', 'shell', 'run_terminal_cmd']);

// Plain local reads. Every segment must start with one of these, and nothing may redirect, substitute,
// expand a variable, background, group or run another program. Verbs that can write a file named as an argument
// (sort -o, uniq IN OUT, file -C) are left out on purpose; so are `git diff` / `git show`, which can run an
// external diff or textconv program from repository config.
const READ_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'stat', 'du', 'df', 'tree', 'which', 'grep', 'egrep', 'fgrep', 'rg', 'nl', 'cut', 'basename', 'dirname', 'realpath', 'date', 'whoami', 'echo', 'find', 'cd']);
const GIT_READ_SUBCOMMANDS = new Set(['log', 'status', 'rev-parse', 'blame', 'ls-files', 'describe', 'shortlog']);
// `&` alone (background), grouping, history expansion, redirection, substitution, escapes, and option forms that write.
const UNSAFE_SHELL = /[>`$\\(){}!]|(?<!&)&(?!&)|\b(?:xargs|sudo|eval|exec|env|tee)\b|\s--(?:pre|output|exec|compress-program)\b|\s-(?:exec|execdir|delete|ok|okdir|fprint\w*|fls)\b|\s-[A-Za-z]*o/;
// The agent's own config and ThumbGate's state: always the full check (self-protect).
const PROTECTED_TEXT = /\.(?:claude|thumbgate|cursor|codex|gemini|githooks)\b|settings(?:\.local)?\.json|hooks\.json/i;

function segmentIsRead(segment) {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const verb = words[0];
  if (verb === 'git') {
    let i = 1;
    while (words[i] === '--no-pager' || words[i] === '-C') i += words[i] === '-C' ? 2 : 1;
    return GIT_READ_SUBCOMMANDS.has(words[i]);
  }
  if (verb === 'sed') {
    // Only `sed -n '<lines|/re/>p' file`: other sed scripts can write (w) or execute (e).
    return words[1] === '-n' && /^['"]?(?:\d+|\$)(?:,(?:\d+|\$))?p['"]?$/.test(words[2] || '');
  }
  return READ_VERBS.has(verb);
}

/** True for a shell command made only of plain local reads. */
function isReadOnlyShellCommand(command) {
  const text = String(command || '').trim();
  if (!text || text.length > 2000 || UNSAFE_SHELL.test(text) || PROTECTED_TEXT.test(text)) return false;
  return text.split(/&&|\|\||;|\||\n/).every(segmentIsRead);
}

function isReadOnlyCall(toolName, toolInput = {}) {
  const name = String(toolName || '');
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (SHELL_TOOLS.has(name)) return isReadOnlyShellCommand(toolInput.command || '');
  return false;
}

/**
 * Decide a read-only call with the secret and canary floors only.
 * Returns the hook output ('{}' = allow) or null to run the full check.
 */
function fastPathAllowed(env) {
  if (env.THUMBGATE_HOOK_FAST_PATH === '0') return false;
  // Strict mode or opted-in hard blocks (token-shunt targets Read) need the full check on every call.
  if (env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live') return false;
  if (String(env.THUMBGATE_HARD_BLOCK_GATES || '').trim()) return false;
  return true;
}

function decideReadOnly(input = {}, env = process.env) {
  if (!fastPathAllowed(env)) return null;
  const rawName = input.tool_name || input.toolName || '';
  const rawInput = input.tool_input || input.toolInput || {};
  if (!rawInput || typeof rawInput !== 'object') return null;
  // The spellings the full check sees (cmd -> command, target_file -> file_path), so the scan below reads them.
  const { toolName, toolInput } = require('./harness-tool-names').canonicalizeToolCall(rawName, rawInput);
  if (!isReadOnlyCall(rawName, toolInput) && !isReadOnlyCall(toolName, toolInput)) return null;
  // A path into the agent's own config folders always takes the full check.
  if (PROTECTED_TEXT.test(JSON.stringify(toolInput))) return null;
  const canonical = { ...input, tool_name: toolName, tool_input: toolInput };
  const scan = require('./secret-scanner').scanHookInput(canonical);
  if (scan && scan.detected) return null; // the full check decides: the secret floors stay exactly as they were
  if (require('./canary-gate').evaluateCanaryGate(canonical)) return null;
  return '{}';
}

let consumed = null;

/** Reads the hook payload once; the full check reuses the same text. */
function stdinText() {
  if (consumed === null) {
    try { consumed = fs.readFileSync(0, 'utf8'); } catch { consumed = ''; }
  }
  return consumed;
}

function hasConsumedStdin() {
  return consumed !== null;
}

/** For bin/cli.js: the fast-path answer for this hook payload, or null. Never throws. */
function tryFastPath(env = process.env) {
  try {
    const text = stdinText();
    if (!text.trim()) return null;
    return decideReadOnly(JSON.parse(text), env);
  } catch {
    return null;
  }
}

module.exports = {
  READ_ONLY_TOOLS,
  decideReadOnly,
  hasConsumedStdin,
  isReadOnlyCall,
  isReadOnlyShellCommand,
  stdinText,
  tryFastPath,
};
