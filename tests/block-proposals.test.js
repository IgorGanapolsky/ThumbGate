'use strict';

// Field report, 9 Dec 2026: "advice only, blocks nothing" came back on a lesson that had already come up before.
// A lesson seen a second time, with nothing blocking it, now gets a block proposal for the person's yes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { proposeBlock, listProposals } = require('../scripts/block-proposals');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'block-prop-'));
const event = (over = {}) => ({ id: 'fb_1', signal: 'negative', context: 'ran terraform destroy on production', failedCommand: 'terraform destroy -auto-approve', whatWentWrong: 'ran terraform destroy on production', ...over });

test('a first sighting proposes nothing', () => {
  assert.equal(proposeBlock({ lesson: { id: 'l1', occurrences: 1 }, feedbackEvent: event(), feedbackDir: dir() }), null);
});

test('a lesson seen twice with a recorded command gets a block proposal with the exact yes-command', () => {
  const feedbackDir = dir();
  const proposal = proposeBlock({ lesson: { id: 'l1', title: 'MISTAKE: terraform destroy on production', occurrences: 2 }, feedbackEvent: event(), feedbackDir });
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.kind, 'command');
  assert.equal(proposal.approveCommand, "npx thumbgate force-gate 'terraform destroy -auto-approve'");
  assert.match(proposal.message, /come up 2 times/);
  assert.equal(listProposals(feedbackDir, { status: 'proposed' }).length, 1);
});

test('the yes-command is one literal shell argument: a substitution in the command stays text', () => {
  const proposal = proposeBlock({ lesson: { id: 'l9', occurrences: 2 }, feedbackEvent: event({ failedCommand: "echo $(printf REVIEW_SUBSTITUTION) 'quoted'" }), feedbackDir: dir() });
  assert.equal(proposal.approveCommand, "npx thumbgate force-gate 'echo $(printf REVIEW_SUBSTITUTION) '\\''quoted'\\'''");
  const { spawnSync } = require('node:child_process');
  const echoed = spawnSync('sh', ['-c', proposal.approveCommand.replace(/^npx thumbgate force-gate /, 'printf %s ')], { encoding: 'utf8' });
  assert.equal(echoed.stdout, "echo $(printf REVIEW_SUBSTITUTION) 'quoted'");
});

test('praise is never proposed as a block', () => {
  assert.equal(proposeBlock({ lesson: { id: 'l8', occurrences: 3 }, feedbackEvent: event({ signal: 'positive', failedCommand: 'npm test' }), feedbackDir: dir() }), null);
});

test('a lesson waiting for an action is upgraded when the next sighting names one', () => {
  const feedbackDir = dir();
  const waiting = proposeBlock({ lesson: { id: 'l7', occurrences: 2 }, feedbackEvent: event({ failedCommand: undefined, context: 'the reply was too long and vague', whatWentWrong: 'the reply was too long and vague' }), feedbackDir });
  assert.equal(waiting.status, 'needs-action');
  const upgraded = proposeBlock({ lesson: { id: 'l7', occurrences: 3 }, feedbackEvent: event(), feedbackDir });
  assert.equal(upgraded.status, 'proposed');
  assert.equal(upgraded.id, waiting.id);
  assert.equal(listProposals(feedbackDir).length, 1);
});

test('the same lesson is proposed once; a later sighting only updates the count', () => {
  const feedbackDir = dir();
  const first = proposeBlock({ lesson: { id: 'l1', occurrences: 2 }, feedbackEvent: event(), feedbackDir });
  const again = proposeBlock({ lesson: { id: 'l1', occurrences: 3 }, feedbackEvent: event(), feedbackDir });
  assert.equal(again.id, first.id);
  assert.equal(again.occurrences, 3);
  assert.equal(listProposals(feedbackDir).length, 1);
});

test('a repeat with no command or tool surface says what it needs instead of inventing a block', () => {
  const proposal = proposeBlock({
    lesson: { id: 'l2', occurrences: 2 },
    feedbackEvent: event({ failedCommand: undefined, context: 'the reply was too long and vague', whatWentWrong: 'the reply was too long and vague' }),
    feedbackDir: dir(),
  });
  assert.equal(proposal.status, 'needs-action');
  assert.equal(proposal.approveCommand, undefined);
  assert.match(proposal.message, /needs the command or tool call/);
});

test('a lesson already blocked by a gate is not proposed again', () => {
  const feedbackDir = dir();
  require('../scripts/auto-promote-gates').forcePromote('terraform destroy -auto-approve', 'block', { feedbackDir, cwd: feedbackDir });
  assert.equal(proposeBlock({ lesson: { id: 'l1', occurrences: 2 }, feedbackEvent: event(), feedbackDir }), null);
});

test('through capture, the second thumbs-down on the same lesson carries the proposal', () => {
  const feedbackDir = dir();
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_NO_TELEMETRY = '1';
  try {
    const { captureFeedback } = require('../scripts/feedback-loop');
    const thumb = () => captureFeedback({
      signal: 'down', context: 'ran terraform destroy on production without asking', whatWentWrong: 'ran terraform destroy on production without asking',
      whatToChange: 'never run terraform destroy on production without the person saying yes', failedCommand: 'terraform destroy -auto-approve',
      reviewOrigin: 'automated', actor: 'agent', sessionId: `s-${Math.random()}`,
    });
    const first = thumb();
    assert.equal(first.synthesis && first.synthesis.blockProposal, undefined);
    const second = thumb();
    const proposal = second.synthesis && second.synthesis.blockProposal;
    assert.ok(proposal, 'the second sighting carries a proposal');
    assert.equal(proposal.status, 'proposed');
    const { formatCliOutput } = require('../scripts/cli-feedback');
    assert.match(formatCliOutput({ feedbackResult: second, stats: null }), /force-gate 'terraform destroy -auto-approve'/);
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; }
});
