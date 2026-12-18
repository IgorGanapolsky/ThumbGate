'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildAgenticGraph } = require('../scripts/agentic-graph-rag');
const { parseSharedMemoryLog, addSharedMemory, whoTouched, actionsFor, preflight, findSerendipityLinks } = require('../scripts/shared-memory-graph');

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

test('parses the markdown-escaped form Drive exports (regression: real doc parsed to 0 entries)', () => {
  const drive = '\\[2026-12-15 9:08 PM ET\\] \\[Chief\\] ACTION: relayed rule \\#6415 | WHO: Instinct | RECEIPT: https://example.com/a\\#c1';
  const e = parseSharedMemoryLog(drive);
  assert.strictEqual(e.length, 1);
  assert.strictEqual(e[0].agent, 'Chief');
  assert.strictEqual(e[0].receipt, 'https://example.com/a#c1');
});

test('preflight tells an agent who already touched a person and whether they are do-not-contact', () => {
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  addSharedMemory(g, { logText: LOG, ledger: { contacts: [{ name: 'Instinct', doNotContact: true }] } });
  const r = preflight(g, 'Instinct');
  assert.strictEqual(r.priorActions, 1);
  assert.strictEqual(r.doNotContact, true);
  assert.strictEqual(preflight(g, 'nobody').priorActions, 0);
});

test('findSerendipityLinks surfaces cross-lane collisions when distinct agents touch the same ticket, person, or domain', () => {
  const crossLog = [
    '[2026-12-18 10:00 AM ET] [Caddy] ACTION: researched Falcon Guardian MCP on #6587 | WHO: CrowdStrike | RECEIPT: https://crowdstrike.com/blog/mcp',
    '[2026-12-18 11:00 AM ET] [Claude] ACTION: built security corpus fix for #6587 | WHO: CrowdStrike | RECEIPT: https://github.com/IgorGanapolsky/ThumbGate/pull/6587',
    '[2026-12-18 12:00 PM ET] [Muse] ACTION: solo note on unrelated topic | WHO: n/a | RECEIPT: this doc',
  ].join('\n');
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  addSharedMemory(g, { logText: crossLog });
  const ser = findSerendipityLinks(g, { minAgents: 2 });
  assert.strictEqual(ser.totalActions, 3);
  assert.strictEqual(ser.totalAgents, 3);
  assert.ok(ser.collisions.some((c) => c.key === 'ticket:#6587' && c.agents.length === 2));
  assert.ok(ser.collisions.some((c) => c.key === 'person:crowdstrike' && c.agents.length === 2));
  assert.ok(!ser.collisions.some((c) => c.label === 'unrelated'));
});
