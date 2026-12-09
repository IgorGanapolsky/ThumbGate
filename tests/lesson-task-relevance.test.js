'use strict';

// Field report, 9 Dec 2026: lessons about Teams and deploys were injected into a grading task, because the prompt quoted
// a report that mentioned both. Lessons are matched to what the person asks, not to what they pasted, and a lesson that
// matches far less than the best one is left out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPromptLessons, taskText, termWeights } = require('../scripts/prompt-lessons');

const lesson = (id, text, tags = []) => ({ id, title: `MISTAKE: ${text}`, whatWentWrong: text, signal: 'negative', tags });

test('pasted blocks, fences, quotes and links are not the ask', () => {
  const prompt = 'Grade my answers.\n<pasted_content id="x">Teams message deploy railway production release</pasted_content>\n```\ndeploy railway\n```\n> quoted: Teams deploy\nsee https://example.test/teams-deploy';
  const text = taskText(prompt);
  assert.match(text, /Grade my answers/);
  assert.doesNotMatch(text, /Teams|deploy|railway/i);
});

test('a long prompt keeps its opening and its closing, not the pasted middle', () => {
  const middle = 'Teams deploy railway production '.repeat(80);
  const text = taskText(`Grade this report carefully. ${middle} Final question: how do I score it?`);
  assert.match(text, /Grade this report/);
  assert.match(text, /how do I score it/);
  assert.ok(text.length < 1100);
});

test('a grading task does not pull in Teams and deploy lessons from a pasted report', () => {
  const lessons = [
    lesson('teams', 'Never post to a Teams channel without reading the thread first', ['teams']),
    lesson('deploy', 'Check the railway deploy health endpoint before saying deployed', ['railway']),
    lesson('grade', 'When asked to grade, show the checks and the evidence for each score', ['grading']),
  ];
  const prompt = 'Grade my answers against the rubric and show the evidence.\n<pasted_content>The Teams post said the railway deploy went out and production health was fine.</pasted_content>';
  assert.deepEqual(selectPromptLessons(lessons, prompt).map((l) => l.id), ['grade']);
});

test('a lesson that matches far less than the best match is left out', () => {
  const lessons = [
    lesson('best', 'Rebase the feature branch onto main before opening the pull request, then rerun the tests', ['rebase']),
    lesson('weak', 'The pull request template asks for a changelog entry sometimes in some repos', []),
  ];
  const picked = selectPromptLessons(lessons, 'rebase the feature branch onto main, open the pull request and rerun tests').map((l) => l.id);
  assert.deepEqual(picked, ['best']);
});

test('on a big store, a word most lessons contain counts for less', () => {
  const many = Array.from({ length: 30 }, (_, i) => lesson(`l${i}`, `Check deploy output carefully number ${i} before release`));
  const weights = termWeights(many, ['deploy', 'dotloop']);
  assert.equal(weights.get('deploy'), 0.25);
  assert.equal(weights.get('dotloop'), 1);
  assert.equal(termWeights(many.slice(0, 5), ['deploy']), null);
});

test('a capture-path tag does not count as a topic hit', () => {
  const l = lesson('generic', 'Short note', ['feedback']);
  assert.deepEqual(selectPromptLessons([l], 'send feedback now'), []);
});
