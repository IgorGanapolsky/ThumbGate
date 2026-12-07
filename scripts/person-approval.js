'use strict';

/**
 * The person's own approval for a protected-file change, typed in chat: `approve .claude/settings.json` or
 * `approve src/billing/*.js, config/gates/*.json — rotating the key`. Only the prompt hook calls this, so only the
 * person can grant it. The approve_protected_action MCP tool stays an agent tool, and Claude Code's auto mode rightly
 * refuses an agent approving its own protected edit (2026-11-30 field report), so this is the unlock that works there.
 */
const APPROVE_RE = /^\s*(?:thumbgate\s+)?approve\s+(?:protected\s+)?(?:(?:edits?|changes?)\s+(?:to|of|in)\s+)?(.+?)\s*(?:(?:—|–|--|\s-\s|:)\s*(.*))?$/i;
const PATHLIKE_RE = /^(?:~\/|\.{0,2}\/)?[\w.*?\-[\]{}@+]+(?:\/[\w.*?\-[\]{}@+]+)*\/?$/;
const MAX_GLOBS = 8;
const PERSON_APPROVAL_TTL_MS = 60 * 60 * 1000;

// Project thread sessions deliver the person's message wrapped as <wake ...><project><thread><message from="human"
// trust="principal" ...>TEXT</message>...</wake>. Only that exact shape, opening the prompt, counts as the person: a
// relay, a system note or any other source never opens with a wake, and a body holding markup is not taken.
const WAKE_HUMAN_RE = /^\s*<wake\b[^>]*>\s*<project\b[^>]*>\s*<thread\b[^>]*>\s*<message\b([^>]*)>([^<]*)<\/message>/i;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

function unwrapHumanPrompt(prompt) {
  const m = WAKE_HUMAN_RE.exec(String(prompt || ''));
  if (!m || !/\bfrom="human"/.test(m[1]) || !/\btrust="principal"/.test(m[1])) return prompt;
  return m[2].replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (e) => ENTITIES[e]).trim();
}

/** True when every target is a bounded, path-shaped glob and none is a blanket grant. */
function validTargets(globs) {
  if (!Array.isArray(globs) || !globs.length || globs.length > MAX_GLOBS) return false;
  // Each target must look like a path (has a / . or *), so "approve it" or "approve the plan" grants nothing.
  if (!globs.every((g) => typeof g === 'string' && PATHLIKE_RE.test(g) && /[./*]/.test(g) && !g.split('/').includes('..'))) return false;
  // Never a blanket grant, judged after the same normalization the gate applies (`./**` is `**`).
  const normalized = globs.map((g) => g.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, ''));
  return !normalized.some((g) => !g || /^[*/]+$/.test(g));
}

/** @returns {{pathGlobs: string[], note: string}|null} */
function parseApproval(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.includes('\n') || text.length > 400) return null;
  const m = APPROVE_RE.exec(text);
  if (!m) return null;
  const globs = m[1].split(/\s*,\s*|\s+and\s+/).map((g) => g.trim().replace(/^[`'"]|[`'"]$/g, '')).filter(Boolean);
  if (!validTargets(globs)) return null;
  return { pathGlobs: globs, note: (m[2] || '').trim().slice(0, 200) };
}

// A bare "approve" (or "approve it", "yes, approve") right after a refusal approves the file that refusal named.
const LOOSE_APPROVE_RE = /^\s*(?:(?:yes|yep|ok|okay|sure|please)[,.!]?\s+)*(?:go ahead and\s+)?approved?(?:\s+(?:it|that|this|those|the (?:edit|change|file)s?|this (?:edit|change)))?\s*[.!]?\s*$/i;

function parseLooseApproval(prompt, lastDenial) {
  const text = String(prompt || '');
  if (text.length > 80 || !LOOSE_APPROVE_RE.test(text)) return null;
  const files = lastDenial && Array.isArray(lastDenial.files) ? lastDenial.files : [];
  return validTargets(files) ? { pathGlobs: files, note: 'after a refusal', approvalSession: lastDenial.approvalSession || undefined } : null;
}

function grantFromPrompt(rawPrompt, { approveProtectedAction, lastDenial, consumeDenial, now = Date.now() } = {}) {
  const prompt = unwrapHumanPrompt(rawPrompt);
  const parsed = parseApproval(prompt) || parseLooseApproval(prompt, typeof lastDenial === 'function' ? lastDenial() : lastDenial);
  if (!parsed || typeof approveProtectedAction !== 'function') return null;
  if (typeof consumeDenial === 'function') consumeDenial();
  const entry = approveProtectedAction({
    pathGlobs: parsed.pathGlobs,
    reason: `Approved by the person in chat${parsed.note ? `: ${parsed.note}` : ''}`,
    evidence: `person-prompt: ${String(prompt).trim().slice(0, 200)}`,
    ttlMs: PERSON_APPROVAL_TTL_MS,
    sessionId: parsed.approvalSession,
  });
  const until = new Date((entry && entry.expiresAt) || now + PERSON_APPROVAL_TTL_MS);
  return {
    entry,
    message: `ThumbGate: the person approved protected edits to ${parsed.pathGlobs.join(', ')} until ${until.toISOString().slice(11, 16)} UTC. Go ahead with that change only.`,
  };
}

module.exports = { unwrapHumanPrompt, parseApproval, parseLooseApproval, validTargets, grantFromPrompt, PERSON_APPROVAL_TTL_MS };
