#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isOfflineMode } = require('./airgap-mode');

const VALID_SIGNALS = new Set(['both', 'logs', 'traces']);
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const MAX_SPOOL_FILES = 500;
const MAX_DEAD_FILES = 50;
const LOCK_STALE_MS = 30 * 1000;
const MAX_DRAIN_CYCLES = 20;
const MAX_BATCH_SIZE = 100;
const RETRY_DELAYS_MS = [200, 600];

const CORALOGIX_REGIONS = {
  us1: 'https://ingress.us1.coralogix.com',
  us2: 'https://ingress.us2.coralogix.com',
  eu1: 'https://ingress.eu1.coralogix.com',
  eu2: 'https://ingress.eu2.coralogix.com',
  ap1: 'https://ingress.ap1.coralogix.com',
  ap2: 'https://ingress.ap2.coralogix.com',
  ap3: 'https://ingress.ap3.coralogix.com',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DEFAULT_TIMEOUT_MS = 2500;

function isOffline(env = process.env) {
  if (isOfflineMode(env)) return true;
  return TRUTHY.has(String(env?.THUMBGATE_NO_TELEMETRY || '').trim().toLowerCase());
}

function parseKeyValuePairs(raw) {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    let val = rawVal;
    try { val = decodeURIComponent(rawVal); } catch {}
    if (key) out[key] = val;
  }
  return out;
}

function redactEndpointUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '[invalid-url]';
  }
}

function deriveSignalUrl(baseUrl, signalPath) {
  const u = new URL(baseUrl);
  const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\/v1\/(?:logs|traces)$/i, '');
  u.pathname = `${cleanPath}${signalPath}`;
  return u.toString();
}

function validateEndpointUrl(rawUrl) {
  if (!rawUrl) return null;
  let u;
  try {
    u = new URL(String(rawUrl).trim());
  } catch {
    return null;
  }
  if (u.protocol === 'https:') return u.toString().replace(/\/+$/, '');
  if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    return u.toString().replace(/\/+$/, '');
  }
  return null;
}

function isCoralogixHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return host === 'coralogix.com' || host.endsWith('.coralogix.com');
}

