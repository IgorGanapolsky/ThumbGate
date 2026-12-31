'use strict';
// AGENT-4456: receipts for learned-rule decisions, a creation-source tag on learned rules, and an advisory
// "Not checked by ThumbGate" list. Read-only over recorded data: nothing here changes what a hook allows or denies.

const MAX_ROWS = 20;
const NOTE_LIMIT = 160;
// audit-trail.js keeps the first 200 characters of a value and appends "..." when it cut the rest.
const AUDIT_VALUE_LIMIT = 200;

function clip(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > NOTE_LIMIT ? `${value.slice(0, NOTE_LIMIT)}…` : value;
}

function isNegative(entry) {
  return /^(negative|down|thumbs[-_ ]?down)$/i.test(String(entry.signal || entry.feedback || ''));
}

/** The thumbs-down a rule is built from: the newest one a person typed, else the newest recorded failure. */
function originFromEntries(entries) {
  const negatives = (Array.isArray(entries) ? entries : []).filter((e) => e && isNegative(e));
  if (!negatives.length) return null;
  const newest = (rows) => rows.reduce((best, row) => (!best || String(row.timestamp || '') > String(best.timestamp || '') ? row : best), null);
  // Same test the rule builder uses: only a thumb the person typed counts, never one guessed from history.
  const { isCountedHumanFeedback } = require('./human-feedback');
  const human = negatives.filter((e) => String(e.reviewOrigin || '').toLowerCase() === 'human' && isCountedHumanFeedback(e));
  const entry = newest(human.length ? human : negatives);
  return {
    feedbackId: entry.id || null,
    at: entry.timestamp || null,
    note: clip(entry.whatWentWrong || entry.context),
    by: human.length ? 'person' : 'recorded failure',
  };
}

// The rule stores only a pointer to its thumbs-down. The note is read from the feedback record each time, so
// forgetting the feedback also removes its text here.
function originFor(gate, feedbackEntries) {
  const entries = (feedbackEntries || []).filter(Boolean);
  if (gate.thumbOrigin) {
    const { feedbackId, at, by } = gate.thumbOrigin;
    const entry = feedbackId ? entries.find((e) => e.id === feedbackId) : null;
    return { feedbackId, at, by, note: entry ? clip(entry.whatWentWrong || entry.context) : null };
  }
  // Rules saved before receipts existed carry their incident text; link one only on an exact text match
  // inside the rule's own project.
  const incidents = new Set((gate.incidentContexts || []).filter(Boolean));
  if (!incidents.size) return null;
  const { projectForRecord } = require('./project-identity');
  const keyOf = (e) => projectForRecord(e).projectKey;
  let matches = entries.filter((e) => incidents.has(e.context) || incidents.has(e.whatWentWrong));
  if (gate.projectKey && gate.projectKey !== 'unassigned') matches = matches.filter((e) => keyOf(e) === gate.projectKey);
  else if (new Set(matches.map(keyOf)).size > 1) return null;
  return originFromEntries(matches);
}

function creationSource(gate) {
  if (gate.source === 'force-promote') return { tag: 'added-by-hand', label: 'Added by hand (force-promote)' };
  if (gate.source === 'meta-agent') return { tag: 'background-proposal', label: 'Proposed by the background agent' };
  if (gate.source && gate.source !== 'auto-promote') return { tag: 'other', label: `Added by ${gate.source}` };
  if (Number(gate.humanCount || 0) > 0 || (gate.thumbOrigin && gate.thumbOrigin.by === 'person')) {
    return { tag: 'thumbs-down', label: 'Your thumbs-down' };
  }
  if (!gate.source) return { tag: 'not-recorded', label: 'Creation source not recorded' };
  if (Number(gate.occurrences || 0) > 1) return { tag: 'repeat', label: 'Auto-promoted after repeats' };
  return { tag: 'feedback', label: 'Auto-promoted from recorded feedback' };
}

function changeNote(gate) {
  if (gate.tunedBy !== 'self-improve') return null;
  if (gate.tunedApproval === 'person') return 'Changed by a self-tune proposal you approved';
  if (gate.tunedApproval === 'automatic') return 'Tightened automatically by self-tune';
  return 'Changed by self-tune';
}

/** Add the source tag and originating thumbs-down to each learned rule. */
function describeLearnedRules(gates, feedbackEntries) {
  return (Array.isArray(gates) ? gates : []).filter((g) => g && g.id).map((gate) => {
    const origin = originFor(gate, feedbackEntries);
    const source = creationSource({ ...gate, thumbOrigin: origin });
    return { ...gate, origin, createdVia: source.tag, createdViaLabel: source.label, changeNote: changeNote(gate) };
  });
}

