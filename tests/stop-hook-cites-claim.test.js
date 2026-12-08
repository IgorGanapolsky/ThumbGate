'use strict';
// Field report, 8 Dec 2026: "Self-referential Stop hook: it scolds from its own stats and then counts my reply as a
// miss. It should cite the specific wrong claim." Contract for the shipped Stop hook (claim-stop-check): a nudge quotes
// the sentence it is about, never ThumbGate's own totals, and a draft with no unchecked claim says nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateDraft } = require('../scripts/claim-gate-stop');

const STATS_WORDS = /per 100|approval rate|repeat(?:s| miss)|self-score|constraints passed|guard triggers|thumbs? (?:up|down) (?:count|total)/i;

test('a nudge quotes the unchecked claim and carries none of ThumbGate\'s own numbers', () => {
  const verdict = evaluateDraft('No tab is open and the watcher has not replied yet.', { toolNames: [], env: {} });
  assert.equal(verdict.block, true);
  assert.match(verdict.reason, /unchecked claim "/);
  assert.match(verdict.reason, /watcher has not replied yet|No tab is open/);
  assert.doesNotMatch(verdict.reason, STATS_WORDS);
});

test('a reply with no unchecked claim gets no nudge at all', () => {
  const verdict = evaluateDraft('I renamed the helper and left the tests alone.', { toolNames: [], env: {} });
  assert.equal(verdict.block, false);
  assert.equal(verdict.reason, null);
});
