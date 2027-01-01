#!/usr/bin/env node
'use strict';

// Builds the account dashboard behind GET /v1/dashboard and, on the hosted service, builds it outside the web server.
//
// WHY: the dashboard parses the telemetry, funnel and feedback logs several times over. On 2026-12-23 the check that runs
// after each deploy loaded it twice, and each time thumbgate.ai answered nobody for 30 to 35 seconds (Railway "[stall]" log).
// Here one child process at a time builds it and callers that overlap share the answer; past a small queue they get "busy"
// (HTTP 503 with Retry-After; scripts/child-job.js). Tenants and local servers have small logs and build it in place.

const { resolveAnalyticsWindow } = require('./analytics-window');
const { getBillingSummary, getBillingSummaryLive } = require('./billing');
const { childJobEnabled, createChildJobRunner, isChildJob, resolveWarmCacheDir, runInChild, serveChildJob } = require('./child-job');
const { generateDashboard } = require('./dashboard');

// Stripe can take longer than a caller waits, so past this the summary is made from the local ledgers only.
const IN_PLACE_BILLING_WAIT_MS = 4000;
// A child holds nobody up, so there the wait covers the Stripe reads in scripts/billing.js: 6 seconds, then 5 for checkouts.
const CHILD_BILLING_WAIT_MS = 12000;

async function loadBillingSummary(analyticsWindow, waitMs) {
  const controller = new AbortController();
  let timer;
  try {
    const billingSummary = await Promise.race([
      getBillingSummaryLive(analyticsWindow, { signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('billing_summary_timeout')), waitMs);
        timer.unref?.();
      }),
    ]);
    return { billingSummary, billingSource: 'live' };
  } catch {
    // Without this the live summary would still be computed after the local one, for nobody.
    controller.abort();
    return { billingSummary: getBillingSummary(analyticsWindow), billingSource: 'local' };
  } finally {
    clearTimeout(timer);
  }
}

// request: { feedbackDir, window, timeZone, now, projectKey, day }, the window fields as the caller typed them. `day` is only
// there to tell requests apart: "today" asked after midnight must not share a job that started before it.
async function buildLiveDashboard({ feedbackDir, window, timeZone, now, projectKey }, { billingWaitMs = IN_PLACE_BILLING_WAIT_MS } = {}) {
  const analyticsWindow = resolveAnalyticsWindow({ window, timeZone, now });
  const override = Number(process.env.THUMBGATE_DASHBOARD_BILLING_TIMEOUT_MS);
  const waitMs = override > 0 ? override : billingWaitMs;
  return generateDashboard(feedbackDir, {
    analyticsWindow,
    projectKey,
    ...await loadBillingSummary(analyticsWindow, waitMs),
    humanOnly: true,
    authContext: { tier: 'pro' },
  });
}

const CHILD_FLAG = '--live-dashboard-child';
const DASHBOARD_WARM_TTL_MS = 30_000;
const DASHBOARD_WARM_SWR_MS = 30 * 60 * 1000;

function dashboardPersistKey(request) {
  if (!request || typeof request !== 'object') return JSON.stringify(request);
  const { storeExclusionHash } = require('./lesson-export');
  // Omit volatile `day` so a post-midnight deploy still finds the last persisted snapshot while warming today's build.
  return JSON.stringify({
    feedbackDir: request.feedbackDir || null,
    window: request.window ?? null,
    timeZone: request.timeZone ?? null,
    now: request.now ?? null,
    projectKey: request.projectKey ?? null,
    excludedHash: storeExclusionHash(process.env, request.feedbackDir || null),
  });
}

function createLiveDashboardRunner(overrides = {}) {
  const warmDir = (request) => resolveWarmCacheDir(request?.feedbackDir);
  const { storeExclusionHash } = require('./lesson-export');
  return createChildJobRunner({
    name: 'Live dashboard',
    code: 'LIVE_DASHBOARD_BUSY',
    childHeapMb: 3072, // as scripts/billing-summary-worker.js, whose computation is part of this one
    keyFor: (request) => (warmDir(request) ? JSON.stringify({ request, excludedHash: storeExclusionHash(process.env, request?.feedbackDir || null) }) : JSON.stringify(request)),
    ttlMs: (request) => (warmDir(request) ? DASHBOARD_WARM_TTL_MS : 0),
    staleWhileRevalidateMs: (request) => (warmDir(request) ? DASHBOARD_WARM_SWR_MS : 0),
    persistDir: warmDir,
    persistNamespace: 'dashboard',
    persistKeyFor: dashboardPersistKey,
    shouldPersist: (_request, value) => Boolean(value && typeof value === 'object' && value.operational),
    shouldReplacePersisted: (existing, next) => !(existing?.operational?.source === 'live' && next?.operational?.source !== 'live'),
    compute: (request, options) => runInChild(__filename, CHILD_FLAG, request, options),
    ...overrides,
  });
}

// Hosted deployments only. THUMBGATE_LIVE_DASHBOARD_WORKER=1 or 0 overrides.
function liveDashboardWorkerEnabled(env = process.env) {
  return childJobEnabled('THUMBGATE_LIVE_DASHBOARD_WORKER', env);
}

if (isChildJob(module, CHILD_FLAG)) serveChildJob((request) => buildLiveDashboard(request, { billingWaitMs: CHILD_BILLING_WAIT_MS }));

module.exports = { buildLiveDashboard, createLiveDashboardRunner, liveDashboardWorkerEnabled };
