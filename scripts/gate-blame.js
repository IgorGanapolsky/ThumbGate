#!/usr/bin/env node
'use strict';
/**
 * Gate Blame v0 — causal history for a gate decision.
 *
 * Pattern adapted (not copied) from Delta's public "Agent Blame" idea
 * (delta.dev, read 2026-12-21): go beyond *what* changed to *why*.
 * ThumbGate's version answers, for one blocked/warned/allowed tool call:
 *   which gate decided, what feedback signal created/tuned that gate,
 *   whether a human overrode it, and what happened next.
 *
 * Pure functions over already-logged records — no new storage, no network.
 * Inputs are the existing logs:
 *   - audit-trail.jsonl / gate-events-log.jsonl entries
 *     ({gateId, decision, toolName, message, source, timestamp, agentId?})
 *   - feedback-log.jsonl entries
 *     ({signal|feedback: 'up'|'down', gateId?, tags?, timestamp, excerpt?})
 * Identity is never invented: unknown agent/human stays null.
 * Excerpts are redacted for secret-shaped values before rendering.
 */

const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)\b/g;

function redact(text) {
  return typeof text === 'string' ? text.replace(SECRET_RE, '[redacted]') : text;
}

function tsOf(r) {
  const t = Date.parse(r && (r.timestamp || r.ts || r.createdAt) || '');
  return Number.isFinite(t) ? t : null;
}

function signalOf(f) {
  const s = String((f && (f.signal || f.feedback || f.thumb)) || '').toLowerCase();
  if (['up', 'thumbs_up', 'thumbs-up', 'positive', '👍'].includes(s)) return 'up';
  if (['down', 'thumbs_down', 'thumbs-down', 'negative', '👎'].includes(s)) return 'down';
  return null;
}

/**
 * Build the blame chain for one gate event.
 * Feedback links to the event when it names the same gateId, or (weaker)
 * when it precedes the event within `windowMs` and shares a behavior tag
 * with the gateId. Link strength is reported, never overstated.
 */
function gateBlame(event, feedback = [], { windowMs = 30 * 24 * 3600 * 1000 } = {}) {
  if (!event || !event.gateId) return null;
  const eventTs = tsOf(event);
  const linked = [];
  for (const f of feedback) {
    const signal = signalOf(f);
    if (!signal) continue;
    const fTs = tsOf(f);
    if (eventTs !== null && fTs !== null && fTs > eventTs) continue; // cause precedes effect
    if (eventTs !== null && fTs !== null && eventTs - fTs > windowMs) continue;
    let strength = null;
    if (f.gateId && f.gateId === event.gateId) strength = 'explicit';
    else if (Array.isArray(f.tags) && f.tags.includes(event.gateId)) strength = 'tagged';
    if (!strength) continue;
    linked.push({
      signal,
      strength,
      timestamp: f.timestamp || null,
      agent: f.agent || f.agentId || null,
      excerpt: redact(typeof f.excerpt === 'string' ? f.excerpt.slice(0, 200) : null),
    });
  }
  linked.sort((a, b) => (tsOf(a) || 0) - (tsOf(b) || 0));
  return {
    gateId: event.gateId,
    decision: event.decision || null,
    toolName: event.toolName || null,
    agent: event.agentId || event.agent || null, // null = unattributed, never guessed
    source: event.source || null,
    timestamp: event.timestamp || null,
    message: redact(event.message || null),
    overridden: Boolean(event.overridden || event.override),
    feedback: linked,
    counts: {
      up: linked.filter((f) => f.signal === 'up').length,
      down: linked.filter((f) => f.signal === 'down').length,
    },
  };
}

/** Render a blame chain as ≤8 plain lines an agent/human can act on. */
function renderGateBlame(chain) {
  if (!chain) return 'Gate Blame: no gate event to explain.';
  const lines = [
    `Gate Blame: ${chain.gateId} → ${chain.decision || 'unknown decision'}` +
      (chain.toolName ? ` on ${chain.toolName}` : '') +
      (chain.timestamp ? ` at ${chain.timestamp}` : ''),
    `Agent: ${chain.agent || 'unattributed'}${chain.source ? ` (source: ${chain.source})` : ''}`,
  ];
  if (chain.message) lines.push(`Why: ${chain.message}`);
  if (chain.feedback.length === 0) {
    lines.push('Feedback history: none linked — this gate has no recorded thumbs behind it yet.');
  } else {
    lines.push(`Feedback history: ${chain.counts.down} thumbs-down, ${chain.counts.up} thumbs-up linked (${chain.feedback.map((f) => f.strength).join(', ')}).`);
    const last = chain.feedback[chain.feedback.length - 1];
    if (last.excerpt) lines.push(`Latest signal (${last.signal}): "${last.excerpt}"`);
  }
  lines.push(chain.overridden
    ? 'Override: a human overrode this decision — count it as a possible false positive.'
    : 'Override: none recorded.');
  lines.push('Next step: thumbs-down this explanation if the gate was wrong; the signal tunes the gate, positives never relax safety gates.');
  return lines.slice(0, 8).join('\n');
}

/** Blame the most recent deny/warn for a gate (or overall). */
function latestGateBlame(events = [], feedback = [], gateId = null) {
  const candidates = events
    .filter((e) => e && e.gateId && e.decision !== 'allow' && (!gateId || e.gateId === gateId))
    .sort((a, b) => (tsOf(b) || 0) - (tsOf(a) || 0));
  return candidates.length ? gateBlame(candidates[0], feedback) : null;
}

module.exports = { gateBlame, renderGateBlame, latestGateBlame, redact };
