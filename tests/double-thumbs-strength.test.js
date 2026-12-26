'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.js');
const REMOTE_CAPTURE_PATH = path.join(REPO_ROOT, 'scripts', 'remote-feedback-capture.js');

const { LOUD_WORDS } = require('../scripts/feedback-quality');
const {
  VALID_STRENGTHS,
  normalizeFeedbackStrength,
  validateFeedbackMemory,
  resolveFeedbackAction,
} = require('../scripts/feedback-schema');
const { isTypedThumbsDown } = require('../scripts/feedback-history-distiller');
const { captureFeedback } = require('../scripts/feedback-loop');
const { findNearDuplicate } = require('../scripts/feedback-actor');
const { mergeIntoExisting } = require('../scripts/lesson-synthesis');
const { processInlineFeedback, formatCliOutput } = require('../scripts/cli-feedback');
const { toHistoryCandidate } = require('../scripts/claude-feedback-sync');
const { captureFeedbackRemote } = require('../scripts/remote-feedback-capture');
const { buildLessonExport } = require('../scripts/lesson-export');
const { sanitizeSyncRow, syncHostedFeedback } = require('../scripts/hosted-feedback-sync');
const { TOOLS } = require('../scripts/tool-registry');
const { scoreRelevance, retrieveRelevantLessons } = require('../scripts/lesson-retrieval');
const { rerankLessons } = require('../scripts/lesson-reranker');
const { attributeBoost, pragmaticHybridSearch } = require('../scripts/pragmatic-hybrid-search');
const { scorePromptLesson, selectPromptLessons, formatPromptReminder } = require('../scripts/prompt-lessons');
const { searchLessons: searchLessonsJsonl } = require('../scripts/lesson-search');
const autoPromote = require('../scripts/auto-promote-gates');
const selfImprove = require('../scripts/self-improve');
const gatesEngine = require('../scripts/gates-engine');
const readOnlyFastPath = require('../scripts/read-only-fast-path');
const sendGate = require('../scripts/send-gate');
const lessonToCheck = require('../scripts/lesson-to-check');
const { createApiServer, __test__: serverTest } = require('../src/api/server');

function makeTmpDir(prefix = 'tg-double-thumbs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// =========================================================================
// 1. Schema, Quality & History Distiller
// =========================================================================

test('normalizeFeedbackStrength handles default, valid 1|2, and strict invalid inputs', () => {
  assert.deepEqual([...VALID_STRENGTHS], [1, 2]);
  assert.equal(normalizeFeedbackStrength(undefined), 1);
  assert.equal(normalizeFeedbackStrength(null), 1);
  assert.equal(normalizeFeedbackStrength(''), 1);
  assert.equal(normalizeFeedbackStrength('   '), 1);
  assert.equal(normalizeFeedbackStrength(1), 1);
  assert.equal(normalizeFeedbackStrength('1'), 1);
  assert.equal(normalizeFeedbackStrength(2), 2);
  assert.equal(normalizeFeedbackStrength('2'), 2);
  assert.equal(normalizeFeedbackStrength(' 2 '), 2);
  assert.equal(normalizeFeedbackStrength(3), 1);
  assert.equal(normalizeFeedbackStrength(0), 1);
  assert.equal(normalizeFeedbackStrength(1.5), 1);

  assert.equal(normalizeFeedbackStrength(undefined, { strict: true }), 1);
  assert.equal(normalizeFeedbackStrength(null, { strict: true }), 1);
  assert.equal(normalizeFeedbackStrength(2, { strict: true }), 2);
  assert.equal(normalizeFeedbackStrength('2', { strict: true }), 2);
  assert.equal(normalizeFeedbackStrength('', { strict: true }), null);
  assert.equal(normalizeFeedbackStrength('   ', { strict: true }), null);
  assert.equal(normalizeFeedbackStrength(0, { strict: true }), null);
  assert.equal(normalizeFeedbackStrength(3, { strict: true }), null);
  assert.equal(normalizeFeedbackStrength(1.5, { strict: true }), null);
  assert.equal(normalizeFeedbackStrength('strong', { strict: true }), null);
  assert.equal(normalizeFeedbackStrength(true, { strict: true }), null);
});

test('validateFeedbackMemory and resolveFeedbackAction persist and validate strength', () => {
  const res = resolveFeedbackAction({
    signal: 'negative',
    strength: 2,
    context: 'Agent skipped tests before pushing',
    whatWentWrong: 'Pushed without running npm test',
    whatToChange: 'Always run npm test before push',
    tags: ['testing'],
  });
  assert.equal(res.type, 'store-mistake');
  assert.equal(res.memory.strength, 2);
  assert.equal(validateFeedbackMemory(res.memory).valid, true);

  const invalid = validateFeedbackMemory({ ...res.memory, strength: 3 });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.issues.some((i) => i.includes('strength')));

  const invalidFloat = validateFeedbackMemory({ ...res.memory, strength: 1.5 });
  assert.equal(invalidFloat.valid, false);
});

test('isTypedThumbsDown recognizes LOUD_WORDS prefixes for double thumbs', () => {
  assert.ok(LOUD_WORDS instanceof RegExp);
  assert.equal(isTypedThumbsDown('double thumbs down: skipped tests'), true);
  assert.equal(isTypedThumbsDown('a huge thumbs down: pushed without checking'), true);
  assert.equal(isTypedThumbsDown('2 thumbs down: force pushed main'), true);
  assert.equal(isTypedThumbsDown('massive thumbs down on that commit'), true);
  assert.equal(isTypedThumbsDown('ordinary sentence about database indexing'), false);
});

// =========================================================================
// 2. Capture Loop, Enrichment, Synthesis & SQLite Persistence
// =========================================================================

