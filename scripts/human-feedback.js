'use strict';

// A status-line thumb counts only when a person gave it. `reviewOrigin: human`
// alone is not enough: the Claude-history sync and the auto-capture hook write
// entries with that origin from text they scraped, not from a deliberate click or
// capture_feedback call.
const NON_HUMAN_TAGS = new Set([
  'claude-history-sync',
  'auto-capture-fallback',
  'auto-capture',
  'auto-hook',
  'automated',
]);

function isCountedHumanFeedback(entry) {
  if (!entry || String(entry.reviewOrigin || '').trim().toLowerCase() !== 'human') return false;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  if (tags.some((tag) => NON_HUMAN_TAGS.has(String(tag).trim().toLowerCase()))) return false;
  const source = String(entry.memorySource || entry.source || '').trim().toLowerCase();
  return !NON_HUMAN_TAGS.has(source);
}

// Before #5119 the MCP server stamped every capture_feedback call
// `reviewOrigin: automated`, so a thumb the agent recorded for the person sits in
// the log looking like a script's entry. Such a row is recognisable by what the
// capture tool writes and scripts and hooks do not: a store-learning or
// store-mistake action inside an agent session, with no source marker and no
// scraper tag. Rows from the shared store only count for the project named in
// scope.projectId, which the caller checks.
const MCP_CAPTURE_ACTIONS = new Set(['store-learning', 'store-mistake']);

function isLegacyMcpCapture(entry) {
  if (!entry || String(entry.reviewOrigin || '').trim().toLowerCase() !== 'automated') return false;
  // An agent's own automated grade (permission-ask grader, request log) is never a person's thumb, whatever its session id.
  if (String(entry.actor || '').trim().toLowerCase() === 'agent') return false;
  if (!MCP_CAPTURE_ACTIONS.has(String(entry.actionType || ''))) return false;
  const sessionId = entry.scope && entry.scope.sessionId;
  if (typeof sessionId !== 'string' || !sessionId.startsWith('session_')) return false;
  if (entry.memorySource || entry.source || entry.sourceEvent) return false;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  return !tags.some((tag) => NON_HUMAN_TAGS.has(String(tag).trim().toLowerCase()));
}

// Feedback the person gave that an agent or connector passed on. It is counted, and shown apart from
// thumbs the person gave directly (the prompt hook, the status line).
const RELAYED_TAGS = new Set(['hosted-connector', 'connector-relayed', 'owner-relayed', 'agent-relayed']);

function isAgentRelayedFeedback(entry) {
  if (!entry) return false;
  if (String(entry.reviewOrigin || '').trim().toLowerCase() === 'agent_relayed') return true;
  if (String(entry.actor || '').trim().toLowerCase() === 'relayed') return true;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  return tags.some((tag) => RELAYED_TAGS.has(String(tag).trim().toLowerCase()));
}

// A thumb that belongs in the person's totals: given directly, or given by the person and passed on by an agent.
function isCountedPersonFeedback(entry, options = {}) {
  if (isCountedHumanFeedback(entry)) return true;
  if (entry && String(entry.reviewOrigin || '').trim().toLowerCase() === 'agent_relayed') return true;
  return Boolean(options.includeLegacyHostedMcp && isLegacyMcpCapture(entry));
}

// One vocabulary for every number of thumbs ThumbGate prints. A count is only comparable to another when both name
// the same scope and the same filter, so every surface (status line, CLI, MCP feedback_stats, dashboard) uses these
// words and this filter line (Igor, 7 Dec 2026: 8/22 on the status line, 45/73 on the machine, 34/28 on the dashboard).
const SCOPES = Object.freeze({
  project: 'this project',
  machine: 'this machine',
  account: 'account',
});

function scopeLabel(scope) {
  return SCOPES[scope] || SCOPES.project;
}

// "114 recorded, 81 not counted (26 guessed from prompt history)". Empty when nothing was left out.
function filterLine({ raw, excluded, guessed } = {}) {
  const rawN = Number(raw) || 0;
  const excludedN = Number(excluded) || 0;
  if (!rawN && !excludedN) return '';
  const base = `${rawN} recorded, ${excludedN} not counted`;
  const guessedN = Number(guessed) || 0;
  return guessedN > 0 ? `${base} (${guessedN} guessed from prompt history)` : base;
}

// A stats payload with the scope words and filter line every surface prints beside its numbers.
function withScope(stats = {}, scope = 'project') {
  const raw = stats.rawTotal ?? stats.total ?? 0;
  const excluded = stats.excludedTotal ?? 0;
  return {
    ...stats,
    scope,
    scopeLabel: scopeLabel(scope),
    filterLine: filterLine({ raw, excluded, guessed: stats.guessedThumbs }),
  };
}

module.exports = { RELAYED_TAGS, isAgentRelayedFeedback, isCountedPersonFeedback, NON_HUMAN_TAGS, isCountedHumanFeedback, isLegacyMcpCapture, SCOPES, scopeLabel, filterLine, withScope };
