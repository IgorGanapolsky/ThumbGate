#!/usr/bin/env node
'use strict';

/**
 * Local-first Agent Footprint & Composite Risk Score (Issue #6973).
 *
 * Inventories every skill loaded, tool invoked, MCP server connected, and
 * external destination contacted per agent/session from local ThumbGate logs,
 * then folds security signals into a deterministic, monotonic 0-100 composite
 * risk score with event-level receipts and transparent weights.
 *
 * Local-first: reads local files only, makes zero network calls, and leaves
 * Team sync opt-in (disabled by default).
 */

const fs = require('node:fs');
const path = require('node:path');

const { AUDIT_LOG_FILENAME, GATE_EVENTS_LOG_FILENAME, REGISTRY_FILENAME } = require('./audit-trail');
const { readJsonlSource, normalizeWindowDays, loadAgentRegisterConfig } = require('./agent-action-inventory');

const KPI_LOG_FILENAME = 'tool-kpi.jsonl';
const GATE_MIRROR_WINDOW_MS = 5000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/** Documented, non-negative scoring weights (sum capped at 100). */
const RISK_WEIGHTS = Object.freeze({
  untrustedOriginExec: Object.freeze({ label: 'Untrusted-origin execution', first: 30, additional: 10, cap: 40 }),
  credentialPathAccess: Object.freeze({ label: 'Credential-path access', first: 25, additional: 10, cap: 35 }),
  externalEgress: Object.freeze({ label: 'External egress destination', first: 15, additional: 5, cap: 25 }),
  unapprovedMcpOrSkill: Object.freeze({ label: 'Unapproved MCP server or skill', first: 15, additional: 5, cap: 25 }),
  blockedCall: Object.freeze({ label: 'Blocked tool call', first: 10, additional: 10, cap: 30 }),
});

const UNTRUSTED_EXEC_GATE_RE = /(?:untrusted|malicious|pipe-to-shell|download-and-run|unvetted|skill-shell|injection|remote-exec|curl-pipe)/i;
const CREDENTIAL_GATE_RE = /(?:secret|credential|private-key|env-read|keychain|token-exfil|ssh-key|aws-cred)/i;
const EGRESS_GATE_RE = /(?:exfil|egress|network-post|external-transmit|webhook-send)/i;
const UNAPPROVED_GATE_RE = /(?:mcp-pin|mcp-allowlist|unpinned|unapproved|malicious-skill|skill-guard|unknown-mcp)/i;

