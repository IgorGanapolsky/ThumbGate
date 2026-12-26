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
