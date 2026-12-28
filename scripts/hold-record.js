'use strict';

// A refusal an agent can read without parsing prose (Zambo comparison, 7 Dec 2026): why it is held, what text
// matched, whether the agent itself can clear it, and the safe next step. Every deny ends with one line
// `thumbgate-hold: {json}`, and `thumbgate holds --json` lists the held steps in the same shape.

const SCHEMA = 'thumbgate.hold/1';
const LINE_PREFIX = 'thumbgate-hold: ';
const MAX_REASON = 240;
const MAX_MATCHED = 120;

function firstSentence(text, max = MAX_REASON) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const cut = /^(.{20,}?[.!?])(?:\s|$)/.exec(flat);
  const out = cut ? cut[1] : flat;
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

// The text a gate matched: an explicit matchText, else the quoted text in the reasoning step `Pattern /…/ matched "…"`.
function matchedTextOf(result) {
  if (result && typeof result.matchText === 'string' && result.matchText) return result.matchText.slice(0, MAX_MATCHED);
  const steps = Array.isArray(result && result.reasoning) ? result.reasoning : [];
  for (const step of steps) {
    const found = /\bmatched (?:(?:requested action )?on )?"([\s\S]*?)"$/.exec(String(step || ''));
    if (found) return found[1].slice(0, MAX_MATCHED);
  }
  return null;
}

// `approveLine` is the engine's own last line of a refusal ("Approve: npx thumbgate unblock …" or "No override for …").
function holdFromDeny(result, approveLine = '') {
  if (!result || !result.gate) return null;
  const line = String(result.humanRecovery || approveLine || '').trim();
  const command = /^Approve:\s*(npx thumbgate unblock .*?),\s*then retry\.?$/.exec(line);
  const satisfy = /^Satisfy:.*?(npx thumbgate satisfy --gate \S+ --evidence <[^>]+>)/.exec(line);
  // An unblock is the person's (#6342): only an evidence-backed satisfy is something the agent can do itself.
  const agentCanClear = Boolean(satisfy);
  const isForcePush = String(result.gate) === 'force-push';
  const safeNextStep = result.humanRecovery
    ? 'Explain the blocked step to the person and continue other work. Do not retry recovery as an agent.'
    : satisfy
    ? 'Save the proof to a file, satisfy the gate with that file as evidence, and resend within 5 minutes. Do not ask the person: an agent can do all three.'
    : command
    ? 'Change the command so it no longer matches, or ask the person to type "admin override, go ahead" in chat (or run humanApprove in their own terminal; an agent running thumbgate unblock is refused). Meanwhile mark this step waiting and finish the rest of the work.'
    : isForcePush
    ? 'Change the command so it no longer matches: this block has no agent override. If it must run as written, tell the person the branch, the SHA you expect on the remote and why, and ask them to run that exact command in their own terminal (in Claude Code, type ! before it). Meanwhile mark this step waiting and finish the rest of the work.'
    : 'Change the command so it no longer matches: this block has no agent override. If it must run as written, explain why and ask the person to run that exact command in their own terminal (in Claude Code, type ! before it). Meanwhile mark this step waiting and finish the rest of the work.';
  return {
    schema: SCHEMA,
    held: true,
    gate: String(result.gate),
    reason: firstSentence(result.message),
    matched: matchedTextOf(result),
    agentCanClear,
    clearWith: agentCanClear ? satisfy[1] : null,
    safeNextStep,
    humanApprove: line || null,
  };
}

function holdLine(hold) {
  return hold ? `\n${LINE_PREFIX}${JSON.stringify(hold)}` : '';
}

// A thumbs-down hold from scripts/send-gate.js, in the same shape.
function holdFromSendHold(hold) {
  const what = hold.kind === 'post'
    ? `new chat posts${hold.chatKey ? ` (${hold.chatKey})` : ''}`
    : (hold.signature ? String(hold.signature).slice(0, MAX_MATCHED) : String(hold.toolName || 'posts'));
  return {
    schema: SCHEMA,
    held: true,
    id: hold.id,
    gate: 'thumbs-down-hold',
    kind: hold.kind || 'action',
    reason: hold.reason ? firstSentence(hold.reason) : 'A person marked the last action wrong with a thumbs-down.',
    matched: what,
    since: hold.createdAt,
    status: hold.waiting ? 'waiting' : 'held',
    waitingNote: hold.waiting ? hold.waiting.note || '' : undefined,
    agentCanClear: false,
    clearWith: 'npx thumbgate holds release',
    safeNextStep: 'Do not repeat the held action. Mark it waiting with `npx thumbgate holds wait <id>`, finish the rest of the work; the person releases it with a thumbs-up or "go ahead".',
    humanApprove: 'npx thumbgate holds release',
  };
}

/** Mark an active thumbs-down hold as waiting on a person so the agent can finish other work. It stays held. */
function markHoldWaiting({ feedbackDir, id, note = '', now = Date.now() }) {
  const sendGate = require('./send-gate');
  if (!feedbackDir || !sendGate.listHolds({ feedbackDir, now }).holds.some((h) => h.id === id)) return null;
  const state = sendGate.readState(feedbackDir);
  const hold = state.holds.find((h) => h && h.id === id);
  if (!hold) return null;
  hold.waiting = { at: new Date(now).toISOString(), note: String(note || '').slice(0, 200) };
  sendGate.writeState(feedbackDir, state);
  return hold;
}

module.exports = { SCHEMA, LINE_PREFIX, holdFromDeny, holdLine, holdFromSendHold, markHoldWaiting, matchedTextOf, firstSentence };