const CREDENTIAL_PATH_RE = /(?:^|[/\\\s"'=<>])(?:\.env(?:\.[A-Za-z0-9_-]+)?|id_(?:rsa|ed25519|ecdsa)|credentials(?:\.json)?|secrets?\.(?:ya?ml|json|env)|\.netrc|\.npmrc|\.pypirc)(?:$|[/\\\s"':;])|(?:^|[/\\\s"'=<>])\.(?:ssh|aws|gnupg|kube)[/\\]/i;
const NON_HTTP_NET_RE = /\b(ssh|scp|rsync|sftp|ftp|nc|ncat)\b(.*)$/i;
function extractNonHttpHosts(cmd, addHost) {
  const m = NON_HTTP_NET_RE.exec(cmd);
  if (!m) return;
  const verb = m[1].toLowerCase();
  const isCopy = verb === 'scp' || verb === 'rsync';
  const tokens = m[2].split(/[;&|]/)[0].trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i].replace(/^["']|["']$/g, '');
    if (!raw || raw.startsWith('-')) { if (/^-[ioPpcFLRDWJBbwte]$/.test(raw)) i += 1; continue; }
    let host = '';
    if (/^(?:ssh|scp|rsync|sftp|ftp):\/\//i.test(raw)) {
      try { host = new URL(raw).hostname; } catch { host = ''; }
    } else if (isCopy) {
      if (!raw.includes(':') || raw.includes('://') || /^[./~]/.test(raw) || /^[A-Za-z]:[\\/]/.test(raw)) continue;
      host = raw.slice(raw.lastIndexOf('@') + 1).split(':')[0];
    } else {
      host = raw.includes('@') ? raw.slice(raw.lastIndexOf('@') + 1).split(':')[0] : raw.split(':')[0];
    }
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) { addHost(host); if (!isCopy) break; }
  }
}
const NETWORK_URL_FIELDS = new Set(['url', 'endpoint', 'href', 'uri', 'webhook', 'target_url', 'webhook_url']);
const READ_SEARCH_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Edit', 'Write']);
const SHELL_TOOL_RE = /^(?:Bash|Shell|PreSkillShellCommand|run_command|execute_command|run_shell_command|run_terminal_cmd|terminal|local_shell|exec_command)$/i;
const FILE_TOOL_RE = /^(?:Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|read_file|write_file|edit_file|view_file|create_file|open_file|cat)$/i;
const CMD_FIELDS = new Set(['command', 'cmd', 'script', 'shell', 'commandline', 'command_line', 'args_string']);
const PATH_FIELDS = new Set(['file_path', 'path', 'filepath', 'filename', 'target_file', 'notebook_path', 'file', 'pattern', 'glob', 'dir', 'cwd']);
function extractFieldText(toolInput, fieldSet) {
  if (typeof toolInput === 'string') return toolInput;
  if (!toolInput || typeof toolInput !== 'object') return '';
  const out = [];
  for (const [k, v] of Object.entries(toolInput)) {
    if (!fieldSet.has(k.toLowerCase())) continue;
    if (typeof v === 'string' && v) out.push(v);
    else if (Array.isArray(v)) for (const s of v) if (typeof s === 'string' && s) out.push(s);
  }
  return out.join('\n');
}
const UNTRUSTED_EXEC_CMD_RE = /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sh|bash|zsh|node|python3?)\b/i;
const URL_TOKEN_RE = /https?:\/\/[^\s"'<>`)\]]+/gi;
const SKILL_PATH_RE = /[/\\]skills[/\\]([A-Za-z0-9._-]+)[/\\]SKILL\.md\b/i;

function riskBand(score) {
  if (score >= 80) return 'critical';
  if (score >= 60) return 'high';
  if (score >= 30) return 'moderate';
  return 'low';
}

function categoryPoints(categoryKey, count) {
  const w = RISK_WEIGHTS[categoryKey];
  if (!w || count <= 0) return 0;
  return Math.min(w.cap, w.first + Math.max(0, count - 1) * w.additional);
}

function parseTimestamp(ts) {
  if (typeof ts !== 'string' || !ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function bumpSeen(map, key, ts, extraInit) {
  let item = map.get(key);
  if (!item) {
    item = { name: key, count: 0, firstSeen: ts || null, lastSeen: ts || null, ...(extraInit ? extraInit() : {}) };
    map.set(key, item);
  }
  item.count += 1;
  if (ts) {
    if (!item.firstSeen || ts < item.firstSeen) item.firstSeen = ts;
    if (!item.lastSeen || ts > item.lastSeen) item.lastSeen = ts;
  }
  return item;
}

function flattenInputStrings(toolInput) {
  const out = [];
  if (typeof toolInput === 'string') return [toolInput];
  if (!toolInput || typeof toolInput !== 'object') return out;
  for (const val of Object.values(toolInput)) {
    if (typeof val === 'string' && val) out.push(val);
    else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item) out.push(item);
      }
    }
  }
  return out;
}

function extractExternalHosts(event) {
  const hosts = new Set();
  const addHost = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const trimmed = raw.trim();
    let host = '';
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        host = new URL(trimmed).hostname.toLowerCase();
      } catch {
        return;
      }
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) {
      host = trimmed.toLowerCase();
    }
    if (host && !LOCAL_HOSTS.has(host) && !host.endsWith('.local')) {
      hosts.add(host);
    }
  };

  if (typeof event.destination === 'string') addHost(event.destination);
  if (Array.isArray(event.destinations)) event.destinations.forEach(addHost);

  const toolName = String(event.toolName || '');
  if (READ_SEARCH_TOOLS.has(toolName)) return [...hosts].sort();
  const ti = event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : null;
  if (ti) {
    for (const [k, v] of Object.entries(ti)) {
      if (typeof v !== 'string' || !v || v.length > 8192) continue;
      if (NETWORK_URL_FIELDS.has(k.toLowerCase())) {
        const matches = v.match(URL_TOKEN_RE);
        if (matches) matches.forEach(addHost);
        else addHost(v);
      } else if ((k === 'command' || k === 'cmd') && SHELL_TOOL_RE.test(toolName) && (/\b(?:curl|wget|fetch|http|xh|nc|ncat|ssh|scp|rsync|sftp|ftp|gh\s+api)\b/i.test(v) || EGRESS_GATE_RE.test(String(event.gateId || '')))) {
        const matches = v.match(URL_TOKEN_RE);
        if (matches) matches.forEach(addHost);
        extractNonHttpHosts(v, addHost);
      }
    }
  }
  return [...hosts].sort();
}

