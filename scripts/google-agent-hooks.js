'use strict';

/**
 * Gemini CLI and Antigravity hook adapter.
 *
 * `thumbgate gate-check` reads Claude Code's PreToolUse payload and prints Claude Code's verdict. Google's agents
 * send another payload and read another verdict, so before this file existed the gate denied and the command still ran:
 *
 *   Gemini CLI   event BeforeTool. stdin {hook_event_name, tool_name: "run_shell_command", tool_input}.
 *                It reads a top-level `decision` ("deny" or "ask") and ignores hookSpecificOutput.permissionDecision.
 *   Antigravity  event PreToolUse. stdin {toolCall: {name: "run_command", args: {CommandLine}}}.
 *                It reads `decision` ("deny", "ask", "force_ask") on exit 0. Any value it does not know, "block"
 *                included, counts as a failed hook, and a failed hook lets the call through.
 *
 * The host is recognised from the payload, so the hook command stays `gate-check`.
 * Docs: https://geminicli.com/docs/hooks/reference/ and https://antigravity.google/docs/hooks/
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GEMINI_TOOLS = {
  run_shell_command: 'Bash',
  write_file: 'Write',
  replace: 'Edit',
  read_file: 'Read',
  list_directory: 'LS',
  glob: 'Glob',
  grep_search: 'Grep',
  web_fetch: 'WebFetch',
  google_web_search: 'WebSearch',
};
const ANTIGRAVITY_TOOLS = {
  run_command: 'Bash',
  write_file: 'Write',
  edit_file: 'Edit',
  read_file: 'Read',
  search_web: 'WebSearch',
};
const ANTIGRAVITY_ARGS = {
  CommandLine: 'command',
  Path: 'file_path',
  Content: 'content',
  Target: 'old_string',
  Replacement: 'new_string',
};

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (map, key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);

/** 'gemini', 'antigravity', or null for every other host. */
function detectHost(payload) {
  if (!isObject(payload)) return null;
  if (payload.hook_event_name === 'BeforeTool') return 'gemini';
  if (isObject(payload.toolCall) && typeof payload.toolCall.name === 'string' && !payload.tool_name) return 'antigravity';
  return null;
}

function mcpName(server, tool) {
  return server && tool ? `mcp__${server}__${tool}` : null;
}

/** The parsed payload when it is Gemini CLI's prompt event (BeforeAgent), else null. */
function geminiPrompt(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { return null; }
  return isObject(payload) && payload.hook_event_name === 'BeforeAgent' ? payload : null;
}

/**
 * A Gemini CLI prompt payload (BeforeAgent) without its transcript path; any other text is returned untouched.
 * The thumbs-down learner reads that file as a Claude Code transcript, finds no turns in Gemini's format, and then
 * records the thumbs-down as having nothing to learn from.
 */
function toPromptInput(text) {
  const payload = geminiPrompt(text);
  if (!payload) return text;
  const { transcript_path: _transcript, ...rest } = payload;
  return JSON.stringify(rest);
}

/**
 * What the prompt hook prints, as Gemini CLI reads it: plain text would be shown to the person and never reach the
 * model, so it goes out as `additionalContext`. JSON already carries both. Other hosts' output is returned untouched.
 */
function toPromptOutput(stdinText, output) {
  if (!geminiPrompt(stdinText) || !String(output || '').trim()) return output;
  try { if (isObject(JSON.parse(output))) return output; } catch { /* plain text */ }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'BeforeAgent', additionalContext: String(output) } });
}

// An Antigravity server set to `eager` has its tools called as `mcp_<server>_<tool>`. The name does not say where the
// server ends, so the first underscore is taken: a server with one in its name is matched by its first part only.
function eagerMcpName(name) {
  const m = /^mcp_([^_]+)_(.+)$/.exec(name);
  return m ? mcpName(m[1], m[2]) : null;
}

