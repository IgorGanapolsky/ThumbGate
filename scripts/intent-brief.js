'use strict';
/**
 * Articulation-gap intake (Miessler-inspired, original implementation).
 * Free-form context -> structured intent brief -> human confirm -> DRAFT gate policy.
 * Deterministic, local, no LLM, no network. Unknowns stay unknown (gaps[]),
 * never invented. Draft policy is inert until a human confirms the brief.
 */
const REDACTIONS = [
  [/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{8,}\b/g, '[REDACTED_KEY]'],
  [/\b(sk-ant|sk-proj|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer [REDACTED]'],
  [/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]'],
  [/[\w.+-]+@[\w-]+\.[\w.]+/g, '[REDACTED_EMAIL]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[REDACTED_NUMBER]'],
  [/\+?1?[-. ]?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/g, '[REDACTED_PHONE]'],
];
function redact(text) {
  let out = String(text || ''), count = 0;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, (...a) => { count++; return rep.replace('$1', a[1] || ''); });
  return { text: out, redactions: count };
}
const pick = (lines, re) => lines.filter(l => re.test(l)).map(l => l.replace(/^[-*\s]*(goal|constraint|forbidden|never|success|escalat\w*|approv\w*|budget|money)\s*[:\-]\s*/i, '').trim()).filter(Boolean);
function parseIntentBrief(raw) {
  const { text, redactions } = redact(raw);
  const lines = text.split(/\n|(?<=[.;])\s+/).map(s => s.trim()).filter(Boolean);
  const money = [...text.matchAll(/\$\s?([\d,]+(?:\.\d{2})?)/g)].map(m => Number(m[1].replace(/,/g, '')));
  const brief = {
    version: '1.0.0', status: 'draft-unconfirmed', redactions,
    goal: pick(lines, /^(goal|we want|i want|objective)\b/i)[0] || null,
    constraints: pick(lines, /constraint|only |must |deadline|by (mon|tue|wed|thu|fri|sat|sun|\d)/i),
    moneyLimits: { amountsMentionedUSD: money, maxSpendUSD: /no spend|zero spend|\$0\b/i.test(text) ? 0 : (money.length ? Math.min(...money) : null) },
    approvalTriggers: pick(lines, /approv|ask (me|first)|sign[- ]?off|confirm before/i),
    forbidden: pick(lines, /forbidden|never|do not|don't|no (prod|production|delet|force|spend|email)/i),
    escalation: pick(lines, /escalat|if blocked|when stuck|page |alert /i),
    success: pick(lines, /success|done when|acceptance|ship when/i),
  };
  brief.gaps = ['goal','constraints','approvalTriggers','forbidden','escalation','success']
    .filter(k => !brief[k] || (Array.isArray(brief[k]) && !brief[k].length));
  if (brief.moneyLimits.maxSpendUSD === null) brief.gaps.push('moneyLimits');
  brief.questions = brief.gaps.map(g => `What is the ${g}? (not stated — do not guess)`);
  return brief;
}
function confirmBrief(brief, confirmedBy) {
  if (!confirmedBy || typeof confirmedBy !== 'string') throw new Error('human confirm requires confirmedBy');
  if (brief.gaps && brief.gaps.length) throw new Error(`cannot confirm: unresolved gaps ${brief.gaps.join(',')}`);
  return { ...brief, status: 'confirmed', confirmedBy, confirmedAt: new Date().toISOString() };
}
function draftGatePolicy(brief) {
  if (brief.status !== 'confirmed') throw new Error('draft policy requires human-confirmed brief');
  return {
    version: '1.0.0', status: 'draft-inert', sourceGoal: brief.goal,
    rules: [
      ...brief.forbidden.map(f => ({ action: 'deny', match: f, reason: 'forbidden in confirmed intent brief' })),
      { action: 'require-approval', when: `spend > $${brief.moneyLimits.maxSpendUSD}`, triggers: brief.approvalTriggers },
      { action: 'escalate', when: 'blocked or ambiguous', route: brief.escalation },
      { action: 'allow', when: 'within constraints', constraints: brief.constraints, success: brief.success },
    ],
    activation: 'human must review + install; this draft enforces nothing by itself',
  };
}
module.exports = { redact, parseIntentBrief, confirmBrief, draftGatePolicy };
