'use strict';
/**
 * Thumb approval + batch digest (Karan Duet steal, 2026-12-20).
 * Low-risk read/test actions pass silently. High-blast-radius mutations are
 * held in a queue and surfaced as a batch digest (max 5) with context, so a
 * human on mobile makes 1-tap thumb decisions instead of fielding pings.
 * A thumbs-down (or edit) proposes a deterministic rule; it never activates
 * a rule by itself — human confirmation is required.
 */

const HIGH_BLAST = [
  /\brm\s+-rf\b/, /\bgit\s+push\b.*--force/, /\bterraform\s+(destroy|apply)\b/,
  /\bDROP\s+(TABLE|DATABASE)\b/i, /\bDELETE\s+FROM\b/i, /\bkubectl\s+delete\b/,
  /\baws\s+\w+\s+(delete|terminate|remove)/, /\b(send|email|post|publish|deploy|merge|pay|charge|refund)\b/i,
  /\.env\b/, /\bsecret/i, /\bprod(uction)?\b/i,
];
const LOW_RISK = [
  /^(ls|cat|head|tail|grep|rg|find|pwd|echo|git\s+(status|diff|log|show))\b/,
  /\b(npm|yarn|pnpm)\s+(test|run\s+test|run\s+lint)\b/, /\bpytest\b/, /\bnode\s+--test\b/,
];

function classifyAction(action) {
  const text = `${action.tool || ''} ${action.command || ''} ${action.summary || ''}`;
  if (HIGH_BLAST.some((re) => re.test(text))) return 'hold';
  if (LOW_RISK.some((re) => re.test(text.trim()))) return 'auto-pass';
  return 'hold'; // unknown defaults to hold, never silent-pass
}

/** Context completeness 0..1 — digest items should ship ~80% complete. */
function contextScore(action) {
  const fields = ['summary', 'command', 'repo', 'diff', 'reason', 'rollback'];
  const present = fields.filter((f) => action[f] && String(action[f]).trim()).length;
  return present / fields.length;
}

function buildDigest(actions, maxItems = 5) {
  const held = actions.filter((a) => classifyAction(a) === 'hold');
  const passed = actions.filter((a) => classifyAction(a) === 'auto-pass');
  const items = held
    .map((a) => ({ ...a, contextScore: contextScore(a) }))
    .sort((x, y) => y.contextScore - x.contextScore)
    .slice(0, maxItems);
  return {
    autoPassed: passed.length,
    heldTotal: held.length,
    items,
    overflow: Math.max(0, held.length - items.length),
    ready: items.every((i) => i.contextScore >= 0.8),
  };
}

/** Thumbs-down/edit -> proposed deterministic rule (inert until confirmed). */
function proposeRuleFromThumb(action, thumb) {
  if (!thumb || (thumb.verdict !== 'down' && !thumb.edit)) return null;
  const pattern = (action.command || action.summary || '').trim().split(/\s+/).slice(0, 3).join(' ');
  if (!pattern) return null;
  return {
    status: 'proposed', // never 'active' without confirmRule()
    match: pattern,
    decision: 'require-approval',
    reason: thumb.reason || thumb.edit || 'thumbed down by operator',
    sourceActionId: action.id || null,
    constraintLine: `Never run \`${pattern} …\` without explicit human approval.`,
  };
}

function confirmRule(rule, confirmedBy) {
  if (!rule || rule.status !== 'proposed') throw new Error('only a proposed rule can be confirmed');
  if (!confirmedBy) throw new Error('confirmedBy is required');
  return { ...rule, status: 'active', confirmedBy };
}

module.exports = { classifyAction, contextScore, buildDigest, proposeRuleFromThumb, confirmRule };
