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
const MAX_QUEUE_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 30 * 1000;
const MAX_DRAIN_CYCLES = 20;
const MAX_BATCH_SIZE = 100;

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
      const req = mod.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      }, (res) => {
        res.resume();
        res.on('end', () => done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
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
        fs.unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function resolveQueuePaths(env, queueDir) {
  const dir = queueDir
    || String(env?.THUMBGATE_OTLP_QUEUE_DIR || '').trim()
    || path.join(os.tmpdir(), 'thumbgate-otlp-queue');
  return {
    dir,
    queuePath: path.join(dir, 'otlp-queue.jsonl'),
    lockPath: path.join(dir, 'otlp-worker.lock'),
  };
}

function maybeExportAuditRecord(record, env = process.env, { queueDir } = {}) {
  const config = resolveOtlpConfig(env);
  if (!config) return null;
  try {
    const { dir, queuePath, lockPath } = resolveQueuePaths(env, queueDir);
    fs.mkdirSync(dir, { recursive: true });
    let currentSize = 0;
    try { currentSize = fs.statSync(queuePath).size; } catch {}
    if (currentSize < MAX_QUEUE_BYTES) {
      fs.appendFileSync(queuePath, `${JSON.stringify(record)}\n`, 'utf8');
    }
    if (!acquireQueueLock(lockPath)) return { queued: true, spawned: false };

    const child = spawn(process.execPath, [__filename, '--drain-queue', queuePath, '--lock', lockPath], {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    child.on('error', () => {
      try { fs.unlinkSync(lockPath); } catch {}
    });
    child.unref();
    return { queued: true, spawned: true, pid: child.pid };
  } catch {
    return null;
  }
}

async function drainSpoolQueue(queuePath, lockPath, env = process.env) {
  const config = resolveOtlpConfig(env);
  let cycles = 0;
  while (cycles < MAX_DRAIN_CYCLES) {
    let failed = false;
    try {
      if (!config) return 0;
      while (cycles < MAX_DRAIN_CYCLES) {
        cycles += 1;
        const inflightPath = `${queuePath}.inflight.${process.pid}.${cycles}`;
        try {
          fs.renameSync(queuePath, inflightPath);
        } catch (err) {
          if (err && err.code === 'ENOENT') break;
          failed = true;
          break;
        }
        let lines = [];
        try {
          lines = fs.readFileSync(inflightPath, 'utf8').trim().split('\n').filter(Boolean);
        } catch {}
        try { fs.unlinkSync(inflightPath); } catch {}
        const batch = [];
        for (const line of lines) {
          try { batch.push(JSON.parse(line)); } catch {}
        }
        for (let i = 0; i < batch.length; i += MAX_BATCH_SIZE) {
          const res = await exportAuditRecords(batch.slice(i, i + MAX_BATCH_SIZE), { env, config });
          if (!res.ok && !res.skipped) {
            failed = true;
            break;
          }
        }
        if (failed) break;
      }
    } finally {
      if (lockPath) {
        try { fs.unlinkSync(lockPath); } catch {}
      }
    }
    if (failed) return 1;
    if (!lockPath || !fs.existsSync(queuePath) || !acquireQueueLock(lockPath)) break;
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
  const drainIdx = argv.indexOf('--drain-queue');
  if (drainIdx >= 0 && argv[drainIdx + 1]) {
    const lockIdx = argv.indexOf('--lock');
    const lockPath = lockIdx >= 0 && argv[lockIdx + 1] ? path.resolve(argv[lockIdx + 1]) : null;
    return drainSpoolQueue(path.resolve(argv[drainIdx + 1]), lockPath, env);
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
  buildOtlpLogsPayload,
  buildOtlpTracesPayload,
  exportAuditRecords,
  maybeExportAuditRecord,
  drainSpoolQueue,
  readAuditFile,
  runCli,
};

if (require.main === module) {
  runCli().then((code) => { process.exitCode = code; });
}
