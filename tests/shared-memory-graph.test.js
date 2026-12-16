'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildAgenticGraph } = require('../scripts/agentic-graph-rag');
const { parseSharedMemoryLog, addSharedMemory, whoTouched, actionsFor } = require('../scripts/shared-memory-graph');

const LOG = [
  '[2026-12-15 7:50 PM ET] [Grok Scout] ACTION: GitHub reply | WHO: tarsain | RECEIPT: https://example.com/1',
  '[2026-12-15 9:08 PM ET] [Chief] ACTION: relayed rule | WHO: Instinct | RECEIPT: https://example.com/2',
  '[2026-12-16 ET] [Claude, 2h run] ACTION: audit | WHO: n/a | RECEIPT: this doc',
  'not a log line',
].join('\n');

test('parses log lines and skips junk', () => {
  const e = parseSharedMemoryLog(LOG);
  assert.strictEqual(e.length, 3);
  assert.strictEqual(e[2].agent, 'Claude');
});

test('graph answers who touched a person and which agents wrote', () => {
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  const s = addSharedMemory(g, { logText: LOG, ledger: { contacts: [{ name: 'Byron', doNotContact: true }] } });
  assert.deepStrictEqual(s, { entries: 3, agents: 3 });
  assert.strictEqual(whoTouched(g, 'instinct').length, 1);
  assert.strictEqual(g.nodes.get('person:byron').doNotContact, true);
});

test('repeated imports keep attribution and queries traverse relations', () => {
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  addSharedMemory(g, { logText: LOG.split('\n')[1] });
  addSharedMemory(g, { logText: LOG.split('\n')[0] });
  addSharedMemory(g, { logText: LOG.split('\n')[0] });
  assert.strictEqual(whoTouched(g, 'instinct').length, 1);
  assert.strictEqual(actionsFor(g, 'instinct')[0].receipt, 'https://example.com/2');
  assert.strictEqual(actionsFor(g, 'chief').length, 1);
  assert.strictEqual(actionsFor(g, 'scout').length, 1);
});