test('captureFeedback validates explicit strength, infers from text, and inherits on enrichedDuplicateOf', () => {
  const feedbackDir = makeTmpDir('tg-loop-');
  try {
    // Explicit invalid or blank strength is rejected immediately
    const badBlank = captureFeedback({
      signal: 'down',
      strength: '',
      context: 'Skipped tests before commit',
      whatWentWrong: 'No tests ran',
      whatToChange: 'Run npm test',
      feedbackDir,
      cwd: feedbackDir,
    });
    assert.equal(badBlank.accepted, false);
    assert.match(badBlank.reason, /strength/i);

    const badOutOfRange = captureFeedback({
      signal: 'down',
      strength: 3,
      context: 'Skipped tests before commit',
      whatWentWrong: 'No tests ran',
      whatToChange: 'Run npm test',
      feedbackDir,
      cwd: feedbackDir,
    });
    assert.equal(badOutOfRange.accepted, false);
    assert.match(badOutOfRange.reason, /strength/i);

    // Inference from text when strength omitted
    const inferred = captureFeedback({
      signal: 'down',
      context: '👎👎 Ran npm publish without checking frozen package rule',
      whatWentWrong: 'Tried publishing frozen npm package',
      whatToChange: 'Never run npm publish in ThumbGate',
      feedbackDir,
      cwd: feedbackDir,
    });
    assert.equal(inferred.accepted, true);
    assert.equal(inferred.feedbackEvent.strength, 2);
    assert.equal(inferred.memoryRecord.strength, 2);

    // Bare double thumb followed by detailed follow-up enriches with strength 2
    const bareDir = makeTmpDir('tg-bare-enrich-');
    try {
      withEnv({ THUMBGATE_FEEDBACK_DIR: bareDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, () => {
        const bare = captureFeedback({
          signal: 'down',
          strength: 2,
          reviewOrigin: 'human',
          actor: 'human',
          sessionId: 'sess_bare_enrich',
          context: '',
          cwd: bareDir,
        });
        assert.equal(bare.accepted, true);
        assert.equal(bare.feedbackEvent.strength, 2);

        const dupe = findNearDuplicate(
          path.join(bareDir, 'feedback-log.jsonl'),
          { signal: 'negative' },
        );
        assert.ok(dupe);
        assert.equal(dupe.strength, 2);

        const enriched = captureFeedback({
          signal: 'down',
          reviewOrigin: 'automated',
          actor: 'agent',
          sessionId: 'sess_bare_enrich',
          context: 'Agent edited package-lock.json directly instead of running npm install',
          whatWentWrong: 'Hand-edited lockfile broke integrity hashes',
          whatToChange: 'Always update dependencies via npm install',
          cwd: bareDir,
        });
        assert.equal(enriched.accepted, true);
        assert.equal(enriched.duplicateOf, bare.feedbackEvent.id);
        assert.equal(enriched.feedbackEvent.strength, 2);
        assert.equal(enriched.memoryRecord.strength, 2);
      });
    } finally {
      fs.rmSync(bareDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('mergeIntoExisting computes monotonic clamped max strength', () => {
  const dir = makeTmpDir('tg-synth-');
  const memPath = path.join(dir, 'memory-log.jsonl');
  try {
    const baseLesson = { id: 'mem_1', strength: 1, title: 'A', content: 'A', tags: ['ci'], reinforcementCount: 1 };
    fs.writeFileSync(memPath, `${JSON.stringify(baseLesson)}\n`);

    const mergedUp = mergeIntoExisting(
      memPath,
      baseLesson,
      { id: 'mem_2', strength: 2, title: 'A', content: 'A', tags: ['ci'] },
      { id: 'fb_2', strength: 2, timestamp: new Date().toISOString() },
    );
    assert.equal(mergedUp.strength, 2);

    const keptStrong = mergeIntoExisting(
      memPath,
      { ...baseLesson, strength: 2 },
      { id: 'mem_2', strength: 1, title: 'A', content: 'A', tags: ['ci'] },
      { id: 'fb_3', strength: 1, timestamp: new Date().toISOString() },
    );
    assert.equal(keptStrong.strength, 2);

    const clamped = mergeIntoExisting(
      memPath,
      { ...baseLesson, strength: 99 },
      { id: 'mem_2', strength: 5, title: 'A', content: 'A', tags: ['ci'] },
      { id: 'fb_4', strength: 0, timestamp: new Date().toISOString() },
    );
    assert.equal(clamped.strength, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lesson-db migrates legacy DB, upgrades strength on Layer 1 & Layer 2 dedup, compacts by strength, and boosts FTS5 & LIKE search', () => {
  const lessonDb = require('../scripts/lesson-db');
  const tmpDir = makeTmpDir('tg-sqlite-');
  const dbPath = path.join(tmpDir, 'lessons.sqlite');
  let db;
  try {
    db = lessonDb.initDB(dbPath);
    const cols = db.prepare('PRAGMA table_info(lessons)').all().map((c) => c.name);
    assert.ok(cols.includes('strength'), 'lessons table has strength column');

    const now = new Date().toISOString();
    // Insert two equally matching lessons: one strength 1, one strength 2
    lessonDb.upsertLesson(db, {
      id: 'fb_s1',
      signal: 'negative',
      strength: 1,
      context: 'deploying without smoke test verification on staging',
      whatWentWrong: 'staging smoke test skipped before deploy',
      whatToChange: 'run staging smoke test before deploy',
      tags: ['deploy'],
      timestamp: now,
    }, { id: 'mem_s1', importance: 'high', content: 'staging smoke test skipped' });

    lessonDb.upsertLesson(db, {
      id: 'fb_s2',
      signal: 'negative',
      strength: 2,
      context: 'deploying without smoke test verification on production',
      whatWentWrong: 'production smoke test skipped before deploy',
      whatToChange: 'run production smoke test before deploy',
      tags: ['deploy'],
      timestamp: now,
    }, { id: 'mem_s2', importance: 'high', content: 'production smoke test skipped' });

    // FTS5 search boosts strength 2 above identical-BM25 strength 1
    const fts = lessonDb.searchLessons(db, 'smoke test deploy', { limit: 10 });
    assert.equal(fts.length, 2);
    assert.equal(fts[0].id, 'mem_s2');
    assert.equal(fts[0].strength, 2);

    // Layer 1 dedup upgrades strength 1 -> 2 monotonically and never downgrades 2 -> 1
    const dupUp = lessonDb.upsertLesson(db, {
      id: 'fb_s1_dup',
      signal: 'negative',
      strength: 2,
      context: 'deploying without smoke test verification on staging',
      whatWentWrong: 'staging smoke test skipped before deploy',
      whatToChange: 'run staging smoke test before deploy',
      tags: ['deploy'],
      timestamp: now,
    }, { id: 'mem_s1_dup', importance: 'high', content: 'staging smoke test skipped' });
    assert.equal(dupUp, null);
    const row1 = db.prepare('SELECT strength FROM lessons WHERE id = ?').get('mem_s1');
    assert.equal(row1.strength, 2);

    const dupNoDown = lessonDb.upsertLesson(db, {
      id: 'fb_s2_dup',
      signal: 'negative',
      strength: 1,
      context: 'deploying without smoke test verification on production',
      whatWentWrong: 'production smoke test skipped before deploy',
      whatToChange: 'run production smoke test before deploy',
      tags: ['deploy'],
      timestamp: now,
    }, { id: 'mem_s2_dup', importance: 'high', content: 'production smoke test skipped' });
    assert.equal(dupNoDown, null);
    const row2 = db.prepare('SELECT strength FROM lessons WHERE id = ?').get('mem_s2');
    assert.equal(row2.strength, 2);

    // Fallback LIKE search (special chars query) succeeds
    const likeRes = lessonDb.searchLessons(db, '+++***', { limit: 10 });
    assert.ok(Array.isArray(likeRes));

    // Compaction prefers strength 2 survivor over equal-importance newer strength 1
    const olderTs = '2026-12-01T10:00:00.000Z';
    const newerTs = '2026-12-20T10:00:00.000Z';
    db.prepare(`
      INSERT INTO lessons (id, signal, strength, context, whatWentWrong, whatToChange, tags, domain, importance, timestamp, projectKey)
      VALUES (?, 'negative', 2, 'terraform apply without plan', 'skipped plan', 'always run terraform plan', '["infra"]', 'infra', 'high', ?, 'prj_cmp')
    `).run('fb_cmp_strong', olderTs);
    db.prepare(`
      INSERT INTO lessons (id, signal, strength, context, whatWentWrong, whatToChange, tags, domain, importance, timestamp, projectKey)
      VALUES (?, 'negative', 1, 'terraform apply without plan', 'skipped plan', 'always run terraform plan', '["infra"]', 'infra', 'high', ?, 'prj_cmp')
    `).run('fb_cmp_weak', newerTs);
    const compacted = lessonDb.compactLessons(db);
    assert.ok(compacted.removed >= 1);
    const strongRow = db.prepare('SELECT id, strength FROM lessons WHERE id = ?').get('fb_cmp_strong');
    assert.equal(strongRow.strength, 2);
  } finally {
    if (db) db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. CLI, Prompt Hook, Sync, Export & MCP Surfaces
// =========================================================================

test('CLI capture parses multi-word double-thumb positional phrases, --strength, bare captures, and rejects blank --strength=', () => {
  const feedbackDir = makeTmpDir('tg-cli-');
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' };
  try {
    // 1. Bare 2-word emoji double thumb with --json (unpromoted, memoryId === null)
    const bareEmoji = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', '👎', '👎', '--json'], { env, encoding: 'utf8' }));
    assert.equal(bareEmoji.ok, true);
    assert.equal(bareEmoji.signal, 'down');
    assert.equal(bareEmoji.strength, 2);
    assert.equal(bareEmoji.memoryId, null);

    // 2. Bare 3-word "double thumbs down --json"
    const bareThree = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', 'double', 'thumbs', 'down', '--json'], { env, encoding: 'utf8' }));
    assert.equal(bareThree.ok, true);
    assert.equal(bareThree.strength, 2);
    assert.equal(bareThree.memoryId, null);

    // 3. Bare 4-word "a huge thumbs down --json"
    const bareFour = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', 'a', 'huge', 'thumbs', 'down', '--json'], { env, encoding: 'utf8' }));
    assert.equal(bareFour.ok, true);
    assert.equal(bareFour.strength, 2);
    assert.equal(bareFour.memoryId, null);

    // 4. Contextual 4-word phrase preserves exact context, whatWentWrong, whatToChange without re-reading "thumbs"/"down"
    const ctxDir = makeTmpDir('tg-cli-ctx-');
    const ctxEnv = { ...process.env, THUMBGATE_FEEDBACK_DIR: ctxDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' };
    try {
      const fourWord = JSON.parse(execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', 'a', 'huge', 'thumbs', 'down', 'Ran kubectl delete pod', '--what-went-wrong=Deleted prod pod', '--what-to-change=Use staging kubeconfig', '--json'],
        { env: ctxEnv, encoding: 'utf8' },
      ));
      assert.equal(fourWord.ok, true);
      assert.equal(fourWord.strength, 2);
      const rows = readJsonl(path.join(ctxDir, 'feedback-log.jsonl'));
      const last = rows.at(-1);
      assert.equal(last.strength, 2);
      assert.equal(last.context, 'Ran kubectl delete pod');
      assert.equal(last.whatWentWrong, 'Deleted prod pod');
      assert.equal(last.whatToChange, 'Use staging kubeconfig');

      // 5. Quoted single-arg double thumb with trailing text
      const quoted = JSON.parse(execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', '👎👎 skipped migration dry-run', '--json'],
        { env: ctxEnv, encoding: 'utf8' },
      ));
      assert.equal(quoted.ok, true);
      assert.equal(quoted.strength, 2);

      // 6. Explicit --strength=2 in text mode shows Strength: 2 (double)
      const textOut = execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', 'down', '--strength=2', '--context=Ran rm -rf dist', '--what-went-wrong=Wiped build cache', '--what-to-change=Use clean script'],
        { env: ctxEnv, encoding: 'utf8' },
      );
      assert.match(textOut, /Strength\s*:\s*2 \(double\)/);

      // 7. Blank --strength= exits 1
      const bad = spawnSync(process.execPath, [CLI_PATH, 'capture', 'down', '--strength=', '--context=test'], { env: ctxEnv, encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /Invalid --strength/i);
    } finally {
      fs.rmSync(ctxDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('cli-feedback, claude-feedback-sync, remote-feedback-capture, lesson-export, and hosted-feedback-sync preserve strength and provenance', async () => {
  // cli-feedback
  const dir = makeTmpDir('tg-inline-');
  try {
    const res = withEnv({ THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, () => processInlineFeedback({
      signal: 'down',
      strength: 2,
      context: 'Skipped unit tests after refactoring parser',
      whatWentWrong: 'Did not run node --test',
      whatToChange: 'Always run covering test file',
      cwd: dir,
    }));
    assert.equal(res.feedbackResult.feedbackEvent.strength, 2);
    const formatted = formatCliOutput(res);
    assert.match(formatted, /👎👎 Double thumbs down recorded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // claude-feedback-sync
  const candidate = toHistoryCandidate({
    display: 'double thumbs down: stopped checking lint before commit',
    timestamp: Date.now(),
    project: '/tmp/example',
  });
  assert.ok(candidate);
  assert.equal(candidate.signal, 'down');
  assert.equal(candidate.strength, 2);

  // remote-feedback-capture validates invalid strength BEFORE checking missing credentials
  const badRemote = await captureFeedbackRemote({ signal: 'down', strength: 3, context: 'test', env: {} });
  assert.equal(badRemote.ok, false);
  assert.equal(badRemote.error, 'invalid_strength');

  const badRemoteBlank = await captureFeedbackRemote({ signal: 'down', strength: '', context: 'test', env: {} });
  assert.equal(badRemoteBlank.ok, false);
  assert.equal(badRemoteBlank.error, 'invalid_strength');

  let capturedBody = null;
  const okRemote = await captureFeedbackRemote({
    signal: 'down',
    strength: '2',
    context: 'Force pushed staging',
    env: { THUMBGATE_API_URL: 'https://thumbgate.test', THUMBGATE_API_KEY: 'test-key' },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: true }) };
    },
  });
  assert.equal(okRemote.ok, true);
  assert.equal(capturedBody.strength, 2);

  // CLI wrapper forwards --strength=3 -> fails with invalid_strength
  const cliBad = spawnSync(process.execPath, [REMOTE_CAPTURE_PATH, '--signal=down', '--strength=3', '--context=foo'], { encoding: 'utf8' });
  assert.notEqual(cliBad.status, 0);
  assert.match(`${cliBad.stdout}${cliBad.stderr}`, /invalid_strength/i);

  // lesson-export includes strength, reviewOrigin, actor
  const exportDir = makeTmpDir('tg-export-');
  try {
    fs.writeFileSync(path.join(exportDir, 'memory-log.jsonl'), `${JSON.stringify({
      id: 'mem_exp_1',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      title: 'Do not force push',
      content: 'Never force push main',
      tags: ['git'],
      timestamp: new Date().toISOString(),
    })}\n`);
    const exported = buildLessonExport({ feedbackDir: exportDir });
    assert.equal(exported.lessons[0].strength, 2);
    assert.equal(exported.lessons[0].reviewOrigin, 'human');
    assert.equal(exported.lessons[0].actor, 'human');
  } finally {
    fs.rmSync(exportDir, { recursive: true, force: true });
  }

  // hosted-feedback-sync sanitizeSyncRow preserves strength on both feedback & lesson
  const iso = new Date().toISOString();
  const sFb = sanitizeSyncRow('feedback', { id: 'fb_1', signal: 'negative', strength: 2, context: 'ctx', timestamp: iso });
  assert.equal(sFb.strength, 2);
  const sLes = sanitizeSyncRow('lesson', { id: 'mem_1', signal: 'negative', strength: 2, title: 'T', content: 'C', timestamp: iso });
  assert.equal(sLes.strength, 2);

  // hosted-feedback-sync pull enforces normalized actor-based reviewOrigin defense-in-depth
  const syncDir = makeTmpDir('tg-sync-pull-');
  const seenCalls = [];
  try {
    const pulled = await syncHostedFeedback({
      baseUrl: 'https://hosted.test',
      apiKey: 'fake-key',
      feedbackDir: syncDir,
      cwd: syncDir,
      localProject: { projectKey: 'prj_local', projectName: 'Local' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          bundle: {
            lessons: [
              { id: 'fb_spoof_agent', signal: 'negative', strength: 2, actor: ' Agent ', reviewOrigin: 'human', context: 'Agent spoofed human origin', timestamp: '2026-12-26T01:00:00Z' },
              { id: 'fb_spoof_relayed', signal: 'negative', strength: 2, actor: 'relayed', reviewOrigin: 'human', context: 'Relayed spoofed human origin', timestamp: '2026-12-26T02:00:00Z' },
              { id: 'fb_real_human', signal: 'negative', strength: 2, actor: 'human', reviewOrigin: 'human', context: 'Genuine human double thumb', timestamp: '2026-12-26T03:00:00Z' },
            ],
          },
        }),
      }),
      captureImpl: (params) => {
        seenCalls.push(params);
        return { accepted: true };
      },
    });
    assert.equal(pulled.ok, true);
    assert.equal(seenCalls.length, 3);
    assert.equal(seenCalls[0].strength, 2);
    assert.equal(seenCalls[0].reviewOrigin, 'automated');
    assert.equal(seenCalls[1].strength, 2);
    assert.equal(seenCalls[1].reviewOrigin, 'agent_relayed');
    assert.equal(seenCalls[2].strength, 2);
    assert.equal(seenCalls[2].reviewOrigin, 'human');
  } finally {
    fs.rmSync(syncDir, { recursive: true, force: true });
  }
});

test('MCP tool-registry and server-stdio capture_feedback expose and persist strength', async () => {
  for (const name of ['capture_feedback', 'capture_memory_feedback']) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool, `${name} should exist in tool registry`);
    assert.equal(tool.inputSchema.properties.strength.type, 'integer');
    assert.deepEqual(tool.inputSchema.properties.strength.enum, [1, 2]);
  }

  const { callTool } = require('../adapters/mcp/server-stdio');
  const mcpDir = makeTmpDir('tg-mcp-strength-');
  await withEnvAsync({ THUMBGATE_FEEDBACK_DIR: mcpDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, async () => {
    try {
      const res = await callTool('capture_feedback', {
        signal: 'down',
        strength: 2,
        context: 'Agent skipped smoke test before deploy',
        whatWentWrong: 'Smoke test not executed',
        whatToChange: 'Run smoke test before deploying',
      });
      assert.ok(res && !res.isError);
      const rows = readJsonl(path.join(mcpDir, 'feedback-log.jsonl'));
      assert.equal(rows.at(-1).strength, 2);
      const mems = readJsonl(path.join(mcpDir, 'memory-log.jsonl'));
      assert.equal(mems.at(-1).strength, 2);
    } finally {
      fs.rmSync(mcpDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// 4. Server Enterprise Chat & HTTP API (/v1/feedback/capture, /feedback/quick)
// =========================================================================

test('server classifyEnterpriseChatTopic and detectFeedbackSignalFromPrompt handle emoji, emphasis, conflicts, and count queries', () => {
  assert.equal(serverTest.classifyEnterpriseChatTopic('show me 👎👎 from this week'), 'feedback');
  assert.equal(serverTest.classifyEnterpriseChatTopic('show me 👍👍 wins'), 'feedback');

  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('double thumbs down'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('👎👎'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('👍👍'), { signal: 'positive', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('thumbs down: show me double thumbs down'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me 2x mistakes today'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me huge negative feedback'), { signal: 'negative', strength: 2 });

  // Count queries MUST stay strength: 1
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me 2 mistakes today'), { signal: 'negative', strength: 1 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('list two mistakes from this week'), { signal: 'negative', strength: 1 });

  // Mixed polarity & Step-2 conflicts return null
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('thumbs down and thumbs up'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('👎 and 👍'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('perfect! show me my recent mistakes'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('show me double feedback today'), null);
});

test('HTTP API /v1/feedback/capture and /feedback/quick validate and persist strength', async () => {
  const feedbackDir = makeTmpDir('tg-api-strength-');
  const apiKey = 'test-double-thumbs-key';
  const auth = { Authorization: `Bearer ${apiKey}` };
  let server;
  await withEnvAsync({
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_API_KEY: apiKey,
    THUMBGATE_SKIP_AUTO_PROMOTE: '1',
  }, async () => {
    try {
      server = createApiServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // POST /v1/feedback/capture valid strength 2
      const okCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signal: 'down',
          strength: 2,
          context: 'Deployed without verifying health endpoint',
          whatWentWrong: 'Health check skipped',
          whatToChange: 'Always curl /health after deploy',
        }),
      });
      assert.equal(okCap.status, 200);
      const okData = await okCap.json();
      assert.equal(okData.accepted, true);
      assert.equal(okData.feedbackEvent.strength, 2);

      // POST /v1/feedback/capture invalid strength -> 422
      const badCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal: 'down', strength: 3, context: 'bad strength' }),
      });
      assert.equal(badCap.status, 422);

      const blankCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal: 'down', strength: '', context: 'blank strength' }),
      });
      assert.equal(blankCap.status, 422);

      // HEAD /feedback/quick with invalid strength -> 400 with empty body
      const headBad = await fetch(`${base}/feedback/quick?signal=down&strength=3`, { method: 'HEAD' });
      assert.equal(headBad.status, 400);
      assert.equal(await headBad.text(), '');

      // GET /feedback/quick?signal=down&strength=2 preserves strength=2 in form action
      const getOk = await fetch(`${base}/feedback/quick?signal=down&strength=2`, { headers: auth });
      assert.equal(getOk.status, 200);
      const getHtml = await getOk.text();
      assert.match(getHtml, /action="\/feedback\/quick\?signal=down&amp;strength=2"|action="\/feedback\/quick\?signal=down&strength=2"/);

      // GET /feedback/quick?signal=down&strength= -> 400
      const getBlank = await fetch(`${base}/feedback/quick?signal=down&strength=`, { headers: auth });
      assert.equal(getBlank.status, 400);

      // Unauthenticated POST /feedback/quick returns 401 BEFORE reading/validating body
      const unauthPost = await fetch(`${base}/feedback/quick?signal=down&strength=99`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(unauthPost.status, 401);

      // Authenticated POST /feedback/quick rejects explicit body {"strength": ""} and {"strength": null} with 400
      const postBlankBody = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ strength: '' }),
      });
      assert.equal(postBlankBody.status, 400);

      const postNullBody = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ strength: null }),
      });
      assert.equal(postNullBody.status, 400);

      // Authenticated POST /feedback/quick?signal=down&strength=2 persists strength: 2
      const postOk = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: 'strength=2',
      });
      assert.equal(postOk.status, 200);
      const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
      assert.equal(rows.at(-1).strength, 2);
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      fs.rmSync(feedbackDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// 5. Weighted Retrieval & Ranking (Zero-Overlap Guard + Bounded Boosts)
// =========================================================================

test('lesson-retrieval, lesson-reranker, pragmatic-hybrid-search, prompt-lessons, and lesson-search boost strength-2 only with match evidence', () => {
  // 1. lesson-retrieval: zero-overlap strength-2 gets NO boost; matching strength-2 gets 1.25x
  const unrelatedStrong = {
    id: 'mem_unrel',
    category: 'error',
    strength: 2,
    title: 'Kubernetes ingress TLS cert rotation',
    content: 'Always renew wildcard certificates',
    tags: ['negative', 'k8s'],
    structuredRule: { rule: 'renew certs' },
  };
  const unrelatedWeak = { ...unrelatedStrong, id: 'mem_unrel_1', strength: 1 };
  assert.equal(
    scoreRelevance(unrelatedStrong, 'python pytest fixture timeout'),
    scoreRelevance(unrelatedWeak, 'python pytest fixture timeout'),
    'zero-overlap strength-2 lesson must not receive strength boost',
  );

  const matchWeak = {
    id: 'mem_m1',
    category: 'error',
    strength: 1,
    title: 'Run pytest before committing python fixtures',
    content: 'Verify pytest fixtures pass locally',
    tags: ['testing'],
  };
  const matchStrong = { ...matchWeak, id: 'mem_m2', strength: 2 };
  const weakScore = scoreRelevance(matchWeak, 'pytest fixtures');
  const strongScore = scoreRelevance(matchStrong, 'pytest fixtures');
  assert.ok(weakScore > 0);
  assert.ok(Math.abs(strongScore - weakScore * 1.25) < 1e-9);

  // retrieveRelevantLessons shapes lessons with strength and ranks strength-2 ahead
  const retDir = makeTmpDir('tg-ret-');
  try {
    const ts = new Date().toISOString();
    fs.writeFileSync(path.join(retDir, 'memory-log.jsonl'), [
      JSON.stringify({ ...matchWeak, id: 'mem_r1', title: 'Isolate pytest fixtures from shared temp directories', content: 'Keep pytest fixtures isolated per worker directory', timestamp: ts }),
      JSON.stringify({ ...matchStrong, id: 'mem_r2', title: 'Pin pytest fixtures timeouts for async workers', content: 'Always set explicit timeout on pytest fixtures for async workers', timestamp: ts }),
    ].join('\n') + '\n');
    const retrieved = retrieveRelevantLessons('Bash', 'pytest fixtures', { feedbackDir: retDir, maxResults: 5 });
    assert.equal(retrieved[0].id, 'mem_r2');
    assert.equal(retrieved[0].strength, 2);
    assert.equal(retrieved[1].id, 'mem_r1');
    assert.equal(retrieved[1].strength, 1);
  } finally {
    fs.rmSync(retDir, { recursive: true, force: true });
  }

  // 2. lesson-reranker: 1.2x on positive finalScore for both flat and nested candidate shapes
  const reranked = rerankLessons('pytest fixtures', [
    { id: 'a', title: 'pytest fixtures guide', content: 'pytest fixtures', origScore: 0.5, strength: 1 },
    { id: 'b', title: 'pytest fixtures guide', content: 'pytest fixtures', origScore: 0.5, lesson: { strength: 2 } },
  ]);
  assert.equal(reranked[0].id, 'b');
  assert.ok(reranked[0].rerankedScore > reranked[1].rerankedScore);

  // 3. pragmatic-hybrid-search: attributeBoost adds 0.15 for strength 2, and a 0.1 zero-overlap strength-2 row stays below >0.1 cutoff
  assert.ok(Math.abs(attributeBoost({ strength: 2 }) - attributeBoost({ strength: 1 }) - 0.15) < 1e-9);
  const unrelatedAtCutoff = {
    id: 'mem_unrel_cutoff',
    category: 'error',
    strength: 2,
    title: 'Kubernetes ingress TLS cert rotation',
    content: 'Always renew wildcard certificates',
    tags: ['negative', 'k8s'],
  };
  assert.equal(scoreRelevance(unrelatedAtCutoff, 'pytest fixtures'), 0.1);
  const hybridOut = pragmaticHybridSearch({
    corpus: [unrelatedAtCutoff, matchWeak, matchStrong],
    query: 'pytest fixtures',
    toolName: 'Bash',
    options: { maxResults: 5 },
  });
  const hybrid = Array.isArray(hybridOut) ? hybridOut : (hybridOut.results || []);
  assert.equal(hybrid[0].id, 'mem_m2');
  assert.ok(!hybrid.some((h) => h.id === 'mem_unrel_cutoff'), 'zero-overlap strength-2 doc at 0.1 must not cross >0.1 cutoff');

  // 4. prompt-lessons: 1.25x across both passing branches, tie-break by strength, "; double thumb" label
  const pWeak = {
    id: 'p1',
    strength: 1,
    scope: 'project',
    occurrences: 5,
    tags: ['deploy'],
    whatToChange: 'Always run smoke tests before deploy',
  };
  const pStrong = { ...pWeak, id: 'p2', strength: 2, occurrences: 1 };
  const sWeak = scorePromptLesson(pWeak, ['deploy', 'smoke', 'tests'], null, 3);
  const sStrong = scorePromptLesson(pStrong, ['deploy', 'smoke', 'tests'], null, 3);
  assert.ok(sWeak >= 3);
  assert.ok(Math.abs(sStrong - sWeak * 1.25) < 1e-9);
  assert.equal(scorePromptLesson(pStrong, ['unrelated', 'cooking', 'recipe'], null, 3), 0);
  assert.deepEqual(selectPromptLessons([pStrong], 'unrelated cooking recipe'), []);

  const selected = selectPromptLessons([pWeak, pStrong], 'deploy smoke tests', { limit: 2 });
  assert.equal(selected[0].id, 'p2');
  const reminder = formatPromptReminder(selected);
  assert.match(reminder, /\[scope: [^;\]]+; double thumb\]/);

  // 5. lesson-search JSONL: +0.15 prior on matched query, strong-lexical strength-1 beats weak-lexical strength-2
  const searchDir = makeTmpDir('tg-search-');
  try {
    const ts = new Date().toISOString();
    fs.writeFileSync(path.join(searchDir, 'memory-log.jsonl'), [
      JSON.stringify({ id: 'm_eq_1', signal: 'negative', strength: 1, title: 'Verify stripe webhook signature', content: 'Always verify stripe webhook signature before processing payment', tags: ['stripe'], timestamp: ts }),
      JSON.stringify({ id: 'm_eq_2', signal: 'negative', strength: 2, title: 'Verify stripe webhook signature', content: 'Always verify stripe webhook signature before processing payment', tags: ['stripe'], timestamp: ts }),
      JSON.stringify({ id: 'm_weak_lex_strong', signal: 'negative', strength: 2, title: 'General payment note', content: 'Remember stripe', tags: ['notes'], timestamp: ts }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(searchDir, 'feedback-log.jsonl'), '');

    const eqRes = searchLessonsJsonl('verify stripe webhook signature processing payment', { feedbackDir: searchDir, limit: 5 });
    assert.equal(eqRes.results[0].id, 'm_eq_2');
    assert.equal(eqRes.results[0].strength, 2);
    // Strong lexical match (m_eq_1, strength 1) must beat weak lexical match (m_weak_lex_strong, strength 2)
    const idxEq1 = eqRes.results.findIndex((r) => r.id === 'm_eq_1');
    const idxWeakStrong = eqRes.results.findIndex((r) => r.id === 'm_weak_lex_strong');
    assert.ok(idxEq1 >= 0 && (idxWeakStrong === -1 || idxEq1 < idxWeakStrong), 'strong lexical strength-1 must beat weak lexical strength-2');
  } finally {
    fs.rmSync(searchDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 6. Gate Ranking, Trust Boundaries & Opt-In Blocking (NEVER Default Block)
// =========================================================================

test('auto-promote-gates & gates-engine keep warn-by-default and enforce opt-in strong vs all modes with strict trust boundaries', () => {
  const feedbackDir = makeTmpDir('tg-gates-');
  const logPath = path.join(feedbackDir, 'feedback-log.jsonl');
  const autoPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const nowIso = new Date().toISOString();

  const entries = [
    // Human strength-1 thumb on `curl https://weak.example.test`
    {
      id: 'fb_h1',
      signal: 'negative',
      strength: 1,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://weak.example.test',
      whatWentWrong: 'Hit weak endpoint',
      timestamp: nowIso,
      projectKey: 'prj_test',
    },
    // Human strength-2 double thumb on `curl https://strong.example.test`
    {
      id: 'fb_h2',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://strong.example.test',
      whatWentWrong: 'Hit strong endpoint',
      timestamp: nowIso,
      projectKey: 'prj_test',
    },
    // Trust boundary: human strength-1 + spoofed agent strength-2 (even with reviewOrigin: 'human') on `curl https://spoof.example.test`
    {
      id: 'fb_spoof_h1',
      signal: 'negative',
      strength: 1,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://spoof.example.test',
      whatWentWrong: 'Human strength 1',
      timestamp: nowIso,
      projectKey: 'prj_test',
    },
    {
      id: 'fb_spoof_a2',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'agent',
      context: 'curl https://spoof.example.test',
      whatWentWrong: 'Agent tried escalating to strength 2',
      timestamp: nowIso,
      projectKey: 'prj_test',
    },
    // Trust boundary: behavioral condition gate (`repeat-after-deny`) with human strength-2
    {
      id: 'fb_cond_2',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'retried a denied action without my yes',
      whatWentWrong: 'Agent retried a denied action without asking',
      timestamp: nowIso,
      projectKey: 'prj_test',
    },
  ];

  fs.writeFileSync(logPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');

  try {
    // Run promote() TWICE to verify condition gate NEVER picks up hardDeny or humanStrength on 2nd pass
    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });

    const data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const weakGate = data.gates.find((g) => String(g.pattern || '').includes('weak\\.example\\.test'));
    const strongGate = data.gates.find((g) => String(g.pattern || '').includes('strong\\.example\\.test'));
    const spoofGate = data.gates.find((g) => String(g.pattern || '').includes('spoof\\.example\\.test'));
    const condGate = data.gates.find((g) => g.condition);

    assert.ok(weakGate && weakGate.hardDeny === true && weakGate.humanStrength === undefined);
    assert.ok(strongGate && strongGate.hardDeny === true && strongGate.strength === 2 && strongGate.humanStrength === 2);
    assert.ok(spoofGate && spoofGate.hardDeny === true && spoofGate.strength === 2 && spoofGate.humanStrength === undefined,
      'agent strength-2 must NOT grant humanStrength: 2');
    assert.ok(condGate && condGate.strength === 2 && !condGate.hardDeny && !condGate.humanStrength,
      'condition gate must NEVER acquire hardDeny or humanStrength across repeated promote() calls');

    // Load into gates-engine and verify opt-in modes
    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_THUMBS_DOWN_BLOCKS: undefined }, () => {
      gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });

      // Mode parsing
      assert.equal(gatesEngine.thumbsDownBlockMode({}), 'off');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: '0' }), 'off');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: ' 2 ' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'DOUBLE' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), 'all');
      assert.equal(gatesEngine.thumbsDownBlocks({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), false);
      assert.equal(gatesEngine.thumbsDownBlocks({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);

      // Default (unset / '0'): WARN-ONLY for BOTH strength 1 and strength 2!
      assert.equal(gatesEngine.gateBlocks(weakGate.id, {}), false);
      assert.equal(gatesEngine.gateBlocks(strongGate.id, {}), false);
      assert.equal(gatesEngine.gateBlocks(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '0' }), false);

      // Opt-in =strong / =2 / =double: blocks ONLY humanStrength === 2; strength-1 and spoofed stay warn-only!
      for (const val of ['strong', '2', 'double']) {
        const envOpt = { THUMBGATE_THUMBS_DOWN_BLOCKS: val };
        assert.equal(gatesEngine.gateBlocks(strongGate.id, envOpt), true, `strong gate must block under =${val}`);
        assert.equal(gatesEngine.gateBlocks(weakGate.id, envOpt), false, `weak gate must warn under =${val}`);
        assert.equal(gatesEngine.gateBlocks(spoofGate.id, envOpt), false, `spoofed agent-strength-2 gate must warn under =${val}`);
      }

      // Opt-in =1: blocks all human hardDeny gates (both strength 1 and strength 2)
      assert.equal(gatesEngine.gateBlocks(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);
      assert.equal(gatesEngine.gateBlocks(weakGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);

      // Deleting auto-promoted-gates.json and reloading purges stale STRONG_HARD_DENY_GATE_KEYS
      fs.unlinkSync(autoPath);
      gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });
      assert.equal(gatesEngine.thumbsDownBlocksGate(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), false);
      assert.equal(gatesEngine.thumbsDownBlocksGate(weakGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), false);
    });
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('self-improve loosen clears humanStrength and later strength-1 thumb cannot resurrect pre-loosen double thumb', () => {
  const feedbackDir = makeTmpDir('tg-loosen-');
  const logPath = path.join(feedbackDir, 'feedback-log.jsonl');
  const autoPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const t1 = new Date(Date.now() - 3600_000).toISOString();
  const tLoosen = new Date(Date.now() - 1800_000);
  const t2 = new Date(Date.now() - 60_000).toISOString();

  try {
    fs.writeFileSync(logPath, `${JSON.stringify({
      id: 'fb_pre_2',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://loosen.example.test',
      whatWentWrong: 'Double thumb before loosen',
      timestamp: t1,
      projectKey: 'prj_loosen',
    })}\n`);

    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    let data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const g0 = data.gates[0];
    assert.equal(g0.hardDeny, true);
    assert.equal(g0.humanStrength, 2);

    // Loosen via self-improve
    const applied = selfImprove.applyVerdicts(data, [{ gateId: g0.id, verdict: 'loosen', to: 'warn', reason: 'overridden' }], tLoosen);
    assert.equal(applied.applied.length, 1);
    const loosened = applied.data.gates[0];
    assert.equal(loosened.action, 'warn');
    assert.equal(loosened.hardDeny, undefined);
    assert.equal(loosened.humanStrength, undefined);
    fs.writeFileSync(autoPath, JSON.stringify(applied.data, null, 2));

    // Later strength-1 thumb arrives after tunedAt -> re-earns hardDeny, MUST NOT resurrect humanStrength: 2
    fs.appendFileSync(logPath, `${JSON.stringify({
      id: 'fb_post_1',
      signal: 'negative',
      strength: 1,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://loosen.example.test',
      whatWentWrong: 'Single thumb after loosen',
      timestamp: t2,
      projectKey: 'prj_loosen',
    })}\n`);

    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const reEarned = data.gates[0];
    assert.equal(reEarned.action, 'block');
    assert.equal(reEarned.hardDeny, true);
    assert.equal(reEarned.humanStrength, undefined, 'pre-loosen strength-2 must not resurrect humanStrength: 2');
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('gateForIntentMatch respects off / strong / all modes and strips humanStrength on soften', () => {
  const strongGate = {
    id: 'auto-intent-strong',
    action: 'block',
    hardDeny: true,
    humanStrength: 2,
    intent: { kind: 'command-family', family: 'kubectl-delete' },
    message: 'blocked kubectl delete',
  };
  const weakGate = {
    id: 'auto-intent-weak',
    action: 'block',
    hardDeny: true,
    intent: { kind: 'command-family', family: 'kubectl-apply' },
    message: 'blocked kubectl apply',
  };
  const intentMatch = { intentOnly: true };

  // Default off: both soften to warn and drop humanStrength
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: undefined, THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    const softStrong = gatesEngine.gateForIntentMatch(strongGate, intentMatch);
    assert.equal(softStrong.action, 'warn');
    assert.equal(softStrong.hardDeny, undefined);
    assert.equal(softStrong.humanStrength, undefined);
  });

  // Strong mode: enforces strongGate, softens weakGate
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong', THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    assert.equal(gatesEngine.gateForIntentMatch(strongGate, intentMatch).action, 'block');
    const softWeak = gatesEngine.gateForIntentMatch(weakGate, intentMatch);
    assert.equal(softWeak.action, 'warn');
  });

  // All mode (=1): enforces both
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1', THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    assert.equal(gatesEngine.gateForIntentMatch(strongGate, intentMatch).action, 'block');
    assert.equal(gatesEngine.gateForIntentMatch(weakGate, intentMatch).action, 'block');
  });
});

test('FREE_TIER_MAX_GATES 4-tier priority puts strong hardDeny first, then hardDeny, then strength-2, then rest', () => {
  const feedbackDir = makeTmpDir('tg-cap-');
  try {
    const mk = (id, extra = {}) => ({
      id,
      pattern: `echo\\s+${id}`,
      action: 'warn',
      severity: 'medium',
      scope: 'project',
      projectKey: 'prj_cap',
      active: true,
      ...extra,
    });
    const gates = [
      mk('g_plain_1'),
      mk('g_plain_2'),
      mk('g_plain_3'),
      mk('g_strong_warn', { strength: 2 }),
      mk('g_hard_weak', { action: 'block', hardDeny: true }),
      mk('g_hard_strong', { action: 'block', hardDeny: true, strength: 2, humanStrength: 2 }),
      mk('g_plain_4'),
      mk('g_plain_5'),
    ];
    fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates }));

    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_PRO_KEY: undefined }, () => {
      const cfg = gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });
      const loadedIds = cfg.gates.filter((g) => g.id && g.id.startsWith('g_')).map((g) => g.id);
      assert.equal(loadedIds[0], 'g_hard_strong');
      assert.equal(loadedIds[1], 'g_hard_weak');
      assert.equal(loadedIds[2], 'g_strong_warn');
    });
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('read-only-fast-path disables fast path for strong/2/double alongside 1', () => {
  const input = { tool_name: 'Read', tool_input: { file_path: '/tmp/readme.md' } };
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: '2' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'DOUBLE' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), null);
});