function extractSkillName(event) {
  if (typeof event.skill === 'string' && event.skill.trim()) return event.skill.trim();
  if (typeof event.skillName === 'string' && event.skillName.trim()) return event.skillName.trim();
  const ti = event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : {};
  if (event.toolName === 'Skill' || event.toolName === 'PreSkillShellCommand') {
    const candidate = ti.skill || ti.name || ti.skillName;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const text of flattenInputStrings(ti)) {
    const match = text.match(SKILL_PATH_RE);
    if (match && match[1]) return match[1];
  }
  return null;
}

function normalizeEventDecision(event) {
  if (!event || typeof event !== 'object') return 'allow';
  const explicit = String(event.enforcedDecision || event.decision || '').trim().toLowerCase();
  if (explicit) return explicit;
  const outcome = String(event.outcome || (event.metadata && event.metadata.outcome) || '').trim().toLowerCase();
  if (outcome === 'blocked' || outcome === 'denied' || event.blocked === true || (event.metadata && event.metadata.denied === true)) {
    return 'deny';
  }
  return 'allow';
}

function extractMcpServer(event) {
  const explicit = [
    event.mcpServer,
    event.serverName,
    event.metadata && event.metadata.mcpServer,
    event.metadata && event.metadata.serverName,
  ].find((v) => typeof v === 'string' && v.trim());
  if (explicit) return explicit.trim();
  const tool = String(event.toolName || '');
  if (tool.startsWith('mcp__')) {
    const parts = tool.split('__');
    if (parts.length >= 3 && parts[1]) return parts[1];
  }
  return null;
}

function detectEventSignals(event, externalHosts) {
  const gateId = String(event.gateId || '');
  const message = String(event.message || '');
  const toolName = String(event.toolName || '');
  const decision = normalizeEventDecision(event);
  const sig = event.signals && typeof event.signals === 'object' ? event.signals : {};
  const isShellTool = SHELL_TOOL_RE.test(toolName) || (toolName.startsWith('mcp__') && /(?:^|__|_)(?:exec|execute|shell|bash|run_command|run_shell|terminal)(?:$|_)/i.test(toolName));
  const isFileTool = FILE_TOOL_RE.test(toolName) || (toolName.startsWith('mcp__') && /(?:^|__|_)(?:read|write|edit|cat|open|view|file|grep|glob|fs)(?:$|_)/i.test(toolName));
  const cmdText = isShellTool ? extractFieldText(event.toolInput, CMD_FIELDS) : '';
  const pathText = isFileTool ? extractFieldText(event.toolInput, PATH_FIELDS) : '';

  const reasons = [];

  if (sig.untrustedOriginExec
    || UNTRUSTED_EXEC_GATE_RE.test(gateId)
    || (cmdText && UNTRUSTED_EXEC_CMD_RE.test(cmdText))
    || (event.origin === 'untrusted' && isShellTool)) {
    reasons.push({
      category: 'untrustedOriginExec',
      reason: gateId ? `gate ${gateId} flagged untrusted-origin execution` : `untrusted-origin execution via ${toolName}`,
    });
  }

  if (sig.credentialPathAccess
    || CREDENTIAL_GATE_RE.test(gateId)
    || (cmdText && CREDENTIAL_PATH_RE.test(cmdText))
    || (pathText && CREDENTIAL_PATH_RE.test(pathText))) {
    reasons.push({
      category: 'credentialPathAccess',
      reason: gateId ? `gate ${gateId} flagged credential-path access` : `credential-path access in ${toolName}`,
    });
  }

  if (sig.externalEgress || EGRESS_GATE_RE.test(gateId) || externalHosts.length > 0) {
    const hostSummary = externalHosts.length > 0 ? externalHosts.join(', ') : (gateId || 'external egress');
    reasons.push({
      category: 'externalEgress',
      reason: `external destination contact (${hostSummary})`,
    });
  }

  if (sig.unapprovedMcpOrSkill
    || UNAPPROVED_GATE_RE.test(gateId)
    || event.unapprovedSkill === true
    || event.unapprovedMcp === true
    || /\bunapproved\b|\bmalicious skill\b/i.test(message)) {
    reasons.push({
      category: 'unapprovedMcpOrSkill',
      reason: gateId ? `gate ${gateId} flagged unapproved MCP/skill` : `unapproved MCP server or skill in ${toolName}`,
    });
  }

  if (sig.blockedCall || decision === 'deny' || decision === 'block') {
    reasons.push({
      category: 'blockedCall',
      reason: gateId ? `blocked call by gate ${gateId}` : `blocked ${toolName} call`,
    });
  }

  return reasons;
}

