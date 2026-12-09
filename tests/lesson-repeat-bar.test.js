'use strict';

// Field report 9 Dec 2026 (30/100): "the up-thumb share fell from 59% to 11% and the same mistake came back about 22
// times per 100 lessons shown" and nothing in ThumbGate said so. Scorecard bar 10 reads the lesson showing log against
// the person's thumbs-downs for the last 30 days and the 30 before, and is met only under 10 per 100 and not rising.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sc = require('../scripts/proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9);

function store(showings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bar10-'));
  fs.writeFileSync(path.join(dir, 'lesson-injections.jsonl'), showings.map((s) => JSON.stringify({ injectedAt: new Date(s.at).toISOString(), sessionId: 's', lessonId: s.id, tags: ['deploy-prod'], terms: [] })).join('\n') + '\n');
  return dir;
}
const showings = (from, n, id) => Array.from({ length: n }, (_, i) => ({ at: from + i * 3 * 60 * 60 * 1000, id: `${id}${i % 4}` }));
const down = (at) => ({ at, tags: ['deploy-prod'], context: '' });

test('bar 10 is listed, worth 5 points, and the card still adds up to 100', () => {
  const bar = sc.BARS.find((b) => b.key === 'lessonRepeat');
  assert.equal(bar.n, 10);
  assert.equal(bar.points, 5);
  assert.equal(sc.BARS.reduce((s, b) => s + b.points, 0), 100);
});

test('about 22 repeats per 100 lessons shown fails the bar and names the rate', () => {
  const dir = store(showings(NOW - 20 * DAY, 100, 'a'));
  const downs = Array.from({ length: 22 }, (_, i) => down(NOW - 20 * DAY + (i * 4 + 1) * 3 * 60 * 60 * 1000 + 1000));
  const m = sc.computeLessonRepeat({ stores: [dir], downs, now: NOW });
  assert.equal(m.shown, 100);
  assert.ok(m.per100 >= 15, `measured ${m.per100} per 100`);
  const verdict = sc.judge('lessonRepeat', m);
  assert.equal(verdict.measured, true);
  assert.equal(verdict.met, false);
  assert.match(verdict.reading, /per 100/);
});

test('few repeats that are not rising meet the bar; the same rate rising does not', () => {
  const quiet = sc.judge('lessonRepeat', { shown: 100, repeats: 3, per100: 3, priorShown: 80, priorPer100: 5 });
  assert.equal(quiet.met, true);
  const rising = sc.judge('lessonRepeat', { shown: 100, repeats: 8, per100: 8, priorShown: 80, priorPer100: 2 });
  assert.equal(rising.met, false);
});

test('no lessons shown in 30 days is unmeasured, never a pass', () => {
  const dir = store(showings(NOW - 50 * DAY, 10, 'old'));
  const m = sc.computeLessonRepeat({ stores: [dir], downs: [], now: NOW });
  const verdict = sc.judge('lessonRepeat', m);
  assert.equal(verdict.measured, false);
  assert.equal(verdict.met, false);
});

test('a repeat is credited to one month only, even when the lesson was shown on both sides of the boundary', () => {
  const dir = store([{ at: NOW - 31 * DAY, id: 'x' }, { at: NOW - 29 * DAY, id: 'x' }]);
  const m = sc.computeLessonRepeat({ stores: [dir], downs: [down(NOW - 28 * DAY)], now: NOW });
  assert.equal(m.repeats, 1, 'the newer showing in the last month takes it');
  assert.equal(m.priorPer100, 0, 'the earlier month is not charged for it');
});
