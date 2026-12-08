'use strict';

// Correction receipts and quick overrides (7 Dec 2026, from Anthropic's agent-autonomy and disempowerment research).
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildCorrectionReceipts, formatCorrectionReceipts, specificTags } = require('../scripts/lesson-effect');
const br = require('../scripts/block-report');

const T0 = Date.parse('2026-12-01T10:00:00Z');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = T0 + 10 * DAY;
const inj = (minutes, tags, extra = {}) => ({ at: T0 + minutes * MIN, tags: specificTags(tags), terms: [], ...extra });

test('a correction with a later thumbs-down on the same tag came back; one whose lesson was shown again with no repeat has no repeat yet', () => {
  const report = buildCorrectionReceipts({
    downs: [
      { at: T0, tags: ['railway'], text: 'deploy hit the wrong service' },
      { at: T0 + 2 * DAY, tags: ['railway'], text: 'again' },
      { at: T0 + 3 * DAY, tags: ['dotloop'], text: 'wrong form' },
    ],
    injections: [inj(3 * 24 * 60 + 30, ['dotloop'])],
    now: NOW,
  });
  const by = Object.fromEntries(report.receipts.map((r) => [r.tags[0], r]));
  assert.equal(by.railway.status, 'came-back');
  assert.equal(by.railway.repeatsSince, 1);
  assert.equal(by.dotloop.status, 'no-repeat-yet');
  assert.equal(by.dotloop.lessonShownSince, 1);
  assert.equal(report.totals.corrections, 3);
  assert.equal(report.totals.cameBack, 1);
  assert.equal(report.totals.noRepeatYet, 1);
});

test('a double press is one thumb, generic tags never match, and an unmatchable correction is counted as untracked', () => {
  const report = buildCorrectionReceipts({
    downs: [
      { at: T0, tags: ['thumbs-down', 'user'], text: 'bad' },
      { at: T0 + 10 * 1000, tags: ['git'], text: 'git reset' },
      { at: T0 + 20 * 1000, tags: ['git'], text: 'git reset' },
    ],
    injections: [],
    now: NOW,
  });
  const statuses = report.receipts.map((r) => r.status).sort();
  assert.deepEqual(statuses, ['not-shown-yet', 'not-shown-yet', 'untracked']);
  assert.equal(report.totals.untracked, 1);
});

test('held-back injections do not count as the lesson being shown, and old corrections fall outside the window', () => {
  const report = buildCorrectionReceipts({
    downs: [{ at: T0, tags: ['railway'], text: 'x' }, { at: T0 - 60 * DAY, tags: ['old'], text: 'y' }],
    injections: [inj(60, ['railway'], { heldOut: true })],
    now: NOW,
  });
  assert.equal(report.totals.corrections, 1);
  assert.equal(report.receipts[0].status, 'not-shown-yet');
});

test('words can link a correction to a later one when no tag does, and secrets are redacted from the text', () => {
  const fake = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  const report = buildCorrectionReceipts({
    downs: [
      { at: T0, tags: [], text: `rewrote the migration script without asking first ${fake}` },
      { at: T0 + DAY, tags: [], text: 'rewrote the migration script again without asking' },
    ],
    injections: [],
    now: NOW,
  });
  const first = report.receipts.find((r) => r.at === new Date(T0).toISOString());
  assert.equal(first.status, 'came-back');
  assert.ok(!JSON.stringify(report).includes(fake));
});

test('unreadable thumbs say so, and the text report carries the not-proof note', () => {
  assert.equal(buildCorrectionReceipts({ downs: null }).available, false);
  assert.match(formatCorrectionReceipts(buildCorrectionReceipts({ downs: null })), /could not be read/);
  const text = formatCorrectionReceipts(buildCorrectionReceipts({ downs: [{ at: T0, tags: ['railway'], text: 'x' }], injections: [inj(5, ['railway'])], now: NOW }));
  assert.match(text, /1 corrections: 0 came back, 1 no repeat yet/);
  assert.match(text, /not proof the mistake stopped/);
});

const row = (sec, decision, extra = {}) => ({ at: T0 + sec * 1000, decision, gateId: 'gate-a', sessionId: 's', toolInput: { command: 'npm publish' }, ...extra });

test('an override within 10 seconds is a quick override; a slower one is not; the median is reported', () => {
  const rows = [row(0, 'deny'), row(4, 'override'), row(1000, 'deny', { toolInput: { command: 'other' } }), row(1060, 'override', { toolInput: { command: 'other' } })];
  const report = br.summarizeBlocks({ rows, sinceMs: DAY, now: NOW });
  assert.equal(report.totals.overridden, 2);
  assert.equal(report.totals.quickOverrides, 1);
  assert.equal(report.totals.medianOverrideSeconds, 32);
  assert.match(br.formatBlockReport({ ...report, stores: [] }), /quick overrides: 1 of 2 overridden blocks were overridden within 10 seconds \(median 32 s\)/);
});

test('a block that held, or was only re-run and allowed, is not a quick override, and outcomeOf is unchanged', () => {
  const rows = [row(0, 'deny'), row(2, 'allow')];
  const report = br.summarizeBlocks({ rows, sinceMs: DAY, now: NOW });
  assert.equal(report.totals.quickOverrides, 0);
  assert.equal(report.totals.medianOverrideSeconds, null);
  assert.equal(br.outcomeOf(rows, 0), 'rerun-allowed');
  assert.doesNotMatch(br.formatBlockReport({ ...report, stores: [] }), /quick overrides/);
});

test('a person who retried the blocked call before overriding is measured from the first deny', () => {
  const rows = [row(0, 'deny'), row(30, 'deny'), row(34, 'override')];
  const report = br.summarizeBlocks({ rows, sinceMs: DAY, now: NOW });
  assert.equal(report.blocks.length, 1);
  assert.equal(report.totals.quickOverrides, 0);
  assert.equal(report.totals.medianOverrideSeconds, 34);
});

test('fix-first names the correction that came back most often, not the newest one', () => {
  const report = buildCorrectionReceipts({
    downs: [
      { at: T0, tags: ['railway'], text: 'deploy hit the wrong service' },
      { at: T0 + DAY, tags: ['railway'], text: 'deploy hit the wrong service' },
      { at: T0 + 2 * DAY, tags: ['railway'], text: 'deploy hit the wrong service' },
      { at: T0 + 5 * DAY, tags: ['git'], text: 'git reset' },
      { at: T0 + 6 * DAY, tags: ['git'], text: 'git reset' },
    ],
    injections: [],
    now: NOW,
  });
  assert.deepEqual(report.fixFirst.tags, ['railway']);
  assert.equal(report.fixFirst.repeatsSince, 2);
  assert.match(formatCorrectionReceipts(report), /Fix first: "deploy hit the wrong service" came back x2 \(most repeats, not most recent\)/);
  assert.equal(buildCorrectionReceipts({ downs: [{ at: T0, tags: ['git'], text: 'git reset' }], injections: [], now: NOW }).fixFirst, null);
});
