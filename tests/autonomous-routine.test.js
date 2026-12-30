'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  appendPulseRecord,
  classifyRescueWorktrees,
  extractRescueWorktreePrNumber,
  formatRoutineSummary,
  parseWorktreePorcelain,
} = require('../scripts/autonomous-routine');

test('parseWorktreePorcelain parses multi-worktree git output cleanly', () => {
  const sample = [
    'worktree /Users/dev/thumbgate',
    'HEAD abc1234',
    'branch refs/heads/main',
    '',
    'worktree /private/tmp/tg-wt-fix-7061',
    'HEAD def5678',
    'branch refs/heads/antigravity/tg-13-tdd-gate-pack',
    '',
  ].join('\n');
  const parsed = parseWorktreePorcelain(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].path, '/private/tmp/tg-wt-fix-7061');
  assert.equal(parsed[1].branch, 'antigravity/tg-13-tdd-gate-pack');
});

test('extractRescueWorktreePrNumber matches only temp tg-wt-fix-<N> worktrees', () => {
  assert.equal(extractRescueWorktreePrNumber('/tmp/tg-wt-fix-7061'), 7061);
  assert.equal(extractRescueWorktreePrNumber('/private/tmp/tg-wt-fix-7025'), 7025);
  assert.equal(extractRescueWorktreePrNumber('/Users/dev/thumbgate'), null);
  assert.equal(extractRescueWorktreePrNumber('/tmp/tg-wt-autonomous-routines'), null);
});

test('classifyRescueWorktrees marks only clean MERGED/CLOSED rescue worktrees as disposable', () => {
  const wts = [
    { path: '/Users/dev/thumbgate', branch: 'main' },
    { path: '/private/tmp/tg-wt-fix-7072', branch: 'codex/demo' },
    { path: '/private/tmp/tg-wt-fix-7061', branch: 'tdd-gate' },
    { path: '/tmp/tg-wt-fix-7000', branch: 'dirty-merged' },
  ];
  const states = { 7072: 'MERGED', 7061: 'OPEN', 7000: 'MERGED' };
  const dirtyMap = {
    '/private/tmp/tg-wt-fix-7072': false,
    '/private/tmp/tg-wt-fix-7061': false,
    '/tmp/tg-wt-fix-7000': true,
  };
  const classified = classifyRescueWorktrees(wts, {
    getPrState: (n) => states[n],
    isDirty: (p) => dirtyMap[p],
  });
  assert.equal(classified.length, 3);
  assert.equal(classified.find((w) => w.prNumber === 7072).disposable, true);
  assert.equal(classified.find((w) => w.prNumber === 7061).disposable, false);
  assert.equal(classified.find((w) => w.prNumber === 7000).disposable, false);
});

test('appendPulseRecord and formatRoutineSummary emit valid JSONL and human-readable output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-routine-'));
  try {
    const pulsePath = path.join(dir, 'pulse.jsonl');
    const summary = {
      checkedAt: '2026-12-30T18:00:00.000Z',
      repo: 'IgorGanapolsky/ThumbGate',
      dryRun: false,
      reaper: { ok: true, summary: 'supersededCi=0' },
      receipt: { ok: true, scoreboardLine: 'SCOREBOARD: Issues=8 | OpenPRs=14 (ready=4, draft=10)' },
      worktrees: [{ path: '/tmp/tg-wt-fix-7072', prNumber: 7072, prState: 'MERGED', dirty: false, disposable: true, reason: 'PR MERGED and clean' }],
      pruned: ['/tmp/tg-wt-fix-7072'],
    };
    assert.equal(appendPulseRecord(summary, pulsePath), true);
    const parsed = JSON.parse(fs.readFileSync(pulsePath, 'utf8').trim());
    assert.equal(parsed.pruned[0], '/tmp/tg-wt-fix-7072');
    const text = formatRoutineSummary(summary);
    assert.match(text, /Autonomous Steward Sweep/);
    assert.match(text, /1 disposable, 1 pruned/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