/** The same call in the payload shape the gates read. A payload from any other host is returned untouched. */
function toGateInput(payload) {
  const host = detectHost(payload);
  if (host === 'gemini') {
    const mcp = isObject(payload.mcp_context) ? payload.mcp_context : {};
    const { transcript_path: _transcript, ...rest } = payload; // Gemini's own format, which no gate can read
    return {
      ...rest,
      hook_event_name: 'PreToolUse',
      tool_name: mcpName(mcp.server_name, mcp.tool_name) || own(GEMINI_TOOLS, payload.tool_name) || payload.tool_name,
      thumbgate_host: 'gemini-cli',
    };
  }
  if (host === 'antigravity') {
    const { name } = payload.toolCall;
    const args = isObject(payload.toolCall.args) ? payload.toolCall.args : {};
    const isMcp = name === 'call_mcp_tool';
    const source = isMcp && isObject(args.Arguments) ? args.Arguments : args;
    const toolInput = {};
    for (const [key, value] of Object.entries(source)) toolInput[(!isMcp && own(ANTIGRAVITY_ARGS, key)) || key] = value;
    const roots = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    return {
      session_id: payload.conversationId,
      cwd: payload.cwd || roots[0],
      hook_event_name: 'PreToolUse',
      tool_name: (isMcp ? mcpName(args.ServerName, args.ToolName) : eagerMcpName(name)) || own(ANTIGRAVITY_TOOLS, name) || name,
      tool_input: toolInput,
      thumbgate_host: 'antigravity',
    };
  }
  return payload;
}

/**
 * Antigravity starts hooks in the folder that holds hooks.json (~/.gemini/config) and names the agent's folder only in
 * the payload. Learned checks are kept per project and looked up from the process folder, so without this none is found.
 * PWD goes along because the project lookup reads it first. A folder that is gone leaves the hook where it was.
 */
function enterProject(cwd) {
  if (typeof cwd !== 'string' || !cwd) return;
  try { process.chdir(cwd); process.env.PWD = cwd; } catch { /* keep the hook's own folder */ }
}

// Gate deny/ask hints are written for Claude Code (`in Claude Code they type ! before the command`).
// For Gemini CLI and Antigravity, strip Claude Code-only wording so the hint simply asks the person to
// run the command in their own terminal. Claude Code payloads (`host === null`) bypass this completely.
const CLAUDE_BYPASS_UNINSTALL_HINT = /Owner: run it yourself in your own terminal \(in Claude Code, type ! before the command\), or press Shift\+Tab to leave bypass mode and have the agent retry to get one approval prompt\./g;
const CLAUDE_SELF_UNBLOCK_HINT = /they can run the command themselves \(in Claude Code, type ! before it\)/g;
const CLAUDE_BANG_PARENTHETICAL = /\s*\((?:in Claude Code,?\s*(?:they\s+)?type ! before (?:the command|it)|type ! before (?:the command|it) in Claude Code)\)/g;

function adaptOverrideHintForHost(text, host) {
  if ((host !== 'gemini' && host !== 'antigravity') || typeof text !== 'string' || !text) return text;
  return text
    .replace(CLAUDE_BYPASS_UNINSTALL_HINT, 'Owner: ask the person to run it themselves in their own terminal.')
    .replace(CLAUDE_SELF_UNBLOCK_HINT, 'ask the person to run the command in their own terminal')
    .replace(CLAUDE_BANG_PARENTHETICAL, '');
}

/** Rewrite a gate-check verdict into the one this host acts on. `host` null returns the verdict untouched. */
function toHostOutput(host, output) {
  if (!host) return output;
  let verdict;
  try { verdict = JSON.parse(output); } catch { verdict = null; }
  if (!isObject(verdict)) return JSON.stringify({ decision: 'deny', reason: 'ThumbGate could not read its own verdict, so this call was blocked. Retry; if it keeps failing run: thumbgate doctor' });
  const hso = isObject(verdict.hookSpecificOutput) ? verdict.hookSpecificOutput : {};
  const reason = adaptOverrideHintForHost(hso.permissionDecisionReason || verdict.reason || 'Blocked by ThumbGate.', host);
  const denied = verdict.decision === 'block' || verdict.decision === 'deny' || hso.permissionDecision === 'deny';
  if (denied || hso.permissionDecision === 'ask') {
    if (host === 'antigravity') return JSON.stringify({ decision: denied ? 'deny' : 'force_ask', reason });
    const rawMessage = verdict.systemMessage || (denied ? undefined : reason);
    const message = rawMessage ? adaptOverrideHintForHost(rawMessage, host) : undefined;
    return JSON.stringify({ decision: denied ? 'deny' : 'ask', reason, ...(message ? { systemMessage: message } : {}) });
  }
  // Allowed. A warning has no context field on either host: Gemini CLI shows systemMessage, Antigravity shows reason.
  const note = [verdict.systemMessage, hso.additionalContext].filter(Boolean).join('\n');
  if (!note) return '{}';
  return JSON.stringify(host === 'antigravity' ? { decision: 'allow', reason: note } : { systemMessage: note });
}