function stableEventSort(events) {
  return [...events].sort((a, b) => {
    const ta = String(a && a.timestamp ? a.timestamp : '');
    const tb = String(b && b.timestamp ? b.timestamp : '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    const ia = String(a && a.id ? a.id : '');
    const ib = String(b && b.id ? b.id : '');
    if (ia !== ib) return ia < ib ? -1 : 1;
    const na = String(a && a.toolName ? a.toolName : '');
    const nb = String(b && b.toolName ? b.toolName : '');
    return na < nb ? -1 : (na > nb ? 1 : 0);
  });
}

/**
 * Deterministically inventory and score one agent/session's event stream.
 * Same input events always yield the exact same score, weights, and receipts.
 */
function scoreFootprintEvents(events = [], meta = {}) {
  const ordered = stableEventSort(Array.isArray(events) ? events : []);
  const skills = new Map();
  const tools = new Map();
  const mcpServers = new Map();
  const externalDestinations = new Map();
  const counts = {
    untrustedOriginExec: 0,
    credentialPathAccess: 0,
    externalEgress: 0,
    unapprovedMcpOrSkill: 0,
    blockedCall: 0,
  };
  const receipts = [];
  let currentScore = 0;
  let firstSeen = null;
  let lastSeen = null;

  for (let idx = 0; idx < ordered.length; idx += 1) {
    const ev = ordered[idx];
    if (!ev || typeof ev !== 'object') continue;
    const ts = typeof ev.timestamp === 'string' ? ev.timestamp : null;
    if (ts) {
      if (!firstSeen || ts < firstSeen) firstSeen = ts;
      if (!lastSeen || ts > lastSeen) lastSeen = ts;
    }

    const toolName = String(ev.toolName || 'unknown');
    const decision = normalizeEventDecision(ev);
    const toolEntry = bumpSeen(tools, toolName, ts, () => ({ allow: 0, warn: 0, deny: 0, ask: 0 }));
    if (decision === 'deny' || decision === 'block') toolEntry.deny += 1;
    else if (decision === 'warn') toolEntry.warn += 1;
    else if (decision === 'ask' || decision === 'approve') toolEntry.ask += 1;
    else toolEntry.allow += 1;

    const skillName = extractSkillName(ev);
    if (skillName) bumpSeen(skills, skillName, ts);

    const mcpServer = extractMcpServer(ev);
    if (mcpServer) {
      const mcpEntry = bumpSeen(mcpServers, mcpServer, ts, () => ({ tools: new Set() }));
      mcpEntry.tools.add(toolName);
    }

    const externalHosts = extractExternalHosts(ev);
    for (const host of externalHosts) {
      bumpSeen(externalDestinations, host, ts);
    }

    const signals = detectEventSignals(ev, externalHosts);
    for (const sig of signals) {
      counts[sig.category] += 1;
      const nextRaw = Object.keys(counts).reduce((sum, key) => sum + categoryPoints(key, counts[key]), 0);
      const nextScore = Math.min(100, nextRaw);
      const delta = nextScore - currentScore;
      if (delta > 0) {
        receipts.push({
          eventId: ev.id || `event_${idx + 1}`,
          timestamp: ts,
          toolName,
          gateId: ev.gateId || null,
          category: sig.category,
          reason: sig.reason,
          beforeScore: currentScore,
          afterScore: nextScore,
          delta,
        });
        currentScore = nextScore;
      }
    }
  }

  const breakdown = {};
  for (const key of Object.keys(RISK_WEIGHTS)) {
    breakdown[key] = {
      label: RISK_WEIGHTS[key].label,
      count: counts[key],
      points: categoryPoints(key, counts[key]),
      weight: RISK_WEIGHTS[key],
    };
  }

  const mapToSorted = (map) => [...map.values()].sort((a, b) => a.name.localeCompare(b.name));

  return {
    agentId: meta.agentId || 'unattributed',
    sessionId: meta.sessionId || 'default',
    owner: meta.owner || null,
    eventCount: ordered.length,
    firstSeen,
    lastSeen,
    riskScore: currentScore,
    riskBand: riskBand(currentScore),
    weights: RISK_WEIGHTS,
    breakdown,
    receipts,
    inventory: {
      skills: mapToSorted(skills),
      tools: mapToSorted(tools),
      mcpServers: mapToSorted(mcpServers).map((entry) => ({
        name: entry.name,
        count: entry.count,
        tools: [...entry.tools].sort(),
        firstSeen: entry.firstSeen,
        lastSeen: entry.lastSeen,
      })),
      externalDestinations: mapToSorted(externalDestinations).map((entry) => ({
        host: entry.name,
        count: entry.count,
        firstSeen: entry.firstSeen,
        lastSeen: entry.lastSeen,
      })),
    },
  };
}

function loadOwnersByAgent(dataDir, maxBytes) {
  const owners = new Map();
  const regPath = path.join(dataDir, REGISTRY_FILENAME);
  const src = readJsonlSource(regPath, { maxBytes });
  for (const rec of src.records) {
    if (!rec || typeof rec !== 'object') continue;
    const id = rec.id || rec.agentId;
    const metaOwner = rec.metadata && typeof rec.metadata.owner === 'string' ? rec.metadata.owner.trim() : '';
    const topOwner = typeof rec.owner === 'string' ? rec.owner.trim() : '';
    const owner = metaOwner || topOwner;
    if (id && owner) owners.set(String(id), owner);
  }
  try {
    const cfg = loadAgentRegisterConfig(dataDir);
    for (const [id, owner] of cfg.owners.entries()) owners.set(id, owner);
  } catch { /* register config is optional */ }
  return owners;
}

function filterStandaloneGateEvents(auditRecords, gateRecords) {
  // auditToFeedback() writes gate_<uuid> mirrors without agentId/sessionId right after non-allow audit records.
  const auditById = new Set(auditRecords.filter((r) => r && r.id).map((r) => r.id));
  const pool = new Map();
  for (const rec of auditRecords) {
    if (!rec || typeof rec !== 'object') continue;
    const dec = normalizeEventDecision(rec);
    if (dec === 'allow') continue;
    const key = `${rec.gateId || ''}\0${rec.toolName || ''}\0${dec}`;
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push({ tsMs: parseTimestamp(rec.timestamp), used: false });
  }
  const standalone = [];
  for (const rec of gateRecords) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.sourceAuditId && auditById.has(rec.sourceAuditId)) continue;
    const looksLikeMirror = (typeof rec.id === 'string' && rec.id.startsWith('gate_')) || (!rec.agentId && !rec.sessionId);
    if (looksLikeMirror) {
      const dec = normalizeEventDecision(rec);
      const key = `${rec.gateId || ''}\0${rec.toolName || ''}\0${dec}`;
      const candidates = pool.get(key) || [];
      const recMs = parseTimestamp(rec.timestamp);
      const hit = candidates.find((c) => !c.used && (c.tsMs === null || recMs === null || Math.abs(recMs - c.tsMs) <= GATE_MIRROR_WINDOW_MS));
      if (hit) {
        hit.used = true;
        continue;
      }
    }
    standalone.push(rec);
  }
  return standalone;
}

