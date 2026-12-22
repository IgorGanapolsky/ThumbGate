'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildAgenticGraph } = require('../scripts/agentic-graph-rag');
const { parseSharedMemoryLog, addSharedMemory, whoTouched, actionsFor, preflight } = require('../scripts/shared-memory-graph');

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

test('preflight flags do-not-contact by partial name (Byron matches Byron Acohido)', () => {
  const g = { nodes: new Map(), adjacency: new Map() };
  addSharedMemory(g, { logText: '', ledger: { contacts: [{ name: 'Byron Acohido (The Last Watchdog)', doNotContact: true }] } });
  const r = preflight(g, 'Byron');
  assert.strictEqual(r.doNotContact, true);
  assert.deepStrictEqual(r.doNotContactMatches, ['Byron Acohido (The Last Watchdog)']);
  assert.strictEqual(preflight(g, 'Kiwi').doNotContact, false);
});

test('splits entries joined on one doc line by a literal \\n (regression: 17 entries swallowed)', () => {
  const joined = '\\[2026-12-17 11:12 AM ET\\] \\[Claude\\] ACTION: verified only | WHO: none | RECEIPT: a\\n\\[2026-12-17 11:13 AM ET\\] \\[Dot\\] ACTION: opened draft | WHO: n/a | RECEIPT: b';
  const e = parseSharedMemoryLog(joined);
  assert.strictEqual(e.length, 2);
  assert.strictEqual(e[0].receipt, 'a');
  assert.strictEqual(e[1].agent, 'Dot');
});

test('preflightLine names the agent and the prior-action count', () => {
  const { preflightLine } = require('../scripts/shared-memory-graph');
  const line = preflightLine('Pally', { name: 'Byron', priorActions: 2, doNotContact: false }, new Date('2026-12-22T15:30:00Z'));
  assert.match(line, /^\[2026-12-22 10:30 AM ET\] \[Pally\] ACTION: PREFLIGHT Byron \(prior=2, doNotContact=false\) \| WHO: Byron \| RECEIPT: /);
});

test('PREFLIGHT lines are checks, not prior actions against the person', () => {
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  const log = '[2026-12-22 10:00 AM ET] [Pally] ACTION: PREFLIGHT Byron (prior=0, doNotContact=unchecked) | WHO: Byron | RECEIPT: shared-memory-graph preflight';
  const s = addSharedMemory(g, { logText: log });
  assert.deepStrictEqual(s, { entries: 1, agents: 1 });
  assert.strictEqual(preflight(g, 'byron').priorActions, 0);
  assert.strictEqual(preflight(g, 'pally').priorActions, 0);
});

test('loadLedger reports loaded only for a readable, valid ledger', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { loadLedger } = require('../scripts/shared-memory-graph');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'));
  const ok = path.join(dir, 'ok.json'); const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(ok, '{"contacts":[]}'); fs.writeFileSync(bad, '{nope');
  assert.strictEqual(loadLedger(ok).loaded, true);
  assert.strictEqual(loadLedger(bad).loaded, false);
  assert.strictEqual(loadLedger(path.join(dir, 'missing.json')).loaded, false);
  assert.strictEqual(loadLedger('').loaded, false);
  for (const body of ['null', '{}', '{"contacts":"x"}']) {
    const f = path.join(dir, 'odd.json'); fs.writeFileSync(f, body);
    assert.strictEqual(loadLedger(f).loaded, false, body);
  }
});

test('a real action that starts with PREFLIGHT but has a real receipt stays an action', () => {
  const g = buildAgenticGraph({ graphPath: '/nonexistent' });
  const log = '[2026-12-22 10:00 AM ET] [Pally] ACTION: PREFLIGHT email sent to Byron | WHO: Byron | RECEIPT: https://mail.example/msg/1';
  addSharedMemory(g, { logText: log });
  assert.strictEqual(preflight(g, 'byron').priorActions, 1);
});

test('CLI rejects --agent without a name', () => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['scripts/shared-memory-graph.js', '-', '/nonexistent', 'Byron', '--agent'], { input: '', encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
});
