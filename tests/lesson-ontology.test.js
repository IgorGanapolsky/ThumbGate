'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ontology = require('../scripts/lesson-ontology');

test('classifyLessonTier separates governed rules from unconfirmed drafts', () => {
  assert.equal(ontology.classifyLessonTier({ rule: 'Always verify health', status: 'draft' }), 'draft');
  assert.equal(ontology.classifyLessonTier({ rule: 'Single note', count: 1 }), 'draft');
  assert.equal(ontology.classifyLessonTier({ rule: 'Confirmed twice', count: 2 }), 'governed');
  assert.equal(ontology.classifyLessonTier({ rule: 'Approved rule', approvedBy: 'igor' }), 'governed');
  assert.equal(ontology.classifyLessonTier({ rule: 'Promoted gate', promoted: true }), 'governed');
  assert.equal(ontology.classifyLessonTier({ rule: 'Rejected draft', status: 'rejected' }), 'archived');
});

test('proposeLessonDraft -> approveDraftLesson promotes draft to governed with human edit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ontology-'));
  try {
    const draft = ontology.proposeLessonDraft(dir, {
      rule: 'Run pnpm test before deploy',
      kind: 'playbook',
      skill: 'deploy-verify',
      sourceAgent: 'kiro',
      toolCalls: ['Bash: pnpm test'],
    });
    assert.equal(draft.status, 'draft');

    let summary = ontology.summarizeLessonUsage(dir, []);
    assert.equal(summary.governed.length, 0);
    assert.equal(summary.drafts.length, 1);

    const approved = ontology.approveDraftLesson(dir, draft.id, 'igor', 'Run pnpm test --bail && curl /health');
    assert.equal(approved.status, 'governed');
    assert.equal(approved.rule, 'Run pnpm test --bail && curl /health');

    summary = ontology.summarizeLessonUsage(dir, []);
    assert.equal(summary.governed.length, 1);
    assert.equal(summary.drafts.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordLessonUsage + attributeFeedbackToLessons ties thumbs to cited lessons and tracks dead lessons', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ontology-usage-'));
  try {
    const lessons = [
      { id: 'les_active', rule: 'Use annotated screenshots', status: 'governed', skill: 'teams-post' },
      { id: 'les_dead', rule: 'Old unused tip', status: 'governed' },
      { id: 'les_draft', rule: 'Unconfirmed draft tip', status: 'draft' },
    ];

    ontology.recordLessonUsage(dir, { sessionId: 'sess-1', lessonIds: ['les_active'], skill: 'teams-post' });
    ontology.recordLessonUsage(dir, { sessionId: 'sess-1', lessonIds: ['les_active'], skill: 'teams-post' });
    const credited = ontology.attributeFeedbackToLessons(dir, { signal: 'up', sessionId: 'sess-1', reason: 'Great post' });
    assert.equal(credited.length, 1);
    assert.equal(credited[0].lessonId, 'les_active');
    assert.equal(credited[0].signal, 'up');

    const summary = ontology.summarizeLessonUsage(dir, lessons);
    assert.equal(summary.governed[0].id, 'les_active');
    assert.equal(summary.governed[0].citedCount, 2);
    assert.equal(summary.governed[0].helpfulCount, 1);
    assert.equal(summary.governed[0].helpfulnessRate, 1);
    assert.equal(summary.dead.map((x) => x.id).includes('les_dead'), true);
    assert.equal(summary.dead.map((x) => x.id).includes('les_active'), false);

    const md = ontology.renderTieredSteering(summary);
    const govIdx = md.indexOf('## Governed Rules');
    const draftIdx = md.indexOf('## Drafts');
    assert.ok(govIdx >= 0 && draftIdx > govIdx, 'Governed rules must appear before Drafts');
    assert.match(md, /Use annotated screenshots.*cited: 2, 👍 1, 👎 0/);
    assert.match(md, /\[DRAFT `les_draft`\] Unconfirmed draft tip/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneUnusedLessons prunes only aged zero-citation drafts and preserves governed rules', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ontology-prune-'));
  try {
    const oldDraft = ontology.proposeLessonDraft(dir, { id: 'draft_old', rule: 'Stale unconfirmed note' });
    const activeDraft = ontology.proposeLessonDraft(dir, { id: 'draft_used', rule: 'Cited draft note' });
    ontology.recordLessonUsage(dir, { sessionId: 's2', lessonIds: [activeDraft.id] });

    const futureMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const dry = ontology.pruneUnusedLessons(dir, { maxAgeDays: 14, dryRun: true, nowMs: futureMs });
    assert.deepEqual(dry.prunedIds, [oldDraft.id]);

    const applied = ontology.pruneUnusedLessons(dir, { maxAgeDays: 14, dryRun: false, nowMs: futureMs });
    assert.deepEqual(applied.prunedIds, [oldDraft.id]);
    assert.equal(applied.keptCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Docker Sandbox Kit manifest is valid and enforces fail-closed defaults', () => {
  const kitDir = path.join(__dirname, '..', 'deploy', 'docker-sandbox-kit');
  const kit = JSON.parse(fs.readFileSync(path.join(kitDir, 'kit.json'), 'utf8'));
  assert.equal(kit.name, 'thumbgate');
  assert.ok(kit.agents.includes('claude-code') && kit.agents.includes('codex') && kit.agents.includes('hermes') && kit.agents.includes('opencode'));
  assert.equal(kit.env.THUMBGATE_FAIL_MODE.default, 'closed');
  assert.ok(fs.existsSync(path.join(kitDir, 'Dockerfile')));
  assert.ok(fs.existsSync(path.join(kitDir, 'entrypoint.sh')));
  assert.ok(fs.existsSync(path.join(kitDir, 'README.md')));
});
