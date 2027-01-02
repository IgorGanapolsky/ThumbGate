#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency OTLP/HTTP JSON exporter for ThumbGate PreToolUse audit records.
 *
 * Compatible with Coralogix AI Center / Streama (`coralogix/ai-agent-instrumentation`
 * schema: `Authorization: Bearer <key>`, `CX-Application-Name`, `CX-Subsystem-Name`,
 * `cx.application.name`, `cx.subsystem.name`) and any standard OTLP/HTTP collector.
 *
 * Hard safety guarantees:
 * - Strictly opt-in: no network call unless `THUMBGATE_OTLP_ENDPOINT`,
 *   `OTEL_EXPORTER_OTLP_ENDPOINT`, or `CORALOGIX_API_KEY` / `CORALOGIX_PRIVATE_KEY` is set.
 * - Air-gap floor: `THUMBGATE_OFFLINE=1` hard-disables all outbound export.
 * - SSRF guard: requires `https://` for remote hosts (`http://` allowed only for loopback).
 * - Zero secrets: tool inputs are stripped to length-bounded redacted previews; API keys are
 *   never logged or included in span/log attributes.
 */

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');

const VALID_SIGNALS = new Set(['both', 'logs', 'traces']);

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
  return String(env.THUMBGATE_OFFLINE || '').trim() === '1'
    || String(env.THUMBGATE_NO_TELEMETRY || '').trim() === '1';
}

function parseKeyValuePairs(raw) {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    let val = rawVal;
    try { val = decodeURIComponent(rawVal); } catch { /* keep raw value on malformed percent-encoding */ }
    if (key) out[key] = val;
  }
  return out;
}

function redactEndpointUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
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

function resolveOtlpConfig(env = process.env) {
  if (isOffline(env)) return null;
  const cxKey = String(env.CORALOGIX_API_KEY || env.CORALOGIX_PRIVATE_KEY || '').trim();
  const cxRegion = String(env.CORALOGIX_REGION || 'us1').trim().toLowerCase();
  const rawEndpoint = String(
    env.THUMBGATE_OTLP_ENDPOINT
    || env.OTEL_EXPORTER_OTLP_ENDPOINT
    || (cxKey ? (CORALOGIX_REGIONS[cxRegion] || CORALOGIX_REGIONS.us1) : ''),
  ).trim();
  const baseUrl = validateEndpointUrl(rawEndpoint);
  if (!baseUrl) return null;

  const extraHeaders = parseKeyValuePairs(env.THUMBGATE_OTLP_HEADERS || env.OTEL_EXPORTER_OTLP_HEADERS || '');
  const resAttrs = parseKeyValuePairs(env.OTEL_RESOURCE_ATTRIBUTES || '');
  const appName = String(env.CX_APPLICATION_NAME || resAttrs['cx.application.name'] || 'thumbgate').trim();
  const subsystemName = String(env.CX_SUBSYSTEM_NAME || resAttrs['cx.subsystem.name'] || 'pretooluse-gates').trim();

  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (cxKey && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${cxKey}`;
  }
  const isCoralogix = Boolean(cxKey) || /coralogix\.com$/i.test(new URL(baseUrl).hostname);
  if (isCoralogix) {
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
  return [
    otlpAttr('service.name', 'thumbgate'),
    otlpAttr('service.version', version),
    otlpAttr('cx.application.name', config.appName),
    otlpAttr('cx.subsystem.name', config.subsystemName),
  ].filter(Boolean);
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

async function exportAuditRecords(records, { env = process.env, signal = 'both', dryRun = false } = {}) {
  const list = (Array.isArray(records) ? records : [records]).filter(Boolean);
  if (!list.length) return { exported: 0, skipped: true, reason: 'empty' };
  if (!VALID_SIGNALS.has(signal)) {
    return { exported: 0, ok: false, error: `invalid_signal:${signal}` };
  }
  const config = resolveOtlpConfig(env);
  if (!config) return { exported: 0, skipped: true, reason: isOffline(env) ? 'offline' : 'unconfigured' };

  const logsPayload = (signal === 'both' || signal === 'logs') ? buildOtlpLogsPayload(list, config) : null;
  const tracesPayload = (signal === 'both' || signal === 'traces') ? buildOtlpTracesPayload(list, config) : null;
  if (dryRun) {
    return { exported: list.length, dryRun: true, config: { baseUrl: redactEndpointUrl(config.baseUrl), isCoralogix: config.isCoralogix, appName: config.appName, subsystemName: config.subsystemName }, logsPayload, tracesPayload };
  }

  const results = {};
  if (logsPayload) results.logs = await postJson(config.logsUrl, config.headers, logsPayload, config.timeoutMs);
  if (tracesPayload) results.traces = await postJson(config.tracesUrl, config.headers, tracesPayload, config.timeoutMs);
  const entries = Object.values(results);
  const ok = entries.length > 0 && entries.every((r) => r && r.ok);
  return { exported: ok ? list.length : 0, ok, results };
}

function maybeExportAuditRecord(record, env = process.env) {
  const config = resolveOtlpConfig(env);
  if (!config) return null;
  // Spawn a detached unref'd worker so PreToolUse hooks calling process.exit(0) do not drop pending HTTP exports.
  try {
    const child = spawn(process.execPath, [__filename, '--stdin-record'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env,
      windowsHide: true,
    });
    child.on('error', () => { /* swallow spawn errors in hook path */ });
    if (child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      child.stdin.end(JSON.stringify(record));
    }
    child.unref();
    return child;
  } catch {
    return null;
  }
}

function readAuditFile(filePath, limit = 100) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  const slice = limit > 0 ? lines.slice(-limit) : lines;
  const out = [];
  for (const line of slice) {
    try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
  return out;
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--stdin-record')) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return 0;
    try {
      const rec = JSON.parse(raw);
      const res = await exportAuditRecords([rec], { env });
      return res.skipped || res.ok ? 0 : 1;
    } catch {
      return 1;
    }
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
  resolveOtlpConfig,
  buildOtlpLogsPayload,
  buildOtlpTracesPayload,
  exportAuditRecords,
  maybeExportAuditRecord,
  readAuditFile,
  runCli,
};

if (require.main === module) {
  runCli().then((code) => { process.exitCode = code; });
}
