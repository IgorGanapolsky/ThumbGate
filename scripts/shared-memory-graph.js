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
  for (const raw of String(text || '').split(/\r?\n/)) {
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

function loadAndAdd(graph, docPath, ledgerPath) {
  const logText = docPath && fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';
  let ledger = null;
  if (ledgerPath && fs.existsSync(ledgerPath)) {
    try { ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch { ledger = null; }
  }
  return addSharedMemory(graph, { logText, ledger });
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
  return [...ids].map((id) => graph.nodes.get(id)).filter(Boolean);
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

module.exports = { parseSharedMemoryLog, addSharedMemory, loadAndAdd, whoTouched, actionsFor };

// Preflight an agent runs BEFORE acting: who has already touched this person or topic?
function preflight(graph, name) {
  const touched = whoTouched(graph, name).concat(actionsFor(graph, name));
  const seen = new Set();
  const actions = touched.filter((n) => n && !seen.has(n.id) && seen.add(n.id)).map((n) => ({ id: n.id, label: n.label, receipt: n.receipt }));
  const person = graph.nodes.get(`person:${String(name).toLowerCase()}`);
  return { name, doNotContact: Boolean(person && person.doNotContact), priorActions: actions.length, actions };
}

const GENERIC_TARGETS = new Set([
  'n/a', 'none', 'none contacted', 'igor', 'all agents', 'thumbgate', 'internal thumbgate', 'this doc',
]);
const GENERIC_DOMAINS = new Set([
  'github.com', 'docs.google.com', 'drive.google.com', 'mail.google.com', 'view-gmail.com', 'linear.app', 'thumbgate.ai',
]);
const SERENDIPITY_STOP = new Set([
  'action', 'checked', 'verified', 'logged', 'opened', 'replied', 'whatsapp', 'browseros',
  'memory', 'shared', 'draft', 'drafts', 'spend', 'status', 'receipt', 'today', 'still',
  'newer', 'reply', 'needed', 'closed', 'merged', 'branch', 'tests', 'passed', 'agent',
  'agents', 'thumbgate', 'positioning', 'locked', 'rules', 'guardrail', 'thumbs', 'downs',
  'after', 'added', 'local', 'review', 'github', 'claude', 'codex', 'gemini', 'chief',
  'scout', 'antigravity', 'chatgpt', 'caddy', 'pally', 'instinct', 'tinynature', 'check',
  'email', 'gmail', 'slack', 'linear', 'issue', 'files', 'first', 'before', 'without',
  'using', 'about', 'would', 'could', 'should', 'there', 'their', 'where', 'which',
  'other', 'under', 'every', 'update', 'updated', 'fixed', 'created', 'active', 'ready',
]);

function extractSerendipitySignals(label = '', receipt = '') {
  const signals = [];
  const combined = `${label} ${receipt}`;

  for (const m of combined.matchAll(/(?:\b(?:AGENT-\d+|TG-\d+)\b|(?<![a-z0-9])#\d{3,6}\b)/gi)) {
    signals.push({ key: `ticket:${m[0].toLowerCase()}`, kind: 'ticket', label: m[0].toUpperCase() });
  }
  for (const m of combined.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) {
    const host = m[1].toLowerCase().replace(/^www\./, '');
    if (!GENERIC_DOMAINS.has(host)) {
      signals.push({ key: `domain:${host}`, kind: 'domain', label: host });
    }
  }
  const cleanLabel = String(label || '').replace(/https?:\/\/\S+/g, ' ').toLowerCase();
  for (const tok of cleanLabel.split(/[^a-z0-9-]+/)) {
    if (tok.length < 5 || /^\d+$/.test(tok) || /^\d{4}-\d{2}-\d{2}$/.test(tok) || SERENDIPITY_STOP.has(tok)) continue;
    signals.push({ key: `topic:${tok}`, kind: 'topic', label: tok });
  }
  return signals;
}

/**
 * Shared "Serendipity" Forum synthesizer: finds entities, tickets, domains, or topics
 * touched independently by 2+ distinct agents across separate lanes.
 */
function findSerendipityLinks(graph, { minAgents = 2, limit = 15 } = {}) {
  const actionToAgent = new Map();
  const actionToTargets = new Map();
  const allAgents = new Set();

  for (const [src, edges] of graph.adjacency) {
    const srcNode = graph.nodes.get(src);
    for (const e of edges) {
      if (e.relation === 'PERFORMED' && srcNode && srcNode.type === 'AGENT') {
        actionToAgent.set(e.target, srcNode.label);
        allAgents.add(srcNode.label);
      } else if (e.relation === 'TARGETED') {
        const tgtNode = graph.nodes.get(e.target);
        if (tgtNode && tgtNode.type === 'PERSON') {
          if (!actionToTargets.has(src)) actionToTargets.set(src, []);
          actionToTargets.get(src).push(tgtNode.label);
        }
      }
    }
  }

  const buckets = new Map();
  const record = (sig, agent, actionNode) => {
    let b = buckets.get(sig.key);
    if (!b) {
      b = { key: sig.key, kind: sig.kind, label: sig.label, agents: new Set(), actions: new Map() };
      buckets.set(sig.key, b);
    }
    b.agents.add(agent);
    if (!b.actions.has(actionNode.id)) {
      b.actions.set(actionNode.id, { agent, label: actionNode.label, receipt: actionNode.receipt || '' });
    }
  };

  let totalActions = 0;
  for (const node of graph.nodes.values()) {
    if (node.type !== 'ACTION') continue;
    totalActions += 1;
    const agent = actionToAgent.get(node.id);
    if (!agent) continue;

    const seenInAction = new Set();
    for (const target of actionToTargets.get(node.id) || []) {
      const norm = String(target || '').trim().toLowerCase();
      if (!norm || GENERIC_TARGETS.has(norm)) continue;
      const key = `person:${norm}`;
      if (seenInAction.has(key)) continue;
      seenInAction.add(key);
      record({ key, kind: 'person', label: target }, agent, node);
    }
    for (const sig of extractSerendipitySignals(node.label, node.receipt)) {
      if (seenInAction.has(sig.key)) continue;
      seenInAction.add(sig.key);
      record(sig, agent, node);
    }
  }

  const kindBoost = { ticket: 25, person: 22, domain: 18, topic: 1 };
  const collisions = [...buckets.values()]
    .filter((b) => b.agents.size >= minAgents)
    .map((b) => {
      const agents = [...b.agents].sort();
      const samples = [...b.actions.values()].slice(0, 5);
      const score = agents.length * 10 + (kindBoost[b.kind] || 1) + Math.min(b.actions.size, 5);
      return {
        key: b.key,
        kind: b.kind,
        label: b.label,
        agents,
        actionCount: b.actions.size,
        score,
        samples,
      };
    })
    .sort((a, b) => b.score - a.score || b.agents.length - a.agents.length || a.key.localeCompare(b.key))
    .slice(0, limit);

  return { totalActions, totalAgents: allAgents.size, collisions };
}

module.exports.preflight = preflight;
module.exports.extractSerendipitySignals = extractSerendipitySignals;
module.exports.findSerendipityLinks = findSerendipityLinks;

if (require.main === module) {
  const argv = process.argv.slice(2);
  const serendipity = argv.includes('--serendipity');
  const positional = argv.filter((a) => !a.startsWith('--'));
  const [docPath, ledgerPath, query = ''] = positional;
  const { buildAgenticGraph } = require('./agentic-graph-rag');
  const g = buildAgenticGraph();
  const stats = loadAndAdd(g, docPath, ledgerPath);
  if (serendipity) {
    console.log(JSON.stringify({ stats, serendipity: findSerendipityLinks(g) }, null, 2));
  } else {
    const q = query.toLowerCase();
    const hits = q ? actionsFor(g, q) : [];
    console.log(JSON.stringify({ stats, agentsWritten: [...g.nodes.values()].filter((n) => n.type === 'AGENT').map((n) => n.label), hits: hits.slice(0, 5).map((n) => ({ id: n.id, label: n.label, receipt: n.receipt })) }, null, 2));
  }
}
