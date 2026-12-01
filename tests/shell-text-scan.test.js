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
    ';'.repeat(50000), // PR_THREAD_CHECKPOINT_RE is unchanged and not timed here (accepted trade-off in the design doc)
    'a=a='.repeat(12500),
    ' '.repeat(50000) + 'x',
    `curl -s https://example.com/health ${'-I '.repeat(15000)}`,
    `cat > notes.md <<'EOF'\n${'\n'.repeat(50000)}x`,
    `(a=${'(a='.repeat(15000)}`,
    `${';\n '.repeat(15000)}FOO=1`,
  ];
  const start = Date.now();
  for (const command of inputs) {
    gates.isProtectedBranchPush(command, process.cwd());
    gates.isPlainHttpRead(command);
    gates.isNotesOnlyWrite(command);
    gates.expandShellVariables(command);
  }
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start}ms`);
});

test('PR_THREAD_CHECKPOINT_RE (unchanged) still sees pushes behind env prefixes', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'GIT_TRACE=1 FOO=a=b git push origin x' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'cd x && GH_TOKEN=t gh pr merge 5' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'echo a; gh api repos/o/r/pulls/12/merge -X PUT' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'git status' }), false);
  // env treats any NAME=value with a non-shell name as an assignment and still runs the push (adversarial re-review).
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'env a.b=1 git push origin feat' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: 'env 1X=2 A-B=x gh pr merge 5' }), true);
  assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: "env 'a)b'=1 ==x git push origin feat" }), true);
});

// Old patterns from origin/main before this change (docs/designs/2026-12-01-gates-engine-redos.md).
const OLD_ASSIGN = /(?:^|[;&|\n(]\s*|\bexport\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;&|$`'"()]+))/g;
const NEW_ASSIGN = /(?:^|[;&|\n(][^\S\n]*|\bexport\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;&|$`'"()]+))/g;

test('SHELL_ASSIGN_RE rewrite captures the same assignments on generated input', () => {
  const parts = ['git push', 'env ', 'A=1 ', 'a.b=1 ', '==x ', 'a=b=c ', ' ', '\n', ';', '&&', '|', '(', ')', 'x', '"q;r" ', "'s' ", 'export ', 'B="v" ', "C='w' "];
  let seed = 11;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  const caps = (re, s) => [...s.matchAll(re)].map((m) => m.slice(1).join('\u0000'));
  for (let i = 0; i < 40000; i += 1) {
    let s = '';
    const n = 1 + (next() % 10);
    for (let j = 0; j < n; j += 1) s += parts[next() % parts.length];
    assert.deepEqual(caps(NEW_ASSIGN, s), caps(OLD_ASSIGN, s), JSON.stringify(s));
  }
});

test('notes-only heredoc check ignores trailing newlines as before', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isNotesOnlyWrite(`cat >> notes.md <<'EOF'\nhello\nEOF\n\n\n`), true);
  assert.equal(gates.isNotesOnlyWrite(`cat >> notes.md <<'EOF'\nhello\nEOF\nrm -rf x\n`), false);
});

// PR_THREAD_CHECKPOINT_RE: `(?:\S+=\S*\s+)*` backtracked exponentially across words with several `=`
// ('a=a=a=a '.repeat(20) took 57 s, CodeQL js/redos alert 626). Each prefix word is now matched once:
// `(?=\S+=)\S+\s+` is the same word (a space-free run with `=` after its first character).
const OLD_PR_THREAD = /(?:^|[;&|(]\s*)(?:(?:sudo|command|env)\s+)?(?:\S+=\S*\s+)*(?:git\s+(?:-C\s+\S+\s+)?push\b|gh\s+pr\s+(?:merge|create|ready|edit|comment|review|close|reopen)\b|gh\s+api\b[^;&|\n]*\/pulls\/\d+\/(?:merge|reviews)\b)/;

test('PR thread checkpoint prefix scan is not exponential and matches the old regex', () => {
  const gates = require('../scripts/gates-engine');
  const start = Date.now();
  gates.isPrThreadCheckpointCommand('Bash', { command: `${'a=a=a=a '.repeat(2000)}x` });
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start}ms`);
  const parts = ['git push', 'gh pr merge 1', 'gh api x/pulls/3/merge', 'env ', 'sudo ', 'A=1 ', 'a.b=1 ', '==x ', '=x ',
    'a=b=c ', "'a)b'=1 ", ' ', '\n', ';', '&&', '|', '(', ')', 'x', '"q;r" ', '=', 'a'];
  let seed = 23;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 20000; i += 1) {
    let s = '';
    const n = 1 + (next() % 8);
    for (let j = 0; j < n; j += 1) s += parts[next() % parts.length];
    if (s.length > 120) continue; // keep the old regex fast
    assert.equal(gates.isPrThreadCheckpointCommand('Bash', { command: s }) || !OLD_PR_THREAD.test(s), true, JSON.stringify(s));
  }
});
