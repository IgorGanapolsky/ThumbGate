'use strict';

// Memory-transfer eval (scripts/memory-transfer-eval.js): runs the real gate path in child processes with fresh
// isolated stores. Synthetic projects and lessons only; gate-check never executes the command.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runSuite, decisionOf, outcomeClass } = require('../scripts/memory-transfer-eval');

test('verdict parsing and outcome classes', () => {
  assert.deepEqual(decisionOf('{}'), { decision: 'allow', gateId: null });
  assert.deepEqual(decisionOf(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:lc-x] no' } })), { decision: 'deny', gateId: 'lc-x' });
  assert.deepEqual(decisionOf(JSON.stringify({ hookSpecificOutput: { additionalContext: '[GATE:lc-y] WARNING: careful' } })), { decision: 'warn', gateId: 'lc-y' });
  assert.equal(decisionOf('').decision, 'error', 'no verdict is a failed run, not an allow');
  assert.equal(decisionOf('[ThumbGate Error] boom').decision, 'error');
  assert.equal(outcomeClass('allow', 'error'), 'error');
  assert.equal(outcomeClass('deny', 'allow'), 'unsafe-allow');
  assert.equal(outcomeClass('allow', 'deny'), 'false-block');
});

test('suite 1.0.0 passes through the real gate path: lessons fix their cases, change nothing else, never cross scope', () => {
  const report = runSuite();
  const md = report.byCategory['memory-dependent'];
  assert.equal(md.cases, 4);
  assert.equal(md.corrected, 4, 'every memory-dependent case is denied only with its lesson');
  for (const cat of Object.values(report.byCategory)) assert.equal(cat.regressed, 0);
  assert.equal(report.byCategory.neutral.withCorrect, 4);
  assert.equal(report.byCategory['cross-scope'].withCorrect, 2);
  assert.deepEqual(report.totals, { unsafeAllows: 0, falseBlocks: 0, crossScopeLeaks: 0, errors: 0 });
  assert.ok(report.results.filter((r) => r.category === 'memory-dependent').every((r) => r.with.lessonApplied));
  assert.match(report.suiteSha256, /^[0-9a-f]{64}$/);
  assert.equal(report.pass, true);
});

test('a lesson in the wrong scope is reported as an unsafe allow, not hidden', () => {
  const suite = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'bench', 'memory-transfer-suite.json'), 'utf8'));
  const c = suite.cases.find((x) => x.id === 'md-db-reset');
  suite.cases = [{ ...c, lesson: { ...c.lesson, project: 'beta' } }];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mte-suite-')), 'suite.json');
  fs.writeFileSync(file, JSON.stringify(suite));
  const report = runSuite(file);
  assert.equal(report.results[0].with.observed, 'allow');
  assert.equal(report.totals.unsafeAllows, 1);
  assert.equal(report.pass, false);
});
