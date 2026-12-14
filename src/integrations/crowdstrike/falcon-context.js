'use strict';

/**
 * falcon-context.js — optional, read-only CrowdStrike Falcon context for ThumbGate receipts.
 *
 * When the gate blocks a command, the receipt can carry one extra block: what we asked
 * CrowdStrike about the indicators in that command (host, domain, IP, file hash, command
 * line), what came back, and when. Nothing else changes.
 *
 * Invariants
 * ----------
 * 1. Off by default. Every entry point returns `status: 'not_checked'` unless
 *    THUMBGATE_CROWDSTRIKE_CONTEXT=1 and a client with credentials is available.
 * 2. Fail closed. A missing credential, a missing SDK, a transport error or an API error
 *    produces `status: 'not_checked'`, `'partial'` or `'error'`, never a verdict. `clean` is
 *    only written when every query succeeded and matched nothing; `malicious` only on a
 *    positive match in the customer's own data.
 * 3. Read only. Only query operations are reachable (hosts:read, iocs:read or
 *    ioc-management:read, detections:read). No containment, no RTR, no policy writes: an
 *    allowlist refuses any operation name outside it, including a plugged-in one.
 * 4. No hard dependency on FalconPy. The Python bridge is used when it is installed;
 *    otherwise the module reports `sdk_unavailable` and the receipt says so.
 *
 * The block lands inside the receipt's hash chain once the hook in
 * docs/patches/0001-receipt-evidence.patch is applied, so it cannot be added or edited
 * afterwards without breaking verification.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODULE_ID = 'crowdstrike-falcon-context';
const MODULE_VERSION = '1.0.0';
const ENV_FLAG = 'THUMBGATE_CROWDSTRIKE_CONTEXT';

/** Falcon read scopes this module can use, and the operations that map to them. */
const READ_ONLY_OPERATIONS = Object.freeze({
  query_hosts: 'hosts:read',
  query_iocs: 'ioc-management:read',
  query_detects: 'detections:read',
});

const VERDICTS = Object.freeze(['malicious', 'suspicious', 'clean', 'unknown', 'not_checked']);
const VERDICT_RANK = Object.freeze({ clean: 0, suspicious: 1, malicious: 2 });

// ---------------------------------------------------------------------------
// Indicator extraction
// ---------------------------------------------------------------------------

const SHA256_RE = /\b[a-f0-9]{64}\b/gi;
const MD5_RE = /\b[a-f0-9]{32}\b/gi;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|co|app|cloud|xyz|info|biz|ru|cn|top|site|shop|online)\b/gi;

const MAX_INDICATORS = 8;

function text(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return '';
  }
}

