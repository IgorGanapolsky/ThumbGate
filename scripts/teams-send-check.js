'use strict';

/**
 * teams-send-check.js
 *
 * Warn-only check on outbound Microsoft Teams messages sent through the Graph API, by an agent tool or MCP server
 * (a tool whose name says Teams + send/post/reply, or a Graph tool posting to .../chats/{id}/messages or
 * .../channels/{id}/messages) or from the shell (curl/HTTP to graph.microsoft.com .../messages, mgc, or the
 * New-MgChatMessage / New-MgTeamChannelMessage cmdlets). Cursor's 2026-12-01 review: most of the day's messages
 * went out through Teams Graph sends that ThumbGate never saw.
 *
 * Every send gets a warning (so the fire count shows coverage), naming what is missing: an @mention tag
 * (<at>…</at> or a mentions array) and a link. It never blocks. Opt out with THUMBGATE_TEAMS_SEND_CHECK=0.
 */

const GATE = 'teams-graph-send';

const GRAPH_MESSAGES_RE = /\/(?:chats|channels)\/[^/\s"'?]+\/messages(?:\/[^/\s"'?]+\/replies)?(?![/\w])/i;
const TEAMS_TOOL_RE = /teams/i;
const SEND_WORD_RE = /(?:^|[_.-])(?:send|post|reply|create)(?:[_.-]|$)|sendmessage|postmessage/i;
const NOT_A_SEND_RE = /(?:^|[_.-])(?:list|get|read|search|fetch|delete|draft|history)(?:[_.-]|$)/i;
const SHELL_SEND_RE = /\bNew-Mg(?:Chat|TeamChannel)Message(?:Reply)?\b|\bmgc\s+(?:chats|teams)\b[^\n]*\bmessages?\b[^\n]*\bcreate\b/i;
const MENTION_RE = /<at\b|"mentions"\s*:\s*\[\s*\{|\bmentions\s*[:=]\s*\[\s*\{/i;
const LINK_RE = /\bhttps?:\/\/\S+|href\s*=/i;

function baseName(toolName) {
  const parts = String(toolName || '').split('__');
  return parts[parts.length - 1] || '';
}

function inputText(toolInput) {
  try { return typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput || {}); } catch { return ''; }
}

function isShellTool(toolName) {
  return /^(?:bash|shell|run_terminal_cmd|terminal|exec|command)$/i.test(baseName(toolName));
}

/** How this call sends a Teams message, or null when it does not. */
function teamsSendKind(toolName, toolInput = {}) {
  const name = String(toolName || '');
  const base = baseName(name);
  if (isShellTool(name)) {
    const command = String(toolInput.command || toolInput.cmd || '');
    if (/graph\.microsoft\.com/i.test(command) && GRAPH_MESSAGES_RE.test(command)
      && /(?:-X\s*POST|--request\s+POST|-d\b|--data|--json|Invoke-(?:RestMethod|WebRequest)[^\n]*-Method\s+Post)/i.test(command)) return 'shell-graph';
    if (SHELL_SEND_RE.test(command)) return 'shell-graph';
    return null;
  }
  if (NOT_A_SEND_RE.test(base)) return null;
  // Teams tools, and Microsoft 365 / Graph servers whose tool is a chat or channel send (ms365 send-chat-message).
  const teamsFamily = TEAMS_TOOL_RE.test(name) || (/ms365|m365|msgraph|microsoft|graph/i.test(name) && /chat|channel/i.test(base));
  if (teamsFamily && SEND_WORD_RE.test(base) && /message|chat|channel|reply|post/i.test(base)) return 'tool';
  // A generic Graph request tool (graph_request, ms_graph_call, ...) posting to a Teams messages endpoint.
  if (/graph|m365|ms365|microsoft/i.test(name)) {
    const text = inputText(toolInput);
    const method = String(toolInput.method || toolInput.httpMethod || '').toUpperCase();
    if (GRAPH_MESSAGES_RE.test(text) && (method === 'POST' || (!method && /"(?:body|content|message)"/i.test(text)))) return 'graph-tool';
  }
  return null;
}

const ENDPOINT_URL_RE = /https?:\/\/graph\.microsoft\.com\/\S*/gi;

/** The outgoing message, without the request envelope (endpoint URL, method, ids). */
function messageText(kind, toolInput = {}, fallback = '') {
  if (kind === 'shell-graph') return fallback.replace(ENDPOINT_URL_RE, ' ');
  const parts = [];
  const body = toolInput.body || toolInput.message || toolInput.payload;
  if (body && typeof body === 'object') parts.push(inputText(body.body || body));
  else if (body) parts.push(String(body));
  for (const key of ['content', 'text', 'html', 'markdown']) if (toolInput[key]) parts.push(String(toolInput[key]));
  return parts.join('\n').replace(ENDPOINT_URL_RE, ' ');
}

function evaluateTeamsSend(input = {}, env = process.env) {
  if (String(env.THUMBGATE_TEAMS_SEND_CHECK || '').trim() === '0') return null;
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const kind = teamsSendKind(toolName, toolInput);
  if (!kind) return null;
  const text = kind === 'shell-graph' ? String(toolInput.command || toolInput.cmd || '') : inputText(toolInput);
  // Links are looked for in the message, not the request: the Graph endpoint URL itself is not a link in the message.
  const message = messageText(kind, toolInput, text);
  const missing = [];
  if (!MENTION_RE.test(text)) missing.push('an @mention tag');
  if (!LINK_RE.test(message)) missing.push('a link');
  const detail = missing.length
    ? `It is missing ${missing.join(' and ')}: tag the person it is for (<at id="0">Name</at> plus the mentions array) and link what it refers to.`
    : 'Mention tag and link present.';
  return {
    decision: 'warn',
    gate: GATE,
    severity: 'low',
    kind,
    missing,
    message: `Outbound Microsoft Teams message via Graph. ${detail} Check the recipient and wording before it goes out. Warn-only: the send is not blocked.`,
  };
}

module.exports = { GATE, evaluateTeamsSend, teamsSendKind };