function resolveOtlpConfig(env = process.env) {
  if (isOffline(env)) return null;
  const cxKey = String(env.CORALOGIX_API_KEY || env.CORALOGIX_PRIVATE_KEY || '').trim();
  const cxRegion = String(env.CORALOGIX_REGION || 'us1').trim().toLowerCase();
  const genericEndpoint = String(env.THUMBGATE_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
  const coralogixEndpoint = String(env.CORALOGIX_OTLP_ENDPOINT || '').trim();
  const rawEndpoint = genericEndpoint
    || coralogixEndpoint
    || (cxKey ? (CORALOGIX_REGIONS[cxRegion] || CORALOGIX_REGIONS.us1) : '');
  const baseUrl = validateEndpointUrl(rawEndpoint);
  if (!baseUrl) return null;

  const parsedHost = new URL(baseUrl).hostname;
  const isCoralogix = isCoralogixHostname(parsedHost) || (!genericEndpoint && Boolean(coralogixEndpoint || cxKey));

  const extraHeaders = parseKeyValuePairs(env.THUMBGATE_OTLP_HEADERS || env.OTEL_EXPORTER_OTLP_HEADERS || '');
  const resAttrs = parseKeyValuePairs(env.OTEL_RESOURCE_ATTRIBUTES || '');
  const appName = String(env.CX_APPLICATION_NAME || resAttrs['cx.application.name'] || 'thumbgate').trim();
  const subsystemName = String(env.CX_SUBSYSTEM_NAME || resAttrs['cx.subsystem.name'] || 'pretooluse-gates').trim();

  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (isCoralogix) {
    if (cxKey && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${cxKey}`;
    }
    if (!headers['CX-Application-Name']) headers['CX-Application-Name'] = appName;
    if (!headers['CX-Subsystem-Name']) headers['CX-Subsystem-Name'] = subsystemName;
  }

  const logsUrl = deriveSignalUrl(baseUrl, '/v1/logs');
  const tracesUrl = deriveSignalUrl(baseUrl, '/v1/traces');
  const timeoutMs = Math.max(250, Math.min(15000, Number(env.THUMBGATE_OTLP_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS));

  return { baseUrl, logsUrl, tracesUrl, headers, appName, subsystemName, isCoralogix, timeoutMs };
}

function otlpAttr(key, value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: String(value).slice(0, 512) } };
}

function toUnixNano(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '') || Date.now();
  return `${BigInt(Math.trunc(ms)) * 1000000n}`;
}

function severityForDecision(decision) {
  const d = String(decision || '').toLowerCase();
  if (d === 'deny' || d === 'refused') return { severityNumber: 17, severityText: 'ERROR' };
  if (d === 'warn' || d === 'ask') return { severityNumber: 13, severityText: 'WARN' };
  return { severityNumber: 9, severityText: 'INFO' };
}

function buildAttributes(record) {
  const toolName = String(record.toolName || 'unknown');
  const isMcp = /^mcp[._:/-]|__/i.test(toolName);
  const attrs = [
    otlpAttr('event.name', 'thumbgate.tool_decision'),
    otlpAttr('gen_ai.operation.name', 'execute_tool'),
    otlpAttr('gen_ai.tool.name', toolName),
    isMcp ? otlpAttr('mcp.method.name', toolName) : null,
    otlpAttr('thumbgate.decision', record.decision || 'allow'),
    otlpAttr('thumbgate.enforced_decision', record.enforcedDecision || record.decision || 'allow'),
    otlpAttr('thumbgate.gate_id', record.gateId),
    otlpAttr('thumbgate.host', record.host || 'unknown'),
    otlpAttr('thumbgate.source', record.source || 'gates-engine'),
    otlpAttr('thumbgate.session_id', record.sessionId),
    otlpAttr('thumbgate.agent_id', record.agentId),
    otlpAttr('thumbgate.project_key', record.projectKey),
    otlpAttr('thumbgate.entry_hash', record.entryHash),
    otlpAttr('thumbgate.severity', record.severity),
    otlpAttr('thumbgate.latency_ms', typeof record.latencyMs === 'number' ? record.latencyMs : null),
  ];
  return attrs.filter(Boolean);
}

function buildResourceAttributes(config, records) {
  const version = (records[0] && records[0].thumbgateVersion) || 'unknown';
  const attrs = [
    otlpAttr('service.name', 'thumbgate'),
    otlpAttr('service.version', version),
  ];
  if (config.isCoralogix) {
    attrs.push(
      otlpAttr('cx.application.name', config.appName),
      otlpAttr('cx.subsystem.name', config.subsystemName),
    );
  }
  return attrs.filter(Boolean);
}

function buildOtlpLogsPayload(records, config) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [records].filter(Boolean);
  return {
    resourceLogs: [{
      resource: { attributes: buildResourceAttributes(config, list) },
      scopeLogs: [{
        scope: { name: 'thumbgate.pretooluse', version: (list[0] && list[0].thumbgateVersion) || '1.0.0' },
        logRecords: list.map((record) => {
          const sev = severityForDecision(record.enforcedDecision || record.decision);
          const ts = toUnixNano(record.timestamp);
          return {
            timeUnixNano: ts,
            observedTimeUnixNano: ts,
            severityNumber: sev.severityNumber,
            severityText: sev.severityText,
            body: {
              stringValue: `[thumbgate:${record.decision || 'allow'}] tool=${record.toolName || 'unknown'}${record.gateId ? ` gate=${record.gateId}` : ''}`,
            },
            attributes: buildAttributes(record),
          };
        }),
      }],
    }],
  };
}

function buildOtlpTracesPayload(records, config) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [records].filter(Boolean);
  return {
    resourceSpans: [{
      resource: { attributes: buildResourceAttributes(config, list) },
      scopeSpans: [{
        scope: { name: 'thumbgate.pretooluse', version: (list[0] && list[0].thumbgateVersion) || '1.0.0' },
        spans: list.map((record) => {
          const endMs = Date.parse(record.timestamp || '') || Date.now();
          const durMs = typeof record.latencyMs === 'number' && record.latencyMs > 0 ? record.latencyMs : 1;
          const decision = String(record.enforcedDecision || record.decision || 'allow').toLowerCase();
          return {
            traceId: crypto.randomBytes(16).toString('hex'),
            spanId: crypto.randomBytes(8).toString('hex'),
            name: `thumbgate.gate_check ${record.toolName || 'unknown'}`,
            kind: 1,
            startTimeUnixNano: toUnixNano(endMs - durMs),
            endTimeUnixNano: toUnixNano(endMs),
            attributes: buildAttributes(record),
            status: (decision === 'deny' || decision === 'refused')
              ? { code: 2, message: String(record.gateId || 'blocked') }
              : { code: 1 },
          };
        }),
      }],
    }],
  };
}

function postJson(urlStr, headers, payload, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const target = new URL(urlStr);
      const body = JSON.stringify(payload);
      const mod = target.protocol === 'https:' ? https : http;
      const reqHeaders = { ...headers, 'Content-Length': Buffer.byteLength(body) };
      if ((target.username || target.password) && !reqHeaders.Authorization && !reqHeaders.authorization) {
        const user = decodeURIComponent(target.username || '');
        const pass = decodeURIComponent(target.password || '');
        reqHeaders.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      }
      const req = mod.request({
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: reqHeaders,
        timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          if (chunks.length < 32) chunks.push(chunk);
        });
        res.on('end', () => {
          const statusOk = res.statusCode >= 200 && res.statusCode < 300;
          if (!statusOk) return done({ ok: false, status: res.statusCode });
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              const partial = parsed && parsed.partialSuccess;
              if (partial && (Number(partial.rejectedLogRecords) > 0 || Number(partial.rejectedSpans) > 0)) {
                return done({
                  ok: false,
                  status: res.statusCode,
                  partialSuccess: partial,
                  error: 'partial_rejection',
                });
              }
            } catch {}
          }
          done({ ok: true, status: res.statusCode });
        });
        res.on('error', (err) => done({ ok: false, error: err && err.message ? err.message : 'response_error' }));
        res.on('close', () => {
          if (!res.complete) done({ ok: false, error: 'response_aborted' });
        });
      });
      req.on('timeout', () => { req.destroy(); done({ ok: false, error: 'timeout' }); });
      req.on('error', (err) => done({ ok: false, error: err && err.message ? err.message : 'network_error' }));
      req.write(body);
      req.end();
    } catch (err) {
      done({ ok: false, error: err && err.message ? err.message : 'invalid_request' });
    }
  });
}

async function exportAuditRecords(records, { env = process.env, signal = 'both', dryRun = false, config: preResolved = undefined } = {}) {
  const list = (Array.isArray(records) ? records : [records]).filter(Boolean);
  if (!list.length) return { exported: 0, skipped: true, reason: 'empty' };
  if (!VALID_SIGNALS.has(signal)) {
    return { exported: 0, ok: false, error: `invalid_signal:${signal}` };
  }
  const config = preResolved === undefined ? resolveOtlpConfig(env) : preResolved;
  if (!config) return { exported: 0, skipped: true, reason: isOffline(env) ? 'offline' : 'unconfigured' };

  const logsPayload = (signal === 'both' || signal === 'logs') ? buildOtlpLogsPayload(list, config) : null;
  const tracesPayload = (signal === 'both' || signal === 'traces') ? buildOtlpTracesPayload(list, config) : null;
  if (dryRun) {
    return {
      exported: list.length,
      dryRun: true,
      config: {
        baseUrl: redactEndpointUrl(config.baseUrl),
        isCoralogix: config.isCoralogix,
        appName: config.appName,
        subsystemName: config.subsystemName,
      },
      logsPayload,
      tracesPayload,
    };
  }

  const results = {};
  if (logsPayload) results.logs = await postJson(config.logsUrl, config.headers, logsPayload, config.timeoutMs);
  if (tracesPayload) results.traces = await postJson(config.tracesUrl, config.headers, tracesPayload, config.timeoutMs);
  const entries = Object.values(results);
  const ok = entries.length > 0 && entries.every((r) => r && r.ok);
  return { exported: ok ? list.length : 0, ok, results };
}

function compactExportRecord(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    timestamp: record.timestamp,
    toolName: record.toolName,
    decision: record.decision,
    enforcedDecision: record.enforcedDecision,
    gateId: record.gateId,
    host: record.host,
    source: record.source,
    sessionId: record.sessionId,
    agentId: record.agentId,
    projectKey: record.projectKey,
    entryHash: record.entryHash,
    severity: record.severity,
    latencyMs: record.latencyMs,
    thumbgateVersion: record.thumbgateVersion,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function acquireQueueLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') return false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) return false;
        const rawPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
        if (isPidAlive(rawPid)) return false;
        fs.unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function refreshLockOwner(lockPath, pid = process.pid) {
  if (!lockPath || !Number.isInteger(pid) || pid <= 0) return;
  try {
    const fd = fs.openSync(lockPath, 'r+');
    try {
      const content = `${pid}\n`;
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, content, 0, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

function isPermanentSignalFailure(result) {
  if (!result || result.ok) return false;
  if (result.error === 'partial_rejection') return true;
  if (typeof result.status === 'number' && result.status >= 400 && result.status < 500) {
    return result.status !== 408 && result.status !== 429;
  }
  return false;
}

function quarantineSpoolFiles(spoolDir, filePaths) {
  const deadDir = path.join(spoolDir, 'dead');
  try {
    fs.mkdirSync(deadDir, { recursive: true });
    for (const fullPath of filePaths) {
      const dest = path.join(deadDir, path.basename(fullPath));
      try { fs.renameSync(fullPath, dest); } catch {
        try { fs.unlinkSync(fullPath); } catch {}
      }
    }
    const existing = fs.readdirSync(deadDir).filter((n) => n.startsWith('evt.')).sort();
    while (existing.length > MAX_DEAD_FILES) {
      const oldest = existing.shift();
      try { fs.unlinkSync(path.join(deadDir, oldest)); } catch {}
    }
  } catch {
    for (const fullPath of filePaths) {
      try { fs.unlinkSync(fullPath); } catch {}
    }
  }
}

function configPartitionKey(config) {
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify([
    config.logsUrl,
    config.tracesUrl,
    Object.entries(config.headers).sort(([a], [b]) => a.localeCompare(b)),
    config.appName,
    config.subsystemName,
    config.isCoralogix,
  ]));
  return hash.digest('hex').slice(0, 16);
}

function resolveSpoolPaths(env, queueDir, config) {
  const rootDir = queueDir
    || String(env?.THUMBGATE_OTLP_QUEUE_DIR || '').trim()
    || path.join(os.tmpdir(), 'thumbgate-otlp-queue');
  const spoolDir = path.join(rootDir, `otlp-spool-${configPartitionKey(config)}`);
  return {
    spoolDir,
    lockPath: path.join(spoolDir, 'worker.lock'),
  };
}

function listSpoolEventFiles(spoolDir) {
  try {
    return fs.readdirSync(spoolDir)
      .filter((name) => name.startsWith('evt.') && name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

function spawnDrainWorker(spoolDir, lockPath, env) {
  const child = spawn(process.execPath, [__filename, '--drain-spool', spoolDir, '--lock', lockPath], {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: true,
  });
  child.on('error', () => {
    try { fs.unlinkSync(lockPath); } catch {}
  });
  child.unref();
  return child;
}

function maybeExportAuditRecord(record, env = process.env, { queueDir } = {}) {
  const config = resolveOtlpConfig(env);
  if (!config) return null;
  const compact = compactExportRecord(record);
  if (!compact) return null;
  try {
    const { spoolDir, lockPath } = resolveSpoolPaths(env, queueDir, config);
    fs.mkdirSync(spoolDir, { recursive: true });
    if (listSpoolEventFiles(spoolDir).length >= MAX_SPOOL_FILES) {
      let spawned = false;
      if (acquireQueueLock(lockPath)) {
        spawnDrainWorker(spoolDir, lockPath, env);
        spawned = true;
      }
      return { queued: false, reason: 'queue_full', spawned, spoolDir };
    }
    const stamp = `${String(Date.now()).padStart(15, '0')}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = path.join(spoolDir, `tmp.${stamp}.json`);
    const evtPath = path.join(spoolDir, `evt.${stamp}.json`);
    fs.writeFileSync(tmpPath, JSON.stringify(compact), 'utf8');
    fs.renameSync(tmpPath, evtPath);

    if (!acquireQueueLock(lockPath)) return { queued: true, spawned: false, spoolDir };
    const child = spawnDrainWorker(spoolDir, lockPath, env);
    return { queued: true, spawned: true, pid: child.pid, spoolDir };
  } catch {
    return null;
  }
}

async function sendBatchWithPerSignalRetry(batch, { env, config, lockPath }) {
  let remaining = ['logs', 'traces'];
  let permanentFailures = [];

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt - 1]));
      refreshLockOwner(lockPath, process.pid);
    }
    const signalArg = remaining.length === 2 ? 'both' : remaining[0];
    const res = await exportAuditRecords(batch, { env, config, signal: signalArg });
    if (res.ok || res.skipped) {
      return { status: permanentFailures.length ? 'quarantine' : 'ok' };
    }
    const nextRemaining = [];
    for (const sig of remaining) {
      const sigRes = res.results && res.results[sig];
      if (sigRes && sigRes.ok) continue;
      if (isPermanentSignalFailure(sigRes)) {
        permanentFailures.push(sig);
      } else {
        nextRemaining.push(sig);
      }
    }
    remaining = nextRemaining;
    if (!remaining.length) {
      return { status: 'quarantine' };
    }
  }
  return { status: 'transient_error' };
}