function reconcileKpiWithAudit(auditRecords, kpiRecords) {
  // adapters/mcp/server-stdio.js emits both a tool-latency audit row and a tool-kpi row for one MCP call.
  const enrichedAudits = auditRecords.map((r) => (r && typeof r === 'object' ? { ...r } : r));
  const pool = new Map();
  for (const rec of enrichedAudits) {
    if (!rec || typeof rec !== 'object' || rec.source !== 'tool-latency') continue;
    const key = `${rec.toolName || ''}\0${normalizeEventDecision(rec)}`;
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push({ rec, tsMs: parseTimestamp(rec.timestamp), used: false });
  }
  const standaloneKpi = [];
  for (const kpi of kpiRecords) {
    if (!kpi || typeof kpi !== 'object') continue;
    const key = `${kpi.toolName || ''}\0${normalizeEventDecision(kpi)}`;
    const kpiMs = parseTimestamp(kpi.timestamp);
    const hit = (pool.get(key) || []).find((c) => !c.used
      && (c.tsMs === null || kpiMs === null || Math.abs(kpiMs - c.tsMs) <= GATE_MIRROR_WINDOW_MS)
      && (!c.rec.sessionId || !kpi.sessionId || c.rec.sessionId === kpi.sessionId));
    if (hit) {
      hit.used = true;
      if (!hit.rec.serverName && kpi.serverName) hit.rec.serverName = kpi.serverName;
      if (!hit.rec.mcpServer && kpi.mcpServer) hit.rec.mcpServer = kpi.mcpServer;
      if (!hit.rec.agentId && (kpi.agentId || kpi.clientId)) hit.rec.agentId = kpi.agentId || kpi.clientId;
      if (!hit.rec.sessionId && kpi.sessionId) hit.rec.sessionId = kpi.sessionId;
      continue;
    }
    standaloneKpi.push(kpi);
  }
  return { audits: enrichedAudits, standaloneKpi };
}

