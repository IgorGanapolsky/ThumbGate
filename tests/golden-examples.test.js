'use strict';

// Bar 4 of the proof scorecard (Igor, 1 Dec 2026): a thumbs-up becomes a saved example that new work is
// checked against, measured as an eval pass rate on similar tasks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const golden = require('../scripts/golden-examples');
const sc = require('../scripts/proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

test('a command thumbs-up becomes a golden example; a prose one is saved but not evaluated', () => {
  const ex = golden.exampleFrom({ id: 'u1', at: Date.now(), lastAction: { command: 'npm test -- --runInBand' } });
  assert.deepEqual([ex.kind, ex.key, ex.family], ['command', 'npm test -- --runinband', 'npm test']);
  assert.equal(golden.exampleFrom({ id: 'u2', at: Date.now(), context: 'great summary' }).kind, 'prose');
});

test('later calls in the same family pass when they follow the approved form', () => {
  const now = Date.now();
  const ex = golden.exampleFrom({ id: 'u1', at: now - 10 * DAY, lastAction: { command: 'npm test -- --runInBand' } });
  const calls = [
    { at: now - 9 * DAY, command: 'npm test -- --runInBand tests/a.test.js' },
    { at: now - 8 * DAY, command: 'npm test' },
    { at: now - 7 * DAY, command: 'git status --short' },
    { at: now - 20 * DAY, command: 'npm test' }, // before the thumbs-up
  ];
  const rows = golden.evaluate([ex], calls, { now });
  assert.deepEqual(rows.map((r) => r.pass), [true, false]);
  assert.match(golden.goldenHint('npm test', [ex]), /thumbs-up to `npm test -- --runInBand`/);
  assert.equal(golden.goldenHint('npm test -- --runInBand', [ex]), null);
});

test('two approved forms in one family: a call following either one passes once', () => {
  const now = Date.now();
  const a = golden.exampleFrom({ id: 'a', at: now - 10 * DAY, lastAction: { command: 'git status --short' } });
  const b = golden.exampleFrom({ id: 'b', at: now - 9 * DAY, lastAction: { command: 'git status --porcelain' } });
  const rows = golden.evaluate([a, b], [{ at: now - 2 * DAY, command: 'git status --porcelain' }], { now });
  assert.deepEqual(rows.map((r) => [r.exampleId, r.pass]), [['b', true]]);
});

test('end to end: the eval files feed bar 4 of the scorecard', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-golden-'));
  try {
    const env = { HOME: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 't') };
    const store = path.join(home, '.thumbgate');
    fs.mkdirSync(store, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), jsonl([
      { id: 'u1', signal: 'positive', reviewOrigin: 'human', timestamp: new Date(now - 5 * DAY).toISOString(), lastAction: { command: 'npm test -- --runInBand' } },
    ]));
    const tdir = path.join(home, 't', 'p');
    fs.mkdirSync(tdir, { recursive: true });
    const call = (d, command, i) => ({ type: 'assistant', sessionId: 's', timestamp: new Date(now - d * DAY).toISOString(), message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } });
    fs.writeFileSync(path.join(tdir, 's.jsonl'), jsonl([call(4, 'npm test -- --runInBand', 1), call(3, 'npm test -- --runInBand x', 2)]));
    const summary = golden.runGoldenEval({ env, stores: [store], now });
    assert.deepEqual([summary.examples, summary.evals, summary.passPct], [1, 2, 100]);
    const card = sc.buildScorecard({ env, stores: [store], feedbackStats: { trend: 'stable', recommendations: [] } });
    const bar4 = card.bars.find((b) => b.n === 4);
    assert.equal(bar4.met, true, bar4.reading);

    // The only thumbs-up is marked not-counted: the old example and eval files are emptied, bar 4 no longer passes.
    fs.writeFileSync(path.join(store, 'not-counted-feedback.jsonl'), jsonl([{ feedbackId: 'u1', id: 'u1' }]));
    const after = golden.runGoldenEval({ env, stores: [store], now });
    assert.equal(after.examples, 0);
    assert.equal(fs.readFileSync(path.join(store, sc.GOLDEN_EVAL_LOG), 'utf8'), '');
    const card2 = sc.buildScorecard({ env, stores: [store], feedbackStats: { trend: 'stable', recommendations: [] } });
    assert.equal(card2.bars.find((b) => b.n === 4).met, false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
