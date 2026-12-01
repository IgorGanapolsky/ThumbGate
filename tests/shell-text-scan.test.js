'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { jqFilterOf, isPlainAssignmentFilter, settingsPathsIn } = require('../scripts/shell-text-scan');

// The regexes these helpers replace (CodeQL js/polynomial-redos in gates-engine.js).
const OLD_FILTER = (t) => (t.match(/(?:^|[\s;&|(])jq\s+(?:-[A-Za-z]+\s+)*(['"])([\s\S]*?)\1/) || [])[2];
const OLD_PLAIN = (f) => /^\s*\.[A-Za-z_][\w.]*\s*\|?=\s*[^{}|;]*(?:\|\s*\.[A-Za-z_][\w.]*\s*\|?=\s*[^{}|;]*)*$/.test(f);
const OLD_PATHS = (t) => t.match(/\S*\.claude\/settings(?:\.local)?\.json/g) || [];

test('jq settings edit helpers match the old regexes on real commands', () => {
  const cmds = [
    `jq '.model = "opus"' ~/.claude/settings.json > /tmp/s && mv /tmp/s ~/.claude/settings.json`,
    `jq -r -c ".theme |= \\"dark\\" | .model = 1" .claude/settings.local.json`,
    `cat x | jq '.hooks = {}' .claude/settings.json`,
    `jq . file.json`,
    `echo jq`,
    // A failed attempt must not swallow the separator in front of the next jq (adversarial review, 2026-12-01).
    `jq jq '.a=1'`,
    `command -v jq\njq '{model:"x"}' ~/.claude/settings.json > /tmp/s && mv /tmp/s ~/.claude/settings.json\njq '.model = "x"' ~/.claude/settings.json`,
  ];
  for (const c of cmds) {
    assert.equal(jqFilterOf(c), OLD_FILTER(c), c);
    assert.deepEqual(settingsPathsIn(c), OLD_PATHS(c), c);
    const f = OLD_FILTER(c);
    if (f !== undefined) assert.equal(isPlainAssignmentFilter(f), OLD_PLAIN(f), f);
  }
});

test('helpers agree with the old regexes on generated input', () => {
  const parts = ['jq', 'jq ', ' jq ', ' ', 'jq\n',  '-r', '-', "'", '"', '.m', '=', '|=', '|', ';', '{', 'x', '\n', '.claude/settings', '.json', '.local', '/', '(', '.claude/settings.json'];
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 40000; i += 1) {
    let s = '';
    const n = 1 + (next() % 16);
    for (let j = 0; j < n; j += 1) s += parts[next() % parts.length];
    assert.equal(jqFilterOf(s), OLD_FILTER(s), JSON.stringify(s));
    assert.equal(isPlainAssignmentFilter(s), OLD_PLAIN(s), JSON.stringify(s));
    assert.deepEqual(settingsPathsIn(s), OLD_PATHS(s), JSON.stringify(s));
  }
});

test('helpers stay fast on adversarial input', () => {
  const start = Date.now();
  jqFilterOf(`jq ${'-a '.repeat(50000)}`);
  isPlainAssignmentFilter(`.a=${' '.repeat(50000)}|`.repeat(2) + '{');
  settingsPathsIn('.claude/settings'.repeat(20000));
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start}ms`);
});

test('rewritten gates-engine scans stay fast on adversarial input', () => {
  const gates = require('../scripts/gates-engine');
  const inputs = [
    ';'.repeat(50000),
    'a=a='.repeat(12500),
    ' '.repeat(50000) + 'x',
    'curl ' + '-'.repeat(50000),
    `cat > notes.md <<EOF\n${'\n'.repeat(50000)}x`,
  ];
  const start = Date.now();
  for (const command of inputs) {
    gates.isPrThreadCheckpointCommand('Bash', { command });
    gates.isProtectedBranchPush(command, process.cwd());
    gates.isPlainHttpRead(command);
  }
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start}ms`);
});

test('gates-engine still sees pushes behind env prefixes', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'GIT_TRACE=1 FOO=a=b git push origin x' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'cd x && GH_TOKEN=t gh pr merge 5' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'echo a; gh api repos/o/r/pulls/12/merge -X PUT' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'git status' }), false);
});
