'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compileGatePattern } = require('../scripts/gates-engine');

test('leading (?i) inline flag compiles as case-insensitive', () => {
  const regex = compileGatePattern({ id: 'inline-i', pattern: '(?i)reviewSubmissions\\s+cancel' });
  assert.equal(regex.flags, 'i');
  assert.ok(regex.test('asc REVIEWSUBMISSIONS cancel 123'));
});

test('plain patterns compile unchanged', () => {
  const regex = compileGatePattern({ id: 'plain', pattern: 'git\\s+push' });
  assert.equal(regex.flags, '');
  assert.ok(regex.test('git push origin main'));
  assert.ok(!regex.test('GIT PUSH'));
});

test('invalid pattern warns once on stderr and still throws', () => {
  const writes = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    assert.throws(() => compileGatePattern({ id: 'broken-gate', pattern: '(unclosed' }));
    assert.throws(() => compileGatePattern({ id: 'broken-gate', pattern: '(unclosed' }));
  } finally {
    process.stderr.write = original;
  }
  const warnings = writes.filter((line) => line.includes('broken-gate'));
  assert.equal(warnings.length, 1);
});

test('auto-promote fromToolCall command-family Bash patterns anchor at program boundary', () => {
  const gate = {
    source: 'auto-promote',
    fromToolCall: true,
    pattern: '(?i)npm test',
    intent: { kind: 'command-family', v: 7, tokens: ['npm', 'test'] },
  };
  const bashRegex = compileGatePattern(gate, 'Bash');
  assert.equal(bashRegex.flags, 'i');
  assert.equal(bashRegex.test('pnpm test'), false);
  assert.equal(bashRegex.test('npm test'), true);
  assert.equal(compileGatePattern(gate, 'Read').test('pnpm test'), true);
  assert.equal(compileGatePattern({ ...gate, fromToolCall: false }, 'Bash').test('pnpm test'), true);

  const relRegex = compileGatePattern({
    source: 'auto-promote',
    fromToolCall: true,
    pattern: '\\./bin/tool deploy',
    intent: { kind: 'command-family', v: 7, tokens: ['bin/tool', 'deploy'] },
  }, 'Bash');
  assert.equal(relRegex.test('../bin/tool deploy'), false);
  assert.equal(relRegex.test('other./bin/tool deploy'), false);
  assert.equal(relRegex.test('./bin/tool deploy'), true);

  const dottedRegex = compileGatePattern({
    source: 'auto-promote',
    fromToolCall: true,
    pattern: 'python3\\.11 deploy\\.py',
    intent: { kind: 'command-family', v: 7, tokens: ['python3.11', 'deploy.py'] },
  }, 'Bash');
  assert.equal(dottedRegex.test('my-python3.11 deploy.py'), false);
  assert.equal(dottedRegex.test('python3.11 deploy.py'), true);
});
