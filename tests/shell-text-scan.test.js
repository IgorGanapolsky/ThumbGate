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
  ];
  for (const c of cmds) {
    assert.equal(jqFilterOf(c), OLD_FILTER(c), c);
    assert.deepEqual(settingsPathsIn(c), OLD_PATHS(c), c);
    const f = OLD_FILTER(c);
    if (f !== undefined) assert.equal(isPlainAssignmentFilter(f), OLD_PLAIN(f), f);
  }
});

test('helpers agree with the old regexes on generated input', () => {
  const parts = ['jq', ' ', '-r', '-', "'", '"', '.m', '=', '|=', '|', ';', '{', 'x', '\n', '.claude/settings', '.json', '.local', '/', '(', '.claude/settings.json'];
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 20000; i += 1) {
    let s = '';
    const n = 1 + (next() % 12);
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
