'use strict';

// Calls that only read: a script named for reading and a plain GET. 9 Dec 2026 field report: a sign-in check and a
// stats script were treated as high-risk and denied through an unrelated lesson. Anything that chains, writes,
// uploads or picks a non-GET method stays high-risk.

// A line break runs a second command just like `;` does, so any of these characters means "not a single read".
const CHAINING = /[;&|><`$\n\r]/;

function isReadOnlyScriptRun(command) {
  const text = String(command || '');
  const m = /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?([\w:.-]+)/.exec(text);
  if (!m || /\binstall\b|\bexec\b|\bdlx\b/.test(text)) return false;
  return /^(?:test(?::[\w.-]+)?|lint(?::[\w.-]+)?|check(?::[\w.-]+)?|stats?|status|list|show|doctor|verify(?::[\w.-]+)?|audit|report|whoami|version|help)$/i.test(m[1])
    && !CHAINING.test(text) && !/--(?:write|fix|force|apply)\b/.test(text);
}

// Long options that send a body, change the method, upload, or write or read a file or config. --request is handled
// separately so that GET and HEAD stay allowed.
const CURL_SIDE_EFFECT_LONG = /^--(?:data|json|form|upload-file|output|remote-name|remote-header-name|post|config|dump-header|cookie-jar|trace|stderr|create-dirs|next|continue-at|write-out|netrc-file|libcurl)/i;
// Short options that write or send, alone or inside a cluster (-fsSLo): data, form, upload, dump, output, cookie jar.
const CURL_SIDE_EFFECT_SHORT = new Set(['d', 'F', 'T', 'D', 'o', 'O', 'c', 'K']);
// Short options that take a value: the rest of the token (-HContent-Type:x) or the next token is that value, not more flags.
const CURL_VALUE_SHORT = new Set(['H', 'u', 'A', 'e', 'b', 'm', 'x', 'U', 'E', 'r', 'C', 'y', 'Y', 'z', 't', 'P', 'Q', 'w']);
const SAFE_METHOD = /^(?:GET|HEAD)$/i;

function isPlainGetRequest(command) {
  const text = String(command || '');
  if (CHAINING.test(text) || !/^\s*curl\s/.test(text)) return false; // wget saves a file by default
  const tokens = text.trim().split(/\s+/).slice(1);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (/^--request(?:=|$)/i.test(t)) {
        const value = t.includes('=') ? t.slice(t.indexOf('=') + 1) : tokens[i + 1] || '';
        if (!SAFE_METHOD.test(value)) return false;
        if (!t.includes('=')) i += 1;
      } else if (CURL_SIDE_EFFECT_LONG.test(t)) return false;
    } else if (t.startsWith('-') && t.length > 1) {
      for (let j = 1; j < t.length; j += 1) {
        const c = t[j];
        if (c === 'X') {
          const value = t.slice(j + 1) || tokens[i + 1] || '';
          if (!SAFE_METHOD.test(value)) return false;
          if (j === t.length - 1) i += 1;
          break;
        }
        if (CURL_SIDE_EFFECT_SHORT.has(c)) return false;
        if (CURL_VALUE_SHORT.has(c)) {
          if (j === t.length - 1) i += 1; // value is the next token
          break; // otherwise the rest of this token is the value
        }
      }
    }
  }
  return true;
}

// A script run through an interpreter whose own name says it only reads (`python3 pr_status.py`, `node list-votes.js`)
// and holds no write verb. The name is the only evidence there is, so anything else stays an unknown action.
const READ_NAME = /(?:^|[^a-z])(?:get|list|read|show|view|fetch|check|status|stats?|dump|query|inspect|describe|search)(?:[^a-z]|$)/i;
const WRITE_NAME = /(?:^|[^a-z])(?:post|send|write|create|update|delete|remove|set|push|merge|approve|vote|reply|comment|submit|upload|publish|apply|fix|save)(?:[^a-z]|$)/i;

function isReadNamedScript(command) {
  const text = String(command || '');
  if (CHAINING.test(text)) return false;
  const m = /^\s*(?:python3?|node|bash|sh|ruby)\s+(?:-\w+\s+)*(\S+)/.exec(text);
  if (!m) return false;
  const name = m[1].split('/').pop().replace(/\.[a-z]+$/i, '');
  // An option that names an output file makes a read-named script write (docs-drift-check.js --report=README.md).
  const rest = text.slice(text.indexOf(m[1]) + m[1].length);
  if (/(?:^|\s)-{1,2}(?:o|out|output|report|write|save|fix|file|dest|to)(?:[=\s]|$)|>/i.test(rest)) return false;
  return READ_NAME.test(name) && !WRITE_NAME.test(name);
}

/** Every kind of call this file knows to be read-only: a plain read command, a read script, a GET. */
function isReadOnlyCommand(command) {
  if (!String(command || '').trim()) return false;
  let shellRead = false;
  try { shellRead = require('./send-gate').isReadOnlyCall('Bash', { command }); } catch { shellRead = false; }
  return shellRead || isReadOnlyScriptRun(command) || isPlainGetRequest(command) || isReadNamedScript(command);
}

// `<tool> ... --help` prints usage and runs nothing, but only for a tool known not to execute the arguments' target:
// a recently written helper script could ignore --help, so scripts and runners (node, npx, sh) never qualify, and neither do
// package managers and build tools (npm/yarn/pnpm run forward the flag to the package script, cargo and docker load plugins).
const HELP_PROGRAMS = new Set(['claude', 'gh', 'git', 'thumbgate']);
const HELP_SUBCOMMANDS = {
  gh: new Set(['pr', 'issue', 'repo', 'run', 'api', 'auth', 'release', 'workflow', 'gist', 'search', 'secret', 'variable', 'label', 'cache', 'codespace', 'config', 'extension', 'ruleset', 'status', 'browse', 'project', 'ssh-key', 'gpg-key', 'org', 'completion', 'attestation', 'agent-task', 'copilot']),
  git: new Set(['add', 'branch', 'checkout', 'clone', 'commit', 'diff', 'fetch', 'init', 'log', 'merge', 'pull', 'push', 'rebase', 'remote', 'reset', 'restore', 'show', 'stash', 'status', 'switch', 'tag', 'worktree', 'config', 'cherry-pick', 'revert', 'bisect', 'blame', 'grep', 'mv', 'rm', 'submodule', 'apply', 'archive', 'clean', 'describe', 'gc', 'help']),
  claude: new Set(['plugin', 'mcp', 'config', 'doctor', 'update', 'install', 'setup-token', 'migrate-installer', 'agents', 'auth']),
  thumbgate: null,
};
function isHelpOnlyCommand(command) {
  const text = String(command || '').trim();
  if (!text || CHAINING.test(text)) return false;
  if (/[\n\r]/.test(text)) return false;
  const tokens = text.split(/\s+/);
  const last = tokens[tokens.length - 1];
  // The help flag must end the command and follow only plain words: `git commit -m --help file` passes --help as an option value.
  // Only subcommands the program ships: a user alias (`gh sed-fix`, a git alias) can run a shell command that ignores --help.
  const known = HELP_SUBCOMMANDS[tokens[0]];
  if (known && tokens.length > 2 && !known.has(tokens[1])) return false;
  return HELP_PROGRAMS.has(tokens[0]) && (last === '--help' || last === '-h') && tokens.slice(1, -1).every((t) => !t.startsWith('-'));
}

// `sed -n 1,5p file` and `awk '{print $1}'` read and print only. The same programs also write (`sed -i`, `w out`,
// awk `system()`), so only these two exact script shapes count, and any other flag or script stays an unknown action.
const SED_PRINT_ONLY = /^sed\s+-n\s+(['"]?)\d+(?:,(?:\d+|\$))?p\1(?:\s+[\w./@%+=,:~][\w./@%+=,:~-]*)*$/;
const AWK_PRINT_ONLY = /^awk\s+'\{\s*print(?:\s+\$(?:\d+|NF)(?:\s*,\s*\$(?:\d+|NF))*)?\s*\}'(?:\s+[\w./@%+=,:~][\w./@%+=,:~-]*)*$/;

/** Plain reads joined by pipes, where a stage may also be a print-only sed or awk. No redirect, chain or substitution. */
function isReadPipeline(command) {
  const text = String(command || '').trim();
  if (!text.includes('|') || /[;&<>`\n\r]|\$\(|\|\|/.test(text)) return false;
  return text.split('|').every((stage) => {
    const part = stage.trim();
    // A glob that starts an argument, or sits in an option, can expand to a file named like a mutating option (`-delete`).
    if (part.split(/\s+/).some((t) => /^[*?[{]/.test(t) || (t.startsWith('-') && /[*?[{]/.test(t)))) return false;
    if (SED_PRINT_ONLY.test(part) || AWK_PRINT_ONLY.test(part)) return true;
    try { return require('./send-gate').isReadOnlyCall('Bash', { command: part }); } catch { return false; }
  });
}

/** A Bash call that cannot change anything or run unknown code: a shell read-only command (wc, ls, cat, grep) or a help screen.
 *  Unlike isReadOnlyCommand it leaves out scripts judged by name only. */
function isInertReadCall(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  const command = String((toolInput && toolInput.command) || '');
  if (!command.trim()) return false;
  // `\s` matches a newline, so a second command on a later line would pass the print-only patterns.
  const oneLine = !/[\n\r]/.test(command);
  if (isHelpOnlyCommand(command) || isReadPipeline(command) || (oneLine && (SED_PRINT_ONLY.test(command.trim()) || AWK_PRINT_ONLY.test(command.trim())))) return true;
  try { return require('./send-gate').isReadOnlyCall('Bash', { command }); } catch { return false; }
}

module.exports = { isHelpOnlyCommand, isInertReadCall, isReadOnlyScriptRun, isPlainGetRequest, isReadNamedScript, isReadOnlyCommand };
