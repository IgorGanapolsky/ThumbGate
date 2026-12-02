'use strict';

// 2 Dec 2026: lesson lift against a control, borrowed from arXiv 2611.34751 ("What Is a Theory Worth to an LLM
// Solver?"): a lesson is credited only when the same mistake comes back less often with it than without it.
// Landmark design: what was shown in the first day after a thumbs-down decides the arm; only repeats after that
// day count, so the arm can never depend on the outcome it is measuring.
const test = require('node:test');
const assert = require('node:assert/strict');

const { computeLessonLift, formatLessonLift, buildEffectReport, formatEffectReport, specificTags } = require('../scripts/lesson-effect');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-10-01T10:00:00Z');
const NOW = T0 + 60 * DAY;

// n mistake classes, each its own tag: one thumbs-down at its start, a lesson an hour later (on the same tag, or on
// an unrelated tag) if asked, and a repeat on day 3 for every repeatEvery-th class.
function scenario({ classes, lesson, repeatEvery, offset = 0 }) {
  const downs = [];
  const injections = [];
  for (let i = 0; i < classes; i += 1) {
    const tag = `${lesson}-class-${i}`;
    const start = T0 + offset + i * 60000;
    downs.push({ at: start, tags: [tag, 'thumbs-down'] });
    if (lesson === 'relevant') injections.push({ at: start + DAY / 24, tags: [tag] });
    if (lesson === 'placebo') injections.push({ at: start + DAY / 24, tags: ['unrelated-topic'] });
    if (i % repeatEvery === 0) downs.push({ at: start + 3 * DAY, tags: [tag] });
  }
  return { downs, injections };
}

function merge(...parts) {
  return { downs: parts.flatMap((p) => p.downs), injections: parts.flatMap((p) => p.injections) };
}

test('the arm comes from what was shown in the first day; only repeats after that day count', () => {
  const downs = [
    { at: T0, tags: ['dotloop'] }, { at: T0 + 3 * DAY, tags: ['dotloop'] }, // lesson in day 1, back on day 3
    { at: T0, tags: ['railway'] }, // unrelated lesson in day 1, never back
    { at: T0, tags: ['stripe'] }, { at: T0 + DAY / 2, tags: ['stripe'] }, // back within the first day: early
    { at: T0, tags: ['thumbs-down'] }, // generic only: unclassified
    { at: NOW - 3 * DAY, tags: ['fresh'] }, // window still open
  ];
  const injections = [
    { at: T0 + DAY / 24, tags: ['dotloop'] },
    { at: T0 + 2 * DAY, tags: ['railway'] }, // after the first day: does not count for railway
  ];
  const lift = computeLessonLift(injections, downs, { now: NOW });
  // dotloop#1: relevant, repeated. railway: saw dotloop's lesson only -> placebo. dotloop#2 and stripe#2: no lesson
  // in their first day -> none. stripe#1: early. fresh: open.
  assert.deepEqual(lift.arms.relevant, { units: 1, repeats: 1, repeatPct: 100 });
  assert.deepEqual(lift.arms.placebo, { units: 1, repeats: 0, repeatPct: 0 });
  assert.deepEqual(lift.arms.none, { units: 2, repeats: 0, repeatPct: 0 });
  assert.equal(lift.early, 1);
  assert.equal(lift.unclassified, 1);
  assert.equal(lift.open, 1);
  assert.equal(lift.verdict, 'insufficient-data');
  assert.equal(lift.liftPts, null);
});

// Codex review on #5573: ending the exposure search at the repeat let early failures become controls and survivors
// become treated, so a lesson delivered after every repeat still read as +100 points.
test('a lesson delivered after the mistakes already came back earns no credit', () => {
  const downs = [];
  const injections = [];
  for (let i = 0; i < 40; i += 1) {
    const tag = `class-${i}`;
    const start = T0 + i * 60000;
    downs.push({ at: start, tags: [tag] });
    if (i % 2 === 0) downs.push({ at: start + DAY / 2, tags: [tag] }); // back before any lesson
    injections.push({ at: start + 2 * DAY, tags: [tag] }); // every class gets its lesson on day 2
  }
  const lift = computeLessonLift(injections, downs, { now: NOW });
  assert.equal(lift.arms.relevant.units, 0, 'no lesson was shown in any first day');
  assert.equal(lift.early, 20);
  assert.notEqual(lift.verdict, 'helps');
});

test('lessons that cut repeats against unrelated lessons read as helps, with an interval above zero', () => {
  const data = merge(
    scenario({ classes: 40, lesson: 'relevant', repeatEvery: 10 }), // 4/40 = 10% back
    scenario({ classes: 40, lesson: 'placebo', repeatEvery: 2 }), // 20/40 = 50% back
  );
  const lift = computeLessonLift(data.injections, data.downs, { now: NOW });
  assert.equal(lift.control, 'placebo');
  assert.equal(lift.arms.relevant.repeatPct, 10);
  assert.equal(lift.arms.placebo.repeatPct, 50);
  assert.equal(lift.liftPts, 40);
  assert.ok(lift.ci95Pts[0] > 0, `interval ${lift.ci95Pts}`);
  assert.equal(lift.verdict, 'helps');
  // Same logs, same interval: the bootstrap is seeded.
  assert.deepEqual(computeLessonLift(data.injections, data.downs, { now: NOW }).ci95Pts, lift.ci95Pts);
});

