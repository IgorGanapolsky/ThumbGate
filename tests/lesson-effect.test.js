'use strict';

// AGENT-3667, 24 Nov 2026 (faults brief, item D): the status line shows repeat misses per 100 injections.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { computeLessonEffect, specificTags } = require('../scripts/lesson-effect');

const T0 = Date.parse('2026-11-24T10:00:00Z');
const inj = (minutes, tags) => ({ at: T0 + minutes * 60000, sessionId: 's', lessonId: `mem_${minutes}`, tags: specificTags(tags) });

test('a later thumbs-down that shares a specific tag is a repeat miss; generic tags never match', () => {
  const effect = computeLessonEffect(
    [inj(0, ['dotloop', 'thumbs-down']), inj(1, ['dotloop']), inj(2, ['railway']), inj(3, ['thumbs-down'])],
    [{ at: T0 + 30 * 60000, tags: ['dotloop', 'user-prompt-thumbs', 'thumbs-down'] }],
  );
  assert.deepEqual(effect, { injections: 4, repeatMisses: 2, repeatMissesPer100: 50, topRepeats: [{ topic: 'dotloop', repeats: 2 }] });
});

test('a thumbs-down before the injection does not count, and no injections gives no number', () => {
  assert.equal(computeLessonEffect([inj(10, ['dotloop'])], [{ at: T0, tags: ['dotloop'] }]).repeatMisses, 0);
  assert.equal(computeLessonEffect([], [{ at: T0, tags: ['dotloop'] }]).repeatMissesPer100, null);
});

test('the real status line prints the number from the counter output', () => {
  const json = JSON.stringify({ up: 3, down: 2, label: 'this project', lessonEffect: { injections: 8, repeatMisses: 1, repeatMissesPer100: 12.5 } });
  const out = execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'statusline.sh')], {
    input: '{}', encoding: 'utf8', env: { ...process.env, _TEST_THUMBGATE_STATUSLINE_HUMAN_JSON: json, NO_COLOR: '1' },
  });
  assert.match(out, /same mistake came back within 7 days after 12\.5% of 8 lessons shown/);
});

test('readInjections reads the injection log file and the number follows from it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-effect-'));
  try {
    const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_RATE_LIMIT: '1', PWD: dir };
    const log = [
      { injectedAt: new Date(T0).toISOString(), sessionId: 'a', lessonId: 'mem_x', tags: ['dotloop'] },
      { injectedAt: new Date(T0 + 1000).toISOString(), sessionId: 'a', lessonId: 'mem_y', tags: ['railway'] },
    ];
    fs.writeFileSync(path.join(dir, 'lesson-injections.jsonl'), `${log.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const { readInjections } = require('../scripts/lesson-effect');
    const rows = readInjections([dir]);
    assert.equal(rows.length, 2);
    assert.deepEqual(computeLessonEffect(rows, [{ at: T0 + 5000, tags: ['dotloop'] }]), { injections: 2, repeatMisses: 1, repeatMissesPer100: 50, topRepeats: [{ topic: 'dotloop', repeats: 1 }] });
    assert.ok(env.THUMBGATE_FEEDBACK_DIR);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 1 Dec 2026: the self-review said "repeat misses 0 per 100" the day the agent lied to the same person twice. Neither
// thumbs-down carried a specific tag, and the second one was recorded by the agent (store-mistake), not typed.
test('a later thumbs-down about the same thing counts as a repeat by the lesson words, without a shared tag', () => {
  const injections = [{ at: T0, sessionId: 's', lessonId: 'mem_h', tags: [], terms: ['claim', 'evidence', 'jason', 'shipped', 'verify'] }];
  const downs = [{ at: T0 + 60000, tags: [], text: 'Told Jason the fix was shipped with no evidence; never claim shipped without proof' }];
  assert.deepEqual(computeLessonEffect(injections, downs), { injections: 1, repeatMisses: 1, repeatMissesPer100: 100, topRepeats: [] });
  const unrelated = [{ at: T0 + 60000, tags: [], text: 'The Teams reply had no mention of Steve' }];
  assert.equal(computeLessonEffect(injections, unrelated).repeatMisses, 0, 'two or fewer shared words is not the same mistake');
});

test('the status-line counter reads the agent-recorded mistake as a repeat, but never counts it as a thumb', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-effect-rec-')));
  try {
    const project = path.join(home, 'proj');
    const store = path.join(project, '.thumbgate');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'lesson-injections.jsonl'), `${JSON.stringify({ injectedAt: new Date(T0).toISOString(), sessionId: 'a', lessonId: 'mem_h', tags: [], terms: ['claim', 'evidence', 'jason', 'shipped'] })}\n`);
    fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify({
      id: 'm1', signal: 'negative', reviewOrigin: 'automated', actionType: 'store-mistake', projectKey: 'unassigned',
      context: 'Told Jason it was shipped again with no evidence for the claim', timestamp: new Date(T0 + 3600000).toISOString(),
      tags: ['wrangler'],
    })}\n`);
    const { computeHumanCounts } = require('../scripts/statusline-human-counts');
    const counts = computeHumanCounts({ withLift: true, cwd: project, projectDir: project, env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: store, THUMBGATE_PROJECT_DIR: project } });
    assert.equal(counts.down, 0, 'an agent record is not the person\'s thumb');
    assert.equal(counts.lessonEffect.repeatMisses, 1);
    // ...but it is never a unit of lesson lift (CodeRabbit on #5573): only the person's thumbs fill the arms.
    const { relevant, placebo, none } = counts.lessonLift.arms;
    assert.equal(relevant.units + placebo.units + none.units + counts.lessonLift.open + counts.lessonLift.early, 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a word match links one thumbs-down to at most one lesson, injected in the 7 days before it (review M4)', () => {
  const words = ['claim', 'evidence', 'jason', 'shipped', 'verify'];
  const day = 24 * 60 * 60 * 1000;
  const injections = [
    { at: T0, sessionId: 's1', lessonId: 'mem_h', tags: [], terms: words },
    { at: T0 + day, sessionId: 's2', lessonId: 'mem_h', tags: [], terms: words },
    { at: T0 + 2 * day, sessionId: 's3', lessonId: 'mem_h', tags: [], terms: words },
  ];
  const down = { at: T0 + 2 * day + 60000, tags: [], text: 'Claimed shipped to Jason again with no evidence' };
  assert.equal(computeLessonEffect(injections, [down]).repeatMisses, 1, 'only the nearest earlier injection');
  const late = { at: T0 + 10 * day, tags: [], text: 'Claimed shipped to Jason again with no evidence' };
  assert.equal(computeLessonEffect(injections.slice(0, 1), [late]).repeatMisses, 0, 'older than 7 days is not linked by words');
});

