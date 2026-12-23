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

test('context-budget drops (+N more) when its parent lesson is already seen, and enforceInjectionBudget preserves valid UTF-8', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ctx-more-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cb = require('../scripts/context-budget');
  const env = { HOME: dir };

  const reminder1 = relevance.formatInjectableReminder(
    [{ id: 'a', whatToChange: 'Always check wrangler dry-run output before deploying worker.' }],
    { remainingCount: 2 },
  );
  const first = cb.budgetText(reminder1, { sessionId: 's-more', env });
  assert.match(first.text, /wrangler dry-run/);
  assert.match(first.text, /\(\+2 more: thumbgate lessons\)/);

  // Re-sending the same already-seen lesson with (+2 more) must NOT emit an orphan (+2 more) reminder.
  const repeat = cb.budgetText(reminder1, { sessionId: 's-more', env });
  assert.equal(repeat.text, '', 'seen lesson + (+N more) must produce empty output, not an orphan hint');

  // A different unseen lesson with the same (+2 more) count must STILL keep its (+2 more) hint.
  const reminder2 = relevance.formatInjectableReminder(
    [{ id: 'b', whatToChange: 'Always verify database migration rollback script before applying.' }],
    { remainingCount: 2 },
  );
  const second = cb.budgetText(reminder2, { sessionId: 's-more', env });
  assert.match(second.text, /migration rollback/);
  assert.match(second.text, /\(\+2 more: thumbgate lessons\)/);

  // Surrogate-safe UTF-8 truncation on 4-byte emoji never produces lone surrogates.
  const emojiLine = `  • ${'🚀'.repeat(120)}`;
  const truncated = dedupe.enforceInjectionBudget(emojiLine, 60);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 60);
  assert.ok(!/[\uD800-\uDFFF]/.test(truncated.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'must not split UTF-16 surrogate pairs');

  // ✗ example line stays bound as a sub-line to its parent lesson bullet in context-budget.
  const withExample = [
    '[ThumbGate] Past mistakes relevant to this action — read before proceeding:',
    '  • Always verify wrangler env name before deploying worker.',
    '    ✗ thumbed down: `npx wrangler deploy --env=""`',
    '    (+1 more: thumbgate lessons)',
  ].join('\n');
  const firstEx = cb.budgetText(withExample, { sessionId: 's-ex', env });
  assert.match(firstEx.text, /thumbed down/);
  assert.equal(cb.budgetText(withExample, { sessionId: 's-ex', env }).text, '', 'seen lesson drops example and (+1 more) together');
});

test('two-hook tool_use_id coordination prevents double-injection on the same tool call and resetSeenSession clears state', (t) => {
  const seenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-call-slot-'));
  t.after(() => fs.rmSync(seenDir, { recursive: true, force: true }));

  assert.equal(relevance.hasCallInjectedLesson({ sessionId: 'sess-duo', toolUseId: 'toolu_123', seenDir }), false);
  relevance.markLessonsSeen([{ id: 'l-first' }], { sessionId: 'sess-duo', toolUseId: 'toolu_123', seenDir });
  assert.equal(relevance.hasCallInjectedLesson({ sessionId: 'sess-duo', toolUseId: 'toolu_123', seenDir }), true);
  assert.equal(relevance.hasCallInjectedLesson({ sessionId: 'sess-duo', toolUseId: 'toolu_999', seenDir }), false);

  assert.equal(relevance.resetSeenSession('sess-duo', { seenDir }), true);
  assert.equal(relevance.hasCallInjectedLesson({ sessionId: 'sess-duo', toolUseId: 'toolu_123', seenDir }), false);
});

