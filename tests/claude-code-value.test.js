'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isClaudePr, summarize, median } = require('../scripts/claude-code-value');

const since = new Date('2026-12-01T00:00:00Z');
const until = new Date('2026-12-08T00:00:00Z');
const pr = (o) => ({ created_at: '2026-12-02T00:00:00Z', merged_at: '2026-12-02T02:00:00Z', labels: [], head: { ref: 'fix/x' }, ...o });

test('detects Claude-authored PRs by footer, session link or branch', () => {
  assert.equal(isClaudePr(pr({ body: '🤖 Generated with [Claude Code](https://claude.com/claude-code)' })), true);
  assert.equal(isClaudePr(pr({ body: 'https://claude.ai/code/session_01ABC' })), true);
  assert.equal(isClaudePr(pr({ head: { ref: 'claude/topic' } })), true);
  assert.equal(isClaudePr(pr({ body: 'by hand', head: { ref: 'dependabot/npm' } })), false);
});

test('summarize counts only PRs merged in the window and reports measured numbers', () => {
  const s = summarize(
    [
      pr({ head: { ref: 'claude/a' } }),
      pr({ head: { ref: 'claude/b' }, merged_at: '2026-12-02T04:00:00Z', labels: [{ name: 'needs-igor' }] }),
      pr({ title: 'Revert "feat: x"', merged_at: '2026-12-02T01:00:00Z' }),
      pr({ merged_at: null }),
      pr({ merged_at: '2026-11-20T00:00:00Z', created_at: '2026-11-19T00:00:00Z' }),
    ],
    { since, until }
  );
  assert.equal(s.mergedPrs, 3);
  assert.equal(s.claude.merged, 2);
  assert.equal(s.claude.medianHoursToMerge, 3);
  assert.equal(s.other.merged, 1);
  assert.equal(s.reverts, 1);
  assert.equal(s.labelledForHuman, 1);
  assert.equal(s.claudeShare, 66.7);
});

test('empty windows report n/a instead of inventing numbers', () => {
  const s = summarize([], { since, until });
  assert.equal(s.claudeShare, null);
  assert.equal(s.claude.medianHoursToMerge, null);
  assert.equal(median([]), null);
});
