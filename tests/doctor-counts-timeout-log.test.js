'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Field report, 9 Dec 2026 (Grok Build, 46/100): doctor said no hook check ran out of time while blocks.log held
// 1,482 TIMEOUT lines, because the counter file only started recording later.
test('readFailOpenCounts counts TIMEOUT lines in blocks.log that the counter file missed', () => {
  const { readFailOpenCounts } = require('../scripts/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failopen-'));
  try {
    const log = path.join(dir, 'blocks.log');
    const now = new Date('2026-12-09T12:00:00Z');
    const lines = [
      '2026-12-07T10:00:00.000Z TIMEOUT cursor-mcp-budget cursor mcp "x" | why: slow',
      '2026-12-07T10:00:01.000Z TIMEOUT cursor-mcp-budget cursor mcp "x" | why: slow',
      '2026-12-08T10:00:00.000Z TIMEOUT hook-budget claude-code Bash "y" | why: slow',
      '2026-12-08T10:00:02.000Z BLOCK force-push claude-code Bash "git push" | why: z',
      '2026-11-01T10:00:00.000Z TIMEOUT hook-budget claude-code Bash "old" | why: too old',
    ];
    fs.writeFileSync(log, `${lines.join('\n')}\n`);
    const env = { ...process.env, THUMBGATE_BLOCK_LOG: log };
    const counts = readFailOpenCounts({ env, days: 7, now });
    assert.equal(counts.total, 3);
    assert.deepEqual(counts.byGate, { 'cursor-mcp-budget': 2, 'hook-budget': 1 });
    // A counter file with a higher count for the same day and gate wins; the two are never added.
    fs.writeFileSync(path.join(dir, 'fail-open-counts.json'), JSON.stringify({ '2026-12-07': { 'cursor-mcp-budget': 5 } }));
    const merged = readFailOpenCounts({ env, days: 7, now });
    assert.equal(merged.byGate['cursor-mcp-budget'], 5);
    assert.equal(merged.total, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
