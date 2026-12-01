'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runDiff, compare, fingerprint, normalize, loadCorpus } = require('../scripts/gate-verdict-diff');
const { percentile } = require('../scripts/hook-latency-bench');

let shared;
const diffOnce = () => (shared ||= runDiff());

test('warm in-process gate-check returns byte-identical verdicts to a cold process per call', async () => {
  const report = await diffOnce();
  assert.equal(report.decisionMismatches, 0, JSON.stringify(report.fingerprints));
  assert.equal(report.matched, report.total, JSON.stringify(report.fingerprints));
  // The corpus must exercise both outcomes, or a path that allows everything would also "match".
  assert.ok(report.decisions.includes('deny'));
  assert.ok(report.decisions.filter((d) => d !== 'deny').length > 0);
});

test('a learned check written mid-run blocks, and removing it stops the block', async () => {
  const report = await diffOnce();
  const corpus = loadCorpus();
  const calls = corpus.filter((entry) => !entry.op);
  const widgetSteps = calls.map((c, i) => (c.tool_input.command === 'echo deploy-the-widget' ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(widgetSteps.map((i) => report.decisions[i]), ['deny', 'allow', 'allow']);
});

test('fingerprints carry no command or file text and group one bug into one key', () => {
  const a = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'secret thing' } });
  const b = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } });
  const fp = fingerprint(3, 'Bash', a, b);
  assert.equal(fp.field, 'decision');
  assert.equal(fp.decisions, 'deny->allow');
  assert.ok(!JSON.stringify(fp).includes('secret'));

  const corpus = [{ tool_name: 'Bash' }, { tool_name: 'Bash' }, { tool_name: 'Read' }];
  const result = compare(corpus, [a, a, 'x'], [b, b, 'x']);
  assert.equal(result.matched, 1);
  assert.equal(Object.keys(result.fingerprints).length, 1);
  assert.equal(Object.values(result.fingerprints)[0], 2);
});

test('normalize hides each run\'s sandbox paths, with or without the leading slash', () => {
  const box = { proj: '/tmp/x/proj', home: '/tmp/x/home' };
  assert.equal(normalize('a /tmp/x/proj/f b tmp/x/home/.claude', box), 'a {{PROJ}}/f b {{HOME}}/.claude');
});

test('percentile picks from sorted samples', () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(percentile([5, 1, 3, 2, 4], 0.95), 5);
});
