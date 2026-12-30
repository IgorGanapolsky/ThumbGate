'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { redactSecrets } = require('./secret-redaction');

const CLIENT_NAME = 'thumbgate-sentry/1.0';
const MAX_IN_FLIGHT = 16;
const REQUEST_TIMEOUT_MS = 2500;
const ALWAYS_TRACE_PREFIXES = ['/health', '/pricing', '/checkout', '/v1/billing', '/api/billing', '/webhook'];

let inFlight = 0;

function parseDsn(rawDsn) {
  const dsn = String(rawDsn || '').trim();
  if (!dsn) return null;
  try {
    const parsed = new URL(dsn);
    if (parsed.protocol !== 'https:') return null;
    const publicKey = parsed.username;
    const projectId = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (!publicKey || !projectId || !/^\d+$/.test(projectId)) return null;
    if (!/(^|\.)sentry\.io$/i.test(parsed.hostname)) return null;
    return {
      dsn,
      publicKey,
      projectId,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 443,
      envelopePath: `/api/${projectId}/envelope/`,
    };
  } catch {
    return null;
  }
}

function resolveRelease(env = process.env, fallbackVersion = '') {
  const sha = String(env.THUMBGATE_BUILD_SHA || env.RAILWAY_GIT_COMMIT_SHA || '').trim();
  if (sha) return sha;
  const ver = String(fallbackVersion || '').trim();
  return ver ? `thumbgate@${ver}` : undefined;
}

function parseSampleRate(env = process.env) {
  const raw = env.SENTRY_TRACES_SAMPLE_RATE;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0.25;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0.25;
  return Math.max(0, Math.min(1, num));
}

function sanitizeText(value, maxLen = 500) {
  const str = String(value == null ? '' : value);
  return redactSecrets(str).slice(0, maxLen);
}

