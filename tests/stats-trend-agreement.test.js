'use strict';

// Bar 8 of the proof scorecard (Igor, 1 Dec 2026): feedback_stats said trend "improving" and, in the same
// payload, "DECLINING trend in last 20 signals". One trend is computed once; every field must agree with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzeFeedback } = require('../scripts/feedback-loop');

const DAY = 24 * 60 * 60 * 1000;

function writeLog(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-trend-'));
  const file = path.join(dir, 'feedback-log.jsonl');
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { dir, file };
}

function row(i, signal, daysAgo) {
  return { id: `fb_${i}`, signal, reviewOrigin: 'human', timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(), tags: ['t'] };
}

function directionWords(stats) {
  const text = [...(stats.recommendations || []), ...(stats.actionableRemediations || []).map((r) => r.type)].join(' ');
  return {
    down: /DECLINING|DEGRADING|trend-declining|trend-degrading/i.test(text),
    up: /IMPROVING|trend-improving/i.test(text),
  };
}

function assertAgrees(stats) {
  const words = directionWords(stats);
  if (words.down) assert.equal(stats.trend, 'degrading', `a recommendation says down but trend is "${stats.trend}"`);
  if (words.up) assert.equal(stats.trend, 'improving', `a recommendation says up but trend is "${stats.trend}"`);
  assert.ok(['improving', 'degrading', 'stable'].includes(stats.trend));
  assert.ok(stats.trendBasis, 'the payload says which comparison set the trend');
}

test('the live case: 7-day rate above 30-day but last 20 below lifetime gives one trend, no contradiction', () => {
  // 20 old positives (lifetime high), then 20 recent mostly negative; the last 7 days slightly better than 30.
  const rows = [];
  for (let i = 0; i < 20; i += 1) rows.push(row(i, 'positive', 90 - i));
  for (let i = 20; i < 34; i += 1) rows.push(row(i, 'negative', 25 - (i - 20)));
  for (let i = 34; i < 40; i += 1) rows.push(row(i, i % 2 ? 'positive' : 'negative', 3));
  const { dir, file } = writeLog(rows);
  try {
    const stats = analyzeFeedback(file);
    assert.equal(stats.trendBasis, 'last-20-vs-lifetime');
    assert.equal(stats.trend, 'degrading');
    assertAgrees(stats);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an improving run never carries a DECLINING recommendation', () => {
  const rows = [];
  for (let i = 0; i < 20; i += 1) rows.push(row(i, 'negative', 90 - i));
  for (let i = 20; i < 40; i += 1) rows.push(row(i, 'positive', 20 - (i - 20) / 2));
  const { dir, file } = writeLog(rows);
  try {
    const stats = analyzeFeedback(file);
    assert.equal(stats.trend, 'improving');
    assertAgrees(stats);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('few signals fall back to 7 days against 30 and still agree', () => {
  const rows = [row(1, 'negative', 20), row(2, 'negative', 15), row(3, 'positive', 2), row(4, 'positive', 1)];
  const { dir, file } = writeLog(rows);
  try {
    const stats = analyzeFeedback(file);
    assert.equal(stats.trendBasis, '7d-vs-30d');
    assertAgrees(stats);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