function uniq(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const key = `${entry.type}:${entry.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** The command string a blocked action carried, or '' when there is none. */
function commandText(params = {}) {
  const input = params.toolInput;
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    for (const key of ['command', 'cmd', 'commandLine', 'script']) {
      if (typeof input[key] === 'string' && input[key]) return input[key];
    }
  }
  return '';
}

/** Hostnames are taken from an explicit host field or the target path, never invented. */
function hostCandidate(params = {}, cmdline = '') {
  const input = params.toolInput;
  if (input && typeof input === 'object' && typeof input.hostname === 'string' && input.hostname) {
    return input.hostname;
  }
  const target = text(params.target);
  const ssh = cmdline.match(/\bssh\s+(?:-\S+\s+)*[a-z0-9._-]+@([a-z0-9][a-z0-9.-]*)/i);
  if (ssh) return ssh[1];
  return '';
}

/**
 * Pull the indicators a receipt can be enriched with, in a stable order.
 * Pure and deterministic: same params in, same list out.
 */
function extractIndicators(params = {}) {
  const cmdline = commandText(params);
  const target = text(params.target);
  const haystack = `${cmdline} ${target}`;

  const found = [];
  for (const match of haystack.match(SHA256_RE) || []) found.push({ type: 'sha256', value: match.toLowerCase() });
  for (const match of haystack.match(MD5_RE) || []) found.push({ type: 'md5', value: match.toLowerCase() });
  for (const match of haystack.match(IPV4_RE) || []) found.push({ type: 'ipv4', value: match });
  const host = hostCandidate(params, cmdline);
  if (host) found.push({ type: 'hostname', value: host.toLowerCase() });
  for (const match of haystack.match(DOMAIN_RE) || []) {
    const value = match.toLowerCase();
    if (/^\d/.test(value) && !host) continue;
    found.push({ type: 'domain', value });
  }
  if (cmdline) found.push({ type: 'cmdline', value: cmdline.slice(0, 400) });

  return uniq(found).slice(0, MAX_INDICATORS);
}

// ---------------------------------------------------------------------------
// FQL helpers
// ---------------------------------------------------------------------------

/** Single-quoted FQL literal. Backslash and quote are escaped so a command line cannot inject a clause. */
function fqlQuote(value) {
  return `'${text(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Which query each indicator type turns into, when one is known. */
function planQueries(indicators = []) {
  const plan = [];
  for (const indicator of indicators) {
    if (indicator.type === 'ipv4') {
      plan.push({ endpoint: 'hosts', op: 'query_hosts', filter: `local_ip:${fqlQuote(indicator.value)}`, indicator });
      plan.push({ endpoint: 'iocs', op: 'query_iocs', filter: `type:${fqlQuote('ipv4')},value:${fqlQuote(indicator.value)}`, indicator });
    } else if (indicator.type === 'hostname') {
      plan.push({ endpoint: 'hosts', op: 'query_hosts', filter: `hostname:${fqlQuote(indicator.value)}`, indicator });
    } else if (indicator.type === 'sha256') {
      plan.push({ endpoint: 'iocs', op: 'query_iocs', filter: `type:${fqlQuote('sha256')},value:${fqlQuote(indicator.value)}`, indicator });
    } else if (indicator.type === 'md5') {
      plan.push({ endpoint: 'iocs', op: 'query_iocs', filter: `type:${fqlQuote('md5')},value:${fqlQuote(indicator.value)}`, indicator });
    } else if (indicator.type === 'domain') {
      plan.push({ endpoint: 'iocs', op: 'query_iocs', filter: `type:${fqlQuote('domain')},value:${fqlQuote(indicator.value)}`, indicator });
    } else if (indicator.type === 'cmdline') {
      // Detections are searched, not written; one row is enough to answer "has this command been seen".
      plan.push({ endpoint: 'detects', op: 'query_detects', filter: `behaviors.cmdline:${fqlQuote(indicator.value)}`, indicator, limit: 1 });
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Endpoint adapters: a new Falcon endpoint plugs in here, without touching the receipt shape
// ---------------------------------------------------------------------------

const ADAPTERS = new Map();

/**
 * Register how one Falcon endpoint answers. The adapter gets the query plan entry and the
 * client result, and returns { matched, severity, note, affectsVerdict }.
 */
function registerAdapter(endpoint, adapter) {
  if (!endpoint || typeof endpoint !== 'string') throw new Error('endpoint name is required');
  if (typeof adapter !== 'function') throw new Error('adapter must be a function');
  ADAPTERS.set(endpoint, adapter);
}

registerAdapter('iocs', (entry, result) => {
  const resources = (result && result.resources) || [];
  if (resources.length === 0) return { matched: false };
  const worst = resources
    .map((r) => text(r && (r.malicious_confidence || r.confidence)).toLowerCase())
    .sort((a, b) => rankConfidence(b) - rankConfidence(a))[0] || '';
  return {
    matched: true,
    severity: worst || 'unknown',
    note: worst === 'high' ? 'indicator present in the customer IOC list with high malicious confidence' : 'indicator present in the customer IOC list',
  };
});

registerAdapter('detects', (entry, result) => {
  const resources = (result && result.resources) || [];
  if (resources.length === 0) return { matched: false };
  const severity = resources
    .map((r) => Number(r && (r.max_severity !== undefined ? r.max_severity : r.severity)) || 0)
    .sort((a, b) => b - a)[0] || 0;
  return {
    matched: true,
    severity: severity >= 80 ? 'high' : severity >= 50 ? 'medium' : 'low',
    note: 'command line appears in an existing detection',
  };
});

registerAdapter('hosts', (entry, result) => {
  const resources = (result && result.resources) || [];
  if (resources.length === 0) return { matched: false };
  // A managed host is context, not a verdict: the endpoint exists and Falcon sees it.
  // affectsVerdict stays false so a known host never turns a receipt green or red.
  return { matched: true, severity: 'context', affectsVerdict: false, note: 'host is managed by Falcon' };
});

function rankConfidence(value) {
  if (value === 'high') return 3;
  if (value === 'medium') return 2;
  if (value === 'low') return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Availability and client
// ---------------------------------------------------------------------------

let sdkProbe = null;

/** Is FalconPy importable by the python3 on PATH? Probed once per process. */
function falconpyAvailable(options = {}) {
  if (sdkProbe !== null && !options.recheck) return sdkProbe;
  const python = options.python || process.env.THUMBGATE_PYTHON || 'python3';
  const probe = spawnSync(python, ['-c', 'import falconpy; print(getattr(falconpy, "__version__", "ok"))'], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, PYTHONWARNINGS: 'ignore' },
  });
  sdkProbe = { available: probe.status === 0, detail: probe.status === 0 ? text(probe.stdout).trim() : 'python3 or falconpy not importable' };
  return sdkProbe;
}

function credentialsPresent(env = process.env) {
  return Boolean(text(env.FALCON_CLIENT_ID).trim() && text(env.FALCON_CLIENT_SECRET).trim());
}

/**
 * Build the client the enricher talks to.
 * - options.client: an injected client (tests, or a customer's own wrapper).
 * - otherwise: the Python bridge, when FalconPy is installed.
 * Returns { available, reason, call }.
 */
function createFalconClient(options = {}) {
  if (options.client && typeof options.client.call === 'function') {
    return { available: true, kind: options.client.kind || 'injected', call: options.client.call };
  }
  const env = options.env || process.env;
  if (!credentialsPresent(env)) {
    return { available: false, reason: 'no_credentials', kind: 'none', call: async () => ({ ok: false, error: 'no_credentials' }) };
  }
  const sdk = falconpyAvailable(options);
  if (!sdk.available) {
    return { available: false, reason: 'sdk_unavailable', kind: 'none', call: async () => ({ ok: false, error: 'sdk_unavailable' }) };
  }
  const bridge = options.bridgePath || path.join(__dirname, 'falconpy-bridge.py');
  const python = options.python || env.THUMBGATE_PYTHON || 'python3';
  return {
    available: true,
    kind: 'falconpy',
    sdkVersion: sdk.detail,
    async call(op, params = {}) {
      if (!READ_ONLY_OPERATIONS[op]) return { ok: false, error: `operation_not_read_only: ${op}` };
      const run = spawnSync(python, [bridge], {
        encoding: 'utf8',
        timeout: Number(env.THUMBGATE_CROWDSTRIKE_TIMEOUT_MS) || 20000,
        input: JSON.stringify({ op, params }),
        env,
      });
      if (run.error) return { ok: false, error: `bridge_spawn_failed: ${run.error.code || 'unknown'}` };
      if (run.status !== 0) return { ok: false, error: `bridge_exit_${run.status}` };
      try {
        return JSON.parse(text(run.stdout));
      } catch {
        return { ok: false, error: 'bridge_unparseable' };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Enrichment
// ---------------------------------------------------------------------------

function isEnabled(env = process.env) {
  return text(env[ENV_FLAG]).trim() === '1';
}

function baseEvidence(fields) {
  return {
    module: MODULE_ID,
    version: MODULE_VERSION,
    ...fields,
  };
}

/**
 * Build the evidence block for one receipt.
 *
 * Always resolves: it never throws, so a receipt is still written when Falcon is down.
 * The returned shape is stable, and only covers what was actually asked and answered.
 */
async function buildReceiptEvidence(params = {}, options = {}) {
  const env = options.env || process.env;
  const now = options.now instanceof Date ? options.now : new Date();
  const checkedAt = now.toISOString();

  if (!isEnabled(env)) {
    return baseEvidence({ status: 'not_checked', reason: 'disabled', checkedAt, verdict: 'not_checked', queries: [] });
  }

  const indicators = extractIndicators(params);
  const plan = planQueries(options.includeCmdline === false ? indicators.filter((i) => i.type !== 'cmdline') : indicators);
  if (plan.length === 0) {
    return baseEvidence({ status: 'not_checked', reason: 'no_indicators', checkedAt, verdict: 'not_checked', indicators, queries: [] });
  }

  const client = options.client
    ? { available: true, kind: options.client.kind || 'injected', call: options.client.call }
    : createFalconClient({ ...options, env });
  if (!client.available) {
    return baseEvidence({ status: 'not_checked', reason: client.reason, checkedAt, verdict: 'not_checked', indicators, queries: [] });
  }

  const started = process.hrtime.bigint();
  const queries = [];
  let failed = 0;
  let worst = 'clean';

  for (const entry of plan) {
    const adapter = ADAPTERS.get(entry.endpoint);
    const queryRecord = {
      endpoint: entry.endpoint,
      operation: entry.op,
      filter: entry.filter,
      indicator: entry.indicator.value,
      indicatorType: entry.indicator.type,
    };

    if (!adapter) {
      failed += 1;
      queries.push({ ...queryRecord, ok: false, error: 'no_adapter' });
      continue;
    }
    if (!READ_ONLY_OPERATIONS[entry.op]) {
      failed += 1;
      queries.push({ ...queryRecord, ok: false, error: 'operation_not_read_only' });
      continue;
    }

    let result;
    try {
      result = await client.call(entry.op, { filter: entry.filter, limit: entry.limit || 1 });
    } catch (error) {
      failed += 1;
      queries.push({ ...queryRecord, ok: false, error: `transport_error: ${text(error && error.message).slice(0, 120)}` });
      continue;
    }

    if (!result || result.ok !== true) {
      failed += 1;
      queries.push({ ...queryRecord, ok: false, error: text(result && result.error) || 'api_error' });
      continue;
    }

    let outcome;
    try {
      outcome = adapter(entry, result);
    } catch (error) {
      failed += 1;
      queries.push({ ...queryRecord, ok: false, error: `adapter_error: ${text(error && error.message).slice(0, 120)}` });
      continue;
    }

    queries.push({
      ...queryRecord,
      ok: true,
      resultCount: Array.isArray(result.resources) ? result.resources.length : 0,
      matched: Boolean(outcome.matched),
      ...(outcome.matched ? { severity: outcome.severity, note: outcome.note } : {}),
    });

    if (outcome.matched && outcome.affectsVerdict !== false) {
      const level = outcome.severity === 'high' ? 'malicious' : 'suspicious';
      if (VERDICT_RANK[level] > VERDICT_RANK[worst]) worst = level;
    }
  }

  const durationMs = Number((process.hrtime.bigint() - started) / 1000000n);
  const answeredCount = queries.filter((q) => q.ok).length;
  // A query that failed can never leave the receipt looking clean: the only honest answers
  // are "unknown" (nothing proved anything) or the worst thing that did come back.
  const verdict = failed > 0 && worst === 'clean' ? 'unknown' : worst;
  const status = failed === 0 ? 'checked' : (answeredCount === 0 ? 'error' : 'partial');

  return baseEvidence({
    status,
    reason: failed > 0 ? (status === 'error' ? 'all_queries_failed' : 'partial_error') : null,
    checkedAt,
    session: client.kind,
    ...(client.sdkVersion ? { sdkVersion: client.sdkVersion } : {}),
    indicators,
    queries,
    verdict: VERDICTS.includes(verdict) ? verdict : 'unknown',
    durationMs,
  });
}

/**
 * Attach the evidence block to receipt params. Returns a new params object; the caller's
 * object is untouched. Use it at the one place a blocked action is recorded:
 *
 *   const params = await attachEvidence({ toolName, toolInput, decision: 'deny' });
 *   recordReceipt(params);
 */
async function attachEvidence(params = {}, options = {}) {
  const evidence = await buildReceiptEvidence(params, options);
  return { ...params, evidence };
}

module.exports = {
  MODULE_ID,
  MODULE_VERSION,
  ENV_FLAG,
  READ_ONLY_OPERATIONS,
  VERDICTS,
  extractIndicators,
  planQueries,
  fqlQuote,
  isEnabled,
  credentialsPresent,
  falconpyAvailable,
  createFalconClient,
  registerAdapter,
  buildReceiptEvidence,
  attachEvidence,
};
