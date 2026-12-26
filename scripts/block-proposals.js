'use strict';

// A lesson that comes back is advice that did not work. Field report, 9 Dec 2026: a thumbs-down came back as "advice
// only, blocks nothing" although the same mistake had been thumbed down before. When a lesson is seen a second time
// and nothing blocks it, ThumbGate now writes a block PROPOSAL: the exact gate it would create, for the person's yes.
// It never creates the gate itself (a block changes what the agent may do); the yes is the command in the message.
const fs = require('node:fs');
const path = require('node:path');

const REPEAT_PROPOSE_MIN = 2;
const FILE = 'block-proposals.json';
const KEEP = 100;

// One literal argument for a POSIX shell: nothing inside single quotes is expanded, so a $(...) in the command stays text.
function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

function read(feedbackDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(feedbackDir, FILE), 'utf8'));
    return { proposals: Array.isArray(data.proposals) ? data.proposals : [] };
  } catch { return { proposals: [] }; }
}

function write(feedbackDir, data) {
  fs.mkdirSync(feedbackDir, { recursive: true });
  const file = path.join(feedbackDir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ proposals: data.proposals.slice(0, KEEP) }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** The action this lesson was about, in the form force-gate accepts: a command, or text naming a known tool surface. */
function actionFor(event) {
  const gates = require('./auto-promote-gates');
  const text = [event.failedCommand, event.lastAction && event.lastAction.command, event.context, event.whatWentWrong].filter(Boolean).join('\n');
  let executable = gates.extractExecutableAction(event);
  if (executable && gates.isInertProsePattern(gates.contextToPattern(executable))) executable = null;
  const surface = gates.deriveSurfacePattern(text);
  const condition = gates.repeatAfterDeny.conditionFor(text);
  if (executable) return { context: executable, kind: 'command' };
  if (surface || condition) return { context: String(event.context || event.whatWentWrong || '').slice(0, 200), kind: surface ? 'surface' : 'condition' };
  return null;
}

function gateIsBlocking(feedbackDir, context) {
  try {
    const gates = require('./auto-promote-gates');
    const data = gates.loadAutoGates({ feedbackDir });
    const pattern = gates.contextToPattern(context);
    return (data.gates || []).some((g) => g && g.action === 'block' && g.pattern === pattern);
  } catch { return false; }
}

/**
 * @param {{lesson: object, feedbackEvent: object, feedbackDir: string, now?: Date}} args
 * @returns {object|null} the proposal (new or already open), or null when the lesson has not repeated or is already blocked
 */
function proposeBlock({ lesson, feedbackEvent, feedbackDir, now = new Date() }) {
  const occurrences = Number(lesson && lesson.occurrences) || 1;
  // Only a mistake can be blocked: two thumbs-up on `npm test` are praise for it, not a reason to forbid it.
  const negative = feedbackEvent && /^(?:negative|down|thumbs_down)/i.test(String(feedbackEvent.signal || ''));
  if (!lesson || !lesson.id || !feedbackEvent || !negative || occurrences < REPEAT_PROPOSE_MIN) return null;
  const data = read(feedbackDir);
  const open = data.proposals.find((p) => p.lessonId === lesson.id && p.status !== 'declined');
  if (open && open.status !== 'needs-action') {
    if (open.occurrences !== occurrences) { open.occurrences = occurrences; open.lastSeenAt = now.toISOString(); write(feedbackDir, data); }
    return open;
  }
  const action = actionFor(feedbackEvent);
  const base = {
    id: `bp_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    lessonId: lesson.id,
    occurrences,
    createdAt: now.toISOString(),
    lastSeenAt: now.toISOString(),
    lesson: String(lesson.title || feedbackEvent.whatWentWrong || '').slice(0, 200),
  };
  let proposal;
  if (!action) {
    proposal = {
      ...base,
      status: 'needs-action',
      message: `This lesson has now come up ${occurrences} times and still only advises. A block needs the command or tool call it is about: run it again with --failed-command, or name the command, and ThumbGate will propose the block.`,
    };
  } else if (gateIsBlocking(feedbackDir, action.context)) {
    return null;
  } else {
    const gates = require('./auto-promote-gates');
    // A surface or condition proposal is about a kind of tool call, never about the words of the lesson: showing the
    // lesson's sentence as the pattern would read as "block any post that contains this wording" (26 Dec 2026).
    const pattern = action.kind === 'command'
      ? (gates.contextToPattern(action.context) || null)
      : (action.kind === 'surface' ? gates.deriveSurfacePattern(action.context) : null);
    const approveCommand = `npx thumbgate force-gate ${shellQuote(action.context)}`;
    proposal = {
      ...base,
      status: 'proposed',
      kind: action.kind,
      context: action.context,
      pattern,
      approveCommand,
      message: `This lesson has now come up ${occurrences} times and still only advises. Proposed block on ${JSON.stringify(action.context.slice(0, 80))}. To turn it on, the person says yes and the agent runs: ${approveCommand}`,
    };
  }
  // A lesson that was waiting for an action keeps its id and its first-seen time once an action arrives.
  if (open) { proposal.id = open.id; proposal.createdAt = open.createdAt; data.proposals[data.proposals.indexOf(open)] = proposal; } else data.proposals.unshift(proposal);
  write(feedbackDir, data);
  return proposal;
}

function listProposals(feedbackDir, { status } = {}) {
  return read(feedbackDir).proposals.filter((p) => !status || p.status === status);
}

module.exports = { REPEAT_PROPOSE_MIN, proposeBlock, listProposals, actionFor };
