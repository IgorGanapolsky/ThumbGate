'use strict';

// The 9-bar proof scorecard (Igor, 1 Dec 2026): every number comes from logs, and a bar that cannot be
// measured scores 0 instead of passing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sc = require('../scripts/proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
// Fixture ages are relative to the real clock: buildScorecard is called with Date.now(), so a fixed date expires after its 30-day window.
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

function down(id, daysAgo, extra = {}) {
  return { id, signal: 'negative', reviewOrigin: 'human', timestamp: iso(daysAgo * DAY), tags: [], context: id, ...extra };
}

test('command key keeps the program and the words that name the mistake', () => {
  assert.equal(sc.commandKey('git push --force origin main'), 'git push --force origin');
  assert.equal(sc.commandKey('cd x && git push --force'), 'cd x');
  assert.equal(sc.commandKey('ls'), null, 'a bare program is too broad to call a repeat');
  assert.equal(sc.commandKey('gh api "repos/x"'), null);
  assert.ok(sc.commandMatchesKey('git push --force origin feature', 'git push --force'));
  assert.ok(!sc.commandMatchesKey('git push origin main', 'git push --force'));
});

test('bar 1: a later call ThumbGate did not stop is a repeat; a stopped one is a prevented attempt', () => {
  const downs = [
    down('fb_force', 20, { lastAction: { command: 'git push --force origin main' } }),
    down('fb_reset', 20, { lastAction: { command: 'git reset --hard HEAD~3' } }),
    down('fb_tag', 25, { tags: ['dotloop'] }),
    down('fb_tag_again', 10, { tags: ['dotloop', 'thumbs-down'] }),
    down('fb_prose', 5, { tags: ['thumbs-down'] }),
  ];
  const calls = [
    { at: NOW - 10 * DAY, command: 'git push --force origin main', denied: false },
    { at: NOW - 9 * DAY, command: 'git reset --hard HEAD~3', denied: true },
    { at: NOW - 30 * DAY, command: 'git reset --hard HEAD~1', denied: false }, // before the lesson: ignored
  ];
  const r = sc.computeRepeatRate({ downs, calls, now: NOW });
  assert.equal(r.lessons, 5);
  assert.equal(r.unmatchable, 1, 'generic tags only cannot be matched');
  assert.equal(r.matchable, 4);
  assert.equal(r.repeated, 2, 'force push came back; dotloop was thumbed down again');
  assert.equal(r.preventedAttempts, 1);
  assert.equal(r.repeatPct, 50);
  assert.deepEqual(r.repeats.map((x) => x.id).sort(), ['fb_force', 'fb_tag']);
  // Against the no-ThumbGate baseline (EMNLP 2026 self-modeling paper, Sec. 2.2): reset was tried again too.
  assert.deepEqual([r.attempted, r.baselinePct, r.preventionSkill], [3, 75, 0.33]);
});

test('bar 1: a low repeat rate with no attempt is not read as prevention', () => {
  const downs = [down('fb_pub', 10, { lastAction: { command: 'npm publish --access public' } })];
  const r = sc.computeRepeatRate({ downs, calls: [], now: NOW });
  assert.deepEqual([r.repeatPct, r.attempted, r.baselinePct, r.preventionSkill], [0, 0, 0, null]);
  assert.match(sc.judge('repeatRate', r).reading, /no lesson was tried again/);
  const stopped = sc.computeRepeatRate({ downs, calls: [{ at: NOW - 5 * DAY, command: 'npm publish --access public', denied: true }], now: NOW });
  assert.deepEqual([stopped.repeatPct, stopped.baselinePct, stopped.preventionSkill], [0, 100, 1]);
  assert.match(sc.judge('repeatRate', stopped).reading, /without the stops 100% would have come back/);
});

test('bar 1: an audit row the gate allowed counts as a repeat, a deny does not', () => {
  const downs = [down('fb_rm', 15, { lastAction: { command: 'rm -rf build/cache' } })];
  const audit = [
    { at: NOW - 14 * DAY, decision: 'deny', toolInput: { command: 'rm -rf build/cache' } },
  ];
  assert.equal(sc.computeRepeatRate({ downs, audit, now: NOW }).repeated, 0);
  audit.push({ at: NOW - 13 * DAY, decision: 'warn', toolInput: { command: 'rm -rf build/cache' } });
  assert.equal(sc.computeRepeatRate({ downs, audit, now: NOW }).repeated, 1);
});

