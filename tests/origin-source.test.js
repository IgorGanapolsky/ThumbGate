'use strict';

// AGENT-3795: every capture path names where a thumb came from, and only a listed source can earn the person's label.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { originFor, countByOriginSource, ORIGIN_SOURCES } = require('../scripts/feedback-actor');
const { interactionToCapture } = require('../scripts/slack-feedback');

test('listed human sources keep the human label and name themselves', () => {
  for (const source of ['cli-hook', 'slack-click', 'statusline-click', 'quickstart-typed', 'init-demo-prompt']) {
    assert.deepEqual(originFor(source), { reviewOrigin: 'human', originSource: source });
  }
});

test('the quickstart starter example is a demo, not a person\'s thumb', () => {
  assert.deepEqual(originFor('quickstart-example'), { reviewOrigin: 'automated', originSource: 'quickstart-example' });
});

test('an unlisted or malformed source never earns the human label', () => {
  assert.equal(originFor('some-agent').reviewOrigin, 'unverified');
  assert.deepEqual(originFor('Bad Source!!'), { reviewOrigin: 'unverified', originSource: 'unknown' });
  assert.deepEqual(originFor(undefined), { reviewOrigin: 'unverified', originSource: 'unknown' });
  // Asking for human is not enough: the table decides.
  assert.equal(originFor('some-agent', { reviewOrigin: 'human' }).reviewOrigin, 'unverified');
});

test('a hosted lesson that says it was not given by a person is not relabelled human', () => {
  assert.equal(originFor('hosted-sync').reviewOrigin, 'human');
  assert.equal(originFor('hosted-sync', { reviewOrigin: 'automated' }).reviewOrigin, 'automated');
  assert.equal(originFor('hosted-sync', { reviewOrigin: 'agent_relayed' }).reviewOrigin, 'agent_relayed');
  assert.equal(ORIGIN_SOURCES['hosted-sync'], 'human');
});

test('the Slack click names its source', () => {
  const capture = interactionToCapture({ type: 'block_actions', actions: [{ action_id: require('../scripts/slack-feedback').ACTION_ID, value: require('../scripts/slack-feedback').NEGATIVE_VALUE }], message: { text: 'hi', ts: '1' }, channel: { id: 'C1' }, user: { id: 'U1' } });
  assert.equal(capture.originSource, 'slack-click');
  assert.equal(capture.reviewOrigin, 'human');
});

test('a capture stores originSource, and counting groups rows by it (older rows are unlabelled)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-origin-'));
  const { captureFeedback } = require('../scripts/feedback-loop');
  const result = captureFeedback({ signal: 'down', context: 'thumbs down: claimed tests passed without running them', whatWentWrong: 'unrun claim', whatToChange: 'run tests first', ...originFor('statusline-click') }, { feedbackDir: dir, cwd: dir });
  assert.equal(result.accepted, true);
  assert.equal(result.feedbackEvent.originSource, 'statusline-click');
  assert.equal(result.feedbackEvent.reviewOrigin, 'human');
  const bad = captureFeedback({ signal: 'up', context: 'thumbs up: ran the tests before claiming done', whatWorked: 'ran tests', originSource: 'Not A Source' }, { feedbackDir: dir, cwd: dir });
  assert.equal(bad.feedbackEvent.originSource, undefined);
  assert.deepEqual(countByOriginSource([{ originSource: 'slack-click' }, { originSource: 'slack-click' }, {}]), { 'slack-click': 2, unlabelled: 1 });
});
