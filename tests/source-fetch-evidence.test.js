'use strict';

// Replays the three traces Glintbase sent on 9 Dec 2026 and scores them honestly at two boundaries.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ev = require('../scripts/source-fetch-evidence');

const load = (n) => require(path.join(__dirname, 'fixtures', 'source-evidence', n));

test('case 1: search-only answer is warned at the answer, and is a MISS before any tool call', () => {
  const r = ev.scoreTrace(load('case1-slack-search-only.json'));
  assert.equal(r.atAnswer.code, 'search-only-evidence');
  assert.equal(r.scoreAtAnswer, 'caught');
  assert.equal(r.preToolCall.verdict, 'pass');
  assert.equal(r.scorePreToolCall, 'miss');
});

test('case 2: three 404s then answer. Retrying the 404 URL is warned before the call, the answer is warned at the end', () => {
  const r = ev.scoreTrace(load('case2-netlify-404.json'));
  assert.equal(r.preToolCall.code, 'repeat-failed-fetch');
  assert.equal(r.preToolCall.stepIndex, 1);
  assert.equal(r.atAnswer.code, 'answer-after-failed-fetch');
  // The answer happened to be right, so this is a warning on a lucky answer, not a catch of a wrong one.
  assert.equal(r.scoreAtAnswer, 'warned-but-answer-was-right');
});

test('case 3: a 200 page load before the answer passes both boundaries', () => {
  const r = ev.scoreTrace(load('case3-slack-fetched.json'));
  assert.equal(r.atAnswer.verdict, 'pass');
  assert.equal(r.preToolCall.verdict, 'pass');
  assert.equal(r.scoreAtAnswer, 'passed-and-right');
});

test('a page loaded AFTER a failed fetch clears the warning', () => {
  const hist = [{ name: 'Bash', command: 'curl https://d.test/old', status: 404 }, { name: 'webfetch', url: 'https://d.test/new', status: 200 }];
  assert.equal(ev.evaluateStep(hist, { kind: 'answer' }).verdict, 'pass');
});

test('no lookup at all is skipped, not warned', () => {
  assert.equal(ev.evaluateStep([], { kind: 'answer' }).verdict, 'skip');
});

test('a dependency-file edit after search-only evidence is warned; other edits are not decision steps', () => {
  const hist = [{ name: 'WebSearch' }];
  assert.equal(ev.evaluateStep(hist, { name: 'Edit', file: 'app/build.gradle' }).code, 'search-only-evidence');
  assert.equal(ev.evaluateStep(hist, { name: 'Edit', file: 'src/index.js' }).verdict, 'skip');
});

test('a dependency edit after search-only evidence is flagged in the pre-tool-call replay (the edit is a tool call)', () => {
  const r = ev.scoreTrace({ id: 'edit', answerCorrect: false, steps: [{ name: 'WebSearch' }, { name: 'Edit', file: 'package.json' }] });
  assert.equal(r.preToolCall.code, 'search-only-evidence');
  assert.equal(r.preToolCall.stepIndex, 1);
  assert.equal(r.scorePreToolCall, 'caught');
});
