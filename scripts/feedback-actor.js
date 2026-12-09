'use strict';

// Who gave a thumb. Field report, 9 Dec 2026 (Claude Enterprise): a thumb an agent logged with `thumbgate capture` was
// stored as if the person had given it, so the two could not be told apart, and one event could be counted twice
// (the person's 11:25 AM thumbs-down and the agent's 11:29 AM row). Now the CLI says who ran it: a shell that does not
// look like the person's own terminal (no TTY, or an agent runtime marker) is an agent, stored as an automated row with
// its agent identity. A person's terminal, or a thumb typed in chat (the prompt hook), stays human.

const { tailLines } = require('./tail-lines');

const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/** { actor: 'human' | 'agent', agentIdentity } for the process that runs `thumbgate capture`. */
function actorForShell({ env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  // A declaration, not proof: a script the person runs (CI, a journey test) has no terminal, so it can say who it is.
  // Friction and an honest default, like the terminal check below; an agent that sets it is mislabelling itself.
  const declared = String((env || {}).THUMBGATE_CAPTURE_ACTOR || '').trim().toLowerCase();
  if (declared === 'human') return { actor: 'human', agentIdentity: null };
  const { shellCallerLooksLikeAgent } = require('./person-approval');
  if (!shellCallerLooksLikeAgent(env, stdin, stdout)) return { actor: 'human', agentIdentity: null };
  let agentIdentity = null;
  try {
    const sessionId = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || '';
    agentIdentity = require('./aer1-receipts').agentIdentityFrom({ session_id: sessionId }, env);
  } catch { /* identity is optional */ }
  return { actor: 'agent', agentIdentity };
}

/**
 * The person's own thumb of the same sign, in the same project, a few minutes ago. An agent logging the same event
 * again would count it twice, so the caller records nothing and points at the original.
 */
function findNearDuplicate(feedbackLogPath, { signal, projectId, now = Date.now(), windowMs = DUPLICATE_WINDOW_MS } = {}) {
  const lines = tailLines(feedbackLogPath, { maxBytes: 256 * 1024 });
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at)) continue;
    if (now - at > windowMs) break;
    if (row.signal !== signal || String(row.reviewOrigin || '').toLowerCase() !== 'human') continue;
    if (row.actor === 'agent') continue;
    const rowProject = row.scope && row.scope.projectId;
    if (projectId && rowProject && rowProject !== projectId) continue;
    return { id: row.id, at: row.timestamp, minutesAgo: Math.max(0, Math.round((now - at) / 60000)) };
  }
  return null;
}

/** "agent claude-code-1" / "human" / "automated" for a log row. */
function sourceLabel(entry) {
  if (!entry) return 'unknown';
  if (entry.actor === 'agent') {
    const id = entry.agentIdentity && (entry.agentIdentity.agent_id || entry.agentIdentity.session_id);
    return id ? `agent ${id}` : 'agent';
  }
  if (entry.actor === 'human') return 'human';
  const origin = String(entry.reviewOrigin || '').toLowerCase();
  return origin === 'human' ? 'human' : origin || 'unknown';
}

// Which session and reply a thumb is about. Field report, 9 Dec 2026: none of 364 thumbs recorded either, so a thumb was
// matched to its reply by time (45 of ~270 matched cleanly with parallel sessions). Every capture path now stores
// `sessionId` and `replyId` on the row, read from the transcript that proves the session.
const ID_RE = /^[\w.:-]{1,128}$/;

function cleanId(value) {
  const text = String(value == null ? '' : value).trim();
  return ID_RE.test(text) ? text : null;
}

/**
 * @param {object} params capture params (sessionId, replyId, ratedTurn, transcriptSessionId)
 * @param {object|null} incident transcript incident ({sessionId, replyId}) when one was resolved
 * @param {object} env process env (Claude Code gives its shells CLAUDE_CODE_SESSION_ID)
 * @returns {{sessionId: string|null, replyId: string|null}}
 */
function resolveReplyRef(params = {}, incident = null, env = process.env) {
  const rated = params.ratedTurn && typeof params.ratedTurn === 'object' ? params.ratedTurn : {};
  const named = cleanId(params.sessionId) || cleanId(rated.sessionId) || cleanId(params.transcriptSessionId);
  const fromIncident = cleanId(incident && incident.sessionId);
  const sessionId = named || fromIncident || cleanId((env || {}).CLAUDE_CODE_SESSION_ID) || cleanId((env || {}).CLAUDE_SESSION_ID);
  // An incident's reply belongs to the incident's session: never pair it with a different session the caller named.
  const incidentReply = incident && (!named || !fromIncident || named === fromIncident) ? cleanId(incident.replyId) : null;
  const replyId = cleanId(params.replyId) || cleanId(rated.replyId) || incidentReply;
  return { sessionId, replyId };
}

module.exports = { resolveReplyRef, cleanId, actorForShell, findNearDuplicate, sourceLabel, DUPLICATE_WINDOW_MS };
