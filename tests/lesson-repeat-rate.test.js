'use strict';
// Field report, 8 Dec 2026 (bar 3 of the measured release bars): "76 repeats per 100 injections came from the startup
// banner and I did not recompute it". The figure must be computed from what happened, not from a tag that is common:
// 665 showings of three lessons over six weeks, where every thumbs-down carries the same generic-looking tag, must not
// read as 76%. Per-lesson rates are reported, and a lesson that keeps repeating is the one named for retirement.
const test = require('node:test');
const assert = require('node:assert/strict');
const effect = require('../scripts/lesson-effect');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 1);

function inj(at, lessonId, tags) { return { at, sessionId: 's', lessonId, tags, terms: [], heldOut: false }; }

test('a common tag over six weeks does not make most showings count as repeats', () => {
  const injections = [];
  for (let d = 0; d < 42; d += 1) {
    for (let k = 0; k < 16; k += 1) injections.push(inj(T0 + d * DAY + k * 60_000, `L${k % 3}`, ['workflow']));
  }
  const downs = [];
  for (let d = 0; d < 42; d += 6) downs.push({ at: T0 + d * DAY + 3_600_000, tags: ['workflow'], text: '' });
  const result = effect.computeLessonEffect(injections, downs);
  assert.ok(injections.length >= 665, `fixture has ${injections.length} showings`);
  assert.ok(result.repeatMissesPer100 < 10, `got ${result.repeatMissesPer100} per 100`);
  assert.equal(result.injections, injections.length);
});

test('every thumbs-down credits at most the most recent showing of each lesson inside seven days', () => {
  const injections = [];
  for (let k = 0; k < 50; k += 1) injections.push(inj(T0 + k * 60_000, 'L1', ['deploy']));
  const result = effect.computeLessonEffect(injections, [{ at: T0 + 2 * 3_600_000, tags: ['deploy'], text: '' }]);
  assert.equal(result.repeatMisses, 1);
});

test('per-lesson repeat rates are reported and the lesson that keeps repeating is the one to retire', () => {
  const injections = [];
  const downs = [];
  for (let n = 0; n < 6; n += 1) {
    injections.push(inj(T0 + n * DAY, 'bad', ['git-force']));
    downs.push({ at: T0 + n * DAY + 3_600_000, tags: ['git-force'], text: '' });
    injections.push(inj(T0 + n * DAY + 60_000, 'good', ['docs-claims']));
  }
  const report = effect.ineffectiveLessons(injections, downs);
  const bad = report.rules.find((r) => r.lessonId === 'bad');
  const good = report.rules.find((r) => r.lessonId === 'good');
  assert.equal(bad.shown, 6);
  assert.equal(bad.repeats, 6);
  assert.equal(bad.per100, 100);
  assert.equal(good.repeats, 0);
  assert.deepEqual(report.ineffective.map((r) => r.lessonId), ['bad']);
  assert.ok(report.withoutIneffective.per100 < report.before.per100);
});