async function drainSpoolDir(spoolDir, lockPath, env = process.env) {
  const config = resolveOtlpConfig(env);
  let cycles = 0;
  let failed = false;
  let hasMoreAfterCap = false;

  while (cycles < MAX_DRAIN_CYCLES) {
    failed = false;
    try {
      if (!config) return 0;
      refreshLockOwner(lockPath, process.pid);
      while (cycles < MAX_DRAIN_CYCLES) {
        const files = listSpoolEventFiles(spoolDir).slice(0, MAX_BATCH_SIZE);
        if (!files.length) break;
        cycles += 1;
        refreshLockOwner(lockPath, process.pid);
        const validFiles = [];
        const batch = [];
        for (const name of files) {
          const fullPath = path.join(spoolDir, name);
          try {
            batch.push(JSON.parse(fs.readFileSync(fullPath, 'utf8')));
            validFiles.push(fullPath);
          } catch {
            try { fs.unlinkSync(fullPath); } catch {}
          }
        }
        if (!batch.length) continue;

        const outcome = await sendBatchWithPerSignalRetry(batch, { env, config, lockPath });
        if (outcome.status === 'transient_error') {
          failed = true;
          break;
        }
        if (outcome.status === 'quarantine') {
          quarantineSpoolFiles(spoolDir, validFiles);
          continue;
        }
        for (const fullPath of validFiles) {
          try { fs.unlinkSync(fullPath); } catch {}
        }
      }
    } finally {
      if (lockPath) {
        try { fs.unlinkSync(lockPath); } catch {}
      }
    }

    if (failed) return 1;
    if (!listSpoolEventFiles(spoolDir).length) return 0;
    if (cycles >= MAX_DRAIN_CYCLES) {
      hasMoreAfterCap = true;
      break;
    }
    if (!lockPath || !acquireQueueLock(lockPath)) return 0;
  }

  if (hasMoreAfterCap && lockPath && acquireQueueLock(lockPath)) {
    spawnDrainWorker(spoolDir, lockPath, env);
  }
  return 0;
}

