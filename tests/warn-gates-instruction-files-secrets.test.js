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
const SERVER_GATE = 'agent-server-network-exposed';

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

test('the two warn gates stay the last entries so no block follows them', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates;
  assert.deepEqual(gates.slice(-2).map((g) => g.id), [FILE_GATE, SERVER_GATE]);
  assert.ok(gates.slice(-2).every((g) => g.action === 'warn'));
});

test('network-reachable agent and tool servers warn', () => {
  for (const command of [
    'npx @agent-infra/mcp-server-commands --port 8089',
    'npx -y @agent-infra/mcp-server-commands --port 8089',
    'npx @agent-infra/mcp-server-commands --port 8089 --host 0.0.0.0',
    'cd app && npx @agent-infra/mcp-server-filesystem --port=8089',
    'mcp-server-browser --port 9000',
    'uvx some-mcp-server --port 9000',
    'aegra dev',
    'cd proj && aegra dev',
    'aegra dev --port 2026',
    'sudo aegra dev',
    'HOST=0.0.0.0 aegra dev',
    'sudo npx @a/mcp-x --port 1',
    'uv run aegra dev',
    'poetry run aegra dev',
    '.venv/bin/aegra dev',
    'pnpm exec mcp-x --port 1',
    'npm exec mcp-x --port 1',
    'aegra dev --host 0.0.0.0',
    'HOST=127.0.0.1 aegra dev', // pinned: the engine also tests a copy with leading NAME=value removed, so this still warns
  ]) {
    const result = evaluateGates('Bash', { command });
    assert.ok(result, command);
    assert.equal(result.decision, 'warn', command);
    assert.equal(ids(result), SERVER_GATE, command);
  }
});

test('loopback-bound servers, other aegra commands and mere mentions stay silent', () => {
  for (const command of [
    'npx @agent-infra/mcp-server-commands',
    'npx @agent-infra/mcp-server-commands --port 8089 --host 127.0.0.1',
    'npx @agent-infra/mcp-server-commands --host localhost --port 8089',
    'npx @agent-infra/mcp-server-commands --host=127.0.0.1 --port=8089',
    'aegra --help',
    'aegra init',
    'pip install aegra-cli',
    'echo aegra dev',
    "git commit -m 'aegra dev docs'",
    "rg 'mcp --port' docs",
    'npm run dev -- --port 3000',
    'claude mcp list',
    'npx x-mcp --port 1 --host ::1',
    'aegra dev --host 127.0.0.1',
    '(npx x-mcp --port 1 --host 127.0.0.1)',
    'npx x-mcp --port 1 --host "127.0.0.1"',
    'npx x-mcp --port 1 --host  127.0.0.1',
    'npx x-mcp --port 1 --host 127.0.0.1;',
    'aegra dev-container',
    'npx x-mcp --port-range 1',
    'git status',
  ]) {
    assert.notEqual(ids(evaluateGates('Bash', { command })), SERVER_GATE, command);
  }
});

test('both patterns stay fast on adversarial input', () => {
  const gates = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.slice(-2);
  const inputs = [
    '/a'.repeat(5e4),
    '/.github/instructions/'.repeat(180), // a path is at most 4096 characters
    '/.cursor/rules/'.repeat(250),
    ';'.repeat(1e5),
    ';a'.repeat(5e4),
    ';a='.repeat(25000),
    'a=b '.repeat(2e4),
    'mcp '.repeat(2e4) + '--port',
    'npx ' + '-a '.repeat(3e4) + 'mcp',
    'mcp' + 'a'.repeat(1e5),
    'aegra ' + ' '.repeat(1e5) + 'dev',
    'x mcp ' + '--host 1 '.repeat(1e4),
    ';' + ' '.repeat(1e5) + 'x',
    '(' + '\t'.repeat(1e5) + 'x',
    '('.repeat(1e5),
    '{ '.repeat(5e4),
    '('.repeat(2e4) + 'npx mcp --port',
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
