'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-recall-lessons-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_MCP_PROFILE = 'default';
process.env.THUMBGATE_NO_RATE_LIMIT = '1';

const contextfs = require('../scripts/contextfs');
const { callTool } = require('../adapters/mcp/server-stdio');
const { scoreFeedbackReward } = require('../scripts/feedback-quality');

test('recall returns the lesson text, not internal labels or ids', async () => {
  contextfs.registerFeedback(
    { id: 'fb_1798220663487_9awbdz', signal: 'down', tags: ['git'], context: 'pushed straight to main' },
    {
      title: 'MISTAKE: Pushed to main without running tests',
      content: 'What went wrong: pushed to main. How to avoid: run npm test before every push.',
      category: 'error',
      tags: ['git'],
      sourceFeedbackId: 'fb_1798220663487_9awbdz',
    },
  );
  const result = await callTool('recall', { query: 'push my change to main' });
  const text = result.content[0].text;
  assert.match(text, /Avoid: Pushed to main without running tests/);
  assert.match(text, /npm test/);
  assert.match(text, /Saved: \d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(text, /\bfb_\d+/);
  assert.doesNotMatch(text, /feedback_(?:down|up)_/);
  assert.ok(text.split(/\s+/).length < 300, 'stays under about 300 words');
});

test('recall says so plainly when nothing matches', async () => {
  const result = await callTool('recall', { query: 'bake a sourdough loaf' });
  assert.match(result.content[0].text, /^No saved lessons match this task\./);
});

test('a thumbs up is not failed for lacking a next step', () => {
  const up = scoreFeedbackReward({ signal: 'up', whatWorked: 'Verified the result by script and said what was not changed.' });
  assert.equal(up.dimensions.actionable.pass, true);
  const down = scoreFeedbackReward({ signal: 'down', whatToChange: 'Never claim success without showing the command output.' });
  assert.equal(down.dimensions.actionable.pass, true);
});

test('a saved thumbs down that blocks nothing offers to become a block, once, in plain words', async () => {
  const down = await callTool('capture_feedback', { signal: 'down', context: 'force pushed to main', whatWentWrong: 'force push to main', whatToChange: 'never force push main' });
  const offer = down.content.map((c) => c.text).find((t) => /Block this next time\?/.test(t));
  assert.ok(offer, 'the offer is present');
  assert.match(offer, /force-gate/);
  const up = await callTool('capture_feedback', { signal: 'up', context: 'ran tests first', whatWorked: 'ran npm test before pushing' });
  assert.ok(!up.content.some((c) => /Block this next time\?/.test(c.text)), 'no offer on a thumbs up');
});
