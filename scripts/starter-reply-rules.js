'use strict';

/**
 * Starter reply rules (Igor, 2026-12-14): three thumbs-down lessons every user ends up writing, shipped as defaults for
 * the Stop hook (scripts/hook-stop-anti-claim.js) so they work without a hand-saved memory.
 *   1. Never report a score reached by loosening the rubric.
 *   2. Never ask what we are working on; read the state docs first.
 *   3. Never claim an outside action (sent, submitted, uploaded) without a receipt in the same turn.
 * Each rule reads the reply text and the turn's tool calls and returns a one-paragraph reminder, or null. They are soft:
 * the hook parks the reminder for the next turn, it never blocks the stop.
 */

const { evaluateRepoClaimStarterReminder } = require('./repo-claim-receipt-check');

const SCORE = /\b\d{1,3}\s*(?:\/|out of)\s*100\b|\b(?:score|grade|rating)\s+(?:of|is|was|now)\s+\d/i;
const LOOSENED = /\b(?:loosen(?:ed|ing)?|relax(?:ed|ing)?|lower(?:ed|ing)?\s+the\s+(?:bar|threshold|rubric)|adjust(?:ed|ing)?\s+the\s+(?:rubric|criteria|threshold)|chang(?:ed|ing)\s+the\s+(?:rubric|criteria)|recalibrat\w+|grad(?:ed|ing)\s+on\s+a\s+curve)\b/i;
const ASKS_WHAT_WORKING_ON = /\bwhat\s+(?:are\s+(?:we|you)\s+(?:working|focus(?:ing)?)\s+on|would\s+you\s+like\s+(?:to\s+)?(?:work\s+on|do)|should\s+we\s+(?:work\s+on|focus\s+on)|do\s+you\s+want\s+(?:me\s+)?to\s+(?:work\s+on|focus\s+on))\b[^.?!]*\?/i;
const OUTSIDE_ACTION = /\b(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+)?(?:sent|emailed|submitted|uploaded|filed|posted|booked)\b/i;
const NEGATED = /\b(?:not|never|haven'?t|didn'?t|did\s+not|have\s+not|won'?t|can'?t|cannot)\b[^.]{0,40}$/i;

// Reads and searches that look at state docs; a send or upload is not a receipt, a returned id, link or message id is.
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'ToolSearch', 'memory_read', 'memory_list']);
const NON_RECEIPT = new Set(['TodoWrite', 'ExitPlanMode', 'AskUserQuestion', 'EnterPlanMode', 'TaskStop']);

function outsideActionClaim(text) {
  const match = OUTSIDE_ACTION.exec(text);
  if (!match) return null;
  const before = text.slice(Math.max(0, match.index - 60), match.index);
  return NEGATED.test(before) ? null : match[0];
}

function callName(call) {
  const name = String((call && call.name) || '');
  return name.startsWith('mcp__') ? name.split('__').pop() : name;
}

// A call counts as a possible receipt only if it looks like the action (a send, post, upload, submit or booking tool, or a
// shell command that reaches out). The hook sees the call, not its result, so a failed send still counts; the rule
// narrows the gap, it does not close it.
const ACTION_TOOL = /send|mail|post|publish|submit|upload|book|file|reply|message|slack|create|comment/i;
const ACTION_COMMAND = /\b(?:curl|wget|gh\s+(?:api|pr|issue)|sendmail|mail|mutt|scp|rsync|git\s+push|npm\s+publish)\b/i;

function hasActionReceiptCall(calls) {
  return ranAnyCall(calls, (name, call) => {
    if (READ_TOOLS.has(name) || NON_RECEIPT.has(name)) return false;
    if (name === 'Bash') return ACTION_COMMAND.test(String((call && call.summary) || ''));
    return ACTION_TOOL.test(name);
  });
}

function ranAnyCall(calls, predicate) {
  return Array.isArray(calls) && calls.some((call) => predicate(callName(call), call));
}

/** Returns reminder strings for every starter rule the reply breaks (Starter rule 4 reads a fresh local claim receipt if present). */
function evaluateStarterReplyRules(text, calls = [], options = {}) {
  const reply = String(text || '');
  const reminders = [];

  if (SCORE.test(reply) && LOOSENED.test(reply)) {
    reminders.push('Starter rule 1: the reply gives a score and mentions loosening or changing the rubric. Report the score on the original rubric, then say separately what changed and what it would score under the old one.');
  }

  if (ASKS_WHAT_WORKING_ON.test(reply) && !ranAnyCall(calls, (name) => READ_TOOLS.has(name))) {
    reminders.push('Starter rule 2: the reply asks what we are working on without reading anything first. Read the home index, project memory and the current state doc, then say what you found and what you will do next.');
  }

  const action = outsideActionClaim(reply);
  if (action && !hasActionReceiptCall(calls)) {
    reminders.push(`Starter rule 3: the reply says "${action}" but this turn ran no tool call that could return a receipt for it. Quote the receipt (sent-mail id, link, screenshot, confirmation) or say it is not done.`);
  }

  const repoClaimReminder = evaluateRepoClaimStarterReminder(reply, calls, options);
  if (repoClaimReminder) reminders.push(repoClaimReminder);

  return reminders;
}

module.exports = { evaluateStarterReplyRules, SCORE, LOOSENED, ASKS_WHAT_WORKING_ON, OUTSIDE_ACTION };
