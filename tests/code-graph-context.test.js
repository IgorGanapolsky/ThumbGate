'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { buildGraph, contextForSymbol, blastRadius, estimateTokens } = require('../scripts/code-graph-context');
const files = {
  'src/gate.js': "const { judge } = require('./judge');\nfunction checkGate(cmd) {\n  return judge(cmd);\n}\nmodule.exports = { checkGate };\n" + '// filler\n'.repeat(200),
  'src/judge.js': "function judge(cmd) {\n  return cmd.includes('rm') ? 'deny' : 'allow';\n}\nmodule.exports = { judge };\n" + '// filler\n'.repeat(200),
  'tests/gate.test.js': "const { checkGate } = require('../src/gate');\ncheckGate('ls');\n",
};
const g = buildGraph(files);
test('symbol query returns slice + callers, far fewer tokens than full files', () => {
  const r = contextForSymbol(g, 'judge');
  assert.equal(r.found, true); assert.ok(r.slice.includes('function judge'));
  assert.deepEqual(r.callers, ['src/gate.js']);
  assert.ok(r.tokenSavingPct >= 80, `saving ${r.tokenSavingPct}%`);
});
test('unknown symbol says unknown, never guesses', () => {
  assert.equal(contextForSymbol(g, 'nope').found, false);
});
test('blast radius finds impacted files + tests', () => {
  const b = blastRadius(g, 'src/judge.js', 2);
  assert.ok(b.impacted.includes('src/gate.js')); assert.ok(b.tests.includes('tests/gate.test.js'));
});
test('token budget caps slice', () => {
  const r = contextForSymbol(g, 'checkGate', { tokenBudget: 20 });
  assert.ok(r.tokens <= 20);
});
test('estimateTokens chars/4', () => assert.equal(estimateTokens('12345678'), 2));

test('long definition includes final decision, stopping before next function', () => {
  const body = 'function grade(rows) {\n' + '  // detail\n'.repeat(14) + '  return rows.every(Boolean);\n}';
  const graph = buildGraph({ 'eval.cjs': body + '\nfunction other() {}\n' });
  const result = contextForSymbol(graph, 'grade');
  assert.equal(result.slice, '// eval.cjs:1 function grade\n' + body);
  assert.equal(result.truncated, false);
  assert.equal(result.boundaryUnknown, false);
  assert.deepEqual(result.callers, []);
});

test('distinguish budget truncation from unknown excerpt boundaries', () => {
  for (const tokenBudget of [0, 8]) {
    const result = contextForSymbol(g, 'judge', { tokenBudget });
    assert.equal(result.truncated, true);
    assert.equal(result.boundaryUnknown, false);
    assert.ok(result.tokens <= tokenBudget);
  }
  const partial = buildGraph({ 'partial.js': 'function partial() {\n  return 1;\n' });
  assert.equal(contextForSymbol(partial, 'partial').boundaryUnknown, true);
});

test('local map callbacks and direct calls are references without doubling the file budget', () => {
  const code = 'function workflow(x) { return x; }\nfunction grade() {}\nitems.map(workflow);\ngrade();';
  const graph = buildGraph({ 'eval.cjs': code });
  for (const name of ['grade', 'workflow']) {
    const result = contextForSymbol(graph, name);
    assert.deepEqual(result.callers, ['eval.cjs']);
    assert.deepEqual(result.callees, []);
    assert.equal(result.fullFileTokens, estimateTokens(code));
  }
});

test('literal require.resolve tracks CJS impact even without a direct symbol call', () => {
  const graph = buildGraph({
    'src/eval.cjs': 'function grade() {}',
    'src/eval.js': 'function grade() {}',
    'tests/index.test.js': "const file = require.resolve('../src/eval.cjs');\nrequire(file);",
  });
  assert.deepEqual(blastRadius(graph, 'src/eval.cjs').tests, ['tests/index.test.js']);
  assert.deepEqual(blastRadius(graph, 'src/eval.js').tests, []);
});

test('associate a callback with one imported definition, skip ambiguous matches', () => {
  const graph = buildGraph({
    'left.cjs': 'function grade() {}',
    'right.cjs': 'function grade() {}',
    'selected.js': "const { grade } = require('./right.cjs');\nitems.map(grade);",
    'unknown.js': 'items.map(grade);',
  });
  assert.deepEqual(blastRadius(graph, 'right.cjs').impacted, ['selected.js']);
  assert.deepEqual(blastRadius(graph, 'left.cjs').impacted, []);
  assert.deepEqual(contextForSymbol(graph, 'grade').callers, ['selected.js']);
});

test('nested calls and dollar identifiers survive indexing, member lookalikes do not', () => {
  const graph = buildGraph({
    'review.js': 'function $grade() {}\nfunction wrap() {}\nfunction grade() {}',
    'caller.js': 'wrap($grade());\nobj.grade();\nitems.map($grade);',
  });
  assert.deepEqual(contextForSymbol(graph, '$grade').callers, ['caller.js']);
  assert.deepEqual(contextForSymbol(graph, 'wrap').callers, ['caller.js']);
  assert.deepEqual(contextForSymbol(graph, 'grade').callers, []);
  assert.equal(graph.edges.filter(edge => edge.symbol === '$grade').length, 1);
});