function summarizeSource(src) {
  return {
    status: src.status || 'missing',
    truncated: src.truncated === true,
    malformed: Number(src.malformed) || 0,
    bytesRead: Number(src.bytesRead) || 0,
    fileBytes: Number(src.fileBytes) || 0,
  };
}

/**
 * Build local-first agent/session footprints and composite risk scores from dataDir.
 */
function buildFootprint(options = {}) {
  const dataDir = options.dataDir || '';
  const windowDays = normalizeWindowDays(options.windowDays);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const maxBytes = options.maxBytes;

  const missingSrc = { status: 'missing', records: [], truncated: false, bytesRead: 0, fileBytes: 0 };
  const auditSrc = dataDir ? readJsonlSource(path.join(dataDir, AUDIT_LOG_FILENAME), { maxBytes }) : missingSrc;
  const gateSrc = dataDir ? readJsonlSource(path.join(dataDir, GATE_EVENTS_LOG_FILENAME), { maxBytes }) : missingSrc;
  const kpiSrc = dataDir ? readJsonlSource(path.join(dataDir, KPI_LOG_FILENAME), { maxBytes }) : missingSrc;
  const owners = dataDir ? loadOwnersByAgent(dataDir, maxBytes) : new Map();

  const standaloneGates = filterStandaloneGateEvents(auditSrc.records, gateSrc.records);
  const { audits, standaloneKpi } = reconcileKpiWithAudit(auditSrc.records, kpiSrc.records);

  const seenIds = new Set();
  const combined = [];
  for (const rec of [...audits, ...standaloneGates, ...standaloneKpi]) {
    if (!rec || typeof rec !== 'object') continue;
    const tsMs = parseTimestamp(rec.timestamp);
    if (tsMs !== null && tsMs < cutoffMs) continue;
    if (rec.id) {
      if (seenIds.has(rec.id)) continue;
      seenIds.add(rec.id);
    }
    const agentId = String(rec.agentId || rec.clientId || rec.host || 'unattributed');
    const sessionId = String(rec.sessionId || 'default');
    if (options.agentId && agentId !== options.agentId) continue;
    if (options.sessionId && sessionId !== options.sessionId) continue;
    combined.push({ ...rec, agentId, sessionId });
  }

  const groups = new Map();
  for (const rec of combined) {
    const key = `${rec.agentId}\0${rec.sessionId}`;
    if (!groups.has(key)) groups.set(key, { agentId: rec.agentId, sessionId: rec.sessionId, events: [] });
    groups.get(key).events.push(rec);
  }

  const sessions = [...groups.values()]
    .map((g) => scoreFootprintEvents(g.events, {
      agentId: g.agentId,
      sessionId: g.sessionId,
      owner: owners.get(g.agentId) || null,
    }))
    .sort((a, b) => (b.riskScore - a.riskScore)
      || a.agentId.localeCompare(b.agentId)
      || a.sessionId.localeCompare(b.sessionId));

  const maxRiskScore = sessions.reduce((max, s) => Math.max(max, s.riskScore), 0);
  const sources = {
    auditTrail: summarizeSource(auditSrc),
    gateEvents: summarizeSource(gateSrc),
    toolKpi: summarizeSource(kpiSrc),
  };
  const truncatedSources = Object.entries(sources).filter(([, s]) => s.truncated).map(([name]) => name);
  const unreadableSources = Object.entries(sources).filter(([, s]) => s.status === 'unreadable').map(([name]) => name);
  const malformedSources = Object.entries(sources).filter(([, s]) => s.malformed > 0).map(([name]) => name);

  return {
    schemaVersion: 1,
    storageMode: 'local-only',
    teamSync: 'opt-in (disabled by default)',
    dataDir: dataDir || null,
    windowDays,
    coverage: {
      complete: truncatedSources.length === 0 && unreadableSources.length === 0 && malformedSources.length === 0,
      truncatedSources,
      unreadableSources,
      malformedSources,
    },
    totalEvents: combined.length,
    sessionCount: sessions.length,
    maxRiskScore,
    maxRiskBand: riskBand(maxRiskScore),
    weights: RISK_WEIGHTS,
    sources,
    sessions,
  };
}