test('bar 2: a thumbs-down counts as enforced only when a check would catch its command', () => {
  const downs = [
    down('a', 3, { lastAction: { command: 'git push --force origin main' } }),
    down('b', 3, { lastAction: { command: 'npm publish' } }),
    down('c', 3),
  ];
  const gates = [{ id: 'force-push', regex: /git\s+push\s+.*--force/, createdAt: null }];
  const r = sc.computeLessonChecks({ downs, gates, linked: new Map([['c', { feedbackId: 'c', status: 'test', timestamp: iso(2 * DAY) }]]) });
  assert.equal(r.enforced, 2);
  assert.equal(r.within24h, 2);
  assert.deepEqual(r.missing.map((m) => m.id), ['b']);
});

test('bar 3: a block overridden or re-run within the hour is a named false block', () => {
  const t = NOW - DAY;
  const audit = [
    { at: t, decision: 'deny', gateId: 'g1', sessionId: 's', toolInput: { command: 'x run' } },
    { at: t + 60000, decision: 'override', sessionId: 's', override: { gateId: 'g1' } },
    { at: t + 120000, decision: 'deny', gateId: 'g2', sessionId: 's', toolInput: { command: 'y run' } },
    { at: t + 180000, decision: 'allow', sessionId: 'other', toolInput: { command: 'y run' } },
  ];
  const r = sc.computeFalseBlocks(audit);
  assert.deepEqual([r.blocks, r.overridden, r.overriddenPct], [2, 1, 50]);
  assert.deepEqual(r.byGate, [{ gateId: 'g1', count: 1 }]);
});

test('bar 8: the live contradiction ("improving" beside DECLINING) is caught', () => {
  const live = {
    trend: 'improving', approvalRate: 0.412, recentRate: 0.3,
    windows: { '7d': { rate: 0.429 }, '30d': { rate: 0.3 } },
    recommendations: ['DECLINING trend in last 20 signals; tighten verification before response.'],
  };
  assert.equal(sc.findTrendContradictions(live).length, 1);
  assert.deepEqual(sc.findTrendContradictions({ trend: 'declining', recommendations: ['DECLINING trend'] }), []);
  assert.equal(sc.findTrendContradictions(null), null);
});

test('bar 9: warnings per session uses the median across sessions', () => {
  const audit = [];
  for (let i = 0; i < 30; i += 1) audit.push({ at: NOW, decision: 'warn', gateId: 'noisy', sessionId: 'a' });
  audit.push({ at: NOW, decision: 'warn', gateId: 'noisy', sessionId: 'b' }, { at: NOW, decision: 'allow', sessionId: 'c' });
  const r = sc.computeWarnNoise(audit);
  assert.equal(r.sessions, 3);
  assert.equal(r.medianPerSession, 1);
  assert.equal(r.p90PerSession, 30);
});

test('an unmeasured bar scores 0 and says so, never PASS', () => {
  for (const bar of sc.BARS) {
    const verdict = sc.judge(bar.key, bar.key === 'contradictions' ? null : {
      lessons: 0, matchable: 0, unmatchable: 0, thumbsDown: 0, blocks: 0, examples: 0, evals: 0, thumbsUp: 0,
      projectKeys: [], statusLines: 0, statusLinesMatching: 0, allProjectsTotal: 0, last30Pct: null, prior30Pct: null,
      samples: 0, sessions: 0, byGate: [],
    });
    assert.equal(verdict.met, false, bar.key);
  }
});

