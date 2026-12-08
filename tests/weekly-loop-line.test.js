'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

test('weeklyLoopLine counts this week\'s blocks and learned rules, and stays quiet otherwise', () => {
  const { weeklyLoopLine } = require('../scripts/weekly-loop-line');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-line-'));
  const now = Date.parse('2026-12-08T12:00:00Z');
  const blockLogPath = path.join(dir, 'blocks.log');
  const autoGatesPath = path.join(dir, 'auto-promoted-gates.json');
  fs.writeFileSync(blockLogPath, [
    '2026-12-08T10:00:00.000Z BLOCK git-reset-hard claude-code Bash "git reset --hard" | why: x',
    '2026-12-06T10:00:00.000Z BLOCK learned-lesson claude-code Bash "rm -rf x" | why: y',
    '2026-11-20T10:00:00.000Z BLOCK force-push claude-code Bash "old" | why: z',
    '2026-12-08T11:00:00.000Z WARN something claude-code Bash "w" | why: w',
  ].join('\n'));
  fs.writeFileSync(autoGatesPath, JSON.stringify({ gates: [], promotionLog: [
    { type: 'new', gateId: 'a', timestamp: '2026-12-07T10:00:00.000Z' },
    { type: 'rotated', removedGateId: 'b', timestamp: '2026-12-07T10:00:00.000Z' },
    { type: 'new', gateId: 'old', timestamp: '2026-11-01T10:00:00.000Z' },
  ] }));
  assert.equal(weeklyLoopLine({ now, blockLogPath, autoGatesPath }), 'This week: 2 blocked, 1 rule created from your thumbs-downs.');
  assert.equal(weeklyLoopLine({ now, blockLogPath: path.join(dir, 'none'), autoGatesPath: path.join(dir, 'none') }), null);
});

test('weeklyLoopLine also counts the rolled-over blocks.log.1', () => {
  const { weeklyLoopLine } = require('../scripts/weekly-loop-line');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-line-roll-'));
  const now = Date.parse('2026-12-08T12:00:00Z');
  const blockLogPath = path.join(dir, 'blocks.log');
  fs.writeFileSync(blockLogPath, '2026-12-08T10:00:00.000Z BLOCK git-reset-hard agent Bash "x" | why: x\n');
  fs.writeFileSync(`${blockLogPath}.1`, '2026-12-05T10:00:00.000Z BLOCK git-reset-hard agent Bash "y" | why: y\n');
  assert.equal(weeklyLoopLine({ now, blockLogPath, autoGatesPath: path.join(dir, 'none') }), 'This week: 2 blocked, 0 rules created from your thumbs-downs.');
});
