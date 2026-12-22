'use strict';

/**
 * shared-memory-graph.js — Tier 4 of the agentic graph RAG: agent coordination memory.
 *
 * Ingests the section 5 append log of the "ThumbGate Shared Memory" doc (exported as
 * text) plus the outreach contact ledger (JSON) into nodes and edges so any agent can
 * ask "who did what", "who touched this person" or "which agents have written".
 *
 * Log line: [date time ET] [agent] ACTION: text | WHO: person | RECEIPT: link
 * Edges: agent -PERFORMED-> action, action -TARGETED-> person, action -EVIDENCED_BY-> receipt,
 *        contact -MARKED-> dnc:true.
 */

const fs = require('node:fs');
const crypto = require('node:crypto');

const LOG_LINE = /^\[([^\]]+)\]\s*\[([^\]]+)\]\s*ACTION:\s*(.*?)(?:\s*\|\s*WHO:\s*(.*?))?(?:\s*\|\s*RECEIPT:\s*(.*))?$/;

function parseSharedMemoryLog(text) {
  const entries = [];
  // Some agents append several entries on one doc line joined by a literal "\n" before the
  // next "[date" (seen in section 5); split those so no entry is swallowed by its neighbour.
  const lines = String(text || '').split(/\r?\n/).flatMap((l) => l.split(/\\n(?=\\?\[\d{4}-\d{2}-\d{2})/));
  for (const raw of lines) {
    // Drive's markdown export escapes brackets and hashes (\[ \] \#); unescape before matching.
    const m = LOG_LINE.exec(raw.trim().replace(/\\([\[\]#_()<>*])/g, '$1'));
    if (!m) continue;
    const agent = m[2].replace(/,.*$/, '').trim();
    entries.push({
      when: m[1].trim(),
      agent,
      action: m[3].trim(),
      who: (m[4] || '').trim(),
      receipt: (m[5] || '').trim(),
    });
  }
  return entries;
}

function addSharedMemory(graph, { logText = '', ledger = null } = {}) {
  const entries = parseSharedMemoryLog(logText);
  const add = (src, tgt, relation) => {
    if (!graph.adjacency.has(src)) graph.adjacency.set(src, []);
    graph.adjacency.get(src).push({ target: tgt, relation, weight: 1 });
  };
  for (const e of entries) {
    const agentId = `agent:${e.agent.toLowerCase()}`;
    const digest = crypto.createHash('sha256').update(`${e.when}|${e.agent}|${e.action}|${e.who}|${e.receipt}`).digest('hex').slice(0, 12);
    const actionId = `action:${digest}`;
    if (graph.nodes.has(actionId)) continue;
    graph.nodes.set(agentId, { id: agentId, label: e.agent, type: 'AGENT' });
    // A PREFLIGHT line records that an agent looked before acting. It is not outreach: keep it as a CHECK node with no
    // TARGETED or receipt edge, so it never counts as a prior action against the person it names. Only lines carrying the generator's own receipt
    // qualify, so a real action whose text happens to start with PREFLIGHT and has a real receipt stays an ACTION.
    if (/^PREFLIGHT\b/i.test(e.action) && /shared-memory-graph preflight/i.test(e.receipt || '')) {
      graph.nodes.set(actionId, { id: actionId, label: `${e.when} ${e.action}`, type: 'CHECK' });
      add(agentId, actionId, 'CHECKED');
      continue;
    }
    graph.nodes.set(actionId, { id: actionId, label: `${e.when} ${e.action}`, type: 'ACTION', receipt: e.receipt });
    add(agentId, actionId, 'PERFORMED');
    if (e.who && e.who.toLowerCase() !== 'n/a') {
      const personId = `person:${e.who.toLowerCase()}`;
      graph.nodes.set(personId, graph.nodes.get(personId) || { id: personId, label: e.who, type: 'PERSON' });
      add(actionId, personId, 'TARGETED');
    }
    if (e.receipt) {
      const rid = `receipt:${e.receipt}`;
      graph.nodes.set(rid, { id: rid, label: e.receipt, type: 'RECEIPT' });
      add(actionId, rid, 'EVIDENCED_BY');
    }
  }
  for (const c of (ledger && ledger.contacts) || []) {
    const personId = `person:${String(c.name || '').toLowerCase()}`;
    graph.nodes.set(personId, { id: personId, label: c.name, type: 'PERSON', doNotContact: Boolean(c.doNotContact) });
  }
  graph.nodeCount = graph.nodes.size;
  return { entries: entries.length, agents: new Set(entries.map((e) => e.agent)).size };
}

// Reads the contact ledger. loaded is true only when the file was read and parsed, so a missing or malformed
// ledger can never be mistaken for "checked, nobody is do-not-contact".
function loadLedger(ledgerPath) {
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return { ledger: null, loaded: false };
  try {
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    // The outreach ledger always has a contacts array; null or {} is not a ledger and must read as unchecked.
    if (!ledger || !Array.isArray(ledger.contacts)) return { ledger: null, loaded: false };
    return { ledger, loaded: true };
  } catch { return { ledger: null, loaded: false }; }
}

function loadAndAdd(graph, docPath, ledgerPath) {
  const logText = docPath && fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';
  return addSharedMemory(graph, { logText, ledger: loadLedger(ledgerPath).ledger });
}

function actionsFor(graph, query) {
  const q = String(query || '').toLowerCase();
  const seeds = [...graph.nodes.values()].filter((n) => (n.type === 'AGENT' || n.type === 'PERSON') && String(n.label || '').toLowerCase().includes(q));
  const ids = new Set();
  for (const seed of seeds) {
    for (const e of graph.adjacency.get(seed.id) || []) if (e.relation === 'PERFORMED') ids.add(e.target);
  }
  for (const [src, edges] of graph.adjacency) {
    for (const e of edges) if (e.relation === 'TARGETED' && seeds.some((n) => n.id === e.target)) ids.add(src);
  }
  return [...ids].map((id) => graph.nodes.get(id)).filter((n) => n && n.type !== 'CHECK');
}

function whoTouched(graph, name) {
  const needle = String(name).toLowerCase();
  const out = [];
  for (const [src, edges] of graph.adjacency) {
    for (const e of edges) {
      if (e.relation === 'TARGETED' && e.target.includes(needle)) out.push(graph.nodes.get(src));
    }
  }
  return out;
}

module.exports = { parseSharedMemoryLog, addSharedMemory, loadAndAdd, loadLedger, whoTouched, actionsFor };

// Preflight an agent runs BEFORE acting: who has already touched this person or topic?
function preflight(graph, name) {
  const touched = whoTouched(graph, name).concat(actionsFor(graph, name));
  const seen = new Set();
  const actions = touched.filter((n) => n && !seen.has(n.id) && seen.add(n.id)).map((n) => ({ id: n.id, label: n.label, receipt: n.receipt }));
  const needle = String(name || '').toLowerCase();
  const dncPeople = needle ? [...graph.nodes.values()].filter((n) => n.type === 'PERSON' && n.doNotContact && String(n.label || '').toLowerCase().includes(needle)) : [];
  return { name, doNotContact: dncPeople.length > 0, doNotContactMatches: dncPeople.map((n) => n.label), priorActions: actions.length, actions };
}

module.exports.preflight = preflight;

// One line an agent pastes into section 5 of the shared-memory doc to show it ran the preflight before acting.
function preflightLine(agent, pf, now = new Date()) {
  const stamp = now.toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/(\d+)\/(\d+)\/(\d+), /, '$3-$1-$2 ');
  return `[${stamp} ET] [${agent || 'agent'}] ACTION: PREFLIGHT ${pf.name} (prior=${pf.priorActions}, doNotContact=${pf.ledgerLoaded === false ? 'unchecked' : pf.doNotContact}) | WHO: ${pf.name} | RECEIPT: shared-memory-graph preflight`;
}

module.exports.preflightLine = preflightLine;

if (require.main === module) {
  // usage: node scripts/shared-memory-graph.js <section5.txt | -> <ledger.json> <name> [--agent <your name>]
  // "-" reads the section 5 text from stdin. The output includes a ready-to-paste PREFLIGHT log line.
  const args = process.argv.slice(2);
  const ai = args.indexOf('--agent');
  const agent = ai >= 0 ? args.splice(ai, 2)[1] : '';
  if (ai >= 0 && (!agent || agent.startsWith('--'))) { console.error('--agent needs your agent name'); process.exit(2); }
  const [docPath, ledgerPath, query = ''] = args;
  const { buildAgenticGraph } = require('./agentic-graph-rag');
  const g = buildAgenticGraph();
  const fsx = require('node:fs');
  const logText = docPath === '-' ? fsx.readFileSync(0, 'utf8') : (docPath && fsx.existsSync(docPath) ? fsx.readFileSync(docPath, 'utf8') : '');
  const { ledger, loaded: ledgerLoaded } = loadLedger(ledgerPath);
  const stats = addSharedMemory(g, { logText, ledger });
  const q = query.toLowerCase();
  const hits = q ? actionsFor(g, q) : [];
  const pf = q ? { ...preflight(g, query), ledgerLoaded } : null;
  console.log(JSON.stringify({ stats, doNotContact: pf ? (ledgerLoaded ? pf.doNotContact : 'unchecked') : false, ledgerLoaded, doNotContactMatches: pf ? pf.doNotContactMatches : [], priorActions: pf ? pf.priorActions : 0, preflightLine: pf ? preflightLine(agent, pf) : null, agentsWritten: [...g.nodes.values()].filter((n) => n.type === 'AGENT').map((n) => n.label), hits: hits.slice(0, 5).map((n) => ({ id: n.id, label: n.label, receipt: n.receipt })) }, null, 2));
}
