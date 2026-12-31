'use strict';

/**
 * mcp-mutation-approval.js (Issue #6740): Session-scoped exact-input approvals,
 * non-blocking bounded JSON I/O, and person-only `thumbgate mcp-approve` CLI.
 * Dispatched exclusively via bin/cli.js (no standalone require.main entrypoint).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const APPROVALS_SCHEMA = 'thumbgate.mcp-approvals/1';
const PINS_SCHEMA = 'thumbgate.mcp-pins/1';
const MAX_STORE_BYTES = 1048576; // 1 MiB
const MAX_ENTRIES = 500;
const MAX_FIELD_LEN = 256;
const DEFAULT_TTL_MS = 4 * 3600_000;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 24 * 3600_000;
const CACHE_LIMIT = 64;
const CTRL_RE = /[\r\n\x00-\x1f\x7f]/;
const SAFE_CLI_ARG_RE = /^[A-Za-z0-9._:@/-]+$/;
const SCOPE_KEY_RE = /^[0-9a-f]{64}$/i;
const VALID_TIERS = new Set(['read', 'mutating', 'write', 'privileged_write', 'admin']);

const hasOwn = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);
const ownGet = (obj, key) => (hasOwn(obj, key) ? obj[key] : undefined);

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function deepFreezeIterative(root) {
  const stack = [root];
  const seen = new Set();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur) || Object.isFrozen(cur)) continue;
    seen.add(cur);
    Object.freeze(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) {
        if (cur[i] && typeof cur[i] === 'object') stack.push(cur[i]);
      }
    } else {
      for (const k of Object.keys(cur)) {
        const val = cur[k];
        if (val && typeof val === 'object') stack.push(val);
      }
    }
  }
  return root;
}

const JSON_CACHE = new Map();

/** Non-blocking bounded fd reader: { status:'ok', value } | { status:'absent' } | { status:'invalid', reason }. */
function readJsonFileBounded(file) {
  if (!file || typeof file !== 'string') return { status: 'absent' };
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(file, openFlags);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'absent' };
    return { status: 'invalid', reason: `could not open ${file} (${code || (err && err.message) || 'error'})` };
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { status: 'invalid', reason: `${file} is not a regular file` };
    if (st.size > BigInt(MAX_STORE_BYTES)) return { status: 'invalid', reason: `${file} exceeds 1 MiB limit` };
    const cacheKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    if (JSON_CACHE.has(cacheKey)) return { status: 'ok', value: JSON_CACHE.get(cacheKey) };

    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, MAX_STORE_BYTES + 1));
    while (total <= MAX_STORE_BYTES) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, MAX_STORE_BYTES + 1 - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total > MAX_STORE_BYTES) return { status: 'invalid', reason: `${file} exceeded 1 MiB while reading` };
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    deepFreezeIterative(parsed);
    if (JSON_CACHE.size >= CACHE_LIMIT) JSON_CACHE.delete(JSON_CACHE.keys().next().value);
    JSON_CACHE.set(cacheKey, parsed);
    return { status: 'ok', value: parsed };
  } catch (err) {
    return { status: 'invalid', reason: `invalid JSON or read error in ${file}: ${String((err && err.message) || err)}` };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function validateOverridesSchema(value) {
  if (!isPlainObject(value) || !isPlainObject(value.tools)) return null;
  const out = Object.create(null);
  for (const key of Object.keys(value.tools)) {
    const entry = value.tools[key];
    const raw = typeof entry === 'string'
      ? entry
      : (isPlainObject(entry) && typeof entry.tier === 'string' ? entry.tier : '');
    const low = raw.trim().toLowerCase();
    if (!VALID_TIERS.has(low)) return null;
    out[key] = low === 'mutating' ? 'write' : low;
  }
  return out;
}

function validatePinsSchema(value) {
  if (!isPlainObject(value)) return false;
  if (value.schema !== undefined && value.schema !== PINS_SCHEMA) return false;
  if (!isPlainObject(value.servers)) return false;
  if (value.drift !== undefined && !isPlainObject(value.drift)) return false;
  for (const srvKey of Object.keys(value.servers)) {
    const srv = value.servers[srvKey];
    if (!isPlainObject(srv) || !isPlainObject(srv.tools)) return false;
    for (const toolKey of Object.keys(srv.tools)) {
      const meta = srv.tools[toolKey];
      if (!isPlainObject(meta)) return false;
      if (meta.annotations !== undefined && !isPlainObject(meta.annotations)) return false;
    }
  }
  return true;
}

function validateApprovalsSchema(value) {
  if (!isPlainObject(value) || value.schema !== APPROVALS_SCHEMA || !Array.isArray(value.entries)) return false;
  for (let i = 0; i < value.entries.length; i += 1) {
    const e = value.entries[i];
    if (!isPlainObject(e)) return false;
    for (const k of ['server', 'tool', 'sessionId', 'scopeKey', 'approvedAt', 'expiresAt']) {
      if (typeof e[k] !== 'string') return false;
    }
    if (!Number.isFinite(Date.parse(e.approvedAt)) || !Number.isFinite(Date.parse(e.expiresAt))) return false;
  }
  return true;
}

function resolveHome({ home, env = process.env } = {}) {
  return home || env.HOME || env.USERPROFILE || os.homedir();
}

function approvalsPath({ home, env = process.env } = {}) {
  return path.join(resolveHome({ home, env }), '.thumbgate', 'mcp-approvals.json');
}

function dedupePaths(candidates) {
  const seen = new Set();
  const out = [];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    let key;
    try { key = fs.realpathSync(raw); } catch { key = path.resolve(raw); }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

function resolvePinsFiles({ cwd = process.cwd(), home, env = process.env } = {}) {
  const h = resolveHome({ home, env });
  const envFile = env.THUMBGATE_MCP_PINS ? path.resolve(cwd, env.THUMBGATE_MCP_PINS) : '';
  return dedupePaths([
    envFile,
    cwd && path.join(cwd, '.thumbgate', 'mcp-pins.json'),
    h && path.join(h, '.thumbgate', 'mcp-pins.json'),
  ]);
}

function loadOverrides({ cwd = process.cwd(), home, env = process.env } = {}) {
  const h = resolveHome({ home, env });
  const files = dedupePaths([
    cwd && path.join(cwd, '.thumbgate', 'mcp-tool-overrides.json'),
    h && path.join(h, '.thumbgate', 'mcp-tool-overrides.json'),
  ]);
  for (const file of files) {
    const res = readJsonFileBounded(file);
    if (res.status === 'absent') continue;
    if (res.status === 'invalid') return { status: 'invalid', file, reason: res.reason };
    const tools = validateOverridesSchema(res.value);
    if (!tools) return { status: 'invalid', file, reason: `invalid schema in ${file} (expected { "tools": { "<name>": "read|mutating|write|privileged_write|admin" } })` };
    return { status: 'ok', file, tools };
  }
  return { status: 'absent' };
}

function findPinnedServerAndTool({ cwd = process.cwd(), home, env = process.env, server, tool } = {}) {
  const files = resolvePinsFiles({ cwd, home, env });
  let anyPinnedServers = false;
  for (const file of files) {
    const res = readJsonFileBounded(file);
    if (res.status === 'absent') continue;
    if (res.status === 'invalid') return { status: 'invalid', file, reason: res.reason };
    if (!validatePinsSchema(res.value)) return { status: 'invalid', file, reason: `invalid MCP pins schema in ${file}` };
    const servers = res.value.servers;
    if (Object.keys(servers).length > 0) anyPinnedServers = true;
    if (server && hasOwn(servers, server)) {
      const srv = servers[server];
      const meta = tool && hasOwn(srv.tools, tool) ? srv.tools[tool] : null;
      return { status: 'pinned', file, annotations: meta ? ownGet(meta, 'annotations') : undefined, anyPinnedServers: true };
    }
  }
  return { status: 'unpinned', anyPinnedServers };
}

class UnhashableInputError extends Error {}

function canonicalize(value, ancestors = new Set(), depth = 0, budget = { left: 50000 }) {
  if (depth > 64 || --budget.left < 0) throw new UnhashableInputError('input too deep or large');
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') {
    if (Object.is(value, -0)) return 0;
    if (Number.isNaN(value)) return '__tg_nan__';
    if (value === Infinity) return '__tg_inf__';
    if (value === -Infinity) return '__tg_ninf__';
    return value;
  }
  if (t === 'bigint') return `__tg_bigint__:${value.toString()}`;
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (ancestors.has(value)) throw new UnhashableInputError('cyclic input');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) { out[i] = null; continue; }
        const item = canonicalize(value[i], ancestors, depth + 1, budget);
        out[i] = item === undefined ? null : item;
      }
      return out;
    }
    const out = Object.create(null);
    for (const k of Object.keys(value).sort()) {
      const v = canonicalize(value[k], ancestors, depth + 1, budget);
      if (v !== undefined) out[k] = v;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function canonicalCwd(cwd) {
  const base = cwd || process.cwd();
  try { return fs.realpathSync(base); } catch { return path.resolve(base); }
}

function computeScopeKey({ cwd, server, tool, sessionId, toolInput }) {
  try {
    const input = canonicalize(toolInput === undefined ? {} : toolInput);
    const body = stableStringify({ cwd: canonicalCwd(cwd), server, tool, sessionId, input });
    return crypto.createHash('sha256').update(body).digest('hex');
  } catch (err) {
    if (err instanceof UnhashableInputError) return null;
    throw err;
  }
}

function extractSessionId(input = {}, options = {}, env = process.env) {
  const candidates = [
    input && input.session_id,
    input && input.sessionId,
    input && input.conversation_id,
    input && input.conversationId,
    input && input.session && typeof input.session === 'object' ? input.session.id : undefined,
    options && options.sessionId,
    env && env.CLAUDE_SESSION_ID,
    env && env.CLAUDE_CODE_SESSION_ID,
    env && env.CODEX_SESSION_ID,
    env && env.CURSOR_SESSION_ID,
    env && env.THUMBGATE_SESSION_ID,
  ];
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function posixQuote(s) {
  return SAFE_CLI_ARG_RE.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function formatApproveCommand({ server, tool, sessionId, scopeKey }) {
  if (!server || !tool || !sessionId || !scopeKey) return null;
  if (server.length > MAX_FIELD_LEN || tool.length > MAX_FIELD_LEN || sessionId.length > MAX_FIELD_LEN) return null;
  if (CTRL_RE.test(server) || CTRL_RE.test(tool) || CTRL_RE.test(sessionId)) return null;
  const target = server.includes('/') || server.startsWith('-')
    ? `--server ${posixQuote(server)} --tool ${posixQuote(tool)}`
    : posixQuote(`${server}/${tool}`);
  return `thumbgate mcp-approve ${target} --session ${posixQuote(sessionId)} --scope-key ${scopeKey}`;
}

function hasActiveApproval({ home, env = process.env, server, tool, sessionId, scopeKey, now = Date.now() }) {
  const file = approvalsPath({ home, env });
  const res = readJsonFileBounded(file);
  if (res.status === 'absent') return { status: 'miss' };
  if (res.status === 'invalid') return { status: 'invalid', file, reason: res.reason };
  if (!validateApprovalsSchema(res.value)) return { status: 'invalid', file, reason: `invalid MCP approvals schema in ${file}` };
  if (!sessionId || !scopeKey) return { status: 'miss' };
  const hit = res.value.entries.find((e) => e.server === server && e.tool === tool && e.sessionId === sessionId && e.scopeKey === scopeKey && Date.parse(e.expiresAt) > now);
  return hit ? { status: 'approved', entry: hit } : { status: 'miss' };
}

function parseTtlMs(raw) {
  if (raw === undefined || raw === null) return DEFAULT_TTL_MS;
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$/i.exec(String(raw).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 'h').toLowerCase();
  const ms = unit.startsWith('m') ? n * 60_000 : unit.startsWith('d') ? n * 86_400_000 : n * 3_600_000;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.round(ms)));
}

function isLockHolderDead(lock) {
  try {
    const lst = fs.lstatSync(lock);
    if (Date.now() - lst.mtimeMs <= 5000) return false;
    if (lst.isSymbolicLink()) return true;
    const raw = fs.readFileSync(lock, 'utf8').trim();
    const pid = Number.parseInt(raw.split(':')[0], 10);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return false; } catch (err) { return Boolean(err && err.code === 'ESRCH'); }
  } catch { return false; }
}

function withStoreLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const ownsLock = () => { try { return fs.readFileSync(lock, 'utf8') === token; } catch { return false; } };
  for (let i = 0; i < 300; i += 1) {
    let fd = null;
    try { fd = fs.openSync(lock, 'wx', 0o600); } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (isLockHolderDead(lock)) { try { fs.unlinkSync(lock); } catch { /* raced */ } }
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
    try { return fn(ownsLock); } finally { if (ownsLock()) { try { fs.unlinkSync(lock); } catch { /* ignore */ } } }
  }
  return { ok: false, code: 2, error: `MCP approvals store lock busy (${lock}); retry shortly.` };
}

function approveMcpMutation({ server, tool, sessionId, scopeKey, ttl, home, cwd = process.cwd(), env = process.env, now = Date.now() }) {
  const srv = String(server || '');
  const tl = String(tool || '');
  const sid = typeof sessionId === 'number' && Number.isFinite(sessionId) ? String(sessionId) : String(sessionId || '').trim();
  const key = String(scopeKey || '').trim().toLowerCase();
  if (!srv || !tl) return { ok: false, code: 2, error: 'Server and tool are required.' };
  if (!sid) return { ok: false, code: 2, error: '--session <id> is required and cannot be empty.' };
  if (!SCOPE_KEY_RE.test(key)) return { ok: false, code: 2, error: '--scope-key must be a 64-character hex SHA-256 digest.' };
  if (srv.length > MAX_FIELD_LEN || tl.length > MAX_FIELD_LEN || sid.length > MAX_FIELD_LEN) {
    return { ok: false, code: 2, error: `server, tool, and sessionId must each be <= ${MAX_FIELD_LEN} characters.` };
  }
  const ttlMs = parseTtlMs(ttl);
  if (ttlMs === null) return { ok: false, code: 2, error: `Invalid --ttl value "${ttl}". Use e.g. 30m, 4h, or 24h (1m..24h).` };

  const file = approvalsPath({ home, env });
  const approvedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();

  const writeRes = withStoreLock(file, (ownsLock) => {
    let entries = [];
    const existing = readJsonFileBounded(file);
    if (existing.status === 'invalid') {
      return { ok: false, code: 2, error: `Existing approvals store is corrupt or unreadable (${existing.reason}). Repair or remove ${file} before approving.` };
    }
    if (existing.status === 'ok') {
      if (!validateApprovalsSchema(existing.value)) {
        return { ok: false, code: 2, error: `Existing approvals store ${file} has invalid schema. Repair or remove it before approving.` };
      }
      entries = existing.value.entries.slice();
    }
    const kept = entries.filter((e) => Date.parse(e.expiresAt) > now && !(e.server === srv && e.tool === tl && e.sessionId === sid && e.scopeKey === key));
    kept.sort((a, b) => Date.parse(b.approvedAt) - Date.parse(a.approvedAt));
    const entry = { server: srv, tool: tl, sessionId: sid, scopeKey: key, approvedAt, expiresAt };
    let bounded = [entry, ...kept.slice(0, MAX_ENTRIES - 1)];
    let payload = JSON.stringify({ schema: APPROVALS_SCHEMA, entries: bounded }, null, 2) + '\n';
    while (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES && bounded.length > 1) {
      bounded = bounded.slice(0, -1);
      payload = JSON.stringify({ schema: APPROVALS_SCHEMA, entries: bounded }, null, 2) + '\n';
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES) {
      return { ok: false, code: 2, error: 'Serialized approval exceeds 1 MiB store limit.' };
    }
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      if (!ownsLock()) return { ok: false, code: 2, error: 'Lost MCP approvals store lock before rename; retry.' };
      fs.renameSync(tmp, file);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    return { ok: true, code: 0, file, entry };
  });

  if (writeRes && writeRes.ok) {
    try {
      require('./audit-trail').recordAuditEvent({
        toolName: `mcp__${srv}__${tl}`,
        toolInput: {},
        sessionId: sid,
        cwd,
        decision: 'override',
        gateId: 'tg-sec-mcp-mutating',
        source: 'mcp-mutation-approval',
        message: 'Person approved MCP mutation scope',
        override: { server: srv, tool: tl, sessionId: sid, scopeKey: key, expiresAt },
      });
    } catch { /* best-effort audit */ }
  }
  return writeRes;
}

