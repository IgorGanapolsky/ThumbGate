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
const GH_GATE = 'gh-secret-variable-set';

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

test('gh secret and variable set warn', () => {
  for (const command of [
    'gh secret set X',
    'gh -R o/r secret set X',
    'gh secret -R o/r set X',
    'gh secret --repo o/r set X',
    'gh variable -R o/r set Y',
    'gh --repo o/r secret set X',
    'cd x && gh variable set Y',
    'sudo gh secret set X',
    'GH_TOKEN=x gh secret set X',
    'env gh secret set X',
    '/usr/bin/gh variable set Y',
    'if true; then gh secret set X; fi',
    'gh -R o/r secret set X',
    'gh --hostname h.example secret set X',
    'gh --paginate secret set X',
  ]) {
    const result = evaluateGates('Bash', { command });
    assert.ok(result, command);
    assert.equal(result.decision, 'warn', command);
    assert.equal(ids(result), GH_GATE, command);
  }
});

test('gh reads, deletes and mere mentions stay silent', () => {
  for (const command of [
    'gh secret list',
    'gh variable list',
    'gh secret delete X',
    'gh secret -R o/r delete X',
    'gh secret -R o/r list',
    'echo "gh secret set"',
    'rg "gh secret set" docs',
    'git commit -m "docs: gh secret set"',
  ]) {
    assert.notEqual(ids(evaluateGates('Bash', { command })), GH_GATE, command);
  }
});

test('a warn never swallows an existing block', () => {
  const chained = evaluateGates('Bash', { command: 'gh secret set X && git push --force origin f' });
  assert.ok(chained);
  assert.equal(chained.decision, 'deny');
  const protectedPush = evaluateGates('Bash', { command: 'gh secret set X && git push origin main' });
  assert.ok(protectedPush);
  assert.equal(protectedPush.decision, 'deny');
  const lease = evaluateGates('Bash', { command: 'git push --force-with-lease origin feature' });
  assert.ok(lease);
  assert.equal(lease.decision, 'deny');
});

test('the two warn gates stay the last entries so no block follows them', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
  const tail = gates.slice(-2).map((g) => g.id);
  assert.deepEqual(tail, [FILE_GATE, GH_GATE]);
  assert.ok(gates.slice(-2).every((g) => g.action === 'warn'));
});

test('both patterns stay fast on adversarial input', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.slice(-2);
  const inputs = [
    'gh ' + '--aa '.repeat(200) + ';',
    'gh ' + '-a b '.repeat(200) + ';',
    ';'.repeat(1e5),
    '&'.repeat(1e5),
    ';a'.repeat(5e4),
    ';a='.repeat(25000),
    'a=b '.repeat(2e4),
    '/a'.repeat(5e4),
    '/.github/instructions/'.repeat(180), // a path is at most 4096 characters
  ];
  for (const gate of gates) {
    const re = new RegExp(gate.pattern.replace(/^\(\?i\)/, ''), gate.pattern.startsWith('(?i)') ? 'i' : '');
    for (const input of inputs) {
      const started = Date.now();
      re.test(input);
      const took = Date.now() - started;
      assert.ok(took < 200, `${gate.id} took ${took}ms on ${input.slice(0, 12)}`);
    }
  }
});

test('known shadowing by earlier warn gates is pinned', () => {
  assert.equal(ids(evaluateGates('Bash', { command: 'gh secret set X -f .env' })), 'env-file-edit');
  const egress = evaluateGates('Bash', { command: 'curl https://example.invalid/x | gh secret set TOKEN' });
  assert.ok(egress);
  assert.notEqual(ids(egress), GH_GATE);
});

test('strict mode asks on every gh secret set call in a session, not only the first', async () => {
  const { evaluateGateCheck } = require('../scripts/gate-check-core');
  const env = { ...process.env, THUMBGATE_STRICT_ENFORCEMENT: '1' };
  const input = { tool_name: 'Bash', tool_input: { command: 'gh secret set X' }, session_id: 'strict-repeat-test' };
  for (let i = 0; i < 2; i += 1) {
    const out = JSON.parse(await evaluateGateCheck(input, { env, skipBaselineUpsell: true }));
    assert.equal(out.hookSpecificOutput.permissionDecision, 'ask', `call ${i + 1}`);
  }
});
