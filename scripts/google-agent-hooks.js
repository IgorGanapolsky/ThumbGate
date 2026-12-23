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

/**
 * A Gemini CLI prompt payload (BeforeAgent) without its transcript path; any other text is returned untouched.
 * The thumbs-down learner reads that file as a Claude Code transcript, finds no turns in Gemini's format, and then
 * records the thumbs-down as having nothing to learn from.
 */
function toPromptInput(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { return text; }
  if (!isObject(payload) || payload.hook_event_name !== 'BeforeAgent') return text;
  const { transcript_path: _transcript, ...rest } = payload;
  return JSON.stringify(rest);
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
      tool_name: (isMcp && mcpName(args.ServerName, args.ToolName)) || own(ANTIGRAVITY_TOOLS, name) || name,
      tool_input: toolInput,
      thumbgate_host: 'antigravity',
    };
  }
  return payload;
}

/** Rewrite a gate-check verdict into the one this host acts on. `host` null returns the verdict untouched. */
function toHostOutput(host, output) {
  if (!host) return output;
  let verdict;
  try { verdict = JSON.parse(output); } catch { verdict = null; }
  if (!isObject(verdict)) return JSON.stringify({ decision: 'deny', reason: 'ThumbGate could not read its own verdict, so this call was blocked. Retry; if it keeps failing run: thumbgate doctor' });
  const hso = isObject(verdict.hookSpecificOutput) ? verdict.hookSpecificOutput : {};
  const reason = hso.permissionDecisionReason || verdict.reason || 'Blocked by ThumbGate.';
  const denied = verdict.decision === 'block' || verdict.decision === 'deny' || hso.permissionDecision === 'deny';
  if (denied || hso.permissionDecision === 'ask') {
    if (host === 'antigravity') return JSON.stringify({ decision: denied ? 'deny' : 'force_ask', reason });
    const message = verdict.systemMessage || (denied ? undefined : reason);
    return JSON.stringify({ decision: denied ? 'deny' : 'ask', reason, ...(message ? { systemMessage: message } : {}) });
  }
  // Allowed. A warning has no context field on either host: Gemini CLI shows systemMessage, Antigravity shows reason.
  const note = [verdict.systemMessage, hso.additionalContext].filter(Boolean).join('\n');
  if (!note) return '{}';
  return JSON.stringify(host === 'antigravity' ? { decision: 'allow', reason: note } : { systemMessage: note });
}

module.exports = { detectHost, toGateInput, toHostOutput, toPromptInput };
