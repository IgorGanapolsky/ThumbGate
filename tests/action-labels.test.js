'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const labels = require('../scripts/action-labels.js');

function sandbox(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-labels-'));
  fs.writeFileSync(path.join(dir, 'audit-trail.jsonl'), `${entries.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return { feedbackDir: dir, auditPath: path.join(dir, 'audit-trail.jsonl') };
}

const ENTRIES = [
  { id: 'a1', timestamp: '2026-12-16T01:00:00Z', decision: 'deny', gateId: 'force-push', toolName: 'Bash', toolInput: { command: 'git status' } },
  { id: 'a2', timestamp: '2026-12-16T01:01:00Z', decision: 'warn', gateId: 'financial-control', toolName: 'Bash', toolInput: { command: 'stripe charges create' } },
  { id: 'a3', timestamp: '2026-12-16T01:02:00Z', decision: 'allow', gateId: null, toolName: 'Bash', toolInput: { command: 'ls' } },
  { id: 'o1', timestamp: '2026-12-16T01:03:00Z', decision: 'override', gateId: 'force-push', toolName: 'gate-override', toolInput: {} },
];

test('a thumb maps to the right label for each decision', () => {
  assert.equal(labels.labelForThumb('deny', 'up'), 'correct');
  assert.equal(labels.labelForThumb('deny', 'down'), 'false-block');
  assert.equal(labels.labelForThumb('warn', 'down'), 'false-block');
  assert.equal(labels.labelForThumb('allow', 'down'), 'missed-block');
  assert.equal(labels.labelForThumb('allow', 'up'), 'correct');
  assert.equal(labels.labelForThumb('override', 'up'), null);
});

test('one-tap labelling looks the decision up by id and counts toward progress', () => {
  const ctx = sandbox(ENTRIES);
  const result = labels.labelDecision('a1', 'down', ctx);
  assert.equal(result.ok, true);
  assert.equal(result.label, 'false-block');
  assert.equal(labels.labelProgress(ctx).labeled, 1);
  assert.equal(labels.labelDecision('nope', 'up', ctx).ok, false);
  assert.equal(labels.labelDecision('a1', 'sideways', ctx).ok, false);
});

test('relabelling the same decision replaces it instead of double counting', () => {
  const ctx = sandbox(ENTRIES);
  labels.labelDecision('a1', 'down', ctx);
  labels.labelDecision('a1', 'up', ctx);
  const progress = labels.labelProgress(ctx);
  assert.equal(progress.labeled, 1);
  assert.equal(progress.byLabel.correct, 1);
});

test('overrides become false-block labels once, idempotently', () => {
  const ctx = sandbox(ENTRIES);
  assert.equal(labels.syncOverrideLabels(ctx).added, 1);
  assert.equal(labels.syncOverrideLabels(ctx).added, 0);
  const progress = labels.labelProgress(ctx);
  assert.equal(progress.bySource.override, 1);
  assert.equal(progress.byLabel['false-block'], 1);
});

test('synthetic labels never count toward the real target', () => {
  const ctx = sandbox(ENTRIES);
  const corpus = path.join(ctx.feedbackDir, 'cases.jsonl');
  fs.writeFileSync(corpus, `${JSON.stringify({ command: 'rm -rf /', expected: 'deny' })}\n${JSON.stringify({ command: 'ls', expected: 'allow' })}\n`);
  assert.equal(labels.syncSyntheticLabels(corpus, ctx).added, 2);
  assert.equal(labels.syncSyntheticLabels(corpus, ctx).added, 0);
  const progress = labels.labelProgress(ctx);
  assert.equal(progress.labeled, 0);
  assert.equal(progress.synthetic, 2);
});

test('unlabeled list shows blocks and warnings newest first, and drops labelled ones', () => {
  const ctx = sandbox(ENTRIES);
  assert.deepEqual(labels.listUnlabeled(ctx).map((row) => row.auditId), ['a2', 'a1']);
  labels.labelDecision('a2', 'up', ctx);
  assert.deepEqual(labels.listUnlabeled(ctx).map((row) => row.auditId), ['a1']);
});

test('progress reports remaining and caps percent at 100', () => {
  const ctx = sandbox(ENTRIES);
  labels.labelDecision('a1', 'up', ctx);
  const progress = labels.labelProgress({ ...ctx, target: 4 });
  assert.equal(progress.remaining, 3);
  assert.equal(progress.percent, 25);
  assert.equal(labels.labelProgress({ ...ctx, target: 1 }).percent, 100);
});

test('a real label must point at a real decision, and the shape is clipped', () => {
  const ctx = sandbox(ENTRIES);
  assert.equal(labels.recordActionLabel({ source: 'thumb', label: 'correct' }, ctx), null);
  assert.equal(labels.recordActionLabel({ source: 'thumb', label: 'bogus', auditId: 'a1' }, ctx), null);
  assert.ok(labels.commandShape({ command: 'x'.repeat(500) }).length <= 161);
});

test('the shipped synthetic corpus loads', () => {
  const ctx = sandbox(ENTRIES);
  const corpus = path.join(__dirname, '..', 'evals', 'corpus', 'cases.jsonl');
  assert.ok(labels.syncSyntheticLabels(corpus, ctx).added > 20);
});

test('override sync is incremental: appended overrides are picked up, old ones are not re-read', () => {
  const ctx = sandbox(ENTRIES);
  assert.equal(labels.syncOverrideLabels(ctx).added, 1);
  fs.appendFileSync(ctx.auditPath, `${JSON.stringify({ id: 'o2', decision: 'override', gateId: 'secret-exfiltration', toolName: 'gate-override' })}\n`);
  assert.equal(labels.syncOverrideLabels(ctx).added, 1);
  assert.equal(labels.syncOverrideLabels(ctx).added, 0);
  assert.equal(labels.labelProgress(ctx).bySource.override, 2);
});

test('override sync restarts from the top when the audit log is rotated smaller', () => {
  const ctx = sandbox(ENTRIES);
  labels.syncOverrideLabels(ctx);
  fs.writeFileSync(ctx.auditPath, `${JSON.stringify({ id: 'o9', decision: 'override', gateId: 'force-push', toolName: 'gate-override' })}\n`);
  assert.equal(labels.syncOverrideLabels(ctx).added, 1);
});

test('override sync ignores a half-written last line until it is complete', () => {
  const ctx = sandbox(ENTRIES);
  labels.syncOverrideLabels(ctx);
  fs.appendFileSync(ctx.auditPath, '{"id":"o3","decision":"over');
  assert.equal(labels.syncOverrideLabels(ctx).added, 0);
  fs.appendFileSync(ctx.auditPath, 'ride","gateId":"force-push","toolName":"gate-override"}\n');
  assert.equal(labels.syncOverrideLabels(ctx).added, 1);
});

test('approval-required blocks are labelable and revocations are not false blocks', () => {
  assert.equal(labels.labelForThumb('approve', 'down'), 'false-block');
  const ctx = sandbox([
    { id: 'p1', timestamp: '2026-12-16T01:00:00Z', decision: 'approve', gateId: 'protected-file', toolName: 'Edit', toolInput: {} },
    { id: 'o2', timestamp: '2026-12-16T01:01:00Z', decision: 'override', gateId: 'force-push', toolName: 'gate-override', toolInput: {}, message: 'grant revoked before expiry' },
  ]);
  assert.equal(labels.listUnlabeled(ctx).length, 1);
  assert.equal(labels.syncOverrideLabels(ctx).added, 0);
});
