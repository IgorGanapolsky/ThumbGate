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
