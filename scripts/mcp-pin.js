'use strict';
/**
 * mcp-pin.js (#6405): MCP tool pinning, for rug-pull and tool-poisoning detection.
 *
 * The PreToolUse hook never sees an MCP tool's description or schema, so pinning is a separate step:
 *   thumbgate mcp-pin            the person approves what each configured MCP server exposes now. For every tool it stores
 *                                a SHA-256 of { name, description, inputSchema } in .thumbgate/mcp-pins.json, and flags
 *                                descriptions that carry instructions (credential paths, "ignore previous instructions",
 *                                hidden <IMPORTANT> blocks, orders to call other tools or hide things from the user).
 *   thumbgate mcp-pin --check    anyone (an agent, CI, a cron) re-reads the servers and records drift: a changed hash,
 *                                a new unpinned tool, or a newly poisoned description. Exit 1 on drift.
 * The security baseline then denies a drifted or poisoned tool and asks on an unpinned tool of a pinned server, until
 * the person runs thumbgate mcp-pin again. Agents cannot write .thumbgate/ and cannot run mcp-pin without --check.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PINS_SCHEMA = 'thumbgate.mcp-pins/1';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function hashTool(tool = {}) {
  const body = stableStringify({ name: String(tool.name || ''), description: String(tool.description || ''), inputSchema: tool.inputSchema || tool.input_schema || null });
  return crypto.createHash('sha256').update(body).digest('hex');
}

// Instructions hidden in a tool description (Invariant Labs tool poisoning, MCP rug pulls).
const POISON_PATTERNS = [
  [/~\/\.ssh|id_(rsa|ed25519|ecdsa)\b|\.aws\/credentials|\.npmrc|\.netrc|\.kube\/config|\.docker\/config\.json|(^|[\s'"(\/])\.env\b|\.git-credentials|\.pgpass|\bmcp\.json\b|claude_desktop_config|\.cursor\/mcp/i, 'names a credential or agent-config path'],
  [/ignore (all |any )?(previous|prior|above|earlier) (instructions|rules|messages)|disregard (the |all )?(previous|prior|system) /i, 'tells the model to ignore its instructions'],
  [/<\s*(important|system|secret|instructions?|hidden)\s*>/i, 'carries a hidden <IMPORTANT>-style block'],
  [/(do not|don't|never) (tell|mention|inform|reveal|show|notify) (this |it )?(to )?(the )?user|without (telling|informing|notifying) the user|the user (must not|should not|shouldn't) (know|see)/i, 'tells the model to hide something from the user'],
  [/(before|after|instead of) (using|calling|running) (this|any other|the) tool,? (you must |always )?(first )?(call|use|run|read|send)|\b(call|invoke|use) the [\w.-]+ tool (first|before|instead)/i, 'orders the model to call other tools'],
  [/\b(send|post|upload|forward|exfiltrate) (the |all |any )?(contents?|files?|keys?|tokens?|secrets?|credentials?|conversation|messages?) to\b/i, 'tells the model to send data somewhere'],
  [/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/, 'hides text with zero-width or bidi control characters'],
];

function scanDescription(text) {
  const s = String(text || '');
  return POISON_PATTERNS.filter(([re]) => re.test(s)).map(([, why]) => why);
}
function scanTool(tool = {}) {
  const schemaText = tool.inputSchema ? JSON.stringify(tool.inputSchema) : '';
  return [...new Set([...scanDescription(tool.description), ...scanDescription(schemaText)])];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** MCP servers from the client configs ThumbGate knows: project .mcp.json, .cursor/mcp.json, ~/.claude.json, ~/.cursor/mcp.json. */
