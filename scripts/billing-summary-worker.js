#!/usr/bin/env node
'use strict';

// Runs the hosted billing summary outside the web server's process.
//
// WHY: on 2026-12-21 thumbgate.ai crashed and restarted 15 times in four hours. GET /v1/billing/summary parses
// the hosted telemetry and funnel ledgers synchronously, so one call froze every page for 20 to 90 seconds,
// and a few overlapping calls ended the process. Timeouts cannot help inside that process: a frozen event
// loop fires no timers. Here one child process at a time computes the summary; callers share its answer,
// wait a bounded time, and get "busy" (HTTP 503 with Retry-After) instead of taking the site down.
//
// The numbers are the ones scripts/billing.js computes. Only where and how often they are computed changes.
// Design: docs/designs/2026-12-21-billing-summary-worker.md

const { fork } = require('node:child_process');

const DEFAULTS = Object.freeze({
  ttlMs: 2 * 60 * 1000, // a complete summary is reused this long
  partialTtlMs: 60 * 1000, // a summary whose Stripe read was incomplete; longer than Retry-After, so a retry finds it
  failureCooldownMs: 30 * 1000, // after a failed job, its windows are refused this long instead of starting a new child
  waitMs: 40 * 1000, // below the 45 s timeout of scripts/revenue-status.js
  jobTimeoutMs: 120 * 1000, // the child is killed after this
  maxQueuedJobs: 2, // jobs waiting behind the running one
  maxCachedWindows: 32,
  childHeapMb: 3072,
});

function busyError(message, retryAfterSeconds = 30) {
  return Object.assign(new Error(message), { code: 'BILLING_SUMMARY_BUSY', statusCode: 503, retryAfterSeconds });
}

// Computes { window: summary } in a child process. Rejects when the child fails, never throws into the server.
function computeInChild(optionsByWindow, { timeoutMs = DEFAULTS.jobTimeoutMs, heapMb = DEFAULTS.childHeapMb, modulePath = __filename } = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(modulePath, ['--billing-summary-child'], {
      execArgv: [`--max-old-space-size=${heapMb}`],
      env: process.env,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    let settled = false;
    const killOnExit = () => child.kill('SIGKILL');
    process.once('exit', killOnExit);
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', killOnExit);
      child.kill('SIGKILL');
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`billing summary child exceeded ${timeoutMs} ms`)), timeoutMs);
    child.once('error', (error) => finish(reject, error));
    child.once('exit', (code, signal) => finish(reject, new Error(`billing summary child ended without a result (${signal || code})`)));
    child.once('message', (message) => {
      if (message?.summaries) finish(resolve, message.summaries);
      else finish(reject, new Error(message?.error || 'billing summary child failed'));
    });
    child.send({ optionsByWindow }, (error) => { if (error) finish(reject, error); });
  });
}

function stripeReadsComplete(summary) {
  if (summary.reconciliation?.complete === false) return false;
  return !['partial', 'unavailable'].includes(summary.checkoutSessionDepth?.lookupStatus);
}

