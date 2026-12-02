'use strict';

// Opt-in lesson holdout and "lesson worth" (after Gao & Bi, arXiv 2611.34751): a lesson's value is read against
// a no-lesson arm, not on its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const promptLessons = require('../scripts/prompt-lessons');
const { computeLessonEffect, lessonWorth, buildEffectReport, formatEffectReport, MIN_ARM } = require('../scripts/lesson-effect');

test('holdout is off by default and capped at 0.5', () => {
  assert.equal(promptLessons.holdoutRate({}), 0);
  assert.equal(promptLessons.holdoutRate({ THUMBGATE_LESSON_HOLDOUT: 'nope' }), 0);
  assert.equal(promptLessons.holdoutRate({ THUMBGATE_LESSON_HOLDOUT: '-1' }), 0);
  assert.equal(promptLessons.holdoutRate({ THUMBGATE_LESSON_HOLDOUT: '0.1' }), 0.1);
  assert.equal(promptLessons.holdoutRate({ THUMBGATE_LESSON_HOLDOUT: '1' }), promptLessons.MAX_HOLDOUT);
  assert.equal(promptLessons.isHeldOut({ sessionId: 's', prompt: 'p' }, 0), false);
});

test('the arm is deterministic per session and prompt, and the rate is roughly honoured', () => {
  const a = promptLessons.isHeldOut({ sessionId: 's1', prompt: 'fix the deploy' }, 0.3);
  assert.equal(promptLessons.isHeldOut({ sessionId: 's1', prompt: 'fix the deploy' }, 0.3), a);
  let held = 0;
  for (let i = 0; i < 2000; i += 1) if (promptLessons.isHeldOut({ sessionId: `s${i}`, prompt: 'x' }, 0.2)) held += 1;
  assert.ok(held > 300 && held < 500, `held ${held} of 2000 at 0.2`);
});

test('every prompt in a session lands in the same arm', () => {
  const arms = new Set();
  for (let i = 0; i < 50; i += 1) arms.add(promptLessons.isHeldOut({ sessionId: 'one-session', prompt: `prompt ${i}` }, 0.5));
  assert.equal(arms.size, 1);
});

test('rows logged before the experiment (no arm) never stand in for the shown arm', () => {
  const at = 1;
  const rows = [];
  for (let i = 0; i < 40; i += 1) rows.push({ at, tags: [`old-${i}`], terms: [], heldOut: false, holdoutArm: '' });
  for (let i = 0; i < 25; i += 1) rows.push({ at, tags: [`held-${i}`], terms: [], heldOut: true, holdoutArm: 'held' });
  const effect = computeLessonEffect(rows, []);
  assert.equal(effect.injections, 40);
  assert.equal(effect.holdout.shown, 0);
  assert.equal(effect.holdout.held, 25);
  assert.equal(effect.holdout.enoughData, false);
});

test('held-out rows are logged with heldOut and kept out of the injected counts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-holdout-'));
  try {
    const lesson = { id: 'l1', tags: ['dotloop'], whatToChange: 'Check the dotloop form id before submitting.' };
    promptLessons.logInjections(dir, [lesson], { sessionId: 'a', prompt: 'dotloop form', now: new Date('2026-12-01T00:00:00Z') });
    promptLessons.logInjections(dir, [lesson], { sessionId: 'b', prompt: 'dotloop form', now: new Date('2026-12-01T00:00:00Z'), heldOut: true, arm: 'held' });
    const rows = fs.readFileSync(path.join(dir, promptLessons.INJECTION_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows[0].heldOut, undefined);
    assert.equal(rows[1].heldOut, true);
    assert.equal(rows[1].holdoutArm, 'held');
    assert.equal(rows[0].holdoutArm, undefined);
    const report = buildEffectReport({ feedbackDir: dir, downs: [{ at: Date.parse('2026-12-02T00:00:00Z'), tags: ['dotloop'] }] });
    assert.equal(report.lessons.injections, 1);
    assert.deepEqual(report.lessons.bySurface, { prompt: 1 });
    assert.equal(report.lessons.holdout.held, 1);
    assert.equal(report.lessons.holdout.enoughData, false);
    assert.match(formatEffectReport(report), /Lesson worth: not enough data yet/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lesson worth compares repeat rates between arms and reports an interval', () => {
  const at = Date.parse('2026-12-01T00:00:00Z');
  const rows = [];
  // 40 shown (tag "a"), 40 held (tag "b"); later downs repeat 4 shown and 16 held.
  for (let i = 0; i < 40; i += 1) rows.push({ at, tags: [`shown-${i}`], terms: [], heldOut: false, holdoutArm: 'shown' });
  for (let i = 0; i < 40; i += 1) rows.push({ at, tags: [`held-${i}`], terms: [], heldOut: true, holdoutArm: 'held' });
  const downs = [
    ...Array.from({ length: 4 }, (_, i) => ({ at: at + 1000, tags: [`shown-${i}`] })),
    ...Array.from({ length: 16 }, (_, i) => ({ at: at + 1000, tags: [`held-${i}`] })),
  ];
  const effect = computeLessonEffect(rows, downs);
  assert.equal(effect.injections, 40);
  assert.equal(effect.repeatMisses, 4);
  assert.equal(effect.repeatMissesPer100, 10);
  assert.equal(effect.holdout.heldRepeatMissesPer100, 40);
  assert.equal(effect.holdout.enoughData, true);
  assert.equal(effect.holdout.worthPer100, 30);
  assert.ok(effect.holdout.ci95[0] > 0 && effect.holdout.ci95[1] > 30);
});

test('no held rows means no holdout block, and small arms report no number', () => {
  const at = 1;
  assert.equal(computeLessonEffect([{ at, tags: ['x'], terms: [] }], []).holdout, undefined);
  const small = lessonWorth({ shown: MIN_ARM - 1, shownRepeats: 0, held: 50, heldRepeats: 10 });
  assert.equal(small.worthPer100, null);
  assert.equal(small.enoughData, false);
});
