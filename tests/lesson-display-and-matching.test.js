'use strict';

// Field report 9 Dec 2026 (30/100): thumbs-up lessons were shown as "Avoid", a status-line lesson matched a prompt
// only because both said "ThumbGate", and lessons read "Assistant did: (nothing) -> User rejected this".
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPromptLessons, formatPromptReminder, lessonSignal } = require('../scripts/prompt-lessons');

const successRow = { id: 'm1', title: 'SUCCESS: split the change into two small pull requests', content: 'Split the change into two small pull requests, each with its own changeset.', category: 'learning', tags: ['feedback', 'positive'] };
const mistakeRow = { id: 'm2', title: 'MISTAKE: skipped the changeset', content: 'Add a changeset before opening the pull request.', category: 'error', tags: ['feedback', 'negative'] };

test('a promoted thumbs-up memory reads "Keep doing", a promoted mistake does not', () => {
  assert.equal(lessonSignal(successRow), 'up');
  assert.equal(lessonSignal(mistakeRow), 'down');
  const text = formatPromptReminder([successRow, mistakeRow]);
  assert.match(text, /1\. Keep doing/);
  assert.doesNotMatch(text, /1\. Avoid/);
  assert.match(text, /2\. (?:Avoid|Do instead)/);
});

test('an explicit signal still wins over title and tags', () => {
  assert.equal(lessonSignal({ signal: 'negative', title: 'SUCCESS: x', tags: ['positive'] }), 'down');
  assert.equal(lessonSignal({ signal: 'positive' }), 'up');
});

test('sharing only the project name is not a match', () => {
  const herdr = { id: 'h1', title: 'MISTAKE: herdr status line', content: 'The herdr status line for ThumbGate must show the pane title.', tags: ['thumbgate', 'herdr', 'negative'] };
  assert.deepEqual(selectPromptLessons([herdr], 'Please make ThumbGate faster'), []);
  assert.equal(selectPromptLessons([herdr], 'Fix the herdr status line pane title').length, 1);
});

test('a term matches whole words only: "login" is not "log", "apply" is not "app"', () => {
  const lesson = { id: 'l1', title: 'MISTAKE: login page redirected', content: 'The login page redirected to the apply form after reset.', tags: ['negative'] };
  assert.deepEqual(selectPromptLessons([lesson], 'check the logs and the app'), []);
  assert.equal(selectPromptLessons([lesson], 'check the login page redirect after reset').length, 1);
});

test('a conversation with no assistant text yields no lesson, never "Assistant did: (nothing)"', () => {
  const { inferLessonFromConversation } = require('../scripts/feedback-loop');
  assert.equal(inferLessonFromConversation([{ role: 'user', content: 'close the tab' }], 'negative'), null);
  assert.equal(inferLessonFromConversation([{ role: 'user', content: 'close the tab' }, { role: 'assistant', content: '   ' }], 'negative'), null);
  const ok = inferLessonFromConversation([{ role: 'user', content: 'close the tab' }, { role: 'assistant', content: 'Closed it.' }], 'positive');
  assert.match(ok.lesson, /Closed it/);
});

test('two ordinary shared words are not a match (9 Dec 2026: a Jira lesson pasted into unrelated work)', () => {
  const jira = { id: 'j', title: 'MISTAKE: moved the Jira story to Ready for Review before tests passed', content: 'Do not move a Jira story to Ready for Review before the tests pass.', tags: ['negative'] };
  assert.deepEqual(selectPromptLessons([jira], 'is the review of this session ready to ship'), []);
  assert.equal(selectPromptLessons([jira], 'move the Jira story to Ready for Review').length, 1);
  const orderSvc = { id: 's', title: 'MISTAKE: edited the OrderService file blind', content: 'Read the OrderService file before editing it.', tags: ['negative'] };
  assert.equal(selectPromptLessons([orderSvc], 'fix the OrderService file').length, 1);
  assert.deepEqual(selectPromptLessons([orderSvc], 'open the file and read it'), []);
});
