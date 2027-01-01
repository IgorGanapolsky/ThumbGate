#!/usr/bin/env node
'use strict';

// Computes the numbers behind GET /v1/metrics/real and, on the hosted service, computes them outside the web server.
//
// WHY: the endpoint is public and parses the whole telemetry log. On 2026-12-22 each call held thumbgate.ai for 1 to 4
// seconds (Railway HTTP log), so every page a visitor opened meanwhile waited too. Here one child process at a time does
// it, callers that overlap share the answer, and the answer is reused for a minute, as the parsed log was before.
// Past a small queue callers get "busy" (HTTP 503 with Retry-After; scripts/child-job.js).

const fs = require('node:fs');
const path = require('node:path');
const { classifyVisitor } = require('./bot-detection');
const { summarizeAiAgentFunnel } = require('./ai-referrer');
const { summarizeActivationFunnel, summarizeFirstBlockEvents, summarizeInstallVersions, summarizePaidPath } = require('./activation-tracker');
const { readPilotRequests, summarizePilotRequests } = require('./pilot-request');
const { readTrafficWindow } = require('./owner-telemetry');
const { childJobEnabled, createChildJobRunner, isChildJob, resolveWarmCacheDir, runInChild, serveChildJob } = require('./child-job');

const CACHE_KEY = '_metricsRealCache';
const CACHE_TTL_MS = 60_000;