test('a lesson no better than an unrelated one is no clear effect, and a worse one is hurts', () => {
  const same = merge(
    scenario({ classes: 30, lesson: 'relevant', repeatEvery: 3 }),
    scenario({ classes: 30, lesson: 'placebo', repeatEvery: 3 }),
  );
  assert.equal(computeLessonLift(same.injections, same.downs, { now: NOW }).verdict, 'no-detectable-effect');
  const worse = merge(
    scenario({ classes: 40, lesson: 'relevant', repeatEvery: 1 }),
    scenario({ classes: 40, lesson: 'placebo', repeatEvery: 10 }),
  );
  const lift = computeLessonLift(worse.injections, worse.downs, { now: NOW });
  assert.equal(lift.verdict, 'hurts');
  assert.ok(lift.liftPts < 0);
});

test('with too few unrelated-lesson units the control falls back to no lesson', () => {
  const data = merge(
    scenario({ classes: 20, lesson: 'relevant', repeatEvery: 10 }),
    scenario({ classes: 20, lesson: 'none', repeatEvery: 2, offset: 20 * DAY }),
  );
  const lift = computeLessonLift(data.injections, data.downs, { now: NOW });
  assert.equal(lift.control, 'none');
  assert.equal(lift.arms.placebo.units, 0);
});

test('the effect report prints the arms and says plainly when there is not enough data', () => {
  const lines = formatLessonLift(computeLessonLift([], [{ at: T0, tags: ['dotloop'] }], { now: NOW }));
  assert.match(lines[0], /Same mistake back in the 7 days after the first 1 day\(s\): lesson on it 0\/0, only unrelated lessons 0\/0, no lesson 0\/1 \(0%\)/);
  assert.match(lines[1], /not enough data yet/);

  const data = merge(
    scenario({ classes: 40, lesson: 'relevant', repeatEvery: 10 }),
    scenario({ classes: 40, lesson: 'placebo', repeatEvery: 2 }),
  );
  const report = buildEffectReport({ feedbackDir: '/nonexistent-tg-dir', lessonEffect: { injections: 0, repeatMisses: 0, repeatMissesPer100: null }, lessonLift: computeLessonLift(data.injections, data.downs, { now: NOW }) });
  const text = formatEffectReport(report);
  assert.match(text, /Lesson lift vs unrelated lessons: \+40 points \(95% CI \+\d+(\.\d)? to \+\d+(\.\d)?\), lessons cut repeats/);
});

// 2 Dec 2026, first run on the real stores: 'auto-capture-fallback' sat on 80 of 119 thumbs-downs, so every later
// thumb counted as the same mistake coming back. A capture-path or project tag is not a mistake class.
test('a tag on most thumbs-downs is ignored as a mistake class, and capture-path tags are generic', () => {
  const downs = [];
  for (let i = 0; i < 10; i += 1) downs.push({ at: T0 + i * 2 * DAY, tags: ['some-project', `class-${i}`] });
  const lift = computeLessonLift([], downs, { now: NOW });
  assert.deepEqual(lift.broadTags, ['some-project']);
  assert.equal(lift.arms.none.repeats, 0, 'a shared project tag alone is not a repeat');
  assert.match(formatLessonLift(lift).join('\n'), /Ignored as too broad to be one mistake: some-project/);
  assert.deepEqual(specificTags(['auto-capture-fallback', 'rest-fallback', 'wrangler']), ['wrangler']);
});

// Codex review on #5573: keeping young units that already repeated (and dropping young ones that did not) made the
// rate depend on when you look. Only whole windows count, so moving `now` inside a window changes nothing.
test('a young thumbs-down is left out whether or not it already repeated', () => {
  const downs = [
    { at: T0, tags: ['old'] }, { at: T0 + 2 * DAY, tags: ['old'] },
    { at: T0 + 30 * DAY, tags: ['young'] }, { at: T0 + 32 * DAY, tags: ['young'] },
    { at: T0 + 30 * DAY, tags: ['quiet'] },
  ];
  const early = computeLessonLift([], downs, { now: T0 + 35 * DAY });
  const late = computeLessonLift([], downs, { now: T0 + 37 * DAY });
  assert.equal(early.open, 3);
  assert.deepEqual(early.arms.none, { units: 2, repeats: 1, repeatPct: 50 });
  assert.deepEqual(late.arms.none, early.arms.none, 'moving now inside the open windows changes nothing');
});

test('a held-out lesson (THUMBGATE_LESSON_HOLDOUT) was never shown, so it does not put a thumbs-down in a lesson arm', () => {
  const downs = [{ at: T0, tags: ['dotloop'] }];
  const shown = computeLessonLift([{ at: T0 + DAY / 24, tags: ['dotloop'] }], downs, { now: NOW });
  const held = computeLessonLift([{ at: T0 + DAY / 24, tags: ['dotloop'], heldOut: true }], downs, { now: NOW });
  assert.equal(shown.arms.relevant.units, 1);
  assert.equal(held.arms.relevant.units, 0);
  assert.equal(held.arms.none.units, 1);
});

// CodeRabbit on #5573: a report built without thumbs (they failed to load) must not look like sparse data.
test('no thumbs supplied reads as unavailable, an empty list as not enough data', () => {
  const missing = buildEffectReport({ feedbackDir: '/nonexistent-tg-dir', lessonEffect: { injections: 0, repeatMisses: 0, repeatMissesPer100: null } });
  assert.equal(missing.lift.verdict, 'unavailable');
  assert.match(formatEffectReport(missing), /Lesson lift: unavailable/);
  const empty = buildEffectReport({ feedbackDir: '/nonexistent-tg-dir', downs: [], lessonEffect: { injections: 0, repeatMisses: 0, repeatMissesPer100: null } });
  assert.equal(empty.lift.verdict, 'insufficient-data');
});
