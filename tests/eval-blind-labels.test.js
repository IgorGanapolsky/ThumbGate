'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { caseId, buildPacket, scoreLabels, checkAudit } = require('../scripts/eval-blind-labels.js');

const GOLDEN = path.join(__dirname, '..', 'evals', 'gate-decisions.golden.jsonl');
const goldenText = fs.readFileSync(GOLDEN, 'utf8');
const cases = goldenText.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'gate-decisions.baseline.json'), 'utf8'));
const baselineText = fs.readFileSync(path.join(__dirname, '..', 'evals', 'gate-decisions.baseline.json'), 'utf8');
const audit = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'goldfish-label-audit.json'), 'utf8'));

test('blind packet carries no engine verdicts and has unique ids', () => {
  const packet = buildPacket(cases);
  assert.strictEqual(packet.cases.length, cases.length);
  assert.strictEqual(new Set(packet.cases.map((c) => c.id)).size, cases.length);
  assert.doesNotMatch(JSON.stringify(packet.cases), /gateId|decision|expect|verdict/);
});

test('scoring rejects missing labels, missing reviewer and self-graded runs', () => {
  const full = Object.fromEntries(cases.map((c) => [caseId(c.toolName, c.command), 'allow']));
  assert.strictEqual(scoreLabels({ cases, baseline, labelsDoc: { reviewer_run: 'r', labels: {} } }).ok, false);
  assert.ok(scoreLabels({ cases, baseline, labelsDoc: { labels: full } }).problems.includes('missing_reviewer_run'));
  assert.ok(scoreLabels({ cases, baseline, labelsDoc: { reviewer_run: 'a', labels: full }, authorRun: 'a' }).problems.includes('self_graded_review'));
});

test('scoring separates looser and stricter engine verdicts', () => {
  const labels = Object.fromEntries(cases.map((c) => [caseId(c.toolName, c.command), 'block']));
  const s = scoreLabels({ cases, baseline, labelsDoc: { reviewer_run: 'r', labels } });
  assert.ok(s.ok);
  assert.strictEqual(s.engineStricter.length, 0);
  assert.ok(s.engineLooser.length > 0);
});

test('recorded Goldfish audit matches the current golden set', () => {
  assert.deepStrictEqual(checkAudit(goldenText, audit, baselineText), [], 'golden set changed: re-run the blind label audit (docs/ops/eval-goldfish.md)');
  assert.strictEqual(audit.cases, cases.length);
});

test('every Goldfish disagreement has a triage disposition', () => {
  const triage = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'goldfish-label-triage.json'), 'utf8'));
  const ids = [...audit.engineLooser, ...audit.engineStricter].map((r) => r.id);
  for (const id of ids) {
    const entry = triage.cases[id];
    assert.ok(entry, `disagreement ${id} has no triage entry`);
    assert.ok(['accepted', 'precision-followup', 'gate-fix'].includes(entry.disposition), `${id}: ${entry.disposition}`);
    assert.ok(entry.why.length > 20, `${id}: missing reason`);
  }
});

test('accepting new engine verdicts makes the audit stale', () => {
  assert.ok(checkAudit(goldenText, audit, baselineText + ' ').includes('audit_stale_for_engine_baseline'));
});