function normalizeRoutePath(pathname) {
  return String(pathname || '/')
    .split('?')[0]
    .replace(/\/[0-9a-f]{8,}/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:num')
    .slice(0, 160);
}

function parseStackFrames(stack) {
  const lines = String(stack || '').split('\n').slice(1, 25);
  const frames = [];
  for (const line of lines) {
    const match = line.match(/at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/);
    if (!match) continue;
    frames.push({
      function: sanitizeText(match[1] || '<anonymous>', 120),
      filename: sanitizeText(match[2], 200),
      lineno: Number(match[3]) || 0,
      colno: Number(match[4]) || 0,
      in_app: !match[2].includes('node_modules') && !match[2].startsWith('node:'),
    });
  }
  return frames.reverse();
}

function hexId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function buildEnvelope(dsnInfo, itemType, payload, eventId = hexId(16)) {
  const envelopeHeader = {
    event_id: eventId,
    sent_at: new Date().toISOString(),
    dsn: dsnInfo.dsn,
    sdk: { name: 'thumbgate.node', version: '1.0.0' },
  };
  const bodyStr = JSON.stringify(payload);
  const itemHeader = {
    type: itemType,
    content_type: 'application/json',
    length: Buffer.byteLength(bodyStr, 'utf8'),
  };
  return `${JSON.stringify(envelopeHeader)}\n${JSON.stringify(itemHeader)}\n${bodyStr}\n`;
}

function sendEnvelope(dsnInfo, body, transport) {
  if (!dsnInfo || !body) return false;
  if (typeof transport === 'function') {
    transport({ dsnInfo, body });
    return true;
  }
  if (inFlight >= MAX_IN_FLIGHT) return false;
  inFlight += 1;
  try {
    const req = https.request({
      protocol: 'https:',
      hostname: dsnInfo.hostname,
      port: dsnInfo.port,
      path: dsnInfo.envelopePath,
      method: 'POST',
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${dsnInfo.publicKey}, sentry_client=${CLIENT_NAME}`,
      },
    }, (res) => {
      res.resume();
    });
    const done = () => {
      inFlight = Math.max(0, inFlight - 1);
    };
    req.on('close', done);
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
    req.end(body);
    return true;
  } catch {
    inFlight = Math.max(0, inFlight - 1);
    return false;
  }
}

function shouldSampleTransaction(pathname, statusCode, sampleRate, randomFn = Math.random) {
  if (statusCode >= 500) return true;
  if (ALWAYS_TRACE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true;
  }
  if (sampleRate <= 0) return false;
  if (sampleRate >= 1) return true;
  return randomFn() < sampleRate;
}

function createSentryClient({
  env = process.env,
  releaseVersion = '',
  transport = null,
  randomFn = Math.random,
} = {}) {
  const dsnInfo = parseDsn(env.SENTRY_DSN);
  const environment = String(env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'production').trim();
  const release = resolveRelease(env, releaseVersion);
  const sampleRate = parseSampleRate(env);

  function captureException(error, { tags = {}, extra = {}, level = 'error' } = {}) {
    if (!dsnInfo) return false;
    const err = error instanceof Error ? error : new Error(String(error || 'Unknown error'));
    const eventId = hexId(16);
    const payload = {
      event_id: eventId,
      timestamp: Date.now() / 1000,
      platform: 'node',
      level,
      environment,
      ...(release ? { release } : {}),
      server_name: 'thumbgate-api',
      tags: { runtime: 'node', ...tags },
      extra: Object.fromEntries(
        Object.entries(extra || {}).map(([k, v]) => [k, sanitizeText(v, 300)]),
      ),
      exception: {
        values: [{
          type: sanitizeText(err.name || 'Error', 80),
          value: sanitizeText(err.message || 'Unhandled error', 500),
          stacktrace: { frames: parseStackFrames(err.stack) },
        }],
      },
    };
    return sendEnvelope(dsnInfo, buildEnvelope(dsnInfo, 'event', payload, eventId), transport);
  }

  function captureMessage(message, { tags = {}, level = 'error' } = {}) {
    if (!dsnInfo) return false;
    const eventId = hexId(16);
    const payload = {
      event_id: eventId,
      timestamp: Date.now() / 1000,
      platform: 'node',
      level,
      environment,
      ...(release ? { release } : {}),
      server_name: 'thumbgate-api',
      tags: { runtime: 'node', ...tags },
      message: { formatted: sanitizeText(message, 400) },
    };
    return sendEnvelope(dsnInfo, buildEnvelope(dsnInfo, 'event', payload, eventId), transport);
  }

  function recordHttpTransaction({
    method = 'GET',
    pathname = '/',
    category = 'page',
    statusCode = 200,
    startedAtSec = Date.now() / 1000,
    durationMs = 0,
  } = {}) {
    if (!dsnInfo) return false;
    const cleanPath = normalizeRoutePath(pathname);
    if (!shouldSampleTransaction(cleanPath, statusCode, sampleRate, randomFn)) return false;
    const eventId = hexId(16);
    const traceId = hexId(16);
    const spanId = hexId(8);
    const endSec = startedAtSec + Math.max(0.001, Number(durationMs || 0) / 1000);
    const status = statusCode >= 500 ? 'internal_error' : statusCode >= 400 ? 'invalid_argument' : 'ok';
    const payload = {
      event_id: eventId,
      type: 'transaction',
      transaction: `${String(method).toUpperCase()} ${cleanPath}`,
      start_timestamp: startedAtSec,
      timestamp: endSec,
      platform: 'node',
      environment,
      ...(release ? { release } : {}),
      contexts: {
        trace: {
          trace_id: traceId,
          span_id: spanId,
          op: 'http.server',
          status,
          data: {
            'http.method': String(method).toUpperCase(),
            'http.response.status_code': Number(statusCode) || 200,
            'http.route': cleanPath,
          },
        },
      },
      tags: {
        category: String(category || 'page'),
        'http.status_code': String(statusCode),
      },
      spans: [],
    };
    return sendEnvelope(dsnInfo, buildEnvelope(dsnInfo, 'transaction', payload, eventId), transport);
  }

  return {
    enabled: Boolean(dsnInfo),
    environment,
    release,
    sampleRate,
    captureException,
    captureMessage,
    recordHttpTransaction,
  };
}

module.exports = {
  parseDsn,
  resolveRelease,
  parseSampleRate,
  normalizeRoutePath,
  shouldSampleTransaction,
  buildEnvelope,
  createSentryClient,
};
