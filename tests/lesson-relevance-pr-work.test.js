'use strict';

// Field report 2026-12-14 (Claude Enterprise, usefulness 35/100): lessons about a list price, W-2 uploads, a notebook
// score and an AWS emulator were shown during PR work. A lone short tag word ("price", "score") that also appears in
// code talk must not pull a lesson into an unrelated task.
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPromptLessons } = require('../scripts/prompt-lessons');

const LESSONS = [
  { id: 'emma', signal: 'down', title: 'MISTAKE: quoted Emma the wrong list price on the condo listing', tags: ['emma', 'price', 'listing'] },
  { id: 'w2', signal: 'down', title: 'MISTAKE: asked for W-2 uploads twice for the tax review', tags: ['tax', 'w-2'] },
  { id: 'home', signal: 'down', title: 'MISTAKE: reported the HOME notebook score without checking the review', tags: ['home', 'score'] },
  { id: 'aws', signal: 'down', title: 'MISTAKE: ran the AWS emulator without a ready check before review', tags: ['aws', 'emulator'] },
  { id: 'teams', signal: 'down', title: 'MISTAKE: sent a long Teams reply to Geoff instead of a short supported reply', tags: ['teams', 'reply'] },
];

test('PR work does not pull in real-estate, tax, notebook or emulator lessons', () => {
  for (const prompt of [
    'review the PR and make the price check test pass',
    'open a pull request for the score change and make sure the tests are ready',
    'fix the price in this PR',
    'fix the failing review check on the pull request and push the branch',
  ]) {
    assert.deepEqual(selectPromptLessons(LESSONS, prompt).map((l) => l.id), [], prompt);
  }
});

test('a prompt that is about the lesson still gets it', () => {
  assert.deepEqual(selectPromptLessons(LESSONS, 'send a short supported reply to Geoff on Teams').map((l) => l.id), ['teams']);
  assert.deepEqual(selectPromptLessons(LESSONS, 'quote the list price of the condo listing to Emma').map((l) => l.id), ['emma']);
});
