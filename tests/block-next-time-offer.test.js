'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-block-offer-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_MCP_PROFILE = 'default';
process.env.THUMBGATE_NO_RATE_LIMIT = '1';

const { callTool } = require('../adapters/mcp/server-stdio');

test('a saved thumbs down that blocks nothing offers to become a block in plain words', async () => {
  const down = await callTool('capture_feedback', { signal: 'down', context: 'force pushed to main', whatWentWrong: 'force push to main', whatToChange: 'never force push main' });
  const offer = down.content.map((c) => c.text).find((t) => /Block this next time\?/.test(t));
  assert.ok(offer, 'the offer is present');
  assert.match(offer, /force-gate/);
  assert.match(offer, /single quotes/, 'the pattern is passed as a quoted literal, never expanded by the shell');
  assert.doesNotMatch(offer, /force-gate "/, 'no double-quoted example');
  const up = await callTool('capture_feedback', { signal: 'up', context: 'ran tests first', whatWorked: 'ran npm test before pushing' });
  assert.ok(!up.content.some((c) => /Block this next time\?/.test(c.text)), 'no offer on a thumbs up');
});

test('a vague thumbs down that needs clarification saves nothing, so no offer is made', async () => {
  const vague = await callTool('capture_feedback', { signal: 'down' });
  assert.ok(!vague.content.some((c) => /Block this next time\?|Saved as a lesson/.test(c.text)), 'no promise of a saved lesson');
});
