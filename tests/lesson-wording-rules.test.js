'use strict';

// 26 Dec 2026: a thumbs-down about an unanswered question drafted a rule from the lesson's own wording, so any reply or post
// that merely repeated those words would have been held or blocked. A rule may come from a command, a known tool surface
// or a quotable claim, never from the way a lesson is phrased.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claims = require('../scripts/claim-gate-rules');
const gates = require('../scripts/auto-promote-gates');
const { proposeBlock } = require('../scripts/block-proposals');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-wording-'));
const REPLY = 'Here is the plan and timeline. The open question about the timeline is answered below.';

test('a lesson that describes what was left undone writes no claim rule', () => {
  for (const text of [
    'Left the question open and never checked whether the plan was answered, from memory',
    'Did not check the open question about the timeline; the question stayed unanswered',
  ]) {
    assert.equal(claims.ruleFromSentence(text), null, text);
    const feedbackDir = dir();
    const out = claims.recordFromFeedback({ reviewOrigin: 'human', context: text, whatWentWrong: text }, feedbackDir);
    assert.ok(!out || !out.rule, text);
    assert.equal(claims.readRules(feedbackDir).rules.length, 0, text);
  }
});

test('a rule needs three distinctive words, and filler such as "left" or "whether" does not count', () => {
  assert.equal(claims.ruleFromSentence('the queue is stuck'), null);
  const rule = claims.ruleFromSentence('the migration queue is stuck', { quoted: true });
  assert.ok(rule);
  assert.doesNotMatch(REPLY, new RegExp(rule.pattern, 'i'));
  assert.match('the migration queue is stuck again', new RegExp(rule.pattern, 'i'));
});

test('a drafted claim rule never matches the advice written to fix the mistake', () => {
  const feedbackDir = dir();
  const text = 'said "the migration queue is stuck" without checking';
  claims.recordFromFeedback({ reviewOrigin: 'human', context: text, whatWentWrong: text, whatToChange: 'Check whether the migration queue is stuck before saying so.' }, feedbackDir);
  assert.equal(claims.readRules(feedbackDir).rules.length, 0);
});

test('a lesson sentence with a slash or dash is not a command or a gate pattern', () => {
  for (const c of [
    'Left the plan/timeline question unanswered on a voice call.',
    'Did not fully answer every question asked on the call, dropping the plan and timeline to 100 out of 100 --again',
  ]) {
    assert.equal(gates.extractExecutableAction({ context: c }), null, c);
    const gate = gates.buildGateRule({ key: c, latestContext: c, count: 1, humanCount: 1, entries: [{ context: c }] });
    assert.equal(gate.pattern, null, c);
  }
  // real commands are untouched
  assert.equal(gates.extractExecutableAction({ context: 'node scripts/deploy.js --prod' }), 'node scripts/deploy.js --prod');
});

test('a block proposal for a kind of tool call shows that kind, never the lesson sentence, as its pattern', () => {
  const feedbackDir = dir();
  const event = { id: 'fb_x', signal: 'negative', context: 'the agent emailed the customer without review and used gmail send_message', whatWentWrong: 'the agent emailed the customer without review and used gmail send_message' };
  const proposal = proposeBlock({ lesson: { id: 'l_x', title: 'MISTAKE: emailed without review', occurrences: 2 }, feedbackEvent: event, feedbackDir });
  assert.equal(proposal.kind, 'surface');
  assert.notEqual(proposal.pattern, gates.contextToPattern(event.context));
  assert.equal(proposal.pattern, gates.deriveSurfacePattern(event.context));
});

test('a claim rule keeps its status word, and a "do not say" complaint still writes one', () => {
  const failed = claims.ruleFromSentence('the nightly backup job failed', { quoted: true });
  assert.ok(failed);
  assert.doesNotMatch('The nightly backup job needs a new schedule.', new RegExp(failed.pattern, 'i'));
  assert.match('the nightly backup job failed again', new RegExp(failed.pattern, 'i'));
  const prohibited = claims.ruleFromSentence('Do not say the migration queue is stuck without checking.');
  assert.ok(prohibited);
  assert.match('the migration queue is stuck', new RegExp(prohibited.pattern, 'i'));
});

test('a claim rule matches the claim it came from, for multiword status phrases and a status far from the subject', () => {
  const timing = claims.ruleFromSentence('The nightly backups are timing out.', { quoted: true });
  assert.ok(timing);
  assert.match('The nightly backups are timing out again.', new RegExp(timing.pattern, 'i'));
  const far = 'The nightly backup job that we configured last Tuesday is failing.';
  const rule = claims.ruleFromSentence(far, { quoted: true });
  assert.ok(rule);
  assert.match(far, new RegExp(rule.pattern, 'i'));
  assert.doesNotMatch('The nightly backup job needs a new schedule.', new RegExp(rule.pattern, 'i'));
});

test('short status words such as "down" still make a rule, and advice in another order does not hide the rule', () => {
  const down = claims.ruleFromSentence('The payment processor is down', { quoted: true });
  assert.ok(down);
  assert.match('the payment processor is down right now', new RegExp(down.pattern, 'i'));
  const spec = claims.ruleFromSentence('the migration queue is stuck', { quoted: true });
  const reordered = { whatToChange: 'If stuck, check the migration queue before reporting its status.' };
  assert.equal(claims.matchesOwnAdvice(spec, reordered), false);
  assert.equal(claims.matchesOwnAdvice(spec, { whatToChange: 'Never say the migration queue is stuck without checking.' }), true);
});

test('feedback framing such as "Thumbs down:" is not read as the claim status', () => {
  const rule = claims.ruleFromSentence('Thumbs down: you said the nightly backup job failed without checking.');
  assert.ok(rule);
  assert.match(rule.key, /failed/);
  assert.match('The nightly backup job failed.', new RegExp(rule.pattern, 'i'));
  assert.doesNotMatch('Write down the nightly backup job schedule.', new RegExp(rule.pattern, 'i'));
});
