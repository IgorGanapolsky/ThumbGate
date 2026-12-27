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

