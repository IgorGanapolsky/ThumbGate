'use strict';
// AGENT-4716: why a learned rule exists, when rules changed, and a replay file of one rule.
// Read-only over recorded data. Nothing here changes what a hook allows or denies.

const fs = require('node:fs');
const path = require('node:path');
const { originFor, creationSource } = require('./decision-receipts');
const { tenantDataScope } = require('./feedback-scope');

const MAX_EVENTS = 500;
const MAX_LIST = 10;

function clip(text, max = 160) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

const time = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const isNegative = (row) => /^(negative|down|thumbs[-_ ]?down)$/i.test(String(row.signal || row.feedback || ''));

function ruleTitle(gate) {
  const message = String(gate.message || '');
  const quoted = message.match(/^Auto-promoted [^:]+: "([\s\S]*)" \(/);
  return clip(quoted ? quoted[1] : message || gate.pattern || gate.id, 120);
}

const isLearned = (gate) => Boolean(gate && gate.id && (gate.promotedAt || /^auto:/.test(String(gate.trigger || ''))));

/** Plain words for one promotion-log row. Null for rows that did not change a rule. */
function logEvent(row) {
  const type = row.type || (row.source === 'force-promote' ? 'force-promote' : '');
  const at = row.timestamp || row.promotedAt;
  const event = (kind, detail, ruleId = row.gateId) => (ruleId ? { at, kind, ruleId, detail } : null);
  switch (type) {
    case 'new': return event('learned', row.action === 'block' ? 'New rule: blocks' : 'New rule: warns');
    case 'new-quarantined':
    case 'new-held-by-replay-audit': return event('learned', 'New rule: warns only, not yet trusted to block');
    case 'force-promote': return event('learned', 'Added by hand');
    case 'upgrade': return event('refined', 'Now blocks instead of warning');
    case 'hard-deny': return event('refined', 'Now always blocks');
    case 'downgrade-routine-move': return event('refined', 'Loosened to a warning');
    case 'self-tune': return event('refined', row.to === 'warn' ? 'Loosened to a warning' : 'Tightened to a block');
    case 'expired': return event('turned-off', 'Expired after going unused');
    case 'rotated': return event('turned-off', 'Removed to make room for a newer rule', row.removedGateId);
    case 'quarantined-inert-prose': return event('turned-off', 'Removed: it could never match a real action');
    default: return null;
  }
}

/** Turn-off and turn-on actions the person took on the override page, as recorded in the audit log. */
function overrideEvent(row) {
  if (row.toolName !== 'admin-override-dashboard' || !row.gateId) return null;
  const message = String(row.message || '');
  const make = (kind, detail) => ({ at: row.timestamp, kind, ruleId: row.gateId, detail });
  if (/^learned rule disable\b/.test(message)) return make('turned-off', 'Turned off by you');
  if (/^learned rule remove\b/.test(message)) return make('turned-off', 'Removed by you');
  if (/^learned rule enable\b/.test(message)) return make('turned-on', 'Turned back on by you');
  if (/^rule disabled until\b/.test(message)) return make('turned-off', 'Turned off by you for a limited time');
  if (/^rule enabled again\b/.test(message)) return make('turned-on', 'Turned back on by you');
  return null;
}

/**
 * Rule changes, oldest first, ending at the latest real event on or before `now`.
 * A rule added again by hand after it was already learned is a replacement.
 */
function ruleEvents({ promotionLog = [], auditEntries = [], gates = [], now = Date.now() }) {
  const raw = [];
  for (const row of promotionLog) if (row) raw.push({ event: logEvent(row), row });
  for (const row of auditEntries) if (row && !row._sandbox && !row.dryRun && !row.test) raw.push({ event: overrideEvent(row), row });
  // Rules saved before the log existed still carry their own dates.
  const logged = new Set(raw.filter((r) => r.event && r.event.kind === 'learned').map((r) => r.event.ruleId));
  for (const gate of gates) {
    if (!logged.has(gate.id) && gate.promotedAt) {
      raw.push({ event: { at: gate.promotedAt, kind: 'learned', ruleId: gate.id, detail: 'New rule' }, row: gate });
    }
    if (gate.disabled === true && gate.disabledAt) {
      raw.push({ event: { at: gate.disabledAt, kind: 'turned-off', ruleId: gate.id, detail: 'Turned off by you' }, row: gate });
    }
  }
  const events = raw.map((r) => r.event && { ...r.event, byHand: r.row.source === 'force-promote', ms: time(r.event.at), expiredAt: r.row.expiredAt })
    .filter((e) => e && e.ms !== null && e.ms <= now)
    .sort((a, b) => a.ms - b.ms);
  const seen = new Set();
  const known = new Set();
  const out = [];
  for (const event of events) {
    // The log records one expiry twice, and a disable is both on the rule and in the audit log.
    const stamp = event.expiredAt || Math.floor(event.ms / 60000);
    const key = `${event.ruleId}|${event.kind}|${stamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let { kind, detail } = event;
    if (kind === 'learned' && event.byHand && known.has(event.ruleId)) {
      kind = 'replaced';
      detail = 'Replaced by a version you added by hand';
    }
    if (kind === 'learned') known.add(event.ruleId);
    out.push({ at: event.at, kind, ruleId: event.ruleId, detail });
  }
  return out.slice(-MAX_EVENTS);
}

/** The thumbs-downs tied to one rule: its recorded origin plus exact matches of the incident text it keeps. */
function thumbsFor(gate, feedback) {
  const incidents = new Set((gate.incidentContexts || []).filter(Boolean));
  const origin = originFor(gate, feedback);
  const rows = feedback.filter((row) => isNegative(row) && (
    (origin && origin.feedbackId && row.id === origin.feedbackId)
    || incidents.has(row.context) || incidents.has(row.whatWentWrong)));
  const thumbs = rows.map((row) => ({ feedbackId: row.id || null, at: row.timestamp || null, note: clip(row.whatWentWrong || row.context) }));
  // The receipt's pointer survives even when the note was forgotten: say the date, not the text.
  if (origin && !thumbs.some((t) => t.feedbackId === origin.feedbackId)) {
    thumbs.push({ feedbackId: origin.feedbackId, at: origin.at, note: origin.note });
  }
  return thumbs.sort((a, b) => (time(a.at) || 0) - (time(b.at) || 0));
}

function decisionOf(entry) {
  if (entry.decision === 'warn') return 'warn';
  if (entry.decision !== 'deny' && entry.decision !== 'block') return null;
  // A recorded deny can still have been let through with a warning. Without that record, claim neither.
  return entry.enforcedDecision || 'matched';
}

const hostLabel = (host) => (/cursor|grok/i.test(String(host || '')) ? 'Grok Build' : String(host || ''));

function actionRow(entry) {
  const input = entry.toolInput || {};
  return {
    at: entry.timestamp,
    decision: decisionOf(entry),
    tool: String(entry.toolName || 'unknown'),
    host: hostLabel(entry.host),
    command: clip(input.command || input.file_path || input.path || ''),
  };
}

function storyFor(gate, { feedback, auditEntries, events, now }) {
  // One project only: a rule never borrows a thumbs-down or an action from another project.
  const scoped = (row) => !gate.projectKey || gate.projectKey === 'unassigned' || gate.projectKey === 'global' || row.projectKey === gate.projectKey;
  const createdMs = time(gate.promotedAt);
  const thumbs = thumbsFor(gate, feedback.filter(scoped)).filter((t) => (time(t.at) || 0) <= now);
  const from = thumbs.filter((t) => createdMs === null || (time(t.at) || 0) <= createdMs);
  const later = thumbs.filter((t) => createdMs !== null && (time(t.at) || 0) > createdMs)
    .map((t) => ({ ...t, kind: 'thumbs-down', detail: 'You marked it again' }));
  const changes = events.filter((e) => e.ruleId === gate.id && e.kind !== 'learned');
  const decisions = auditEntries
    .filter((row) => row && row.gateId === gate.id && scoped(row) && !row._sandbox && !row.dryRun && !row.test
      && row.toolName !== 'admin-override-dashboard' && decisionOf(row) && time(row.timestamp) !== null
      && time(row.timestamp) <= now && (createdMs === null || time(row.timestamp) >= createdMs))
    .sort((a, b) => time(a.timestamp) - time(b.timestamp));
  const stopped = decisions.find((row) => decisionOf(row) === 'deny');
  return {
    ruleId: gate.id,
    projectName: gate.projectName || null,
    title: ruleTitle(gate),
    action: gate.action === 'warn' ? 'warn' : 'block',
    off: gate.disabled === true ? 'off' : gate.removed ? 'removed' : null,
    createdAt: gate.promotedAt || null,
    byHand: gate.source === 'force-promote',
    createdViaLabel: creationSource({ ...gate, thumbOrigin: originFor(gate, feedback) }).label,
    from: from.slice(-MAX_LIST),
    later: [...later, ...changes].sort((a, b) => (time(a.at) || 0) - (time(b.at) || 0)).slice(-MAX_LIST),
    stopped: stopped ? actionRow(stopped) : null,
    // A warning is not a stop. It is kept apart so the replay can say what really happened.
    warned: stopped ? null : decisions.filter((row) => decisionOf(row) === 'warn').map(actionRow)[0] || null,
    receipts: decisions.slice(-5).reverse().map(actionRow),
  };
}

/** Rules the person removed, from the local tombstone file. Never read for a hosted tenant: the file is machine-wide. */
function removedRules(env = process.env) {
  if (tenantDataScope()) return [];
  try {
    const file = path.join(env.HOME || env.USERPROFILE || require('node:os').homedir(), '.thumbgate', 'override-removed-learned-rules.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).map((row) => row && row.gate && { ...row.gate, removed: true }).filter(Boolean);
  } catch {
    return [];
  }
}

function promotionLogs(feedbackDir) {
  const { accountDirectories } = require('./project-catalog');
  return accountDirectories(feedbackDir).flatMap((dir) => {
    try {
      const file = path.join(dir, 'auto-promoted-gates.json');
      if (fs.lstatSync(file).isSymbolicLink()) return [];
      return JSON.parse(fs.readFileSync(file, 'utf8')).promotionLog || [];
    } catch {
      return [];
    }
  });
}

/** Every learned rule's story plus the dated rule changes, for one project or for all of them kept apart. */
function buildRuleStories(feedbackDir, options = {}) {
  const catalog = require('./project-catalog');
  const identity = require('./project-identity');
  const now = options.now || Date.now();
  const opts = { ...options, attribution: options.attribution || catalog.accountAttribution(feedbackDir, options) };
  const { projectKey } = opts;
  const feedback = catalog.readProjectRows(feedbackDir, 'feedback-log.jsonl', opts);
  const auditEntries = catalog.readProjectRows(feedbackDir, 'audit-trail.jsonl', opts);
  const live = catalog.readProjectGates(feedbackDir, opts).filter(isLearned);
  const liveIds = new Set(live.map((g) => g.id));
  const removed = removedRules(opts.env)
    .filter((g) => isLearned(g) && !liveIds.has(g.id) && (projectKey == null || g.projectKey === projectKey));
  const gates = [...live, ...removed];
  const ids = new Set(gates.map((g) => g.id));
  // A rule that is gone leaves only its id, which ends with a hash of its project.
  const suffix = projectKey == null ? '' : `-${identity.hash(projectKey).slice(0, 16)}`;
  const events = ruleEvents({ promotionLog: promotionLogs(feedbackDir), auditEntries, gates, now })
    .filter((e) => ids.has(e.ruleId) || (e.kind !== 'turned-on' && e.ruleId.endsWith(suffix) && /-[0-9a-f]{16}$/.test(e.ruleId)));
  const rules = gates.map((gate) => storyFor(gate, { feedback, auditEntries, events, now }))
    .sort((a, b) => (time(b.createdAt) || 0) - (time(a.createdAt) || 0));
  const titles = new Map(rules.map((r) => [r.ruleId, r.title]));
  return { rules, events: events.map((e) => ({ ...e, title: titles.get(e.ruleId) || 'A rule that no longer exists' })) };
}

/** Remove secrets, paths, links and addresses from text that will leave the machine. */
function scrub(text) {
  let out = String(text == null ? '' : text);
  out = require('./secret-redaction').redactSecrets(out);
  out = require('./secret-scanner').redactText(out);
  out = out
    .replace(/\b(pass(?:word|code|phrase)?|pwd|pin|secret|token|api[ _-]?key)(\s+(?:is|was)\s+|\s*[:=]\s*)\S+/gi, '$1$2[hidden]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*/g, '[address]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address]')
    .replace(/(?:~|\$HOME|\b[A-Za-z]:)(?:[\\/][^\s"'`;|&<>]*)+/g, '[path]')
    .replace(/(^|[\s"'`=(:])(?:[\\/][^\s\\/"'`;|&<>()]+){2,}[\\/]?/g, '$1[path]');
  return require('./admin-override').dashboard.redactPreview(out, 200);
}

const escapeHtml = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const day = (value) => {
  const ms = time(value);
  return ms === null ? 'date not recorded' : new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

/**
 * A single HTML file with one rule's story. No scripts, no outside requests, no project name, rule id or file path.
 */
function renderReplay(story) {
  const said = (thumb) => (thumb && thumb.note ? `“${scrub(thumb.note)}”` : 'No note recorded.');
  const first = story.from.at(-1);
  const step = (n, label, date, body) => `<section style="animation-delay:${n * 0.9}s"><h2>${n + 1}. ${label}</h2><p class="when">${escapeHtml(date)}</p><p>${escapeHtml(body)}</p></section>`;
  const later = story.stopped || story.warned;
  const tried = later && `${later.host ? `${later.host} tried` : 'The assistant tried'}: ${scrub(later.command || later.tool)}`;
  const body = [
    story.byHand && !first
      ? step(0, 'Added by hand', day(story.createdAt), 'A person added this rule. It did not start from a thumbs-down.')
      : step(0, '👎 Thumbs down', day(first && first.at), first ? said(first) : 'The first thumbs-down was not recorded.'),
    step(1, `Rule created: ${story.action === 'warn' ? 'warn first' : 'block it'}`, day(story.createdAt), scrub(story.title)),
    later
      ? step(2, story.stopped ? '✋ Stopped later' : '⚠️ Warned later, not stopped', day(later.at), tried)
      : step(2, 'Nothing stopped yet', '', 'This rule has no recorded warning or block so far.'),
  ].join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>ThumbGate: how one rule was learned</title>
<style>
body{margin:0;padding:24px;background:#0a0a0b;color:#e8e8ec;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}
main{max-width:560px;margin:0 auto}h1{font-size:22px}h2{font-size:16px;margin:0}
section{background:#161618;border:1px solid #2a2a2e;border-radius:12px;padding:16px;margin:12px 0;overflow-wrap:anywhere;animation:in .5s both}
.when,footer{color:#9a9aa5;font-size:13px}
@keyframes in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){section{animation:none}}
</style></head><body><main>
<h1>How ThumbGate learned one rule</h1>
${body}
<footer>Made by ThumbGate from recorded events. Secrets, links, addresses and file paths are removed automatically. Read it before you share it.</footer>
</main></body></html>
`;
}

module.exports = { buildRuleStories, ruleEvents, storyFor, scrub, renderReplay };