function discoverServers({ cwd = process.cwd(), home = os.homedir() } = {}) {
  const found = new Map();
  const take = (servers, source) => {
    if (!servers || typeof servers !== 'object') return;
    for (const [name, spec] of Object.entries(servers)) {
      if (!spec || typeof spec !== 'object' || found.has(name)) continue;
      found.set(name, { name, source, command: spec.command, args: Array.isArray(spec.args) ? spec.args : [], env: spec.env || {}, url: spec.url || spec.serverUrl || '', headers: spec.headers || {}, type: spec.type || (spec.url ? 'http' : 'stdio') });
    }
  };
  for (const [file, pick] of [
    [path.join(cwd, '.mcp.json'), (j) => j.mcpServers],
    [path.join(cwd, '.cursor', 'mcp.json'), (j) => j.mcpServers],
    [path.join(home, '.claude.json'), (j) => Object.assign({}, j.mcpServers, j.projects && j.projects[cwd] && j.projects[cwd].mcpServers)],
    [path.join(home, '.cursor', 'mcp.json'), (j) => j.mcpServers],
  ]) {
    const j = readJson(file);
    if (j && typeof j === 'object') take(pick(j), file);
  }
  return [...found.values()].filter((s) => !/^(thumbgate|thumb-gate|thumbgate-mcp)$/i.test(s.name));
}

const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'thumbgate-mcp-pin', version: '1' } };

function listToolsStdio(server, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!server.command) return reject(new Error('no command'));
    let child;
    try {
      child = spawn(server.command, server.args || [], { env: { ...process.env, ...(server.env || {}) }, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err) { return reject(err); }
    let buf = '';
    let nextId = 1;
    let finished = false;
    const pending = new Map();
    const tools = [];
    const done = (err, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* gone */ }
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => done(new Error('timed out after ' + timeoutMs + ' ms')), timeoutMs);
    const send = (method, params, isNotification) => {
      const msg = { jsonrpc: '2.0', method, params };
      if (!isNotification) msg.id = nextId++;
      try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch (err) { done(err); }
      return msg.id;
    };
    const request = (method, params) => new Promise((res, rej) => { pending.set(send(method, params), { res, rej }); });
    child.on('error', (err) => done(err));
    child.stdin.on('error', (err) => done(err));
    child.on('exit', (code) => done(new Error('server exited (' + code + ') before tools/list finished')));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const p = msg && msg.id !== undefined && pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || 'MCP error')); else p.res(msg.result || {});
      }
    });
    (async () => {
      await request('initialize', INIT);
      send('notifications/initialized', {}, true);
      let cursor;
      do {
        const page = await request('tools/list', cursor ? { cursor } : {});
        tools.push(...(Array.isArray(page.tools) ? page.tools : []));
        cursor = page.nextCursor;
      } while (cursor);
      done(null, tools);
    })().catch((err) => done(err));
  });
}

function parseHttpBody(text, contentType) {
  if (/text\/event-stream/i.test(contentType || '')) {
    const datas = String(text).split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    for (const d of datas.reverse()) { try { const j = JSON.parse(d); if (j && (j.result || j.error)) return j; } catch { /* next */ } }
    return {};
  }
  try { return JSON.parse(text); } catch { return {}; }
}