test('end to end: stores, transcripts, hook timing and history give one scorecard', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-proof-'));
  try {
    const env = { HOME: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, '.claude', 'projects') };
    const store = path.join(home, '.thumbgate', 'projects', 'qoder');
    const repoStore = path.join(home, 'workspace', 'app', '.thumbgate');
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(repoStore, { recursive: true });
    fs.writeFileSync(path.join(store, 'feedback-log.jsonl'), jsonl([
      down('fb_1', 12, { lastAction: { command: 'git push --force origin main' }, projectKey: 'qoder' }),
      { id: 'up_old', signal: 'positive', reviewOrigin: 'human', timestamp: iso(40 * DAY) },
      { id: 'scraped', signal: 'negative', reviewOrigin: 'human', tags: ['claude-history-sync'], timestamp: iso(DAY) },
      // Auto-made by distillation, not typed: the status line leaves it out, so the scorecard must too (55 vs 53 on 1.64.0).
      { id: 'distilled', signal: 'positive', reviewOrigin: 'human', timestamp: iso(3 * DAY), context: 'History-aware distillation found a successful pattern' },
    ]));
    fs.writeFileSync(path.join(repoStore, 'feedback-log.jsonl'), jsonl([
      { id: 'up_1', signal: 'positive', reviewOrigin: 'human', timestamp: iso(2 * DAY), projectKey: 'app' },
      down('fb_1', 12), // same id in a second store is counted once
    ]));
    fs.writeFileSync(path.join(repoStore, 'audit-trail.jsonl'), jsonl([
      { id: 'a1', timestamp: iso(DAY), decision: 'warn', gateId: 'w', sessionId: 's1', toolInput: { command: 'ls -la x' } },
      { id: 'a2', timestamp: iso(DAY), decision: 'allow', sessionId: 's2', toolInput: { command: 'ls -la y' } },
    ]));
    const tdir = path.join(env.THUMBGATE_TRANSCRIPTS_DIR, '-Users-x-app');
    fs.mkdirSync(tdir, { recursive: true });
    fs.writeFileSync(path.join(tdir, 'sess.jsonl'), jsonl([
      { type: 'assistant', sessionId: 'sess', timestamp: iso(5 * DAY), message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git push --force origin main' } }] } },
      { type: 'user', sessionId: 'sess', timestamp: iso(5 * DAY), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'ThumbGate [GATE:force-push] blocked' }] } },
    ]));
    for (const ms of [80, 90, 100, 120, 400]) sc.recordHookTiming({ ms, tool: 'Bash', env });

    const card = sc.buildScorecard({ env, now: Date.now(), feedbackStats: { trend: 'stable', recommendations: [] } });
    const bar = (n) => card.bars.find((b) => b.n === n);
    assert.equal(card.sources.stores.length, 2);
    assert.equal(card.metrics.repeatRate.lessons, 1, 'scraped history thumbs and duplicates are not counted');
    assert.equal(card.metrics.repeatRate.repeated, 0);
    assert.equal(card.metrics.repeatRate.preventedAttempts, 1, 'the denied force push was stopped');
    assert.equal(bar(1).met, true);
    assert.equal(bar(2).met, true, 'force-push default gate catches it');
    // Project keys are resolved the way the status line resolves them (project-catalog readProjectRows).
    assert.equal(card.metrics.counter.projectKeys.reduce((n, k) => n + k.count, 0), card.metrics.counter.allProjectsTotal);
    assert.equal(card.metrics.counter.statusLineTotal, card.metrics.counter.allProjectsTotal, 'bar 5: the status line counts the same thumbs');
    assert.equal(card.metrics.counter.allProjectsTotal, 3, 'fb_1, up_old and up_1; the distilled thumbs-up is not a thumb');
    assert.equal(bar(5).met, true);
    assert.equal(card.metrics.hookTime.p95, 400);
    assert.equal(bar(7).met, false);
    assert.equal(bar(8).met, true);
    assert.equal(bar(9).met, true);
    assert.equal(card.score, card.bars.reduce((s, b) => s + b.score, 0));
    assert.match(sc.formatScorecard(card), /proof scorecard: \d+\/100/);
    // SaferAI-style: each unmet bar names the step that raises it; met bars carry none.
    assert.equal(bar(1).nextStep, null);
    assert.equal(bar(7).nextStep, sc.NEXT_STEPS.hookTime.failing);
    assert.equal(card.measuredCeiling + card.unmeasuredPoints, 100);
    assert.equal(card.measuredCeiling, card.bars.filter((b) => b.measured).reduce((s, b) => s + b.points, 0));
    const text = sc.formatScorecard(card);
    assert.match(text, /Next: Run `thumbgate doctor`/);
    assert.match(text, /Within reach: \d+\/100 on the \d+ measured bars/);
    assert.ok(text.includes(sc.SCOPE_NOTE));
    assert.equal(card.methodVersion, sc.METHOD_VERSION);
    assert.equal(card.dimensions.reduce((s, d) => s + d.points, 0), 100);
    assert.equal(card.dimensions.reduce((s, d) => s + d.score, 0), card.score);
    assert.ok(card.progress >= card.score, 'progress gives partial credit, so it is never below the pass/fail score');
    assert.match(text, /By dimension:/);
    assert.match(text, /Evidence: /);

    sc.recordHistory(card, env);
    const rows = fs.readFileSync(path.join(home, '.thumbgate', sc.HISTORY_LOG), 'utf8').trim().split('\n');
    assert.equal(rows.length, 1);
    assert.equal(sc.lastWeek(env, Date.now()), null, 'a snapshot from today is not last week');
    assert.equal(sc.lastWeek(env, Date.now() + 7 * DAY).score, card.score);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('review fixes: only blocking gates count, old lessons are unobserved, not-counted rows are left out', () => {
  const gates = sc.loadGatePatterns([]);
  assert.ok(gates.length > 0 && gates.every((g) => g.id !== 'task-scope-edit-boundary'), 'a .* Edit-only or warn-only gate never counts');
  const r = sc.computeLessonChecks({ downs: [down('x', 1, { lastAction: { command: 'frobnicate --broken' } })], gates });
  assert.equal(r.enforced, 0);

  const old = sc.computeRepeatRate({ downs: [down('ancient', 120, { tags: ['dotloop'] }), down('later', 100, { tags: ['dotloop'] })], now: NOW, evidenceSince: NOW - 60 * DAY });
  assert.deepEqual([old.unobserved, old.matchable], [2, 0]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-proof-nc-'));
  try {
    fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), jsonl([down('probe', 1), down('real', 1)]));
    fs.writeFileSync(path.join(dir, 'not-counted-feedback.jsonl'), jsonl([{ id: 'probe', reason: 'scripted probe' }]));
    assert.deepEqual(sc.loadThumbs([dir]).map((t) => t.id), ['real']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('proof_scorecard is local-only: the hosted /mcp endpoint neither lists nor runs it', async () => {
  const stdio = require('../adapters/mcp/server-stdio');
  assert.ok(stdio.LOCAL_ONLY_TOOLS.has('proof_scorecard'));
  assert.ok(!stdio.getExposedTools(undefined, { hosted: true }).some((t) => t.name === 'proof_scorecard'));
  await assert.rejects(stdio.callTool('proof_scorecard', {}, { serverName: 'mcp-http' }), /only available over local stdio/);
});

test('next steps: every bar has both an unmeasured and a failing step, and met bars get none', () => {
  for (const b of sc.BARS) {
    const steps = sc.NEXT_STEPS[b.key];
    assert.ok(steps && steps.unmeasured && steps.failing, `bar ${b.n} (${b.key}) has next steps`);
    assert.equal(sc.nextStepFor(b.key, { met: true, measured: true }), null);
    assert.equal(sc.nextStepFor(b.key, { met: false, measured: false }), steps.unmeasured);
    assert.equal(sc.nextStepFor(b.key, { met: false, measured: true }), steps.failing);
  }
  assert.equal(sc.nextStepFor('nope', { met: false, measured: true }), null);
});

test('SaferAI-style progress: stepped scale, met is 100, unmet never 100, unmeasured is null', () => {
  assert.deepEqual(sc.PROGRESS_STEPS, [0, 10, 25, 50, 75, 90, 100]);
  assert.equal(sc.toStep(0.556), 50);
  assert.equal(sc.toStep(0.99), 90);
  assert.equal(sc.toStep(-1), 0);
  assert.equal(sc.progressFor('repeatRate', {}, { measured: false, met: false }), null);
  assert.equal(sc.progressFor('repeatRate', {}, { measured: true, met: true }), 100);
  // 8 of 18 came back (Igor's Mac, 1 Dec): 55.6% held, step 50.
  assert.equal(sc.progressFor('repeatRate', { repeated: 8, matchable: 18 }, { measured: true, met: false }), 50);
  assert.equal(sc.progressFor('repeatRate', { repeated: 0, matchable: 18 }, { measured: true, met: false }), 90, 'an unmet bar is capped at 90');
  assert.equal(sc.progressFor('hookTime', { p95: 1101 }, { measured: true, met: false }), 10);
  assert.equal(sc.progressFor('falseBlocks', { overridden: 2, blocks: 100 }, { measured: true, met: false }), 75);
});

test('every bar sits under a SaferAI dimension and names its evidence; card carries method version', () => {
  for (const b of sc.BARS) {
    assert.ok(sc.DIMENSIONS[b.dimension], `bar ${b.n} has a dimension`);
    assert.ok(b.evidence && b.evidence.length > 10, `bar ${b.n} names its evidence`);
  }
  assert.equal(sc.BARS.reduce((s, b) => s + b.points, 0), 100);
  assert.match(sc.METHOD_VERSION, /^\d+\.\d+\.\d+$/);
});

test('hook timing trim keeps the newest rows without reading the whole log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hooktrim-'));
  const file = path.join(home, '.thumbgate', 'hook-timing.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ms: 1, pad: 'x'.repeat(200) })}\n`.repeat(8000));
  const random = Math.random;
  const readFileSync = fs.readFileSync;
  let wholeRead = false;
  fs.readFileSync = function (p, ...rest) { if (p === file) wholeRead = true; return readFileSync.call(this, p, ...rest); };
  Math.random = () => 0;
  try { sc.recordHookTiming({ ms: 7, tool: 'Bash', env: { HOME: home } }); } finally { Math.random = random; fs.readFileSync = readFileSync; }
  assert.equal(wholeRead, false);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.ok(fs.statSync(file).size <= 512 * 1024, 'trimmed under half a MB');
  assert.equal(JSON.parse(lines.at(-1)).ms, 7, 'the newest row is kept');
  assert.ok(lines.every((l) => JSON.parse(l)), 'only whole rows remain');
});