test('allMatched retains already-seen lessons for risk blocking, env cap applies to Hook 1, and conversation_id resolves consistently', (t) => {
  const seenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-all-matched-'));
  t.after(() => fs.rmSync(seenDir, { recursive: true, force: true }));
  const sessionKey = require('../scripts/session-key');

  const highRiskLesson = {
    id: 'lesson-deploy-prod',
    title: 'MISTAKE: unverified prod deploy',
    whatToChange: 'Always run smoke checks before deploy to prod cluster.',
    tags: ['deploy-prod', 'deploy'],
    metadata: { toolsUsed: ['Bash'], project: 'thumbgate' },
    scope: { projectId: 'thumbgate' },
  };
  const opts = {
    toolName: 'Bash',
    actionContext: 'Bash deploy prod cluster',
    project: 'thumbgate',
    sessionId: 'sess-risk-1',
    seenDir,
  };

  const first = relevance.rankInjectableLessons([highRiskLesson], opts);
  assert.equal(first.selected.length, 1);
  assert.equal(first.allMatched.length, 1);

  // On a repeat call in the same session, selected is empty (already shown) but allMatched still carries it for maybeBlockOnRisk.
  const second = relevance.rankInjectableLessons([highRiskLesson], opts);
  assert.equal(second.selected.length, 0);
  assert.equal(second.allMatched.length, 1);
  assert.equal(second.allMatched[0].id, 'lesson-deploy-prod');

  // Hook 1 reminder respects THUMBGATE_MAX_INJECTION_BYTES override.
  const prevCap = process.env.THUMBGATE_MAX_INJECTION_BYTES;
  process.env.THUMBGATE_MAX_INJECTION_BYTES = '420';
  try {
    const longLesson = {
      id: 'lesson-long-cap',
      whatToChange: 'Verify '.repeat(60),
    };
    const reminder = relevance.formatInjectableReminder([longLesson]);
    assert.ok(reminder.length > 300 && reminder.length <= 420, `expected 300 < len <= 420, got ${reminder.length}`);
  } finally {
    if (prevCap === undefined) delete process.env.THUMBGATE_MAX_INJECTION_BYTES;
    else process.env.THUMBGATE_MAX_INJECTION_BYTES = prevCap;
  }

  // Session key honors conversation_id / conversationId.
  assert.equal(sessionKey.resolveSessionKey({ conversation_id: 'conv-abc' }), 'conv-abc');
  assert.equal(sessionKey.resolveSessionKey({ conversationId: 'conv-xyz' }), 'conv-xyz');

  // enforceInjectionBudget skips an overflowing second section header instead of emitting a truncated header.
  const multiSection = [
    '[ThumbGate] Past mistakes:',
    '  • Keep wrangler env explicit when deploying workers.',
    '',
    '[ThumbGate] Recent corrective actions:',
    '  • Another long line that does not fit.',
  ].join('\n');
  const budgeted = dedupe.enforceInjectionBudget(multiSection, 115);
  assert.doesNotMatch(budgeted, /Recent corrective/);
  assert.ok(!budgeted.endsWith('\n'), 'must strip trailing blank line after dropping overflowing header');

  // Indented lesson bullet ending with ':' must NEVER be misclassified as a header or wiped.
  const colonBullet = [
    '[ThumbGate] Past mistakes relevant to this action:',
    '  • Never run prod deploy without checking:',
    '    → Verify dry-run output and migration rollback script before applying changes to production.',
  ].join('\n');
  const colonOut = dedupe.enforceInjectionBudget(colonBullet, 110);
  assert.match(colonOut, /Never run prod deploy without checking:/, 'indented colon bullet must survive');
  assert.equal(filter.countLessons(colonOut), 1);

  // Hook 1 reminder enforces UTF-8 byte cap (<= 300 bytes) on 4-byte emoji.
  const emojiReminder = relevance.formatInjectableReminder([{ id: 'emoji-1', whatToChange: '🚀'.repeat(100) }]);
  assert.ok(Buffer.byteLength(emojiReminder, 'utf8') <= 300, `expected <= 300 UTF-8 bytes, got ${Buffer.byteLength(emojiReminder, 'utf8')}`);
});

