'use strict';

// Fixtures-only tests for per-call lesson injection budget (<= 1 lesson, <= 300 chars,
// ranked by command match, remaining lessons available on demand) and compaction
// suppression of foresight + daily self-review.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const relevance = require('../scripts/lesson-hook-relevance');
const filter = require('../scripts/action-lesson-filter');
const dedupe = require('../scripts/session-context-dedupe');
const passiveLearn = require('../scripts/passive-learn');
const selfImprove = require('../scripts/self-improve');

test('injects at most one lesson ranked by command match, leaves remaining lessons on demand, and stays <= 300 chars', (t) => {
  const seenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-inj-budget-'));
  t.after(() => fs.rmSync(seenDir, { recursive: true, force: true }));

  const fixtures = [
    {
      id: 'lesson-generic-docker',
      title: 'MISTAKE: docker container memory limits',
      whatToChange: 'Always check docker compose memory limits and container health before restarting services in staging or production environments with heavy workloads.',
      tags: ['docker', 'compose'],
      metadata: { toolsUsed: ['Bash'], project: 'thumbgate' },
      scope: { projectId: 'thumbgate' },
    },
    {
      id: 'lesson-exact-compose-build',
      title: 'MISTAKE: docker compose rebuild skipped migration check',
      whatToChange: 'Before running docker compose up --build with postgres migrations, verify the dry-run migration output and confirm no port conflicts exist on the staging host.',
      lastAction: { tool: 'Bash', command: 'docker compose up --build postgres' },
      tags: ['docker', 'compose', 'postgres'],
      metadata: { toolsUsed: ['Bash'], project: 'thumbgate' },
      scope: { projectId: 'thumbgate' },
    },
    {
      id: 'lesson-third-docker',
      title: 'MISTAKE: docker compose left orphan volumes',
      whatToChange: 'Clean up unused docker compose volumes only after verifying postgres backups are complete and verified.',
      tags: ['docker', 'compose'],
      metadata: { toolsUsed: ['Bash'], project: 'thumbgate' },
      scope: { projectId: 'thumbgate' },
    },
  ];

  const callOpts = {
    toolName: 'Bash',
    actionContext: 'Bash docker compose up --build postgres',
    project: 'thumbgate',
    sessionId: 'sess-budget-1',
    seenDir,
  };

  const first = relevance.rankInjectableLessons(fixtures, callOpts);
  assert.equal(first.selected.length, 1, 'must inject at most one lesson per call');
  assert.equal(first.selected[0].id, 'lesson-exact-compose-build', 'must rank best command match first');
  assert.equal(first.remaining.length, 2, 'remaining matching lessons stay available on demand');

  const reminder = relevance.formatInjectableReminder(first.selected, {
    remainingCount: first.remaining.length,
  });
  assert.ok(reminder.length > 0);
  assert.ok(reminder.length <= 300, `injected reminder exceeded 300 chars: ${reminder.length}`);
  assert.match(reminder, /\(\+2 more: thumbgate lessons\)/);

  // Remaining lessons were not marked seen, so they remain available on demand on later calls.
  const second = relevance.rankInjectableLessons(fixtures, callOpts);
  assert.equal(second.selected.length, 1);
  assert.notEqual(second.selected[0].id, 'lesson-exact-compose-build');
  assert.equal(second.remaining.length, 1);
});