const HELP_TEXT = [
  'Usage:',
  '  thumbgate mcp-approve <server>/<tool> --session <id> --scope-key <64-hex> [--ttl 4h]',
  '  thumbgate mcp-approve --server <server> --tool <tool> --session <id> --scope-key <64-hex> [--ttl 4h]',
  '',
  'Approve one exact-input MCP mutation scope for the current session (stored in ~/.thumbgate/mcp-approvals.json).',
  'Only the person can run this command; agents cannot self-approve.',
].join('\n');

function parseCliArgs(argv = []) {
  const out = { help: false, server: '', tool: '', session: '', scopeKey: '', ttl: undefined, positional: null, hasServerFlag: false, hasToolFlag: false, error: null };
  let afterDash = false;
  const takeVal = (flag, i) => {
    if (i + 1 >= argv.length) { out.error = `Missing value for ${flag}`; return null; }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (!afterDash && a === '--') { afterDash = true; continue; }
    if (!afterDash && (a === '--help' || a === '-h')) { out.help = true; continue; }
    if (!afterDash && a.startsWith('--')) {
      const eq = a.indexOf('=');
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      if (flag !== '--server' && flag !== '--tool' && flag !== '--session' && flag !== '--scope-key' && flag !== '--ttl') {
        out.error = `Unknown option: ${flag}`;
        return out;
      }
      const val = eq >= 0 ? a.slice(eq + 1) : takeVal(flag, i);
      if (out.error) return out;
      if (eq < 0) i += 1;
      if (flag === '--server') { out.server = val; out.hasServerFlag = true; }
      else if (flag === '--tool') { out.tool = val; out.hasToolFlag = true; }
      else if (flag === '--session') out.session = val;
      else if (flag === '--scope-key') out.scopeKey = val;
      else if (flag === '--ttl') out.ttl = val;
      continue;
    }
    if (!afterDash && a.startsWith('-')) { out.error = `Unknown option: ${a}`; return out; }
    if (out.positional !== null) { out.error = `Unexpected extra argument: ${a}`; return out; }
    out.positional = a;
  }
  return out;
}

