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
// `echo` carries arbitrary text (a pasted password, a message to send) and `tree -H` writes files: both left out.
// `date` is left out too: `date -s` sets the clock when the agent runs as root.
const READ_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'stat', 'du', 'df', 'which', 'grep', 'egrep', 'fgrep', 'rg', 'nl', 'cut', 'basename', 'dirname', 'realpath', 'whoami', 'find', 'cd']);
// The only characters a fast-path shell command may contain. No quotes, `:`, `@`, `=` or `#` means no URL, no
// connection string, no assignment and no inline secret can ride along; such a command takes the full check, where
// every whole-text hard block (secret detection, outbound sends, self-protect-kill) decides as before.
const SAFE_SHELL_CHARS = /^[A-Za-z0-9_\s./*,+%~&|;-]+$/;
// `git blame` is left out: it runs textconv from repository config by default.
const GIT_READ_SUBCOMMANDS = new Set(['log', 'status', 'rev-parse', 'ls-files', 'describe', 'shortlog']);
// Git options allowed on the fast path. Any other option (patch output such as -p, -U3, --cc, -c or --color-words,
// which can run textconv or an external diff program) sends the command to the full check.
const GIT_SAFE_OPTION = /^(?:-\d+|-n|--oneline|--graph|--decorate|--all|--name-only|--name-status|--no-merges|--merges|--reverse|--first-parent|-s|-sb|-sn|-b|--short|--branch|--porcelain|--abbrev-ref|--show-toplevel|--git-dir|--is-inside-work-tree|--tags|--always|--long|--summary|--others|--cached|--modified|--deleted|--no-pager)$/;
// `&` alone (background), grouping, history expansion, redirection, substitution, escapes, and option forms that write.
// A word that starts with `*`, or an option word holding one (`-del*`, `--pr*`), can expand to a file named like an option (`-delete`, `--pre=x`): left out too.
const UNSAFE_SHELL = /[>`$\\(){}!]|(?<!&)&(?!&)|(?:^|\s)\*|(?:^|\s)-\S*\*|\s-p\S|\bkill\b|--hostname-bin|--show-signature|\b(?:xargs|sudo|eval|exec|env|tee)\b|\s--(?:pre|output|exec|compress-program)\b|\s-(?:exec|execdir|delete|ok|okdir|fprint\w*|fls)\b|\s-[A-Za-z]*o/;
// The agent's own config, ThumbGate's own files and config, hook scripts, and secret-looking paths: always the full
// check (self-protect and secret floors decide there).
// It also covers text that a whole-text hard block matches even inside a read (passwords, outbound sends, kill and
// env overrides, pushes, DROP): such a read is refused today, and it still goes where that decision is made.
const PROTECTED_TEXT = /:\/\/[^\s:@/]+:[^\s@]+@|PGPASSWORD|MYSQL_PWD|passw(?:or)?d|\b(?:p?kill|killall|unset|export|push|drop|truncate)\b|LANEKEEP|postMessage|SLACK_|TOKEN|thumbgate|gates-engine|budget-enforcer|graph\.microsoft\.com|slack\.com\/api|\.(?:claude|cursor|codex|gemini|githooks)\b|\.thumbgate\b|thumbgate\.json|thumbgate\/gate-state|settings(?:\.local)?\.json|hooks?\b|hook-|config\/|secret|credential|\.env\b|\.pem\b|\.key\b|id_(?:rsa|ed25519|ecdsa|dsa)|\.ssh\b|\.aws\b|\.npmrc|\.netrc|kubeconfig/i;

function segmentIsRead(segment) {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const verb = words[0];
  if (verb === 'git') {
    let i = 1;
    while (words[i] === '--no-pager' || words[i] === '-C') i += words[i] === '-C' ? 2 : 1;
    if (!GIT_READ_SUBCOMMANDS.has(words[i])) return false;
    return words.slice(i + 1).every((w) => !w.startsWith('-') || GIT_SAFE_OPTION.test(w));
  }
  // `sed` is not on the fast path: GNU sed takes options anywhere (-i rewrites a file) and its e/w commands run
  // programs or write files.
  return READ_VERBS.has(verb);
}

/** True for a shell command made only of plain local reads. */
function isReadOnlyShellCommand(command) {
  const text = String(command || '').trim();
  if (!text || text.length > 2000) return false;
  // Quotes are not in the allowed character set at all, so a quoted option ('-delete') never reaches the checks below.
  if (!SAFE_SHELL_CHARS.test(text)) return false;
  if (UNSAFE_SHELL.test(text) || PROTECTED_TEXT.test(text)) return false;
  return text.split(/&&|\|\||;|\||\n/).every(segmentIsRead);
}

// MCP tools named for a plain read (`mcp__server__get_x`, `list_x`, `search_x`). A name that also carries a write or
// send verb (`get_and_send`) is not one. Arguments still go through the secret, canary and learned-block floors.
const MCP_READ_VERB = /^(?:get|list|read|search|find|describe|query|fetch|lookup|view|count|retrieve|inspect|whoami|status)(?:[_-]|$)/i;
const MCP_WRITE_WORD = /(?:^|[_-])(?:send|post|create|delete|update|write|set|run|exec|execute|upload|remove|drop|reset|kill|click|type|navigate|submit|approve|merge|push|publish|reply|forward|trash)(?:[_-]|$)/i;
function isReadOnlyMcpTool(name) {
  const parts = String(name || '').split('__');
  if (parts.length < 3 || parts[0] !== 'mcp') return false;
  const tool = parts.slice(2).join('__');
  return MCP_READ_VERB.test(tool) && !MCP_WRITE_WORD.test(tool);
}

function isReadOnlyCall(toolName, toolInput = {}) {
  const name = String(toolName || '');
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (isReadOnlyMcpTool(name)) return true;
  if (SHELL_TOOLS.has(name)) return isReadOnlyShellCommand(toolInput.command || '');
  return false;
}

/**
 * Decide a read-only call with the secret and canary floors only.
 * Returns the hook output ('{}' = allow) or null to run the full check.
 */
function fastPathAllowed(env) {
  if (env.THUMBGATE_HOOK_FAST_PATH === '0') return false;
  // A person who turned thumbs-down refusals on wants every call checked against them.
  if (env.THUMBGATE_THUMBS_DOWN_BLOCKS === '1') return false;
  // Strict mode or opted-in hard blocks (token-shunt targets Read) need the full check on every call.
  if (strictMode(env)) return false;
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
  // A path into the agent's own config, ThumbGate's files, or a secret-looking path always takes the full check.
  if (PROTECTED_TEXT.test(JSON.stringify(toolInput).replace(/['"\\]/g, ''))) return null;
  const canonical = { ...input, tool_name: toolName, tool_input: toolInput };
  if (learnedBlockMatches(canonical, env)) return null;
  const scan = require('./secret-scanner').scanHookInput(canonical);
  if (scan && scan.detected) return null; // the full check decides: the secret floors stay exactly as they were
  // An MCP read carries its arguments to another service: scan their text too (scanHookInput reads files and shell text).
  if (isReadOnlyMcpTool(toolName) && require('./secret-scanner').scanText(JSON.stringify(toolInput), { source: 'tool_input' }).detected) return null;
  // touchedCanary only looks; the full check records the attempt once when it denies it.
  if (touchesCanary(canonical, env)) return null;
  rememberShellRead(canonical, env);
  auditAllow(canonical, env);
  return '{}';
}

function touchesCanary(input, env) {
  try {
    return Boolean(require('./canary-gate').touchedCanary({
      toolName: input.tool_name || '', toolInput: input.tool_input || {}, cwd: input.cwd || process.cwd(), env,
    }));
  } catch {
    return true; // cannot tell: the full check decides
  }
}

// Every decision gets an audit row, fast-path allows included (the same row the full check writes for an allow).
function auditAllow(input, env) {
  try {
    const params = { toolName: input.tool_name, toolInput: input.tool_input || {}, decision: 'allow', source: 'read-only-fast-path' };
    const sessionId = input.session_id || input.sessionId;
    if (sessionId) params.sessionId = String(sessionId);
    if (input.thumbgate_host) params.host = String(input.thumbgate_host);
    else if (input.permission_mode) params.host = 'claude-code';
    if (env.THUMBGATE_FEEDBACK_DIR) params.feedbackDir = env.THUMBGATE_FEEDBACK_DIR;
    else if (input.cwd) params.cwd = input.cwd;
    require('./audit-trail').recordAuditEvent(params);
  } catch { /* auditing never changes the answer */ }
}

// An allowed shell read is recorded like a full-run allow (gates-engine.rememberAllowedShellCommand), so a later
// thumbs-down names this command rather than an earlier one. Best effort; never changes the answer.
function rememberShellRead(input, env) {
  try {
    const toolInput = input.tool_input || {};
    const command = toolInput.command || toolInput.cmd;
    if (!command || !SHELL_TOOLS.has(String(input.tool_name || ''))) return;
    const { resolveFeedbackDir } = require('./feedback-paths');
    require('./recent-commands').recordCommand({
      feedbackDir: resolveFeedbackDir({ cwd: input.cwd || process.cwd(), feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined }),
      sessionId: input.session_id || input.sessionId || input.conversation_id || '',
      command,
    });
  } catch { /* recording is best effort */ }
}

// Learned and owner gates that can match this call: auto-promoted gates (from thumbs-downs), proven lesson checks
// (lesson-checks.json, which hard-deny by default) and the owner's extra-gates file (hardDeny entries). When any of
// their patterns matches, the full check decides, so a read the person thumbed down or the owner refused is never
// waved through. Every folder the engine might read is checked (THUMBGATE_FEEDBACK_DIR, the project's
// .thumbgate and .claude/memory/feedback from both the payload cwd and the process cwd, and the resolved store).
// A file that exists but cannot be read or parsed, or a pattern that does not compile, also sends the call there.
function feedbackDirsFor(input, env) {
  const path = require('node:path');
  if (env.THUMBGATE_FEEDBACK_DIR) return [env.THUMBGATE_FEEDBACK_DIR];
  const dirs = new Set();
  const { resolveFeedbackDir } = require('./feedback-paths');
  for (const cwd of new Set([input.cwd, process.cwd()].filter(Boolean))) {
    dirs.add(path.join(cwd, '.thumbgate'));
    dirs.add(path.join(cwd, '.claude', 'memory', 'feedback'));
    try { dirs.add(resolveFeedbackDir({ cwd })); } catch { /* resolver optional here */ }
  }
  return [...dirs];
}

function readGateList(file, pick) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
    throw err;
  }
  return pick(JSON.parse(raw));
}

function learnedBlockMatches(input, env) {
  try {
    const path = require('node:path');
    const os = require('node:os');
    const asList = (data) => (Array.isArray(data) ? data : (data && Array.isArray(data.gates) ? data.gates : []));
    const patterns = [];
    for (const dir of feedbackDirsFor(input, env)) {
      for (const g of readGateList(path.join(dir, 'auto-promoted-gates.json'), asList)) {
        if (g && g.action === 'block') patterns.push(g.pattern);
      }
      for (const c of readGateList(path.join(dir, 'lesson-checks.json'), (d) => (d && Array.isArray(d.checks) ? d.checks : []))) {
        if (c && c.status === 'enabled') patterns.push(c.pattern);
      }
    }
    const extra = env.THUMBGATE_EXTRA_GATES || path.join(env.HOME || os.homedir(), '.config', 'thumbgate', 'extra-gates.json');
    for (const g of readGateList(extra, asList)) if (g && g.action === 'block') patterns.push(g.pattern);
    if (!patterns.length) return false;
    const text = JSON.stringify(input.tool_input || {});
    const command = String((input.tool_input || {}).command || '');
    return patterns.some((pattern) => {
      if (typeof pattern !== 'string') return true; // a gate we cannot read: the full check decides
      try { const re = new RegExp(pattern, 'i'); return re.test(command) || re.test(text); } catch { return true; }
    });
  } catch {
    return true; // unreadable gates file: be safe, full check
  }
}

// A change to the agent's own config or hooks (settings.json, hooks.json, .claude/, .cursor/ and the like). The product
// name is not matched: a repo path that merely contains it is not a config change. When the full check runs out of
// time such a call is allowed by the hard-block floor with a loud log (self-protect, secret and catastrophic blocks
// still deny); only strict mode denies.
const AGENT_CONFIG_TEXT = /\.(?:claude|cursor|codex|gemini|githooks)(?:[\/\\]|\b)|settings(?:\.local)?\.json|hooks\.json/i;
function strictMode(env = process.env) {
  return env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live';
}

/**
 * When the full check runs out of time: true means deny instead of letting the blocking floor allow. Strict mode
 * turns approval gates (deploys, migrations, privileged containers) into refusals that only the full check applies.
 * An agent-config change no longer denies on timeout (Igor, 2026-12-07): the floor's self-protect gates still do.
 */
function timeoutMustDeny(input = {}, env = process.env) {
  return strictMode(env);
}

function touchesAgentConfig(input = {}) {
  const name = String(input.tool_name || input.toolName || '');
  const toolInput = input.tool_input || input.toolInput || {};
  if (READ_ONLY_TOOLS.has(name)) return false;
  try { return AGENT_CONFIG_TEXT.test(JSON.stringify(toolInput)); } catch { return true; }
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
  isReadOnlyMcpTool,
  isReadOnlyShellCommand,
  stdinText,
  strictMode,
  timeoutMustDeny,
  touchesAgentConfig,
  tryFastPath,
};