// Antigravity drops the reason of an allowed call, so a warning printed there never reaches the model. gate-check leaves
// it in a file per conversation, and the PreInvocation hook (`thumbgate antigravity-notes`), which Antigravity runs before
// each model call, hands it over. The model reads it right after the flagged command, not before it.
const NOTE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function notesDir() {
  return path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.thumbgate', 'antigravity-notes');
}

function notesFile(conversationId) {
  if (typeof conversationId !== 'string' || !conversationId) return null;
  return path.join(notesDir(), `${crypto.createHash('sha256').update(conversationId).digest('hex').slice(0, 32)}.jsonl`);
}

/** Keep the warning an allowed Antigravity call carries. Never throws: a lost note must not change a verdict. */
function keepNote(conversationId, output) {
  try {
    const file = notesFile(conversationId);
    const hso = JSON.parse(output).hookSpecificOutput;
    if (!file || !isObject(hso) || hso.permissionDecision || typeof hso.additionalContext !== 'string' || !hso.additionalContext.trim()) return;
    fs.mkdirSync(notesDir(), { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(notesDir())) { // left behind by a conversation that ended
      const old = path.join(notesDir(), name);
      try { if (Date.now() - fs.statSync(old).mtimeMs > NOTE_MAX_AGE_MS) fs.unlinkSync(old); } catch { /* another hook removed it */ }
    }
    fs.appendFileSync(file, `${JSON.stringify(hso.additionalContext)}\n`, { mode: 0o600 });
  } catch { /* best effort */ }
}

/** The PreInvocation answer: the warnings kept since the last model call, each once, or '{}'. Never throws. */
function takeNotes(payloadText) {
  try {
    const file = notesFile(JSON.parse(payloadText).conversationId);
    if (!file || !fs.existsSync(file)) return '{}';
    const taken = `${file}.${process.pid}`; // renamed first, so a warning written meanwhile starts a new file
    fs.renameSync(file, taken);
    const lines = fs.readFileSync(taken, 'utf8').split('\n').filter(Boolean);
    fs.unlinkSync(taken);
    const notes = [...new Set(lines)].map((line) => JSON.parse(line));
    if (!notes.length) return '{}';
    return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: `ThumbGate warning about a command that just ran:\n${notes.join('\n')}` } }] });
  } catch {
    return '{}';
  }
}

// Replaces ThumbGate's own Gemini CLI hooks from thumbgate <= 1.104.0, whose event names Gemini CLI never runs, so they
// cannot repair themselves. Opt out with THUMBGATE_DISABLE_GOOGLE_SELF_HEAL=1.

const UNREAD_GEMINI_EVENTS = { PreToolUse: /\bgate-check\b|generate-pretool-hook\.sh/, UserPromptSubmit: /hook-auto-capture/ };

/** True when Gemini's settings hold a ThumbGate command under one of these event names. */
function hasThumbgateGeminiHooks(filePath, events) {
  try {
    // Gemini CLI allows comments.
    const text = fs.readFileSync(filePath, 'utf8').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string || '');
    const hooks = JSON.parse(text)?.hooks;
    if (!hooks || typeof hooks !== 'object') return false;
    const { isThumbgateCommand } = require('./auto-wire-hooks');
    return Object.entries(events).some(([event, pattern]) => Array.isArray(hooks[event])
      && hooks[event].some((group) => Array.isArray(group?.hooks)
        && group.hooks.some((hook) => typeof hook?.command === 'string' && isThumbgateCommand(hook.command, pattern))));
  } catch {
    return false; // missing or broken: init says so when the person runs it
  }
}