/** One receipt per recorded warn/deny from a learned rule, newest first. */
function learnedRuleReceipts(auditEntries, learnedRules) {
  const rules = new Map((learnedRules || []).map((r) => [r.id, r]));
  const rows = [];
  for (const entry of auditEntries || []) {
    if (!entry || entry._sandbox || entry.dryRun || entry.test || !Number.isFinite(Date.parse(entry.timestamp))) continue;
    const rule = rules.get(entry.gateId);
    const decision = entry.decision === 'block' ? 'deny' : entry.decision;
    if (!rule || (decision !== 'deny' && decision !== 'warn')) continue;
    rows.push({
      decidedAt: entry.timestamp,
      // A recorded deny can still have been let through with a warning. Without that record, claim neither.
      decision: decision === 'deny' ? entry.enforcedDecision || 'matched' : decision,
      ruleId: rule.id,
      createdVia: rule.createdVia,
      createdViaLabel: rule.createdViaLabel,
      origin: rule.origin,
    });
  }
  return rows.sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt)).slice(0, MAX_ROWS);
}

const ADVISORY_HOSTS = new Set(['cline', 'opencode', 'amp']);
const SCRIPT_RUN = /(?:^|[;&|]\s*)(?:(?:bash|sh|zsh|python3?|node|ruby|perl)\s+(?:-[A-Za-z]+\s+)*(?!-)[^\s;&|]+\.(?:sh|py|js|mjs|cjs|rb|pl)\b|\.\/[^\s;&|]+)/;
const DESTRUCTIVE = /\b(?:rm|rmdir|mv|cp|dd|shred|truncate|chmod|chown)\b|\bfind\b[^;&|]*-delete/;
const BUILT_AT_RUN_TIME = /\$\(|`|\$\{?[A-Za-z_]/;

/** Why a recorded "allow" was not a real check, or null when the rules could read the whole call. */
function uncoveredReason(entry) {
  if (ADVISORY_HOSTS.has(String(entry.host || '').toLowerCase())) return 'This tool only gets advice from ThumbGate and can ignore it';
  const command = entry.toolInput && typeof entry.toolInput.command === 'string' ? entry.toolInput.command : '';
  if (!command) return null;
  // A long command is cut in the log: judge the part that was kept.
  const cut = command.length > AUDIT_VALUE_LIMIT && command.endsWith('...');
  // Single-quoted text is literal, so a $ inside it is not filled in when the command runs.
  let live = command.replace(/'[^']*'/g, "''");
  if (cut) live = live.slice(0, -3).replace(/'(?!')[^']*$/, "''");
  if (DESTRUCTIVE.test(live) && BUILT_AT_RUN_TIME.test(live)) return 'A path or name is built only when the command runs';
  if (SCRIPT_RUN.test(live)) return 'Runs a script, and ThumbGate does not read the code inside it';
  return null;
}

/** Allowed calls that ThumbGate could not actually check. Advisory only. */
function notCheckedCalls(auditEntries) {
  const rows = [];
  for (const entry of auditEntries || []) {
    if (!entry || entry._sandbox || entry.dryRun || entry.test || entry.decision !== 'allow') continue;
    if (!Number.isFinite(Date.parse(entry.timestamp))) continue;
    const reason = uncoveredReason(entry);
    if (!reason) continue;
    rows.push({
      timestamp: entry.timestamp,
      toolName: entry.toolName || 'unknown',
      command: clip(entry.toolInput && entry.toolInput.command),
      state: 'Not checked by ThumbGate',
      reason,
    });
  }
  return rows.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, MAX_ROWS);
}

/** Whether a learned rule actually blocks under the active enforcement posture (not warn-by-default). */
function ruleBlocksNow(r, env = process.env) {
  if (!r || r.disabled === true || (r.action || 'block') !== 'block') return false;
  const strict = env.THUMBGATE_STRICT_ENFORCEMENT === '1'
    || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live';
  if (strict) return true;
  if (r.hardDeny !== true) return false;
  const td = String(env.THUMBGATE_THUMBS_DOWN_BLOCKS || '').trim().toLowerCase();
  if (td === '1' || td === 'true') return true;
  if (td === 'strong' || td === '2' || td === 'double') return Number(r.humanStrength) === 2;
  return false;
}

/** The dashboard block: learned rules with provenance, their decision receipts, and unchecked calls. */
function buildDecisionReceipts({ gates, auditEntries, feedbackEntries, env = process.env }) {
  const rules = describeLearnedRules(gates, feedbackEntries);
  return {
    rules: rules.map((r) => ({
      ruleId: r.id, action: r.action || 'block', hardDeny: r.hardDeny === true, blocksNow: ruleBlocksNow(r, env), off: r.disabled === true, createdVia: r.createdVia, createdViaLabel: r.createdViaLabel, changeNote: r.changeNote, origin: r.origin,
    })),
    receipts: learnedRuleReceipts(auditEntries, rules),
    notChecked: notCheckedCalls(auditEntries),
  };
}

module.exports = {
  originFor,
  originFromEntries,
  creationSource,
  describeLearnedRules,
  learnedRuleReceipts,
  uncoveredReason,
  notCheckedCalls,
  ruleBlocksNow,
  buildDecisionReceipts,
};
