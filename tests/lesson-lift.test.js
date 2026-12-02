'use strict';

// 2 Dec 2026: lesson lift against a control, borrowed from arXiv 2611.34751 ("What Is a Theory Worth to an LLM
// Solver?"): a lesson is credited only when the same mistake comes back less often with it than without it.
const test = require('node:test');
const assert = require('node:assert/strict');

const { computeLessonLift, formatLessonLift, buildEffectReport, formatEffectReport } = require('../scripts/lesson-effect');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-10-01T10:00:00Z');
const NOW = T0 + 60 * DAY;

// n mistake classes, each its own tag; every class gets one thumbs-down at its start time, a repeat if asked,
// and a lesson in between (on the same tag, or on an unrelated tag) if asked.
function scenario({ classes, lesson, repeatEvery, offset = 0 }) {
  const downs = [];
  const injections = [];
  for (let i = 0; i < classes; i += 1) {
    const tag = `${lesson}-class-${i}`;
    const start = T0 + offset + i * 60000;
    downs.push({ at: start, tags: [tag, 'thumbs-down'] });
    if (lesson === 'relevant') injections.push({ at: start + 1000, tags: [tag] });
    if (lesson === 'placebo') injections.push({ at: start + 1000, tags: ['unrelated-topic'] });
    if (i % repeatEvery === 0) downs.push({ at: start + DAY, tags: [tag] });
  }
  return { downs, injections };
}

function merge(...parts) {
  return { downs: parts.flatMap((p) => p.downs), injections: parts.flatMap((p) => p.injections) };
}

test('each thumbs-down lands in the right arm by what was shown before the mistake came back', () => {
  const downs = [
    { at: T0, tags: ['dotloop'] }, { at: T0 + DAY, tags: ['dotloop'] }, // repeat
    { at: T0, tags: ['railway'] }, // no repeat
    { at: T0, tags: ['stripe'] }, // no repeat, saw only other topics' lessons
    { at: T0, tags: ['thumbs-down'] }, // generic only: unclassified
    { at: NOW - DAY, tags: ['fresh'] }, // window still open
  ];
  const injections = [
    { at: T0 + 1000, tags: ['dotloop'] },
    { at: T0 + 2 * DAY, tags: ['unrelated'] }, // after dotloop's repeat, inside railway's and stripe's windows
  ];
  const lift = computeLessonLift(injections, downs, { now: NOW });
  // dotloop#1 relevant + repeated; dotloop#2 (the repeat itself) saw the unrelated lesson, no repeat -> placebo;
  // railway and stripe saw only the unrelated lesson -> placebo.
  assert.deepEqual(lift.arms.relevant, { units: 1, repeats: 1, repeatPct: 100 });
  assert.deepEqual(lift.arms.placebo, { units: 3, repeats: 0, repeatPct: 0 });
  assert.equal(lift.unclassified, 1);
  assert.equal(lift.open, 1);
  assert.equal(lift.verdict, 'insufficient-data');
  assert.equal(lift.liftPts, null);
});

test('a lesson shown after the mistake already came back does not count for that mistake', () => {
  const downs = [{ at: T0, tags: ['dotloop'] }, { at: T0 + DAY, tags: ['dotloop'] }];
  const lift = computeLessonLift([{ at: T0 + 2 * DAY, tags: ['dotloop'] }], downs, { now: NOW });
  assert.equal(lift.arms.none.units, 1); // the first thumb had no lesson before its repeat
  assert.equal(lift.arms.relevant.units, 1); // the second one did, and nothing came back after it
  assert.equal(lift.arms.relevant.repeats, 0);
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
  assert.match(lines[0], /Same mistake back within 7 days: lesson on it 0\/0, only unrelated lessons 0\/0, no lesson 0\/1 \(0%\)/);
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
// thumb counted as the same mistake coming back (no-lesson repeats 98%). A capture-path or project tag is not a class.
test('a tag on most thumbs-downs is ignored as a mistake class, and capture-path tags are generic', () => {
  const downs = [];
  for (let i = 0; i < 10; i += 1) downs.push({ at: T0 + i * DAY, tags: ['some-project', `class-${i}`] });
  const lift = computeLessonLift([], downs, { now: NOW + 100 * DAY });
  assert.deepEqual(lift.broadTags, ['some-project']);
  assert.equal(lift.arms.none.repeats, 0, 'a shared project tag alone is not a repeat');
  assert.match(formatLessonLift(lift).join('\n'), /Ignored as too broad to be one mistake: some-project/);
  const { specificTags } = require('../scripts/lesson-effect');
  assert.deepEqual(specificTags(['auto-capture-fallback', 'rest-fallback', 'wrangler']), ['wrangler']);
});

// Codex review on #5573: keeping young units that already repeated (and dropping young ones that did not) made the
// rate depend on when you look. Only whole windows count, so moving `now` inside a window changes nothing.
test('a young thumbs-down is left out whether or not it already repeated', () => {
  const downs = [
    { at: T0, tags: ['old'] }, { at: T0 + DAY, tags: ['old'] },
    { at: T0 + 30 * DAY, tags: ['young'] }, { at: T0 + 31 * DAY, tags: ['young'] },
    { at: T0 + 30 * DAY, tags: ['quiet'] },
  ];
  const early = computeLessonLift([], downs, { now: T0 + 33 * DAY });
  const late = computeLessonLift([], downs, { now: T0 + 36 * DAY });
  assert.equal(early.open, 3);
  assert.deepEqual(early.arms.none, { units: 2, repeats: 1, repeatPct: 50 });
  assert.deepEqual(late.arms.none, early.arms.none, 'moving now inside the open windows changes nothing');
});