// Parsed entries are kept for a minute so a local server does not parse the log on every request.
function readEntries(feedbackDir) {
  const cached = global[CACHE_KEY];
  if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) return cached.entries;
  let entries = [];
  try {
    entries = fs.readFileSync(path.join(feedbackDir, 'telemetry-pings.jsonl'), 'utf8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { /* no telemetry yet, or unreadable: report zeros */ }
  global[CACHE_KEY] = { entries, ts: Date.now() };
  return entries;
}

function clearRealMetricsCache() {
  delete global[CACHE_KEY];
}

// The visitor numbers to quote: browsers that ran the page's script, apart from the rest. Same counter as the owner admin.
async function summarizePeople(feedbackDir) {
  const { traffic, weeks, usage, partial } = await readTrafficWindow({ feedbackDir, days: 30 });
  const pick = (visitors, activeInstalls) => ({
    people: visitors.browserConfirmedVisitors,
    unknown: Math.max(0, visitors.realVisitors - visitors.browserConfirmedVisitors),
    automated: visitors.botOrInternalVisitors,
    activeInstalls,
  });
  return {
    last7Days: pick(weeks.last7, usage.activeInstalls7d),
    last30Days: pick(traffic, usage.activeInstalls30d),
    partial: partial === true,
    definitions: {
      people: 'Visitors whose browser ran the page script and who are not flagged as bot, internal or test. The closest count of people; one person on two devices counts twice.',
      unknown: 'Visitors with no flag and no sign that a browser ran the page script. Mostly scripts and crawlers; can include people who block scripts.',
      automated: 'Visitors flagged as bot, internal or test.',
      activeInstalls: 'Installs that sent any CLI event, without owner and CI installs. Not a count of people.',
      partial: 'True when the telemetry log was too large to read back to the start of the window, so the counts are low.',
    },
  };
}

// request: { feedbackDir, paidOrders, currentVersion }. paidOrders is the server's own cached Stripe count, or null.
async function buildRealMetrics({ feedbackDir, paidOrders, currentVersion }) {
  const entries = readEntries(feedbackDir);
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

  const classified = entries.map(e => {
    if (e.visitorType) return e;
    // A CLI ping comes from node, not a browser, so an empty User-Agent says nothing about it;
    // UA classification would label every unclassified CLI event (e.g. first_block) a bot.
    // The CLI marks CI and owner installs itself; one that didn't is a real install.
    if ((e.clientType || e.client) === 'cli') return { ...e, visitorType: 'real_user' };
    const cls = classifyVisitor({ headers: { 'user-agent': e.userAgent || '' }, email: e.email || '' });
    return { ...e, visitorType: cls.type };
  });

  const recent = classified.filter(e => {
    const ts = e.timestamp || e.receivedAt;
    return ts && new Date(ts).getTime() > sevenDaysAgo;
  });

  const uniqueInstallIds = new Set(classified.filter(e => e.installId).map(e => e.installId));
  const recentInstallIds = new Set(recent.filter(e => e.installId).map(e => e.installId));

  const byEventType = {};
  classified.forEach(e => {
    const et = e.eventType || 'unknown';
    byEventType[et] = (byEventType[et] || 0) + 1;
  });

  const byVisitorType = {};
  classified.forEach(e => {
    const label = e.visitorType === 'real_user' ? 'unflagged' : e.visitorType;
    byVisitorType[label] = (byVisitorType[label] || 0) + 1;
  });

  // ---------------------------------------------------------------
  // Active user analytics: group by installId to distinguish real
  // users from bots/mirrors. "Active" = performed a meaningful CLI
  // action (capture, recall, search, gate-check, stats) — not just init.
  // ---------------------------------------------------------------
  // Only events that prove a human used the product beyond init.
  // cli_pro_view excluded: browsing the upgrade page is not "using" the product.
  // cli_gate_check excluded: runs as subprocess, never fires trackEvent().
  // cli_search excluded: event name doesn't exist in production telemetry.
  const ACTIVE_EVENTS = new Set([
    'cli_capture', 'cli_recall', 'cli_stats',
    'activation_first_rule_promoted',
    'first_blocked_tool_call',
    // What production CLIs actually send for the first gate firing.
    'first_block',
  ]);
  const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
  const last30 = classified.filter(e => {
    const ts = e.timestamp || e.receivedAt;
    return ts && new Date(ts).getTime() > thirtyDaysAgo;
  });

  // Per-install activity (all-time and recent windows)
  const activeInstalls7d = new Set();
  const activeInstalls30d = new Set();
  const allTimeActiveInstalls = new Set();
  const uniqueSessions7d = new Set();
  const uniqueSessions30d = new Set();

  for (const e of classified) {
    if (!e.installId) continue;
    const et = e.eventType || '';
    if (!ACTIVE_EVENTS.has(et)) continue;
    if (e.visitorType === 'bot' || e.visitorType === 'ci') continue;
    allTimeActiveInstalls.add(e.installId);
  }
  for (const e of recent) {
    if (!e.installId) continue;
    if (e.visitorType === 'bot' || e.visitorType === 'ci') continue;
    if (ACTIVE_EVENTS.has(e.eventType || '')) activeInstalls7d.add(e.installId);
    if (e.sessionId) uniqueSessions7d.add(e.sessionId);
  }
  for (const e of last30) {
    if (!e.installId) continue;
    if (e.visitorType === 'bot' || e.visitorType === 'ci') continue;
    if (ACTIVE_EVENTS.has(e.eventType || '')) activeInstalls30d.add(e.installId);
    if (e.sessionId) uniqueSessions30d.add(e.sessionId);
  }

  const pilotRequestRows = readPilotRequests(feedbackDir);
  return {
    people: await summarizePeople(feedbackDir),
    allTime: {
      total: classified.length,
      unflaggedEvents: classified.filter(e => e.visitorType === 'real_user').length,
      bots: classified.filter(e => e.visitorType === 'bot').length,
      owner: classified.filter(e => e.visitorType === 'owner').length,
      ci: classified.filter(e => e.visitorType === 'ci').length,
      uniqueInstalls: uniqueInstallIds.size,
      activeInstalls: allTimeActiveInstalls.size,
      firstBlockedToolCall: summarizeFirstBlockEvents(classified),
    },
    last30Days: {
      uniqueInstalls: new Set(last30.filter(e => e.installId).map(e => e.installId)).size,
      activeInstalls: activeInstalls30d.size,
      uniqueSessions: uniqueSessions30d.size,
      firstBlockedToolCall: summarizeFirstBlockEvents(last30),
      activationFunnel: summarizeActivationFunnel(last30),
      aiAgents: summarizeAiAgentFunnel(last30, paidOrders?.complete ? paidOrders.last30Days : null),
      paidPath: summarizePaidPath(last30, paidOrders && paidOrders.last30Days, paidOrders && paidOrders.complete, summarizePilotRequests(pilotRequestRows, 30)),
      installVersions: summarizeInstallVersions(last30, currentVersion),
    },
    last7Days: {
      total: recent.length,
      unflaggedEvents: recent.filter(e => e.visitorType === 'real_user').length,
      bots: recent.filter(e => e.visitorType === 'bot').length,
      owner: recent.filter(e => e.visitorType === 'owner').length,
      ci: recent.filter(e => e.visitorType === 'ci').length,
      uniqueInstalls: recentInstallIds.size,
      activeInstalls: activeInstalls7d.size,
      uniqueSessions: uniqueSessions7d.size,
      firstBlockedToolCall: summarizeFirstBlockEvents(recent),
      activationFunnel: summarizeActivationFunnel(recent),
      aiAgents: summarizeAiAgentFunnel(recent, paidOrders?.complete ? paidOrders.last7Days : null),
      paidPath: summarizePaidPath(recent, paidOrders && paidOrders.last7Days, paidOrders && paidOrders.complete, summarizePilotRequests(pilotRequestRows, 7)),
      installVersions: summarizeInstallVersions(recent, currentVersion),
    },
    byEventType,
    byVisitorType,
    definitions: {
      total: 'Telemetry events, not people.',
      unflaggedEvents: 'Events not matched to a known bot, CI or owner. Not a count of people: one visitor sends many events, and unrecognized bots are included.',
      uniqueInstalls: 'Distinct install ids, automated installs included. Not a count of people.',
    },
  };
}

const CHILD_FLAG = '--real-metrics-child';
const PAID_ORDERS_CHILD_FLAG = '--paid-orders-child';

function realMetricsCacheKey(request) {
  if (!request || typeof request !== 'object') return JSON.stringify(request);
  if (!request.paidOrders || typeof request.paidOrders !== 'object') return JSON.stringify(request);
  const paidOrders = { ...request.paidOrders };
  delete paidOrders.asOf;
  return JSON.stringify({ ...request, paidOrders });
}

function createRealMetricsRunner(overrides = {}) {
  return createChildJobRunner({
    name: 'Real metrics',
    code: 'REAL_METRICS_BUSY',
    ttlMs: CACHE_TTL_MS,
    keyFor: realMetricsCacheKey,
    persistDir: (request) => resolveWarmCacheDir(request?.feedbackDir),
    persistNamespace: 'metrics-real',
    persistKeyFor: (request) => JSON.stringify({ feedbackDir: request?.feedbackDir || null, currentVersion: request?.currentVersion || null }),
    maxPersistedEntries: 8,
    shouldPersist: (_request, value) => Boolean(value && typeof value === 'object' && value.allTime),
    compute: (request, options) => runInChild(__filename, CHILD_FLAG, request, options),
    ...overrides,
  });
}

// The paid-order count of the same endpoint, counted in a child and kept here as long as scripts/billing.js keeps its own: 10
// minutes, or one when Stripe could not be read. A worse or failed count never replaces a better one.
const PAID_ORDERS_KEPT_MS = 10 * 60 * 1000;

function createPaidOrdersReader({ now = Date.now, staleWhileRevalidateMs = 0, ...overrides } = {}) {
  const runner = createChildJobRunner({
    name: 'Paid orders',
    code: 'PAID_ORDERS_BUSY',
    compute: (request, options) => runInChild(__filename, PAID_ORDERS_CHILD_FLAG, request, options),
    now,
    ...overrides,
  });
  let kept = null;
  let until = 0;
  let refreshing = null;
  function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      let count;
      try {
        count = await runner.get({});
      } catch (error) {
        if (kept) return kept;
        throw error;
      }
      const degraded = count.basis === 'ledger_only';
      const better = Boolean(kept && kept.basis !== 'ledger_only');
      // A partial read that lost orders (a failed invoice list) must not lower a count already read.
      const lower = better && count.basis === 'stripe_partial' && count.allTime < kept.allTime;
      if (!(better && (degraded || lower))) kept = count;
      until = now() + (degraded || lower ? CACHE_TTL_MS : PAID_ORDERS_KEPT_MS);
      return kept;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  return async function readPaidOrders() {
    const at = now();
    if (kept && at < until) return kept;
    if (kept && staleWhileRevalidateMs > 0 && at < until + staleWhileRevalidateMs) {
      refresh().catch(() => {});
      return kept;
    }
    return refresh();
  };
}

// Hosted deployments only. THUMBGATE_REAL_METRICS_WORKER=1 or 0 overrides.
function realMetricsWorkerEnabled(env = process.env) {
  return childJobEnabled('THUMBGATE_REAL_METRICS_WORKER', env);
}

if (isChildJob(module, CHILD_FLAG)) serveChildJob(buildRealMetrics);
if (isChildJob(module, PAID_ORDERS_CHILD_FLAG)) serveChildJob(() => require('./billing').countStripeVerifiedPaidOrdersLive());

module.exports = { buildRealMetrics, clearRealMetricsCache, createPaidOrdersReader, createRealMetricsRunner, realMetricsWorkerEnabled };