test('a thumbs-down whose rated reply quotes the lesson is not a repeat unless the person said the same thing (round 2, M3)', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-effect-reply-')));
  try {
    const project = path.join(home, 'proj');
    const store = path.join(project, '.thumbgate');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'lesson-injections.jsonl'), `${JSON.stringify({ injectedAt: new Date(T0).toISOString(), sessionId: 'a', lessonId: 'mem_h', tags: [], terms: ['claim', 'evidence', 'jason', 'shipped'] })}\n`);
    fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), `${JSON.stringify({
      id: 'd1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], projectKey: 'unassigned', whatWentWrong: 'The table columns are misaligned',
      ratedTurn: { request: 'tell Jason what shipped', reply: 'Jason, the claim is shipped with evidence attached' },
      timestamp: new Date(T0 + 60000).toISOString(),
    })}\n`);
    const { computeHumanCounts } = require('../scripts/statusline-human-counts');
    const counts = computeHumanCounts({ cwd: project, projectDir: project, env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: store, THUMBGATE_PROJECT_DIR: project } });
    assert.equal(counts.down, 1);
    assert.equal(counts.lessonEffect.repeatMisses, 0, 'the reply\'s words do not make it a repeat');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('an agent record seconds after a bare typed thumbs-down explains it instead of being dropped (PR 5530 review)', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-effect-merge-')));
  try {
    const project = path.join(home, 'proj');
    const store = path.join(project, '.thumbgate');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'lesson-injections.jsonl'), `${JSON.stringify({ injectedAt: new Date(T0).toISOString(), sessionId: 'a', lessonId: 'mem_h', tags: [], terms: ['claim', 'evidence', 'jason', 'shipped'] })}\n`);
    const at = T0 + 3600000;
    fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), [
      { id: 't1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], projectKey: 'unassigned', timestamp: new Date(at).toISOString() },
      { id: 'm1', signal: 'negative', reviewOrigin: 'automated', actionType: 'store-mistake', projectKey: 'unassigned',
        context: 'Told Jason it was shipped again with no evidence for the claim', timestamp: new Date(at + 5000).toISOString() },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { computeHumanCounts } = require('../scripts/statusline-human-counts');
    const counts = computeHumanCounts({ cwd: project, projectDir: project, env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: store, THUMBGATE_PROJECT_DIR: project } });
    assert.equal(counts.down, 1, 'one thumb, not two');
    assert.equal(counts.lessonEffect.repeatMisses, 1, 'the record\'s words explain the bare thumb');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// Field report, 2 Dec 2026: 25.1 repeat mistakes per 100 lessons shown. A lesson shown 3+ times with the same
// mistake back after at least half of them is not changing behavior.
test('ineffectiveLessons credits one late thumbs-down to at most one nearby showing', () => {
  // Codex on #5636: three good showings in January and one matching thumbs-down in December must not demote it.
  const { ineffectiveLessons } = require('../scripts/lesson-effect');
  const day = 24 * 60 * 60 * 1000;
  const injections = [0, 1, 2].map((i) => ({ at: Date.UTC(2026, 0, 5) + i * day, lessonId: 'useful', tags: ['force-push'], terms: [] }));
  const late = ineffectiveLessons(injections, [{ at: Date.UTC(2026, 11, 1), tags: ['force-push'], text: '' }]);
  assert.deepEqual(late.ineffective, []);
  assert.equal(late.before.repeats, 0);
  const soon = ineffectiveLessons(injections, [{ at: Date.UTC(2026, 0, 8), tags: ['force-push'], text: '' }]);
  assert.deepEqual(soon.ineffective, []);
  assert.equal(soon.before.repeats, 1);
});

test('ineffectiveLessons finds lessons that are shown but do not stop the mistake', () => {
  const { ineffectiveLessons } = require('../scripts/lesson-effect');
  const day = 24 * 60 * 60 * 1000;
  const injections = [];
  const downs = [];
  for (let i = 0; i < 4; i += 1) {
    const t = Date.UTC(2026, 10, 1) + i * day;
    injections.push({ at: t, lessonId: 'useless', tags: ['force-push'], terms: [] });
    downs.push({ at: t + 1000, tags: ['force-push'], text: '' });
    injections.push({ at: t, lessonId: 'works', tags: ['migration-dry-run'], terms: [] });
  }
  // Two showings, both followed by the mistake: too few to judge.
  for (let i = 0; i < 2; i += 1) {
    const t = Date.UTC(2026, 10, 10) + i * day;
    injections.push({ at: t, lessonId: 'young', tags: ['publish-tag'], terms: [] });
    downs.push({ at: t + 1000, tags: ['publish-tag'], text: '' });
  }
  injections.push({ at: Date.UTC(2026, 10, 20), lessonId: 'useless', tags: ['force-push'], terms: [], heldOut: true });
  const res = ineffectiveLessons(injections, downs);
  assert.deepEqual(res.ineffective.map((s) => [s.lessonId, s.repeats, s.shown]), [['useless', 4, 4]]);
  assert.deepEqual(res.before, { shown: 10, repeats: 6, per100: 60 });
  assert.deepEqual(res.withoutIneffective, { shown: 6, repeats: 2, per100: 33.3 });
});

test('gateVerdicts: under 5 blocks is an early signal, over the break-even override rate is review, otherwise holding', () => {
  const { gateVerdicts, formatEffectReport } = require('../scripts/lesson-effect');
  const gates = [
    { gateId: 'young', blocks: 3, overridden: 3, overriddenPct: 100 },
    { gateId: 'noisy', blocks: 10, overridden: 7, overriddenPct: 70 },
    { gateId: 'steady', blocks: 10, overridden: 2, overriddenPct: 20 },
    { gateId: 'edge', blocks: 10, overridden: 5, overriddenPct: 50 },
  ];
  const v = Object.fromEntries(gateVerdicts(gates).map((x) => [x.gateId, x.verdict]));
  assert.deepEqual(v, { young: 'early-signal', noisy: 'review', steady: 'holding', edge: 'holding' });
  // A wrong allow that costs 3x a wrong block moves the line to 75%: 70% now holds.
  assert.equal(gateVerdicts([gates[1]], { falseAllowCost: 3 })[0].verdict, 'holding');
  assert.equal(gateVerdicts([gates[1]], { falseAllowCost: 3 })[0].breakEvenPct, 75);
  const text = formatEffectReport({
    lessons: { injections: 0, repeatMisses: 0, repeatMissesPer100: null, bySurface: {} },
    lift: { verdict: 'unavailable' },
    blocks: { blocks: 23, overridden: 12, overriddenPct: 52.2, gates: gates.map((g) => g), verdicts: gateVerdicts(gates) },
  });
  assert.match(text, /Review noisy: overridden 70% of 10 blocks, above its 50% break-even/);
  assert.match(text, /1 gate with under 5 blocks: early signal only/);
});

test('a thumbs-down weeks after a lesson was shown is not a repeat of it, and credits one showing per lesson', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const shown = (atMs, lessonId, tags) => ({ at: atMs, lessonId, tags, terms: [], heldOut: false, holdoutArm: '', dose: null, rank: 1 });
  const injections = [
    shown(T0, 'old', ['honesty']),
    shown(T0 + 20 * DAY, 'a', ['honesty']), shown(T0 + 20 * DAY + 60000, 'a', ['honesty']),
    shown(T0 + 20 * DAY, 'b', ['teams']),
  ];
  const effect = computeLessonEffect(injections, [{ at: T0 + 20 * DAY + 5 * 60000, tags: ['honesty'] }]);
  assert.equal(effect.repeatMisses, 1, 'old lesson is outside 7 days; lesson a is credited once, not twice');
  assert.deepEqual(effect.topRepeats, [{ topic: 'honesty', repeats: 1 }]);
});

test('a held-out candidate logged after a shown lesson does not take the repeat from it', () => {
  const row = (min, heldOut) => ({ at: T0 + min * 60000, lessonId: 'same', tags: ['dotloop'], terms: [], heldOut, holdoutArm: heldOut ? 'held' : 'shown', dose: null, rank: 1 });
  const effect = computeLessonEffect([row(1, false), row(2, true)], [{ at: T0 + 3 * 60000, tags: ['dotloop'] }]);
  assert.equal(effect.repeatMisses, 1);
});
