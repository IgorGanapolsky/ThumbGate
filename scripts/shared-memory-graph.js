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

const LOG_LINE = /^\[([^\]]+)\]\s*\[([^\]]+)\]\s*ACTION:\s*(.*?)(?:\s*\|\s*WHO:\s*(.*?))?(?:\s*\|\s*RECEIPT:\s*(.*))?$/;

function parseSharedMemoryLog(text) {
  const entries = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = LOG_LINE.exec(raw.trim());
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
  entries.forEach((e, i) => {
    const agentId = `agent:${e.agent.toLowerCase()}`;
    const actionId = `action:${i + 1}`;
    graph.nodes.set(agentId, { id: agentId, label: e.agent, type: 'AGENT' });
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
  });
  for (const c of (ledger && ledger.contacts) || []) {
    const personId = `person:${String(c.name || '').toLowerCase()}`;
    graph.nodes.set(personId, { id: personId, label: c.name, type: 'PERSON', doNotContact: Boolean(c.doNotContact) });
  }
  graph.nodeCount = graph.nodes.size;
  return { entries: entries.length, agents: new Set(entries.map((e) => e.agent)).size };
}

function loadAndAdd(graph, docPath, ledgerPath) {
  const logText = docPath && fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';
  let ledger = null;
  if (ledgerPath && fs.existsSync(ledgerPath)) {
    try { ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch { ledger = null; }
  }
  return addSharedMemory(graph, { logText, ledger });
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

module.exports = { parseSharedMemoryLog, addSharedMemory, loadAndAdd, whoTouched };

if (require.main === module) {
  const [docPath, ledgerPath, query = ''] = process.argv.slice(2);
  const { buildAgenticGraph } = require('./agentic-graph-rag');
  const g = buildAgenticGraph();
  const stats = loadAndAdd(g, docPath, ledgerPath);
  const q = query.toLowerCase();
  const hits = [...g.nodes.values()].filter((n) => q && String(n.label || '').toLowerCase().includes(q) && n.type !== 'RECEIPT');
  console.log(JSON.stringify({ stats, agentsWritten: [...g.nodes.values()].filter((n) => n.type === 'AGENT').map((n) => n.label), hits: hits.slice(0, 5).map((n) => ({ id: n.id, label: n.label, receipt: n.receipt })) }, null, 2));
}
