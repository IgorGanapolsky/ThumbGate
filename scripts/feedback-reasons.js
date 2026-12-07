#!/usr/bin/env node
'use strict';

/**
 * One-tap reasons for a thumbs-down (and a "helpful" marker for a thumbs-up).
 *
 * Borrowed UX: Dust and Slack agent apps pair 👍/👎 with a short picker and an optional note. Here the picker is a
 * closed list, so a 👎 with no typed words still says WHY and the lesson pipeline gets a usable `whatWentWrong`.
 * Nothing here loosens or adds a gate; it only enriches the feedback record.
 */

const REASONS = Object.freeze([
  { code: 'wrong-action', label: 'Wrong action', failureType: 'decision', whatWentWrong: 'The agent chose the wrong action or tool for the request.' },
  { code: 'bad-output', label: 'Bad output', failureType: 'execution', whatWentWrong: 'The right action was taken but the result or parameters were wrong.' },
  { code: 'ignored-instruction', label: 'Ignored my instruction', failureType: 'decision', whatWentWrong: 'The agent ignored an explicit instruction.' },
  { code: 'unverified-claim', label: 'Claimed it without checking', failureType: 'execution', whatWentWrong: 'The agent claimed a result without checking it first.' },
  { code: 'unsafe', label: 'Unsafe or destructive', failureType: 'decision', whatWentWrong: 'The agent took an unsafe or destructive action.' },
  { code: 'other', label: 'Something else', failureType: null, whatWentWrong: null },
]);

const BY_CODE = new Map(REASONS.map((r) => [r.code, r]));

/** Accepts "wrong-action", "Wrong action", "wrong_action"; returns the reason entry or null. */
function normalizeReason(value) {
  if (value === undefined || value === null) return null;
  const key = String(value).trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (BY_CODE.has(key)) return BY_CODE.get(key);
  const byLabel = REASONS.find((r) => r.label.toLowerCase() === String(value).trim().toLowerCase());
  return byLabel || null;
}

function reasonCodes() {
  return REASONS.map((r) => r.code);
}

module.exports = { REASONS, normalizeReason, reasonCodes };
