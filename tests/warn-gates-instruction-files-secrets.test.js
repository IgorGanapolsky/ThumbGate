'use strict';

process.env.THUMBGATE_PRO_MODE = '1';
process.env.THUMBGATE_NO_RATE_LIMIT = '1';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Keep learned gates, extra gates and stats of the machine running the tests out of the result.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-warn-gates-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmpHome, 'feedback');
process.env.THUMBGATE_STATE_DIR = path.join(tmpHome, 'state');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateGates } = require('../scripts/gates-engine');

after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const FILE_GATE = 'agent-instruction-file-write';

function ids(result) {
  return result ? result.gate : null;
}

test('instruction-file writes warn', () => {
  for (const file of [
    '/r/.cursor/rules/x.mdc',
    '/r/pkg/.cursor/rules/a/b.mdc',
    '/r/.windsurf/rules/x.md',
    '/r/.github/copilot-instructions.md',
    '/r/.github/instructions/a.instructions.md',
    '/r/.github/instructions/sub/a.instructions.md',
    '/r/.Cursor/Rules/x.mdc',
    '/r/.CURSOR/RULES/X.MDC',
    '/r/.GitHub/COPILOT-INSTRUCTIONS.md',
    '/r/.cursor/rules/my rule.mdc',
    'C:\\r\\.cursor\\rules\\x.mdc',
  ]) {
    const result = evaluateGates('Write', { file_path: file });
    assert.ok(result, file);
    assert.equal(result.decision, 'warn', file);
    assert.equal(ids(result), FILE_GATE, file);
  }
  assert.equal(ids(evaluateGates('Edit', { file_path: '/r/.cursor/rules/egm.mdc' })), FILE_GATE);
  assert.equal(ids(evaluateGates('MultiEdit', { file_path: '/r/.cursor/rules/egm.mdc' })), FILE_GATE);
});

test('other files, Read and Bash reads of instruction files stay silent', () => {
  for (const [tool, input] of [
    ['Write', { file_path: '/r/AGENTS.md' }],
    ['Write', { file_path: '/r/.cursor/mcp.json' }],
    ['Read', { file_path: '/r/.cursor/rules/x.mdc' }],
    ['Bash', { command: 'cat .cursor/rules/x.mdc' }],
  ]) {
    assert.notEqual(ids(evaluateGates(tool, input)), FILE_GATE, JSON.stringify(input));
  }
});

test('a warn never swallows an existing block', () => {
  const protectedPush = evaluateGates('Bash', { command: 'git push origin main' });
  assert.ok(protectedPush);
  assert.equal(protectedPush.decision, 'deny');
  const forced = evaluateGates('Bash', { command: 'git push --force origin f' });
  assert.ok(forced);
  assert.equal(forced.decision, 'deny');
  const lease = evaluateGates('Bash', { command: 'git push --force-with-lease origin feature' });
  assert.ok(lease);
  assert.equal(lease.decision, 'deny');
});

test('the file warn gate stays the last entry so no block follows it', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
  const last = gates[gates.length - 1];
  assert.equal(last.id, FILE_GATE);
  assert.equal(last.action, 'warn');
});

test('the pattern stays fast on adversarial input', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
  const gate = gates[gates.length - 1];
  assert.equal(gate.id, FILE_GATE);
  const re = new RegExp(gate.pattern.replace(/^\(\?i\)/, ''), 'i');
  const inputs = [
    '/a'.repeat(5e4),
    '/.github/instructions/'.repeat(180), // a path is at most 4096 characters
    '/.cursor/rules/'.repeat(250),
  ];
  for (const input of inputs) {
    const started = Date.now();
    re.test(input);
    const took = Date.now() - started;
    assert.ok(took < 200, `took ${took}ms on ${input.slice(0, 12)}`);
  }
});
