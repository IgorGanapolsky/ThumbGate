'use strict';

// Opt-in lesson dose (after Hochlehnert et al., arXiv 2611.40122): read the top lesson's repeat rate against how
// many lessons were shown beside it, and say whether more helps, hurts, or bottoms out in the middle.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const promptLessons = require('../scripts/prompt-lessons');
const { lessonDose, formatLessonDose, buildEffectReport, formatEffectReport, MIN_ARM } = require('../scripts/lesson-effect');

test('dose is off by default and parses on, lists and junk', () => {
  assert.deepEqual(promptLessons.doseArms({}), []);
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: 'off' }), []);
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: 'on' }), [1, 2, 3]);
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: '3, 1,1' }), [1, 3]);
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: '2' }), [], 'one dose is no experiment');
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: '0,9,x' }), []);
  assert.equal(promptLessons.doseFor({ sessionId: 's' }, []), 0);
});

test('a session keeps one dose and every dose gets used', () => {
  const arms = [1, 2, 3];
  const seen = new Map();
  for (let i = 0; i < 600; i += 1) {
    const d = promptLessons.doseFor({ sessionId: `s${i}`, prompt: 'x' }, arms);
    seen.set(d, (seen.get(d) || 0) + 1);
  }
  for (const d of arms) assert.ok(seen.get(d) > 120, `dose ${d} used ${seen.get(d)} times`);
  const one = new Set();
  for (let i = 0; i < 30; i += 1) one.add(promptLessons.doseFor({ sessionId: 'same', prompt: `p${i}` }, arms));
  assert.equal(one.size, 1);
});