test('gates-engine lesson context ranks by command match, caps at 1 lesson, and stays <= 300 chars', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ge-budget-'));
  const seenDir = path.join(dir, 'seen');
  const dedupeDir = path.join(dir, 'dedupe');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevDedupe = process.env.THUMBGATE_CONTEXT_DEDUPE_DIR;
  process.env.THUMBGATE_CONTEXT_DEDUPE_DIR = dedupeDir;
  try {
    const { formatNegativeLessonContext, combineWithSessionDedupe } = require('../scripts/gates-engine');
    const longAdvice = 'Verify the migration dry-run, inspect row counts, confirm rollback scripts exist, and paste the full verification output before running wrangler deploy against production workers.';
    const lessons = [
      {
        id: 'weak-match',
        signal: 'negative',
        relevanceScore: 0.9,
        title: 'MISTAKE: wrangler config warning',
        content: `How to avoid: ${longAdvice}`,
        tags: ['wrangler'],
      },
      {
        id: 'exact-match',
        signal: 'negative',
        relevanceScore: 0.85,
        title: 'MISTAKE: wrangler deploy with empty env',
        content: `How to avoid: Pass --env production explicitly on wrangler deploy. ${longAdvice}`,
        lastAction: { tool: 'Bash', command: 'npx wrangler deploy --env production' },
        tags: ['wrangler', 'deploy'],
      },
    ];

    const raw = formatNegativeLessonContext(lessons, {
      toolName: 'Bash',
      actionContext: 'Bash npx wrangler deploy --env production',
      sessionId: 'sess-ge-1',
      seenDir,
    });
    assert.ok(raw);
    assert.equal(filter.countLessons(raw), 1, 'at most one lesson bullet per call');
    assert.match(raw, /wrangler deploy with empty env/, 'command-matched lesson must rank first');
    assert.match(raw, /\(\+1 more: thumbgate lessons\)/);

    const injected = combineWithSessionDedupe(
      { session_id: 'sess-ge-1', tool_name: 'Bash' },
      raw,
      null,
      null,
      null,
    );
    assert.ok(injected && injected.length > 0);
    assert.ok(injected.length <= 300, `injected text must be <= 300 chars, got ${injected.length}: ${injected}`);
    assert.ok(Buffer.byteLength(injected, 'utf8') <= dedupe.DEFAULT_MAX_INJECTION_BYTES);
    assert.match(injected, /wrangler deploy with empty env/, 'truncation must keep lesson text, not an orphan header');
  } finally {
    if (prevDedupe === undefined) delete process.env.THUMBGATE_CONTEXT_DEDUPE_DIR;
    else process.env.THUMBGATE_CONTEXT_DEDUPE_DIR = prevDedupe;
  }
});

test('session-start stops re-printing foresight and daily self-review after compaction', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compact-quiet-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const feedbackDir = path.join(home, '.thumbgate');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(feedbackDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });

  // Fixture 1: daily self-review history snapshot (fresh, so no background cycle spawns).
  const snapshot = {
    at: new Date().toISOString(),
    repeatMissesPer100: 12.5,
    changes: [{ gateId: 'g1', from: 'block', to: 'warn', applied: false }],
  };
  fs.writeFileSync(path.join(feedbackDir, selfImprove.HISTORY_FILE), `${JSON.stringify(snapshot)}\n`);

  // Fixture 2: foresight cache for this fixture git project.
  const ctx = passiveLearn.projectContext(project);
  const passiveDir = passiveLearn.passiveDir(feedbackDir, ctx.projectKey);
  fs.mkdirSync(passiveDir, { recursive: true });
  fs.writeFileSync(path.join(passiveDir, 'foresight.json'), JSON.stringify({
    builtAt: Date.now(),
    entries: [{
      fingerprint: 'fail:git.push',
      kind: 'tool-failure',
      sessions: 3,
      window: 5,
      firstSeen: Date.now() - 86400_000,
      lastSeen: Date.now() - 1000,
      score: 2.5,
    }],
  }));
  fs.writeFileSync(path.join(passiveDir, 'state.json'), JSON.stringify({ finishedAt: Date.now(), files: {}, sessions: [] }));

  // Unit-level checks for compact source.
  assert.equal(selfImprove.sessionReminder(snapshot, { source: 'compact' }), null);
  assert.match(selfImprove.sessionReminder(snapshot, { source: 'startup' }), /ThumbGate daily self-review/);
  assert.deepEqual(passiveLearn.foresightLines(feedbackDir, ctx.projectKey, { source: 'compact' }), []);
  assert.ok(passiveLearn.foresightLines(feedbackDir, ctx.projectKey, { source: 'startup', record: false }).length > 0);

  // End-to-end session-start CLI check: startup shows both, compact suppresses both.
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_NO_AUTO_UPDATE: '1',
  };
  const runSessionStart = (source) => {
    const res = spawnSync(process.execPath, [cli, 'session-start'], {
      cwd: project,
      env,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'sess-compact-1', cwd: project }),
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  const startupOut = runSessionStart('startup');
  assert.match(startupOut, /ThumbGate daily self-review:/);
  assert.match(startupOut, /ThumbGate foresight/);

  const compactOut = runSessionStart('compact');
  assert.doesNotMatch(compactOut, /ThumbGate daily self-review:/, 'daily self-review must not re-print after compaction');
  assert.doesNotMatch(compactOut, /ThumbGate foresight/, 'foresight must not re-print after compaction');
});
