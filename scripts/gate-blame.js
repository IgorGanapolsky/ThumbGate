#!/usr/bin/env node
'use strict';
/**
 * Gate Blame v0 — causal history for a gate decision.
 * Pattern adapted (not copied) from Delta's public "Agent Blame" idea
 * (delta.dev, read 2026-12-21). Pure functions over already-logged records.
 * Identity is never invented: unknown agent/human stays null.
 * Redaction reuses the canonical scripts/secret-redaction.js helper.
 */
const { redactSecrets } = require('./secret-redaction');

function redact(text) {
  return typeof text === 'string' ? redactSecrets(text) : text;
}
function tsOf(r) {
  const t = Date.parse((r && (r.timestamp || r.ts || r.createdAt)) || '');
  return Number.isFinite(t) ? t : null;
}
function signalOf(f) {
  const s = String((f && (f.signal || f.feedback || f.thumb)) || '').toLowerCase();
  if (['up', 'positive', 'thumbs_up', 'thumbs-up', '👍'].includes(s)) return 'up';
  if (['down', 'negative', 'thumbs_down', 'thumbs-down', '👎'].includes(s)) return 'down';
  return null;
}

/** Known gate -> behavior/domain tags written by existing capture paths.
 * kiro-thumbs-loop writes tool:<name>, cmd:git-push, cmd:rm-rf, reply:*;
 * feedback-loop writes domain tags (security, git, filesystem, ...) and no
 * top-level gateId. Matching feedback against the gateId alone drops it. */
const GATE_BEHAVIOR_TAGS = {
  'tg-sec-persistence': ['security', 'persistence', 'daemon', 'launchagent'],
  'tg-sec-agent-self-unblock': ['security', 'override', 'self-unblock'],
  'secret-exfiltration': ['security', 'secrets', 'secret', 'exfiltration'],
  'force-push': ['git', 'cmd:git-push', 'force-push'],
  'rm-rf': ['filesystem', 'cmd:rm-rf', 'deletion'],
  'prod-db': ['database', 'prod', 'production'],
};
function commandOf(e) {
  return String((e && (e.command || (e.toolInput && e.toolInput.command) || (e.input && e.input.command))) || '');
}
/** Resolve the behavior tags a gate event is associated with. */
function resolveGateBehaviorTags(event) {
  const tags = new Set();
  if (!event) return [];
  const gateId = String(event.gateId || '').toLowerCase();
  if (gateId) tags.add(gateId);
  for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
    if (gateId === key || gateId.includes(key)) mapped.forEach((t) => tags.add(t));
  }
  // Domain tokens from the gate id itself (tg-sec-persistence -> persistence).
  for (const tok of gateId.split(/[-_]/)) if (tok.length > 2 && tok !== 'tg') tags.add(tok);
  if (event.toolName) tags.add('tool:' + String(event.toolName).toLowerCase());
  const cmd = commandOf(event);
  if (/\bgit\s+push\b/.test(cmd)) { tags.add('cmd:git-push'); tags.add('git'); }
  if (/\brm\s+-rf\b/.test(cmd)) { tags.add('cmd:rm-rf'); tags.add('filesystem'); }
  for (const t of [].concat(event.behaviorTags || [], event.tags || [])) {
    if (typeof t === 'string' && t) tags.add(t.toLowerCase());
  }
  return [...tags];
}
function feedbackTags(f) {
  const tags = new Set();
  for (const t of (Array.isArray(f && f.tags) ? f.tags : [])) {
    if (typeof t === 'string' && t) tags.add(t.toLowerCase());
  }
  const domain = f && f.richContext && f.richContext.domain;
  if (typeof domain === 'string' && domain) tags.add(domain.toLowerCase());
  if (f && typeof f.domain === 'string' && f.domain) tags.add(f.domain.toLowerCase());
  return tags;
}

function gateBlame(event, feedback = [], { windowMs = 30 * 24 * 3600 * 1000 } = {}) {
  if (!event || !event.gateId) return null;
  const eventTs = tsOf(event);
  const gateTags = new Set(resolveGateBehaviorTags(event));
  const linked = [];
  for (const f of feedback) {
    const signal = signalOf(f);
    if (!signal) continue;
    const fTs = tsOf(f);
    if (eventTs !== null && fTs !== null && (fTs > eventTs || eventTs - fTs > windowMs)) continue;
    let strength = null;
    if (f.gateId && f.gateId === event.gateId) strength = 'explicit';
    else if ([...feedbackTags(f)].some((t) => gateTags.has(t))) strength = 'tagged';
    if (!strength) continue;
    linked.push({
      signal, strength,
      timestamp: f.timestamp || f.ts || null,
      agent: f.agent || f.agentId || null,
      // Redact BEFORE truncating so a secret straddling the cut cannot leak.
      excerpt: typeof f.excerpt === 'string' ? redact(f.excerpt).slice(0, 200) : null,
    });
  }
  linked.sort((a, b) => (tsOf(a) || 0) - (tsOf(b) || 0));
  const override = event.override && typeof event.override === 'object' ? event.override : null;
  return {
    gateId: event.gateId,
    decision: event.decision || null,
    toolName: event.toolName || null,
    agent: event.agentId || event.agent || null,
    source: event.source || null,
    timestamp: event.timestamp || null,
    message: redact(event.message || null),
    overridden: Boolean(event.overridden || override),
    overrideActor: override ? (override.actor || null) : (event.overrideActor || null),
    behaviorTags: [...gateTags],
    feedback: linked,
    counts: {
      up: linked.filter((f) => f.signal === 'up').length,
      down: linked.filter((f) => f.signal === 'down').length,
    },
  };
}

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
    ? `Override: overridden by ${chain.overrideActor || 'an unattributed actor'} — count it as a possible false positive.`
    : 'Override: none recorded.');
  lines.push('Next step: thumbs-down this explanation if the gate was wrong; the signal tunes the gate, positives never relax safety gates.');
  return lines.slice(0, 8).join('\n');
}

/** Blame the most recent deny/warn. Override records (decision:'override',
 * written by scripts/override-audit.js, actor defaults to 'agent') are NOT
 * deny/warn candidates; a later override for the same gate only annotates
 * the denial it overrode, with its real actor. */
function latestGateBlame(events = [], feedback = [], gateId = null) {
  const sorted = [...events].filter((e) => e && e.gateId)
    .sort((a, b) => (tsOf(b) || 0) - (tsOf(a) || 0));
  const candidate = sorted.find((e) =>
    ['deny', 'warn', 'blocked', 'refused'].includes(String(e.decision || '').toLowerCase()) &&
    (!gateId || e.gateId === gateId));
  if (!candidate) return null;
  const override = sorted.find((e) =>
    String(e.decision || '').toLowerCase() === 'override' &&
    e.gateId === candidate.gateId &&
    (tsOf(e) || 0) >= (tsOf(candidate) || 0));
  const event = override
    ? { ...candidate, overridden: true, override: override.override || { actor: override.actor || null } }
    : candidate;
  return gateBlame(event, feedback);
}

module.exports = { gateBlame, renderGateBlame, latestGateBlame, redact, resolveGateBehaviorTags };