function runCli(argv = [], opts = {}) {
  const env = opts.env || process.env;
  const parsed = parseCliArgs(argv);
  if (parsed.help) { console.log(HELP_TEXT); return 0; }
  if (parsed.error) { console.error(`thumbgate mcp-approve: ${parsed.error}\n${HELP_TEXT}`); return 2; }

  if (!opts.asPerson && env.THUMBGATE_UNBLOCK_AS_PERSON !== '1'
    && require('./person-approval').shellCallerLooksLikeAgent(env, opts.stdin || process.stdin, opts.stdout || process.stdout)) {
    console.error('Only the person can approve an MCP mutation. Ask the person to run the printed "thumbgate mcp-approve ..." command in their own terminal.');
    return 2;
  }

  let server = parsed.server;
  let tool = parsed.tool;
  const hasFlagPair = parsed.hasServerFlag || parsed.hasToolFlag;
  if (hasFlagPair && parsed.positional !== null) {
    console.error('thumbgate mcp-approve: do not mix positional <server>/<tool> with --server/--tool.');
    return 2;
  }
  if (hasFlagPair && (!parsed.hasServerFlag || !parsed.hasToolFlag)) {
    console.error('thumbgate mcp-approve: both --server and --tool must be provided together.');
    return 2;
  }
  if (!hasFlagPair) {
    if (!parsed.positional) { console.error(`thumbgate mcp-approve: missing <server>/<tool> or --server/--tool.\n${HELP_TEXT}`); return 2; }
    const slash = parsed.positional.indexOf('/');
    if (slash < 1 || slash + 1 >= parsed.positional.length) {
      console.error('thumbgate mcp-approve: expected <server>/<tool> (or use --server <server> --tool <tool>).');
      return 2;
    }
    server = parsed.positional.slice(0, slash);
    tool = parsed.positional.slice(slash + 1);
  }

  const res = approveMcpMutation({
    server,
    tool,
    sessionId: parsed.session,
    scopeKey: parsed.scopeKey,
    ttl: parsed.ttl,
    home: opts.home,
    cwd: opts.cwd || process.cwd(),
    env,
    now: opts.now,
  });
  if (!res.ok) { console.error(`thumbgate mcp-approve: ${res.error}`); return res.code || 2; }
  console.log(`Approved MCP mutation ${res.entry.server}/${res.entry.tool} (session ${res.entry.sessionId}, scope ${res.entry.scopeKey.slice(0, 12)}...) until ${res.entry.expiresAt}`);
  return 0;
}

module.exports = {
  APPROVALS_SCHEMA,
  MAX_STORE_BYTES,
  MAX_ENTRIES,
  MAX_FIELD_LEN,
  isPlainObject,
  readJsonFileBounded,
  validateOverridesSchema,
  validatePinsSchema,
  validateApprovalsSchema,
  resolveHome,
  approvalsPath,
  resolvePinsFiles,
  loadOverrides,
  findPinnedServerAndTool,
  canonicalize,
  computeScopeKey,
  extractSessionId,
  formatApproveCommand,
  hasActiveApproval,
  parseTtlMs,
  approveMcpMutation,
  runCli,
};