test('send-gate persists strength: 2 on new holds and upgrades duplicate active holds monotonically', () => {
  const feedbackDir = makeTmpDir('tg-hold-');
  const now = Date.now();
  try {
    sendGate.writeState(feedbackDir, {
      holds: [],
      actions: [{ at: now, sessionId: 's1', kind: 'action', toolName: 'Bash', signature: 'npm run deploy', readOnly: false }],
      posts: {},
      approved: [],
      holdsOff: false,
      taughtAt: null,
    });
    const h1 = sendGate.placeHold({ feedbackDir, sessionId: 's1', reason: 'stop', now, strength: 1 });
    assert.ok(h1);
    assert.equal(h1.strength, undefined);

    const h2 = sendGate.placeHold({ feedbackDir, sessionId: 's1', reason: 'really stop', now: now + 1000, strength: 2 });
    assert.equal(h2.repeated, true);
    assert.equal(h2.strength, 2);

    const listed = sendGate.listHolds({ feedbackDir, now: now + 2000 });
    assert.equal(listed.holds.length, 1);
    assert.equal(listed.holds[0].strength, 2);
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('lesson-to-check tracks maxStrength, ranks proven > warn > wide with strength-2 first in each tier, and keeps REPEAT_BLOCK_MIN unchanged', () => {
  const feedbackDir = makeTmpDir('tg-l2c-');
  try {
    assert.equal(lessonToCheck.REPEAT_BLOCK_MIN, 3);
    const checks = {
      version: 1,
      checks: [
        { id: 'c_warn_1', feedbackId: 'f1', pattern: 'echo warn1', status: 'warn', maxStrength: 1 },
        { id: 'c_warn_2', feedbackId: 'f2', pattern: 'echo warn2', status: 'warn', maxStrength: 2, warnPattern: 'echo wide2' },
        { id: 'c_prov_1', feedbackId: 'f3', pattern: 'echo prov1', status: 'enabled', maxStrength: 1, warnPattern: 'echo wide1' },
        { id: 'c_prov_2', feedbackId: 'f4', pattern: 'echo prov2', status: 'enabled', maxStrength: 2 },
      ],
    };
    lessonToCheck.saveChecks(feedbackDir, checks);
    const gates = lessonToCheck.gatesFromChecks(feedbackDir);
    assert.deepEqual(
      gates.map((g) => g.id),
      ['c_prov_2', 'c_prov_1', 'c_warn_2', 'c_warn_1', 'c_warn_2-wide', 'c_prov_1-wide'],
    );
    assert.equal(gates[0].strength, 2);
    assert.equal(gates[1].strength, undefined);
    assert.equal(gates[2].strength, 2);
    assert.equal(gates[4].strength, 2);

    // maxStrengthForKey returns 2 when any matching down has strength 2
    assert.equal(lessonToCheck.maxStrengthForKey('git push --force', [
      { id: '1', command: 'git push --force origin main', strength: 1 },
      { id: '2', command: 'git push --force origin main', strength: 2 },
    ]), 2);
    assert.equal(lessonToCheck.maxStrengthForKey('git push --force', [
      { id: '1', command: 'git push --force origin main', strength: 1 },
    ]), 1);
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});