test('run shows the dose, keeps the same top lesson, and logs dose and rank', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dose-'));
  const prev = { ...process.env };
  try {
    const texts = [
      'Curl the railway health endpoint before saying deploy finished.',
      'Wait three minutes after merging so railway rebuilds the container.',
      'Compare buildSha in health output against the merged commit.',
    ];
    const lessons = texts.map((text, i) => ({ id: `l${i}`, signal: 'down', tags: [`t${i}`], whatToChange: text, occurrences: 3 - i }));
    const rows = require('../scripts/prompt-lessons').selectPromptLessons(lessons, 'railway health deploy merged rebuilds buildsha', { limit: 1 });
    const top = rows[0].id;
    for (let k = 1; k <= 3; k += 1) assert.equal(promptLessons.selectPromptLessons(lessons, 'railway health deploy merged rebuilds buildsha', { limit: k })[0].id, top);
    promptLessons.logInjections(dir, promptLessons.selectPromptLessons(lessons, 'railway health deploy merged rebuilds buildsha', { limit: 2 }), { sessionId: 'a', prompt: 'p', dose: 2 });
    const logged = fs.readFileSync(path.join(dir, promptLessons.INJECTION_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(logged.map((r) => [r.dose, r.rank]), [[2, 1], [2, 2]]);
    promptLessons.logInjections(dir, [lessons[0]], { sessionId: 'b', prompt: 'p' });
    const plain = fs.readFileSync(path.join(dir, promptLessons.INJECTION_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).pop();
    assert.equal(plain.dose, undefined, 'no dose fields when the experiment is off');
  } finally {
    process.env = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Each top-lesson unit gets its own tag; a later thumbs-down with that tag is a repeat.
function build(spec) {
  const injections = [];
  const downs = [];
  for (const [dose, n, hits] of spec) {
    for (let j = 0; j < n; j += 1) {
      const tag = `d${dose}-u${j}`;
      injections.push({ at: 1, dose, rank: 1, tags: [tag], terms: [] });
      if (j < hits) downs.push({ at: 2, tags: [tag], terms: new Set() });
    }
    injections.push({ at: 1, dose, rank: 2, tags: [`side-${dose}`], terms: [] }); // rank 2 rows never count
  }
  return lessonDose(injections, downs);
}

test('too few prompts per dose says so', () => {
  const dose = build([[1, 5, 1], [2, 5, 1]]);
  assert.equal(dose.shape, 'insufficient-data');
  assert.match(formatLessonDose(dose).join('\n'), /not enough data yet/);
});

test('U-shaped curve: the middle dose wins and the fewest-as-good is reported', () => {
  const dose = build([[1, 100, 40], [2, 100, 10], [3, 100, 45]]);
  assert.equal(dose.arms[0].units, 100);
  assert.equal(dose.shape, 'u-shaped');
  assert.equal(dose.bestDose, 2);
  assert.equal(dose.fewestAsGood, 2);
  assert.match(formatLessonDose(dose).join('\n'), /middle dose works best/);
});

test('more helps: per-doubling change follows the paper formula', () => {
  const dose = build([[1, 100, 40], [2, 100, 20], [4, 100, 10]]);
  assert.equal(dose.shape, 'more-helps');
  assert.equal(dose.changePerDoublingPct, -50);
  assert.equal(dose.bestDose, 4);
});

test('flat: one lesson is as good, so the fewest is 1', () => {
  const dose = build([[0, 40, 20], [1, 40, 8], [2, 40, 9], [3, 40, 8]]);
  assert.equal(dose.shape, 'flat');
  assert.equal(dose.fewestAsGood, 1);
  assert.match(formatLessonDose(dose).join('\n'), /none \(held\) 20\/40/);
});

test('the effect report reads dose rows from the log end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dose-report-'));
  try {
    const at = new Date('2026-12-01T00:00:00Z');
    for (let i = 0; i < MIN_ARM; i += 1) {
      promptLessons.logInjections(dir, [{ id: `a${i}`, tags: [`one-${i}`] }], { sessionId: `a${i}`, prompt: 'p', now: at, dose: 1 });
      promptLessons.logInjections(dir, [{ id: `b${i}`, tags: [`two-${i}`] }, { id: `c${i}`, tags: [`side-${i}`] }], { sessionId: `b${i}`, prompt: 'p', now: at, dose: 2 });
    }
    const later = Date.parse('2026-12-02T00:00:00Z');
    const downs = [];
    for (let i = 0; i < 10; i += 1) downs.push({ at: later, tags: [`one-${i}`] });
    for (let i = 0; i < 2; i += 1) downs.push({ at: later, tags: [`two-${i}`] });
    const report = buildEffectReport({ feedbackDir: dir, downs, now: Date.parse('2026-12-20T00:00:00Z') });
    assert.deepEqual(report.lessons.dose.arms.map((a) => [a.dose, a.units, a.repeats]), [[1, MIN_ARM, 10], [2, MIN_ARM, 2]]);
    assert.equal(report.lessons.dose.shape, 'more-helps');
    assert.match(formatEffectReport(report), /Lesson dose: more lessons beside the top one cut repeats/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lesson shown lower down on a later prompt does not take the repeat away from its top-lesson unit', () => {
  const terms = ['railway', 'health', 'deploy', 'buildsha'];
  const injections = [
    { at: 1, dose: 3, rank: 1, tags: [], terms },
    { at: 5, dose: 3, rank: 2, tags: [], terms },
  ];
  const downs = [{ at: 9, tags: [], terms: new Set(terms) }];
  const dose = lessonDose(injections, downs);
  assert.equal(dose.arms[0].repeats, 1);
});

test('a big arm against a small noisy arm is not called an effect', () => {
  const dose = build([[1, 1000, 500], [2, 20, 9]]);
  assert.equal(dose.shape, 'flat');
  assert.equal(dose.fewestAsGood, 1);
});

test('prompts whose 7-day window is still open are left out and counted as open', () => {
  const now = 100 * 86400000;
  const injections = [];
  for (let i = 0; i < 30; i += 1) injections.push({ at: 1, dose: 1, rank: 1, tags: [`old-${i}`], terms: [] });
  for (let i = 0; i < 30; i += 1) injections.push({ at: now - 86400000, dose: 2, rank: 1, tags: [`new-${i}`], terms: [] });
  const downs = [];
  for (let i = 0; i < 12; i += 1) downs.push({ at: 2, tags: [`old-${i}`], terms: new Set() });
  const dose = lessonDose(injections, downs, { now });
  assert.equal(dose.open, 30);
  assert.deepEqual(dose.arms.map((a) => a.dose), [1]);
  assert.equal(dose.shape, 'insufficient-data', 'the newer arm cannot look better just for being newer');
  assert.match(formatLessonDose(dose).join('\n'), /30 prompt\(s\) still inside their 7-day window/);
});

test('a thumbs-down after the 7-day window does not count as a repeat', () => {
  const day = 86400000;
  const dose = lessonDose([{ at: 0, dose: 1, rank: 1, tags: ['x'], terms: [] }], [{ at: 8 * day, tags: ['x'], terms: new Set() }], { now: 30 * day });
  assert.equal(dose.arms[0].repeats, 0);
});

test('without thumbs the dose line says unavailable instead of a shape', () => {
  const { computeLessonEffect } = require('../scripts/lesson-effect');
  const rows = [];
  for (let i = 0; i < 25; i += 1) rows.push({ at: 1, dose: 1, rank: 1, tags: [`a${i}`], terms: [] }, { at: 1, dose: 2, rank: 1, tags: [`b${i}`], terms: [] });
  const effect = computeLessonEffect(rows, undefined);
  assert.equal(effect.dose.shape, 'unavailable');
  assert.match(formatLessonDose(effect.dose).join('\n'), /unavailable/);
  assert.equal(computeLessonEffect([{ at: 1, tags: ['x'], terms: [] }], undefined).dose, undefined, 'no dose rows, no dose line');
});

test('the holdout comparison counts top lessons only when ranks are logged', () => {
  const { computeLessonEffect } = require('../scripts/lesson-effect');
  const rows = [];
  for (let i = 0; i < 20; i += 1) rows.push({ at: 1, tags: [`s${i}`], terms: [], heldOut: false, holdoutArm: 'shown', dose: 1, rank: 1 });
  for (let i = 0; i < 20; i += 1) {
    for (let r = 1; r <= 3; r += 1) rows.push({ at: 1, tags: [`h${i}-${r}`], terms: [], heldOut: true, holdoutArm: 'held', dose: 0, rank: r });
  }
  const downs = [];
  for (let i = 0; i < 20; i += 1) downs.push({ at: 2, tags: [`s${i}`] }, { at: 2, tags: [`h${i}-1`] });
  const effect = computeLessonEffect(rows, downs);
  assert.equal(effect.holdout.held, 20);
  assert.equal(effect.holdout.worthPer100, 0);
});
