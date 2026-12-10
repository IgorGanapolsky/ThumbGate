'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { previewRule, runCli } = require('../scripts/rule-preview');

const now = Date.parse('2026-12-10T12:00:00Z');
const row = (command, decision, daysAgo = 1, toolName = 'Bash') => ({ toolName, decision, timestamp: new Date(now - daysAgo * 86400000).toISOString(), toolInput: { command } });
const entries = [row('npm publish --tag next', 'allow'), row('npm publish --dry-run', 'deny'), row('git status', 'allow'), row('npm publish old', 'allow', 90), row('npm publish', 'allow', 1, 'Read')];

test('counts matches, separates allowed from refused, honors the window and tool', () => {
  const r = previewRule({ pattern: 'npm publish', tool: 'Bash', entries, now });
  assert.strictEqual(r.matched, 2);
  assert.strictEqual(r.alreadyAllowed, 1);
  assert.strictEqual(r.alreadyRefused, 1);
  assert.strictEqual(r.examples.length, 1);
});

test('says safe when nothing allowed would be hit', () => {
  const r = previewRule({ pattern: 'rm -rf /', entries, now });
  assert.strictEqual(r.matched, 0);
  assert.match(r.verdict, /Safe to turn on/);
});

test('rejects an empty or invalid pattern and handles empty history', () => {
  assert.strictEqual(previewRule({ pattern: '', entries }).ok, false);
  assert.strictEqual(previewRule({ pattern: '(', entries }).ok, false);
  assert.match(previewRule({ pattern: 'x', entries: [], now }).verdict, /No recorded calls/);
});

test('cli prints a report and exits 0; exits 1 without a pattern', () => {
  const out = [];
  assert.strictEqual(runCli(['--pattern', 'git status'], { entries, log: (s) => out.push(s) }), 0);
  assert.match(out.join('\n'), /Would match/);
  assert.strictEqual(runCli([], { entries, error: () => {} }), 1);
});