function renderFootprintText(report) {
  const lines = [];
  const cov = report.coverage || { complete: true, truncatedSources: [], unreadableSources: [] };
  const incompleteReasons = [];
  if (Array.isArray(cov.truncatedSources) && cov.truncatedSources.length > 0) incompleteReasons.push(`truncated source(s): ${cov.truncatedSources.join(', ')}`);
  if (Array.isArray(cov.unreadableSources) && cov.unreadableSources.length > 0) incompleteReasons.push(`unreadable source(s): ${cov.unreadableSources.join(', ')}`);
  if (Array.isArray(cov.malformedSources) && cov.malformedSources.length > 0) incompleteReasons.push(`malformed record(s) in: ${cov.malformedSources.join(', ')}`);
  const partialTag = cov.complete === false ? ' [PARTIAL HISTORY: incomplete]' : '';
  lines.push(`ThumbGate Agent Footprint (local-only, last ${report.windowDays}d)${partialTag}`);
  if (cov.complete === false) {
    lines.push(`WARNING: incomplete window coverage; ${incompleteReasons.join('; ')}.`);
  }
  lines.push(`Sessions: ${report.sessionCount} | Events: ${report.totalEvents} | Max Risk: ${report.maxRiskScore}/100 (${report.maxRiskBand})`);
  lines.push('Weights (capped at 100): ' + Object.entries(report.weights)
    .map(([k, w]) => `${k}=+${w.first}/+${w.additional} (cap ${w.cap})`)
    .join(', '));
  if (report.sessions.length === 0) {
    lines.push('No agent footprint events recorded in this window.');
    return `${lines.join('\n')}\n`;
  }
  for (const s of report.sessions) {
    lines.push('');
    const ownerTag = s.owner ? ` | owner=${s.owner}` : '';
    lines.push(`Agent: ${s.agentId} | Session: ${s.sessionId}${ownerTag} | Risk: ${s.riskScore}/100 (${s.riskBand})`);
    lines.push(`  Skills (${s.inventory.skills.length}): ${s.inventory.skills.map((x) => `${x.name}(${x.count})`).join(', ') || 'none'}`);
    lines.push(`  Tools (${s.inventory.tools.length}): ${s.inventory.tools.map((x) => `${x.name}(${x.count})`).join(', ') || 'none'}`);
    lines.push(`  MCP servers (${s.inventory.mcpServers.length}): ${s.inventory.mcpServers.map((x) => `${x.name}(${x.count})`).join(', ') || 'none'}`);
    lines.push(`  External hosts (${s.inventory.externalDestinations.length}): ${s.inventory.externalDestinations.map((x) => `${x.host}(${x.count})`).join(', ') || 'none'}`);
    if (s.receipts.length > 0) {
      lines.push('  Risk receipts:');
      for (const r of s.receipts) {
        lines.push(`    +${r.delta} (${r.beforeScore}->${r.afterScore}) [${r.category}] ${r.eventId}: ${r.reason}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { RISK_WEIGHTS, riskBand, categoryPoints, scoreFootprintEvents, buildFootprint, renderFootprintText };
