'use strict';

// Item 5 of the 1 Dec 2026 critique: 24 of 37 "ratings" were rows guessed from prompt history
// (claude-history-sync / auto-capture-fallback), stored as reviewOrigin "human", so the 41% approval rate was not
// the person's. Human-only reports count typed thumbs only and show the guesses apart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('human-only analysis leaves guessed thumbs out of the counts and the approval rate, and reports them apart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-real-thumbs-'));
  try {
    const rows = [
      { id: 'u1', signal: 'positive', reviewOrigin: 'human', context: 'thumbs up', timestamp: '2026-12-01T10:00:00Z' },
      { id: 'd1', signal: 'negative', reviewOrigin: 'human', context: 'thumbs down', timestamp: '2026-12-01T10:05:00Z' },
      { id: 'd2', signal: 'negative', reviewOrigin: 'human', context: 'wrong again', timestamp: '2026-12-01T10:10:00Z' },
      { id: 'g1', signal: 'positive', reviewOrigin: 'human', tags: ['claude-history-sync', 'auto-capture-fallback'], context: 'great', timestamp: '2026-12-01T10:15:00Z' },
      { id: 'g2', signal: 'positive', reviewOrigin: 'human', tags: ['claude-history-sync', 'auto-capture-fallback'], context: 'nice', timestamp: '2026-12-01T10:20:00Z' },
      { id: 'a1', signal: 'positive', reviewOrigin: 'automated', context: 'agent lesson', timestamp: '2026-12-01T10:25:00Z' },
    ];
    const log = path.join(dir, 'feedback-log.jsonl');
    fs.writeFileSync(log, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { analyzeFeedback } = require('../scripts/feedback-loop');
    const stats = analyzeFeedback(log, { humanOnly: true });
    assert.deepEqual([stats.totalPositive, stats.totalNegative], [1, 2], JSON.stringify(stats));
    assert.equal(stats.guessedThumbs, 2);
    assert.equal(Math.round(stats.approvalRate * 100), 33);
    const loose = analyzeFeedback(log, { humanOnly: true, strictHuman: false });
    assert.equal(loose.totalPositive, 3, 'strictHuman: false keeps the old reviewOrigin-only count for callers that ask');
    assert.equal(loose.guessedThumbs, 2, 'guessed thumbs are reported even when they are counted (round 2, N2)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a thumbs-down guessed from prompt history never earns a person-level block', () => {
  const { groupNegativeFeedback } = require('../scripts/auto-promote-gates');
  const at = new Date().toISOString();
  const base = { signal: 'negative', reviewOrigin: 'human', timestamp: at, context: 'ran node ./scripts/notify-all-customers.js --send', failedCommand: 'node ./scripts/notify-all-customers.js --send' };
  const guessed = groupNegativeFeedback([{ ...base, id: 'g', tags: ['auto-capture-fallback'] }], 30);
  const typed = groupNegativeFeedback([{ ...base, id: 't', tags: ['user-prompt-thumbs'] }], 30);
  const sum = (groups) => Object.values(groups).reduce((n, g) => n + Number(g.humanCount || 0), 0);
  assert.equal(sum(guessed), 0, 'a guess is not the person');
  assert.equal(sum(typed), 1);
});