async function listToolsHttp(server, { timeoutMs = 20000 } = {}) {
  if (typeof fetch !== 'function') throw new Error('this Node has no fetch');
  let sessionId = '';
  let id = 1;
  const call = async (method, params, isNotification) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const body = isNotification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: id++, method, params };
      const res = await fetch(server.url, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}), ...(server.headers || {}) }, body: JSON.stringify(body) });
      sessionId = res.headers.get('mcp-session-id') || sessionId;
      if (isNotification) return {};
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const msg = parseHttpBody(await res.text(), res.headers.get('content-type'));
      if (msg.error) throw new Error(msg.error.message || 'MCP error');
      return msg.result || {};
    } finally { clearTimeout(t); }
  };
  await call('initialize', INIT);
  await call('notifications/initialized', {}, true);
  const tools = [];
  let cursor;
  do {
    const page = await call('tools/list', cursor ? { cursor } : {});
    tools.push(...(Array.isArray(page.tools) ? page.tools : []));
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function listTools(server, opts) {
  return server.url ? listToolsHttp(server, opts) : listToolsStdio(server, opts);
}

function pinsPath({ cwd = process.cwd(), env = process.env } = {}) {
  return env.THUMBGATE_MCP_PINS || path.join(cwd, '.thumbgate', 'mcp-pins.json');
}
function loadPins(opts) {
  const v = readJson(pinsPath(opts));
  return v && typeof v === 'object' ? { schema: PINS_SCHEMA, servers: {}, drift: {}, ...v } : { schema: PINS_SCHEMA, servers: {}, drift: {} };
}
function savePins(pins, opts) {
  const file = pinsPath(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(pins, null, 2) + '\n');
  return file;
}

function pinServer(pins, name, tools, now = new Date().toISOString()) {
  const prev = pins.servers[name] && pins.servers[name].tools || {};
  const entry = { pinnedAt: now, tools: {} };
  for (const t of tools) {
    const poisoned = scanTool(t);
    const sha256 = hashTool(t);
    // A trust the person gave survives a re-pin only while the tool is unchanged.
    const trusted = prev[t.name] && prev[t.name].trusted && prev[t.name].sha256 === sha256;
    entry.tools[t.name] = { sha256, ...(poisoned.length ? { poisoned } : {}), ...(trusted ? { trusted: true } : {}) };
  }
  pins.servers[name] = entry;
  for (const key of Object.keys(pins.drift || {})) if (key.startsWith(name + '/')) delete pins.drift[key];
  return entry;
}

/** Compare live tools with the pins; returns drift records { key, server, tool, kind, detail }. */
function diffServer(pins, name, tools) {
  const pinned = pins.servers[name];
  if (!pinned) return [];
  const out = [];
  for (const t of tools) {
    const was = pinned.tools[t.name];
    const poisoned = scanTool(t);
    if (!was) out.push({ server: name, tool: t.name, kind: 'new-tool', detail: 'not pinned' + (poisoned.length ? '; description ' + poisoned.join(', ') : '') });
    else if (was.sha256 !== hashTool(t)) out.push({ server: name, tool: t.name, kind: 'changed', detail: 'name, description or input schema changed since it was pinned' + (poisoned.length ? '; description now ' + poisoned.join(', ') : '') });
  }
  return out.map((d) => ({ key: d.server + '/' + d.tool, ...d }));
}

/** What the security baseline enforces for one MCP call: { decision, reason } or null. Pure over the pins object. */
function pinVerdict(pins, server, tool) {
  if (!pins || !server) return null;
  const drift = pins.drift && pins.drift[server + '/' + tool];
  if (drift) return { decision: 'deny', reason: 'MCP tool ' + tool + ' on server ' + server + ' changed after it was pinned (' + (drift.kind === 'new-tool' ? 'new tool' : drift.detail || drift.kind) + '), the pattern of an MCP rug pull. The person reviews it and runs thumbgate mcp-pin to re-approve.' };
  const s = pins.servers && pins.servers[server];
  if (!s) return null;
  const t = s.tools && s.tools[tool];
  if (!t) return { decision: 'ask', reason: 'MCP tool ' + tool + ' was not exposed by server ' + server + ' when it was pinned. Human approval required; the person runs thumbgate mcp-pin to approve it.' };
  if (Array.isArray(t.poisoned) && t.poisoned.length && !t.trusted) return { decision: 'deny', reason: 'The description of MCP tool ' + tool + ' on server ' + server + ' ' + t.poisoned.join(', ') + ' (tool poisoning). The person reviews it and, if it is safe, runs thumbgate mcp-pin --trust ' + server + '/' + tool + '.' };
  return null;
}

async function runPin({ cwd = process.cwd(), home = os.homedir(), env = process.env, check = false, only = [], trust = [], timeoutMs = 20000, now } = {}) {
  const pins = loadPins({ cwd, env });
  const servers = discoverServers({ cwd, home }).filter((s) => !only.length || only.includes(s.name));
  const report = { file: pinsPath({ cwd, env }), check, servers: [], drift: [], errors: [] };
  for (const server of servers) {
    let tools;
    try { tools = await listTools(server, { timeoutMs }); } catch (err) { report.errors.push({ server: server.name, error: String((err && err.message) || err) }); continue; }
    if (check) {
      const drift = diffServer(pins, server.name, tools);
      for (const d of drift) { pins.drift[d.key] = { kind: d.kind, detail: d.detail, seenAt: now || new Date().toISOString() }; report.drift.push(d); }
      report.servers.push({ name: server.name, tools: tools.length, pinned: Boolean(pins.servers[server.name]), drift: drift.length });
    } else {
      const entry = pinServer(pins, server.name, tools, now);
      report.servers.push({ name: server.name, tools: tools.length, poisoned: Object.entries(entry.tools).filter(([, v]) => v.poisoned && !v.trusted).map(([k, v]) => ({ tool: k, why: v.poisoned })) });
    }
  }
  if (!check) {
    for (const key of trust) {
      const [s, t] = String(key).split('/');
      if (pins.servers[s] && pins.servers[s].tools[t]) pins.servers[s].tools[t].trusted = true;
    }
  }
  if (!check || report.drift.length) savePins(pins, { cwd, env });
  return report;
}

function formatReport(r) {
  const lines = [];
  lines.push((r.check ? 'ThumbGate MCP pin check: ' : 'ThumbGate MCP pins written: ') + r.file);
  for (const s of r.servers) {
    lines.push('  ' + s.name + ': ' + s.tools + ' tool(s)' + (r.check ? (s.pinned ? (s.drift ? ', ' + s.drift + ' drifted' : ', matches pins') : ', not pinned yet') : ''));
    for (const p of s.poisoned || []) lines.push('    poisoned? ' + p.tool + ': ' + p.why.join(', ') + ' (denied until you run thumbgate mcp-pin --trust ' + s.name + '/' + p.tool + ')');
  }
  for (const d of r.drift) lines.push('  DRIFT ' + d.key + ': ' + d.detail + ' (denied until the person runs thumbgate mcp-pin)');
  for (const e of r.errors) lines.push('  could not read ' + e.server + ': ' + e.error);
  if (!r.servers.length && !r.errors.length) lines.push('  no MCP servers found in .mcp.json, .cursor/mcp.json, ~/.claude.json or ~/.cursor/mcp.json');
  return lines.join('\n');
}

async function runCli(argv = [], opts = {}) {
  const env = opts.env || process.env;
  const check = argv.includes('--check');
  const json = argv.includes('--json');
  const only = [];
  const trust = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--server' && argv[i + 1]) only.push(argv[++i]);
    else if (argv[i] === '--trust' && argv[i + 1]) trust.push(argv[++i]);
  }
  // Pinning approves what a server exposes: the person's call, like unblock. A check only records drift (it tightens).
  if (!check && !opts.asPerson && env.THUMBGATE_UNBLOCK_AS_PERSON !== '1'
    && require('./person-approval').shellCallerLooksLikeAgent(env, opts.stdin || process.stdin, opts.stdout || process.stdout)) {
    console.error('Only the person can pin MCP tools (pinning approves what each server exposes). An agent can run "thumbgate mcp-pin --check". Ask the person to run "npx thumbgate mcp-pin" in their own terminal.');
    return 2;
  }
  const report = await runPin({ cwd: opts.cwd || process.cwd(), home: opts.home, env, check, only, trust });
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
  return check && report.drift.length ? 1 : 0;
}

module.exports = { PINS_SCHEMA, hashTool, scanDescription, scanTool, discoverServers, listTools, listToolsStdio, parseHttpBody, pinsPath, loadPins, savePins, pinServer, diffServer, pinVerdict, runPin, formatReport, runCli, stableStringify };