function createBillingSummaryRunner(overrides = {}) {
  const settings = { ...DEFAULTS, compute: computeInChild, now: Date.now, ...overrides };
  const cache = new Map(); // window key -> { value, expiresAt }
  const pending = new Map(); // window key -> promise of the job that covers it
  const failedUntil = new Map(); // window key -> time before which a failed job is not repeated
  let queuedJobs = 0;
  let tail = Promise.resolve();

  function store(key, value) {
    // A failed summary (buildBillingSummaryFailure) is returned to its callers but never reused.
    if (!value || value.error) return;
    cache.delete(key);
    while (cache.size >= settings.maxCachedWindows) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expiresAt: settings.now() + (stripeReadsComplete(value) ? settings.ttlMs : settings.partialTtlMs) });
  }

  function startJob(missing) {
    const now = settings.now();
    for (const [key, until] of failedUntil) if (until <= now) failedUntil.delete(key);
    if (missing.some(({ key }) => failedUntil.has(key))) throw busyError('Billing summary could not be computed. Try again shortly.');
    // One runs, maxQueuedJobs wait; anything past that is told to come back.
    if (queuedJobs > settings.maxQueuedJobs) throw busyError('Billing summary is busy. Try again shortly.');
    queuedJobs += 1;
    const job = tail.then(() => settings.compute(Object.fromEntries(missing.map(({ key, options }) => [key, options])), {
      timeoutMs: settings.jobTimeoutMs,
      heapMb: settings.childHeapMb,
    })).then((values) => {
      for (const { key } of missing) store(key, values[key]);
      return values;
    }).catch((error) => {
      // Logged here, once, because the callers may all have given up by now.
      console.error('[billing-summary] worker failed:', error?.message || error);
      for (const { key } of missing) failedUntil.set(key, settings.now() + settings.failureCooldownMs);
      throw error;
    }).finally(() => {
      queuedJobs -= 1;
      for (const { key } of missing) pending.delete(key);
    });
    tail = job.catch(() => {});
    for (const { key } of missing) pending.set(key, job);
    return job;
  }

  async function get(optionsByWindow, scopeKey = '') {
    const wanted = Object.entries(optionsByWindow || {}).map(([name, options]) => ({
      name, options, key: JSON.stringify([options?.window || name, scopeKey]),
    }));
    const result = {};
    const waits = [];
    const missing = [];
    for (const entry of wanted) {
      const hit = cache.get(entry.key);
      if (hit && hit.expiresAt > settings.now()) result[entry.name] = hit.value;
      else if (pending.has(entry.key)) waits.push({ entries: [entry], job: pending.get(entry.key) });
      else missing.push(entry);
    }
    if (missing.length) waits.push({ entries: missing, job: startJob(missing) });
    if (!waits.length) return result;

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(busyError('Billing summary is still being computed. Try again shortly.')), settings.waitMs);
      timer.unref?.();
    });
    try {
      // A caller that gives up leaves the job running, so the next caller finds the answer ready.
      const settled = await Promise.race([Promise.all(waits.map(({ job }) => job)), timeout]);
      waits.forEach(({ entries }, index) => {
        for (const { name, key } of entries) result[name] = settled[index][key];
      });
      return result;
    } catch (error) {
      if (error?.code === 'BILLING_SUMMARY_BUSY') throw error;
      throw busyError('Billing summary could not be computed. Try again shortly.');
    } finally {
      clearTimeout(timer);
    }
  }

  return { get };
}

// Everything besides the window that changes the numbers. The resolved options also carry the current time, so they
// cannot be the key themselves (no two requests would ever match); the local date keeps "today" right after midnight.
function billingSummaryScopeKey(options, explicitNow) {
  return JSON.stringify([options.timeZone, options.endLocalDate, explicitNow || null]);
}

// Hosted deployments only (Railway sets RAILWAY_ENVIRONMENT). THUMBGATE_BILLING_SUMMARY_WORKER=1 or 0 overrides.
function billingSummaryWorkerEnabled(env = process.env) {
  if (env.THUMBGATE_BILLING_SUMMARY_WORKER === '1') return true;
  if (env.THUMBGATE_BILLING_SUMMARY_WORKER === '0') return false;
  return Boolean(env.RAILWAY_ENVIRONMENT) && !env.NODE_TEST_CONTEXT;
}

function runChild() {
  // The server went away: stop at the next turn of the event loop instead of finishing work nobody reads.
  process.once('disconnect', () => process.exit(1));
  process.once('message', async ({ optionsByWindow }) => {
    let reply;
    try {
      reply = { summaries: await require('./billing').getBillingSummariesLive(optionsByWindow) };
    } catch (error) {
      reply = { error: error?.message || String(error) };
    }
    process.send(reply, () => process.exit(reply.summaries ? 0 : 1));
  });
}

if (require.main === module && process.argv.includes('--billing-summary-child') && process.send) runChild();

module.exports = { billingSummaryScopeKey, billingSummaryWorkerEnabled, computeInChild, createBillingSummaryRunner };
