'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { run } = require('../scripts/coordination-health-check');

const NOW = Date.parse('2026-12-26T18:00:00Z');

test('an action on a person with no preflight is flagged', () => {
  const r = run('[2026-12-26 8:45 AM ET] [Grok Scout] ACTION: GitHub reply | WHO: VladimirRadev | RECEIPT: x', { now: NOW });
  assert.strictEqual(r.findings.length, 1);
  assert.match(r.findings[0], /vladimirradev/);
});

test('a prior preflight by the same agent clears it', () => {
  const log = [
    '[2026-12-26 8:40 AM ET] [Grok Scout] PREFLIGHT: VladimirRadev | HITS: 0 | DNC: no',
    '[2026-12-26 8:45 AM ET] [Grok Scout] ACTION: GitHub reply | WHO: VladimirRadev | RECEIPT: x',
  ].join('\n');
  assert.strictEqual(run(log, { now: NOW }).findings.length, 0);
});

test('another agent preflight does not count, and WHO none is ignored', () => {
  const log = [
    '[2026-12-26 8:40 AM ET] [Dot] PREFLIGHT: Tom Smith | HITS: 0 | DNC: no',
    '[2026-12-26 8:52 AM ET] [Claude] ACTION: accepted Zoom | WHO: Tom Smith | RECEIPT: x',
    '[2026-12-26 9:02 AM ET] [Caddy] ACTION: reviewed revenue | WHO: none contacted | RECEIPT: x',
  ].join('\n');
  const r = run(log, { now: NOW });
  assert.strictEqual(r.findings.length, 1);
  assert.match(r.findings[0], /\[claude\]/);
});

test('funnel with no ci or test split is flagged', () => {
  assert.strictEqual(run('', { now: NOW, funnel: { cli_init_total: 200, cli_init_ci: 0, cli_init_is_test: 0 } }).findings.length, 1);
  assert.strictEqual(run('', { now: NOW, funnel: { cli_init_total: 200, cli_init_ci: 150, cli_init_is_test: 0 } }).findings.length, 0);
});

test('names starting with No are checked, literal newline entries split, generator preflight line counts', () => {
  const named = '[2026-12-26 8:45 AM ET] [Grok Scout] ACTION: sent email | WHO: Norman Smith | RECEIPT: x';
  assert.strictEqual(run(named, { now: NOW }).findings.length, 1);
  const joined = '[2026-12-26 8:00 AM ET] [Dot] ACTION: audit | WHO: none | RECEIPT: x\\n[2026-12-26 8:45 AM ET] [Dot] ACTION: GitHub reply | WHO: Tom Smith | RECEIPT: y';
  assert.strictEqual(run(joined, { now: NOW }).findings.length, 1);
  const gen = [
    '[2026-12-26 8:40 AM ET] [Dot] ACTION: PREFLIGHT: Tom Smith | HITS: 0 | DNC: no | RECEIPT: shared-memory-graph preflight',
    '[2026-12-26 8:45 AM ET] [Dot] ACTION: GitHub reply | WHO: Tom Smith | RECEIPT: y',
  ].join('\n');
  const r = run(gen, { now: NOW });
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.preflights, 1);
});

test('two-letter names are checked, same-minute order counts, documented internal agents are skipped', () => {
  assert.strictEqual(run('[2026-12-26 8:45 AM ET] [Dot] ACTION: sent email | WHO: Li | RECEIPT: x', { now: NOW }).findings.length, 1);
  const late = [
    '[2026-12-26 8:45 AM ET] [Dot] ACTION: sent email | WHO: Tom Smith | RECEIPT: x',
    '[2026-12-26 8:45 AM ET] [Dot] PREFLIGHT: Tom Smith | HITS: 0 | DNC: no',
  ].join('\n');
  assert.strictEqual(run(late, { now: NOW }).findings.length, 1);
  assert.strictEqual(run('[2026-12-26 8:45 AM ET] [Dot] ACTION: sent message | WHO: Codex | RECEIPT: x', { now: NOW }).findings.length, 0);
});

test('summer Eastern offset and unrelated-name preflights', () => {
  const summer = '[2026-07-01 8:30 AM ET] [Dot] ACTION: sent email | WHO: Tom Smith | RECEIPT: x';
  assert.strictEqual(run(summer, { now: Date.parse('2026-07-02T13:00:00Z') }).findings.length, 0);
  assert.strictEqual(run(summer, { now: Date.parse('2026-07-02T11:00:00Z') }).findings.length, 1);
  const other = [
    '[2026-12-26 8:40 AM ET] [Dot] ACTION: PREFLIGHT: Tom Smith | HITS: 0 | DNC: no | RECEIPT: shared-memory-graph preflight',
    '[2026-12-26 8:45 AM ET] [Dot] ACTION: sent email | WHO: Li | RECEIPT: x',
  ].join('\n');
  assert.strictEqual(run(other, { now: NOW }).findings.length, 1);
});