function readAuditFile(filePath, limit = 100) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  const slice = limit > 0 ? lines.slice(-limit) : lines;
  const out = [];
  for (const line of slice) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const drainIdx = argv.indexOf('--drain-spool');
  if (drainIdx >= 0 && argv[drainIdx + 1]) {
    const lockIdx = argv.indexOf('--lock');
    const lockPath = lockIdx >= 0 && argv[lockIdx + 1] ? path.resolve(argv[lockIdx + 1]) : null;
    return drainSpoolDir(path.resolve(argv[drainIdx + 1]), lockPath, env);
  }
  const dryRun = argv.includes('--dry-run');
  const fileIdx = argv.indexOf('--file');
  const limitIdx = argv.indexOf('--limit');
  const signalIdx = argv.indexOf('--signal');
  const filePath = fileIdx >= 0 && argv[fileIdx + 1]
    ? path.resolve(argv[fileIdx + 1])
    : require('./audit-trail').getAuditLogPath();
  const limit = limitIdx >= 0 ? Number(argv[limitIdx + 1]) || 100 : 100;
  const signal = signalIdx >= 0 && argv[signalIdx + 1] ? argv[signalIdx + 1] : 'both';
  const records = readAuditFile(filePath, limit);
  const res = await exportAuditRecords(records, { env, signal, dryRun });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res.skipped || res.dryRun || res.ok ? 0 : 1;
}

module.exports = {
  CORALOGIX_REGIONS,
  isOffline,
  validateEndpointUrl,
  redactEndpointUrl,
  resolveOtlpConfig,
  compactExportRecord,
  buildOtlpLogsPayload,
  buildOtlpTracesPayload,
  exportAuditRecords,
  maybeExportAuditRecord,
  drainSpoolDir,
  readAuditFile,
  runCli,
};

if (require.main === module) {
  runCli().then((code) => { process.exitCode = code; });
}
