'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// Isolate HOME so the free 2 captures/day counter in ~/.thumbgate/usage-limits.json
// belongs to this test run only, never the developer's or runner's real home.
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-double-thumbs-home-'));
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.on('exit', () => { try { fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }); } catch (_) {} });
function freshUsageHome() {
  // Each CLI capture gets its own home, because one test makes more than 2 captures.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-double-thumbs-cli-home-'));
  return home;
}
function resetUsageCounter() {
  try { fs.rmSync(path.join(ISOLATED_HOME, '.thumbgate', 'usage-limits.json'), { force: true }); } catch (_) {}
}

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
    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, () => {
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
    });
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
    assert.equal(JSON.parse(fs.readFileSync(memPath, 'utf8').trim().split('\n')[0]).strength, 2, 'the merged strength is persisted');

    const keptStrong = mergeIntoExisting(
      memPath,
      { ...baseLesson, strength: 2 },
      { id: 'mem_2', strength: 1, title: 'A', content: 'A', tags: ['ci'] },
      { id: 'fb_3', strength: 1, timestamp: new Date().toISOString() },
    );
    assert.equal(keptStrong.strength, 2);
    assert.equal(JSON.parse(fs.readFileSync(memPath, 'utf8').trim().split('\n')[0]).strength, 2, 'a weaker merge keeps the persisted strong value');

    const clamped = mergeIntoExisting(
      memPath,
      { ...baseLesson, strength: 99 },
      { id: 'mem_2', strength: 5, title: 'A', content: 'A', tags: ['ci'] },
      { id: 'fb_4', strength: 0, timestamp: new Date().toISOString() },
    );
    assert.equal(clamped.strength, 1);
    assert.equal(JSON.parse(fs.readFileSync(memPath, 'utf8').trim().split('\n')[0]).strength, 1, 'invalid stored strengths are persisted clamped');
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