test('paired hook-pre-tool-use suppresses display, maybeBlockOnRisk blocks via allMatched even when seen, and compact deletes seenStorePath', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-paired-hook-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'thumbgate');
  const feedbackDir = path.join(home, '.thumbgate');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(feedbackDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });

  const proj = require('../scripts/project-identity').resolveLocalProject(project);
  const scopeProj = require('../scripts/project-scope').resolveProjectFromCwd(project);
  const highRiskMemory = {
    id: 'mem-prod-risk-1',
    category: 'error',
    title: 'MISTAKE: unverified prod cluster deploy',
    content: 'What went wrong: skipped smoke test on prod deploy\nHow to avoid: Run smoke test before prod cluster deploy.',
    tags: ['negative', 'deploy-prod', 'deploy', 'prod'],
    projectKey: proj.projectKey,
    projectName: proj.projectName,
    identitySource: proj.identitySource,
    metadata: { toolsUsed: ['Bash'], project: scopeProj },
    scope: { projectId: scopeProj },
    timestamp: new Date(Date.now() - 48 * 3600_000).toISOString(),
  };
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${JSON.stringify(highRiskMemory)}\n`);

  const hookScript = path.join(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const sessionId = `sess-paired-${process.pid}-${Date.now()}`;
  const seenFile = relevance.seenStorePath(sessionId);
  t.after(() => { try { fs.unlinkSync(seenFile); } catch {} });

  const baseEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_HOOK_LESSONS: 'true',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_NO_AUTO_UPDATE: '1',
    CURSOR_SESSION_ID: sessionId,
  };
  delete baseEnv.CLAUDE_PLUGIN_ROOT;
  const payload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'deploy prod cluster --release' },
    tool_use_id: 'toolu_paired_1',
    cwd: project,
  });

  // 1. Paired mode suppresses lesson display (delegated to gate-check) and skips writing seenStorePath.
  const pairedAllow = spawnSync(process.execPath, [hookScript], {
    cwd: project,
    env: { ...baseEnv, THUMBGATE_HOOK_PAIRED: '1' },
    input: payload,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(pairedAllow.status, 0, pairedAllow.stderr);
  assert.doesNotMatch(pairedAllow.stdout, /ThumbGate prior lesson/);
  assert.equal(fs.existsSync(seenFile), false, 'paired Hook 1 must not emit or mark seen');

  // 2. Standalone mode emits <= 300 UTF-8 bytes and records seenStorePath under CURSOR_SESSION_ID.
  const standalone = spawnSync(process.execPath, [hookScript], {
    cwd: project,
    env: { ...baseEnv, THUMBGATE_HOOK_PAIRED: '0' },
    input: payload,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(standalone.status, 0, standalone.stderr);
  const standaloneJson = JSON.parse(standalone.stdout || '{}');
  const standaloneCtx = standaloneJson.hookSpecificOutput && standaloneJson.hookSpecificOutput.additionalContext || '';
  assert.match(standaloneCtx, /ThumbGate prior lesson/);
  assert.ok(Buffer.byteLength(standaloneCtx, 'utf8') <= 300, `standalone Hook 1 exceeded 300 bytes: ${Buffer.byteLength(standaloneCtx, 'utf8')}`);
  assert.equal(fs.existsSync(seenFile), true, 'standalone Hook 1 must persist seenStorePath');

  // 3. Even after mem-prod-risk-1 is already seen (selected === []), rankInjectableLessons.allMatched
  //    keeps it visible to hook-pre-tool-use.maybeBlockOnRisk when THUMBGATE_HOOKS_ENFORCE=1.
  const repeatRank = relevance.rankInjectableLessons([highRiskMemory], {
    toolName: 'Bash',
    actionContext: 'Bash deploy prod cluster --release',
    project: scopeProj,
    sessionId,
    record: false,
  });
  assert.equal(repeatRank.selected.length, 0, 'already-seen lesson must not re-display');
  assert.equal(repeatRank.allMatched.length, 1, 'already-seen lesson must remain in allMatched');

  const riskScorerPath = require.resolve('../scripts/risk-scorer');
  const origRiskExports = require.cache[riskScorerPath];
  require.cache[riskScorerPath] = {
    id: riskScorerPath,
    filename: riskScorerPath,
    loaded: true,
    exports: { getRiskSummary: () => ({ highRiskTags: [{ key: 'deploy-prod', risk: 9 }] }) },
  };
  const prevEnforce = process.env.THUMBGATE_HOOKS_ENFORCE;
  process.env.THUMBGATE_HOOKS_ENFORCE = '1';
  try {
    const hook = require('../scripts/hook-pre-tool-use');
    const blockReason = hook.maybeBlockOnRisk(repeatRank.allMatched);
    assert.ok(typeof blockReason === 'string' && blockReason.length > 0, 'maybeBlockOnRisk must block via allMatched');
    assert.match(blockReason, /ThumbGate blocked.*deploy-prod/);
  } finally {
    if (prevEnforce === undefined) delete process.env.THUMBGATE_HOOKS_ENFORCE;
    else process.env.THUMBGATE_HOOKS_ENFORCE = prevEnforce;
    if (origRiskExports) require.cache[riskScorerPath] = origRiskExports;
    else delete require.cache[riskScorerPath];
  }

  // 4. session-start with source='compact' resolves CURSOR_SESSION_ID via resolveSessionKey and deletes seenFile.
  const compactRes = spawnSync(process.execPath, [cli, 'session-start'], {
    cwd: project,
    env: baseEnv,
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', cwd: project }),
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(compactRes.status, 0, compactRes.stderr);
  assert.equal(fs.existsSync(seenFile), false, 'compact must delete seenStorePath resolved via CURSOR_SESSION_ID');
});

test('evaluateGateCheck and evaluateGateCheckBudgeted defer seen-store commit on block/ask/timeout and avoid cross-store starvation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gate-core-seen-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const feedbackDir = path.join(home, '.thumbgate');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(feedbackDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });

  const proj = require('../scripts/project-identity').resolveLocalProject(project);
  const scopeProj = require('../scripts/project-scope').resolveProjectFromCwd(project);
  // Timestamp 48h ago so recent-mistakes (24h window) stays empty and lessonContext is isolated.
  const oldTs = new Date(Date.now() - 48 * 3600_000).toISOString();
  const lessonA = {
    id: 'mem-wrangler-a',
    category: 'error',
    title: 'MISTAKE: wrangler deploy missing production env',
    content: 'What went wrong: deployed to wrong worker\nHow to avoid: Always pass --env production to wrangler deploy.',
    lastAction: { tool: 'Bash', command: 'npx wrangler deploy --env production' },
    tags: ['negative', 'wrangler', 'deploy'],
    projectKey: proj.projectKey,
    projectName: proj.projectName,
    identitySource: proj.identitySource,
    metadata: { toolsUsed: ['Bash'], project: scopeProj },
    scope: { projectId: scopeProj },
    timestamp: oldTs,
  };
  const lessonB = {
    id: 'mem-wrangler-b',
    category: 'error',
    title: 'MISTAKE: wrangler deploy skipped dry run',
    content: 'What went wrong: broken bundle shipped\nHow to avoid: Run wrangler deploy --dry-run before publishing.',
    tags: ['negative', 'wrangler', 'deploy'],
    projectKey: proj.projectKey,
    projectName: proj.projectName,
    identitySource: proj.identitySource,
    metadata: { toolsUsed: ['Bash'], project: scopeProj },
    scope: { projectId: scopeProj },
    timestamp: oldTs,
  };
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${JSON.stringify(lessonA)}\n${JSON.stringify(lessonB)}\n`);

  const sessionId = `sess-gatecore-${process.pid}-${Date.now()}`;
  const seenFile = relevance.seenStorePath(sessionId);
  t.after(() => { try { fs.unlinkSync(seenFile); } catch {} });

  const prevFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  t.after(() => {
    if (prevFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prevFeedbackDir;
  });

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_HOOK_LESSONS: 'true',
    THUMBGATE_NO_TELEMETRY: '1',
  };
  const gateCore = require('../scripts/gate-check-core');
  const cb = require('../scripts/context-budget');

  // 1a. Blocked call must NOT mark any lesson seen.
  const deniedOut = await gateCore.evaluateGateCheck({
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf / && npx wrangler deploy --env production' },
    session_id: sessionId,
    tool_use_id: 'toolu_deny_1',
    cwd: project,
  }, { env, skipBaselineUpsell: true });
  assert.match(deniedOut, /"permissionDecision":"deny"/);
  assert.equal(fs.existsSync(seenFile), false, 'blocked call must not mutate seenStorePath');

  // 1b. 'ask' refusal must NOT mark any lesson seen.
  const ge = require('../scripts/gates-engine');
  const origRunAsync = ge.runAsync;
  ge.runAsync = async (inp, opts) => {
    if (Array.isArray(opts && opts.pendingSeen)) opts.pendingSeen.push(lessonA);
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: 'owner approval required',
        additionalContext: '[ThumbGate] Past mistakes\n  • wrangler deploy missing production env',
      },
    });
  };
  try {
    const askOut = await gateCore.evaluateGateCheck({
      tool_name: 'Bash',
      tool_input: { command: 'npx wrangler deploy --env production' },
      session_id: sessionId,
      tool_use_id: 'toolu_ask_1',
      cwd: project,
    }, { env, skipBaselineUpsell: true });
    assert.equal(JSON.parse(askOut).hookSpecificOutput.permissionDecision, 'ask');
    assert.equal(fs.existsSync(seenFile), false, 'ask refusal must not mutate seenStorePath');
  } finally {
    ge.runAsync = origRunAsync;
  }

  // 1c. Timed-out evaluateGateCheckBudgeted must abort seen-store commit.
  ge.runAsync = async (inp, opts) => {
    await new Promise((r) => setTimeout(r, 80));
    if (Array.isArray(opts && opts.pendingSeen)) opts.pendingSeen.push(lessonA);
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[ThumbGate] Past mistakes\n  • slow' } });
  };
  try {
    const timed = await gateCore.evaluateGateCheckBudgeted({
      tool_name: 'Bash',
      tool_input: { command: 'npx wrangler deploy --env production' },
      session_id: sessionId,
      tool_use_id: 'toolu_timeout_1',
      cwd: project,
    }, { env, budgetMs: 10, skipBaselineUpsell: true });
    assert.equal(timed.timedOut, true);
    assert.equal(fs.existsSync(seenFile), false, 'timed-out gate-check must not commit seenStorePath');
  } finally {
    ge.runAsync = origRunAsync;
  }

  // 2. Simulate Lesson A already shown in context-budget.json while NOT yet in seenStorePath:
  //    Call 1 drops Lesson A as seen and syncs seenStorePath; Call 2 immediately emits Lesson B
  //    (no head-of-line starvation!).
  cb.budgetText(
    [
      '[ThumbGate] Past mistakes relevant to this action — read before proceeding:',
      '  • wrangler deploy missing production env',
      '    → Always pass --env production to wrangler deploy.',
      '    ✗ thumbed down: `npx wrangler deploy --env production`',
    ].join('\n'),
    { sessionId, env },
  );

  const call1 = await gateCore.evaluateGateCheckBudgeted({
    tool_name: 'Bash',
    tool_input: { command: 'npx wrangler deploy --env production' },
    session_id: sessionId,
    tool_use_id: 'toolu_sync_1',
    cwd: project,
  }, { env, skipBaselineUpsell: true });
  const parsed1 = JSON.parse(call1.output);
  assert.equal(call1.timedOut, false);
  assert.equal(parsed1.hookSpecificOutput && parsed1.hookSpecificOutput.additionalContext || '', '');
  assert.equal(fs.existsSync(seenFile), true, 'seenDropped must sync Lesson A into seenStorePath');

  const call2 = await gateCore.evaluateGateCheckBudgeted({
    tool_name: 'Bash',
    tool_input: { command: 'npx wrangler deploy --env production' },
    session_id: sessionId,
    tool_use_id: 'toolu_sync_2',
    cwd: project,
  }, { env, skipBaselineUpsell: true });
  const parsed2 = JSON.parse(call2.output);
  const ctx2 = parsed2.hookSpecificOutput && parsed2.hookSpecificOutput.additionalContext || '';
  assert.match(ctx2, /wrangler deploy skipped dry run/, 'Lesson B must surface on follow-up call without starvation');
  assert.ok(Buffer.byteLength(ctx2, 'utf8') <= 300, `Lesson B injection must stay <= 300 bytes, got ${Buffer.byteLength(ctx2, 'utf8')}`);
});


