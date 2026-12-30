'use strict';

// Who gave a thumb. Field report, 9 Dec 2026 (Claude Enterprise): a thumb an agent logged with `thumbgate capture` was
// stored as if the person had given it, so the two could not be told apart, and one event could be counted twice
// (the person's 11:25 AM thumbs-down and the agent's 11:29 AM row). Now the CLI says who ran it: a shell that does not
// look like the person's own terminal (no TTY, or an agent runtime marker) is an agent, stored as an automated row with
// its agent identity. A person's terminal, or a thumb typed in chat (the prompt hook), stays human.

const fs = require('node:fs');
const path = require('node:path');
const { tailLines } = require('./tail-lines');

const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

function hasStoredLesson(memoryLogPath, feedbackId) {
  if (!memoryLogPath || !feedbackId || !fs.existsSync(memoryLogPath)) return false;
  const lines = tailLines(memoryLogPath, { maxBytes: 256 * 1024 });
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (row && (row.sourceFeedbackId === feedbackId || row.enrichedFromFeedbackId === feedbackId)) return true;
  }
  return false;
}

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
function findNearDuplicate(feedbackLogPath, { signal, projectId, now = Date.now(), windowMs = DUPLICATE_WINDOW_MS, candidate = null, memoryLogPath = null } = {}) {
  const lines = tailLines(feedbackLogPath, { maxBytes: 256 * 1024 });
  const memPath = memoryLogPath || (feedbackLogPath ? path.join(path.dirname(feedbackLogPath), 'memory-log.jsonl') : null);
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
    // With the new row in hand, the two must be the same event (session, reply, words), not just the same sign and project.
    if (candidate && !sameThumb(candidate, row, { windowMs })) continue;
    const rowHasLessonFields = Boolean((row.whatWentWrong && row.whatToChange) || row.whatWorked);
    const hasLesson = rowHasLessonFields || hasStoredLesson(memPath, row.id);
    return {
      id: row.id,
      at: row.timestamp,
      minutesAgo: Math.max(0, Math.round((now - at) / 60000)),
      hasLesson,
      strength: Number(row.strength) === 2 ? 2 : 1,
    };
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


// One thumb, one row. Field report, 9 Dec 2026: the same thumb often landed in two of the three logs a minute apart
// (the person's own row and an agent re-logging it), so every tool that counted thumbs had to remove the duplicate.
// `sameThumb` is the one definition of "the same thumb"; the store's read path and the capture's write path share it.
const THUMB_WINDOW_MS = 10 * 60 * 1000;
const MIXED_ORIGIN_WINDOW_MS = 2 * 60 * 1000;
const SOURCE_REPEAT_GAP_MS = 30 * 1000;
// A twin shares a reply, a session or the same words with its original, so candidates come from those three indexes and only
// the most recent few of each are compared. Scanning every earlier row inside the window was quadratic on a burst (an import, or a
// 68 MB log of identical timestamps); a global "last N rows" cutoff would instead miss twins in interleaved batches.
const MAX_BUCKET_SCAN = 32;

const thumbText = (row) => String((row && (row.submittedContext || row.context)) || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isPersonsRow = (row) => String((row && row.reviewOrigin) || '').toLowerCase() === 'human' && (row && row.actor) !== 'agent';
// When the thumb was given: the prompt's own time when the hook or history sync recorded it, else when the row was written.
const rowTime = (row) => {
  const given = row && row.sourceEvent ? Date.parse(row.sourceEvent.timestamp || '') : NaN;
  return Number.isFinite(given) ? given : Date.parse((row && row.timestamp) || '');
};

// `crossLog`: the rows come from two different logs. Matching words alone is only proof then: inside one log, the capture
// already refuses a repeat, so two identical sentences there are two thumbs the person typed.
function sameThumb(a, b, { windowMs = THUMB_WINDOW_MS, crossLog = false } = {}) {
  if (!a || !b || a === b || a.signal !== b.signal) return false;
  // One thumbId names one thumb in every store (local log, hosted sync, dashboard): same id means same thumb, whatever the words.
  if (a.thumbId && a.thumbId === b.thumbId) return true;
  const gap = Math.abs(rowTime(a) - rowTime(b));
  // One source event: a prompt id names it for good; a content key (same words, same session) only inside the capture's
  // own repeat window, because the same words typed minutes later are a new thumb.
  const keyA = a.sourceEvent && a.sourceEvent.key;
  const keyB = b.sourceEvent && b.sourceEvent.key;
  if (keyA && keyA === keyB && (a.sourceEvent.promptIdHash || gap <= SOURCE_REPEAT_GAP_MS)) return true;
  // Automated self-grades stay distinct from explicit human thumbs and from other self-grade kinds on one reply.
  const selfA = Boolean(a.sourceEvent && a.sourceEvent.source === 'stop-self-grade');
  const selfB = Boolean(b.sourceEvent && b.sourceEvent.source === 'stop-self-grade');
  if (selfA !== selfB) return false;
  if (selfA && selfB && keyA && keyB && keyA !== keyB) return false;
  if (!Number.isFinite(gap) || gap > windowMs) return false;
  // Compare projects only within one naming scheme: a row's resolved key, or its scope's project id.
  if (a.projectKey && b.projectKey ? a.projectKey !== b.projectKey : (a.scope && b.scope && a.scope.projectId && b.scope.projectId && a.scope.projectId !== b.scope.projectId)) return false;
  // Two sessions, or two replies, are two thumbs even when the words match.
  if (a.sessionId && b.sessionId && a.sessionId !== b.sessionId) return false;
  if (a.replyId && b.replyId) return a.replyId === b.replyId;
  // The person's thumb and an agent logging it again in the same session, moments apart.
  if (isPersonsRow(a) !== isPersonsRow(b)) {
    const [wa, wb] = [thumbText(a), thumbText(b)];
    // Same session: close in time, and the agent's words repeat the person's (or one is a bare thumb).
    if (a.sessionId && a.sessionId === b.sessionId) return gap <= MIXED_ORIGIN_WINDOW_MS && (wa === wb || wa.includes(wb) || wb.includes(wa) || wa.length < 12 || wb.length < 12);
    // A row that names no session can only be matched by identical words.
    return (!a.sessionId || !b.sessionId) && wa === wb && wa.length >= 12;
  }
  if (!crossLog) return false;
  const words = thumbText(a);
  return words.length >= 12 && words === thumbText(b);
}

/** Each thumb once, order kept: of two rows for one thumb the person's survives, else the earlier one. */
function dedupeThumbRows(rows, options = {}) {
  const sources = Array.isArray(options.sources) ? options.sources : null;
  if (!Array.isArray(rows) || rows.length < 2) return rows;
  const windowMs = options.windowMs || THUMB_WINDOW_MS;
  const order = rows.map((row, index) => ({ row, index, at: rowTime(row), source: sources ? sources[index] : null }));
  order.sort((x, y) => (Number.isFinite(x.at) ? x.at : Infinity) - (Number.isFinite(y.at) ? y.at : Infinity) || x.index - y.index);
  const dropped = new Set();
  const buckets = new Map();
  const seenKeys = new Map();
  const bucketKeys = (row) => {
    const keys = [];
    if (row.thumbId) keys.push(`i|${row.signal}|${row.thumbId}`);
    if (row.replyId) keys.push(`r|${row.signal}|${row.replyId}`);
    if (row.sessionId) keys.push(`s|${row.signal}|${row.sessionId}`);
    const words = thumbText(row);
    if (words.length >= 12) keys.push(`t|${row.signal}|${words}`);
    return keys;
  };
  const addToBuckets = (item) => {
    item.seq = seq += 1;
    for (const k of bucketKeys(item.row)) {
      const list = buckets.get(k);
      if (list) list.push(item); else buckets.set(k, [item]);
    }
  };
  let seq = 0;
  for (const item of order) {
    const key = item.row && item.row.sourceEvent && item.row.sourceEvent.key;
    let twin = key && seenKeys.get(`${item.row.signal}|${key}`);
    if (twin && !sameThumb(item.row, twin.row, { windowMs })) twin = null;
    if (!twin) {
      let best = null;
      for (const k of bucketKeys(item.row)) {
        const list = buckets.get(k) || [];
        for (let i = list.length - 1, scanned = 0; i >= 0 && scanned < MAX_BUCKET_SCAN; i -= 1, scanned += 1) {
          const other = list[i];
          if (dropped.has(other.index) || (best && other.seq > best.seq)) continue;
          if (sameThumb(item.row, other.row, { windowMs, crossLog: Boolean(sources) && item.source !== other.source })) best = other;
        }
      }
      twin = best;
    }
    if (twin && !dropped.has(twin.index)) {
      if (isPersonsRow(item.row) && !isPersonsRow(twin.row)) { dropped.add(twin.index); addToBuckets(item); if (key) seenKeys.set(`${item.row.signal}|${key}`, item); } else dropped.add(item.index);
      continue;
    }
    addToBuckets(item);
    if (key) seenKeys.set(`${item.row.signal}|${key}`, item);
  }
  return dropped.size ? rows.filter((_, index) => !dropped.has(index)) : rows;
}

/** A row in any of this machine's feedback logs that is the same thumb as `event`, from each log's recent tail. */
function findTwinAcrossStores(event, { feedbackDir, windowMs = THUMB_WINDOW_MS } = {}) {
  const files = new Set();
  try {
    const { listFeedbackArtifactPaths } = require('./feedback-paths');
    for (const file of listFeedbackArtifactPaths('feedback-log.jsonl', feedbackDir ? { feedbackDir } : {})) files.add(file);
  } catch { /* fall back to the active store */ }
  if (feedbackDir) {
    try { for (const file of require('./project-catalog').signalPaths(feedbackDir, 'feedback-log.jsonl')) files.add(file); } catch { /* skip */ }
  }
  if (feedbackDir) files.add(require('node:path').join(feedbackDir, 'feedback-log.jsonl'));
  const activeFile = feedbackDir ? require('node:path').join(feedbackDir, 'feedback-log.jsonl') : null;
  for (const file of files) {
    const lines = tailLines(file, { maxBytes: 64 * 1024 });
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      const at = rowTime(row);
      if (Number.isFinite(at) && rowTime(event) - at > windowMs) break;
      if (row.id !== event.id && sameThumb(event, row, { windowMs, crossLog: file !== activeFile })) return row;
    }
  }
  return null;
}

/**
 * Who gave a thumb that arrived through the MCP tool. The tool is called by an agent, so the row is an agent's unless it
 * carries the person's own proof (the prompt hook's tag, or the owner's relay route), which the caller already turned
 * into reviewOrigin 'human'. Imported rows carry no giver. Same fields the CLI stores (see actorForShell).
 */
function actorForMcp({ reviewOrigin, args = {}, env = process.env } = {}) {
  if (reviewOrigin === 'human') return { actor: 'human' };
  if (reviewOrigin === 'imported') return {};
  let agentIdentity = null;
  try {
    const sessionId = cleanId(args.sessionId) || cleanId((env || {}).CLAUDE_CODE_SESSION_ID) || cleanId((env || {}).CLAUDE_SESSION_ID) || '';
    agentIdentity = require('./aer1-receipts').agentIdentityFrom({ session_id: sessionId }, env);
  } catch { /* identity is optional */ }
  return { actor: 'agent', ...(agentIdentity ? { agentIdentity } : {}) };
}

// Where a thumb came from, by name, and whether that place can show a person's own judgement. One table, so no caller
// hard-codes `reviewOrigin: 'human'`. A source not listed here is 'unverified': a guess never earns the person's label.
const ORIGIN_SOURCES = {
  'cli-hook': 'human',           // the person typed the thumb in a prompt; the hook recorded it
  'slack-click': 'human',        // a signed click on a Slack feedback button
  'statusline-click': 'human',   // the status line's thumb link, authenticated
  'quickstart-typed': 'human',   // the person typed their own mistake in `thumbgate quickstart`
  'quickstart-example': 'automated', // the built-in starter example: a demo, not the person's opinion
  'init-demo-prompt': 'human',   // the person answered the Day-1 demo prompt
  'hosted-sync': 'human',        // a hosted lesson the person gave in the cloud; a lesson's own origin wins
};
const SOURCE_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/** `{ reviewOrigin, originSource }` for a named source. `reviewOrigin` is the lesson's own, when it is a known origin and the table allows human. */
function originFor(source, { reviewOrigin } = {}) {
  const name = String(source || '').trim().toLowerCase();
  const originSource = SOURCE_RE.test(name) ? name : 'unknown';
  const listed = ORIGIN_SOURCES[originSource];
  const own = String(reviewOrigin || '').toLowerCase();
  if (!listed) return { reviewOrigin: 'unverified', originSource };
  if (own && own !== listed && ['automated', 'imported', 'agent_relayed'].includes(own)) return { reviewOrigin: own, originSource };
  return { reviewOrigin: listed, originSource };
}

/** How many of these rows each source gave; rows from before sources were named count as 'unlabelled'. */
function countByOriginSource(rows) {
  const counts = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = (row && row.originSource) || 'unlabelled';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/** 'human' | 'agent' | 'imported' | 'unverified': who gave a row, from its actor, else (older rows) its review origin. */
function thumbGiver(entry) {
  if (!entry) return 'unverified';
  if (entry.actor === 'human' || entry.actor === 'agent' || entry.actor === 'relayed') return entry.actor;
  if (String(entry.reviewOrigin || '').toLowerCase() === 'agent_relayed') return 'relayed';
  const origin = String(entry.reviewOrigin || '').toLowerCase();
  if (origin === 'human') return 'human';
  if (origin === 'automated') return 'agent';
  return origin === 'imported' ? 'imported' : 'unverified';
}

module.exports = { originFor, countByOriginSource, ORIGIN_SOURCES, sameThumb, dedupeThumbRows, findTwinAcrossStores, actorForMcp, thumbGiver, resolveReplyRef, cleanId, actorForShell, findNearDuplicate, sourceLabel, DUPLICATE_WINDOW_MS };