// The first release whose gate-check answers in Gemini CLI's own format. Gemini CLI ignores an older runtime's block.
const FIRST_GEMINI_RUNTIME = '1.104.1';

/** What to tell the person when the hook runtime is too old to block in Gemini CLI, or '' when it is not. */
function geminiRuntimeWarning(homeDir) {
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(homeDir, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json'), 'utf8')).version;
  } catch {
    return ''; // no runtime yet: the hook installs a current one on its first call
  }
  if (!require('./check-update').isOlder(version, FIRST_GEMINI_RUNTIME)) return '';
  // A hook that names a ThumbGate CLI of its own never reaches the cached runtime, which only takes over when newer.
  const settings = path.join(homeDir, '.gemini', 'settings.json');
  const gate = (pattern) => hasThumbgateGeminiHooks(settings, { BeforeTool: pattern });
  if (gate(/\bgate-check\b/) && !gate(/\.thumbgate[\\/"']/)) return '';
  return `Gemini CLI is NOT protected yet: its hooks run ThumbGate ${version} from ~/.thumbgate/runtime, which cannot block in Gemini CLI. Run: curl -fsSL https://thumbgate.ai/install.sh | sh`;
}

function geminiRepairSkipped({ env = process.env, homeDir = env.HOME || env.USERPROFILE || '' } = {}) {
  if (!homeDir) return 'no-home';
  if (env.THUMBGATE_DISABLE_GOOGLE_SELF_HEAL === '1') return 'disabled';
  return hasThumbgateGeminiHooks(path.join(homeDir, '.gemini', 'settings.json'), UNREAD_GEMINI_EVENTS) ? null : 'nothing-to-repair';
}

/** True when ThumbGate gates this person's Gemini CLI, under the old event name or the one Gemini CLI runs. */
function geminiIsWired({ env = process.env, homeDir = env.HOME || env.USERPROFILE || '' } = {}) {
  if (!homeDir || env.THUMBGATE_DISABLE_GOOGLE_SELF_HEAL === '1') return false;
  const { PreToolUse: gate } = UNREAD_GEMINI_EVENTS;
  return hasThumbgateGeminiHooks(path.join(homeDir, '.gemini', 'settings.json'), { PreToolUse: gate, BeforeTool: gate });
}

function repairGeminiHooks({ env = process.env, homeDir = env.HOME || env.USERPROFILE || '' } = {}) {
  const reason = geminiRepairSkipped({ env, homeDir });
  if (reason) return { changed: false, skipped: true, reason };
  const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
  try {
    const result = require('./auto-wire-hooks').wireGeminiHooks({ settingsPath, repairOnly: true });
    // stderr only: the MCP server speaks JSON-RPC on stdout.
    if (result.error) console.error(`[thumbgate] Gemini CLI hooks need repair: ${result.error}`);
    else if (result.changed && !result.gated) {
      console.error('[thumbgate] Moved the Gemini CLI prompt hook in ~/.gemini/settings.json. Gemini CLI has no ThumbGate gate, so nothing is blocked there. To add it, run: thumbgate init --agent gemini');
    } else if (result.changed) {
      console.error('[thumbgate] Updated the Gemini CLI hooks in ~/.gemini/settings.json; the old ones were never run. They take effect in new Gemini CLI sessions.');
      const warning = geminiRuntimeWarning(homeDir);
      if (warning) console.error(`[thumbgate] ${warning}`);
    }
    return result;
  } catch (error) {
    console.error(`[thumbgate] Gemini CLI hooks were not updated: ${error.message}. Run: thumbgate init --agent gemini`);
    return { changed: false, skipped: true, reason: 'repair-failed', error };
  }
}

module.exports = { adaptOverrideHintForHost, geminiIsWired, geminiRuntimeWarning, geminiRepairSkipped, repairGeminiHooks, detectHost, enterProject, keepNote, takeNotes, toGateInput, toHostOutput, toPromptInput, toPromptOutput };
