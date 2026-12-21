'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-billing-summary-worker-'));
const KEY = 'tg_operator_worker_test';
const ENV = {
  HOME: tmpDir,
  USERPROFILE: tmpDir,
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_API_KEY: 'tg_admin_worker_test',
  THUMBGATE_OPERATOR_KEY: KEY,
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpDir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpDir, 'revenue-events.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(tmpDir, 'local-checkout-sessions.json'),
  THUMBGATE_PROOF_DIR: tmpDir,
  STRIPE_SECRET_KEY: '',
  STRIPE_PRICE_ID: '',
  THUMBGATE_BILLING_SUMMARY_WORKER: '1',
};
const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const { billingSummaryScopeKey, billingSummaryWorkerEnabled, computeInChild, createBillingSummaryRunner } = require('../scripts/billing-summary-worker');

const summaryFor = (options, n) => ({ window: options.window, n, reconciliation: { complete: true } });
const ask = (...windows) => Object.fromEntries(windows.map((window) => [window, { window }]));

// A compute() the test releases by hand, so overlap is exact instead of timed.
function heldCompute() {
  const calls = [];
  const compute = (optionsByWindow) => new Promise((resolve, reject) => {
    const n = calls.length + 1;
    calls.push({
      windows: Object.values(optionsByWindow).map((options) => options.window),
      release: () => resolve(Object.fromEntries(Object.entries(optionsByWindow).map(([key, options]) => [key, summaryFor(options, n)]))),
      fail: (error) => reject(error),
    });
  });
  return { calls, compute };
}
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('billing summary runner', () => {
  it('shares one computation between overlapping callers and reuses it until it expires', async () => {
    let clock = 0;
    const { calls, compute } = heldCompute();
    const runner = createBillingSummaryRunner({ compute, now: () => clock, ttlMs: 1000 });
    const callers = Array.from({ length: 10 }, () => runner.get(ask('today', '30d', 'lifetime'), 'UTC|'));
    const single = runner.get({ summary: { window: '30d' } }, 'UTC|');
    await turn();
    assert.equal(calls.length, 1);
    calls[0].release();
    for (const result of await Promise.all(callers)) assert.equal(result.lifetime.n, 1);
    assert.equal((await single).summary.window, '30d');

    clock = 999;
    assert.equal((await runner.get(ask('today'), 'UTC|')).today.n, 1);
    assert.equal(calls.length, 1);

    clock = 1000;
    const refreshed = runner.get(ask('today'), 'UTC|');
    await turn();
    calls[1].release();
    assert.equal((await refreshed).today.n, 2);
  });

  it('never shares an answer across time zones or an explicit now', async () => {
    const { calls, compute } = heldCompute();
    const runner = createBillingSummaryRunner({ compute });
    const utc = runner.get(ask('today'), 'UTC|');
    const eastern = runner.get(ask('today'), 'America/New_York|');
    await turn();
    calls[0].release();
    assert.equal((await utc).today.n, 1);
    await turn();
    calls[1].release();
    assert.equal((await eastern).today.n, 2);
  });

  it('runs one job at a time and turns extra callers away with a retry hint', async () => {
    const { calls, compute } = heldCompute();
    const runner = createBillingSummaryRunner({ compute, maxQueuedJobs: 1 });
    const first = runner.get(ask('today'), 'a');
    const second = runner.get(ask('today'), 'b');
    await assert.rejects(runner.get(ask('today'), 'c'), (error) => error.statusCode === 503 && error.retryAfterSeconds > 0);
    await turn();
    assert.equal(calls.length, 1, 'the second job waits for the first');
    calls[0].release();
    await first;
    await turn();
    assert.equal(calls.length, 2);
    calls[1].release();
    await second;
    const third = runner.get(ask('today'), 'c');
    await turn();
    calls[2].release();
    assert.equal((await third).today.n, 3, 'capacity is released');
  });

  it('answers busy after the wait limit, then serves the finished result', async () => {
    const { calls, compute } = heldCompute();
    const runner = createBillingSummaryRunner({ compute, waitMs: 20 });
    // The wait timer is unref'd in the server; keep this process alive while it runs.
    const keepAlive = setInterval(() => {}, 5);
    try {
      await assert.rejects(runner.get(ask('30d')), { code: 'BILLING_SUMMARY_BUSY' });
    } finally {
      clearInterval(keepAlive);
    }
    calls[0].release();
    await turn();
    assert.equal((await runner.get(ask('30d')))['30d'].n, 1);
    assert.equal(calls.length, 1);
  });

  it('logs a job that fails after its callers gave up, once', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { calls, compute } = heldCompute();
    const runner = createBillingSummaryRunner({ compute, waitMs: 10 });
    const keepAlive = setInterval(() => {}, 5);
    try {
      await Promise.all([1, 2].map(() => assert.rejects(runner.get(ask('30d')), { code: 'BILLING_SUMMARY_BUSY' })));
    } finally {
      clearInterval(keepAlive);
    }
    calls[0].fail(new Error('exceeded 120000 ms'));
    await turn();
    assert.equal(logged.mock.callCount(), 1);
    assert.match(logged.mock.calls[0].arguments.join(' '), /exceeded 120000 ms/);
  });

  it('keeps partial answers briefly, never keeps failures, and cools down after a failed job', async () => {
    let clock = 0;
    let next = { n: 1, reconciliation: { complete: false } };
    let calls = 0;
    const compute = async (options) => {
      calls += 1;
      if (next instanceof Error) throw next;
      return Object.fromEntries(Object.keys(options).map((key) => [key, next]));
    };
    const runner = createBillingSummaryRunner({ compute, now: () => clock, ttlMs: 1000, partialTtlMs: 100, failureCooldownMs: 50 });
    await runner.get(ask('today'));
    clock = 100;
    next = { error: 'billing_summary_error' };
    assert.equal((await runner.get(ask('today'))).today.error, 'billing_summary_error');
    next = new Error('child died');
    await assert.rejects(runner.get(ask('today')), { statusCode: 503 });
    next = { n: 4 };
    await assert.rejects(runner.get(ask('today')), { statusCode: 503 });
    assert.equal(calls, 3, 'a failed job is not repeated during the cooldown');
    clock = 150;
    assert.equal((await runner.get(ask('today'))).today.n, 4);

    clock = 2000;
    next = { n: 5, checkoutSessionDepth: { lookupStatus: 'partial' } };
    await runner.get(ask('today'));
    clock = 2100;
    next = { n: 6 };
    assert.equal((await runner.get(ask('today'))).today.n, 6, 'a partial checkout lookup is also kept only briefly');
  });

  it('gives each time zone, local date and explicit now its own key, but not each request', () => {
    const { resolveAnalyticsWindow } = require('../scripts/analytics-window');
    const key = (now, timeZone = 'America/New_York', explicit) => billingSummaryScopeKey(resolveAnalyticsWindow({ window: 'today', timeZone, now }), explicit);
    const beforeMidnight = '2026-12-22T04:59:30.000Z';
    assert.equal(key(beforeMidnight), key('2026-12-22T04:58:00.000Z'));
    assert.notEqual(key(beforeMidnight), key('2026-12-22T05:00:30.000Z'), 'today changes at local midnight');
    assert.notEqual(key(beforeMidnight), key(beforeMidnight, 'America/Chicago'));
    assert.notEqual(key(beforeMidnight), key(beforeMidnight, 'America/New_York', beforeMidnight));
  });

  it('is on for the hosted service only, with an override both ways', () => {
    assert.equal(billingSummaryWorkerEnabled({}), false);
    assert.equal(billingSummaryWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production' }), true);
    assert.equal(billingSummaryWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', NODE_TEST_CONTEXT: 'child' }), false);
    assert.equal(billingSummaryWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', THUMBGATE_BILLING_SUMMARY_WORKER: '0' }), false);
    assert.equal(billingSummaryWorkerEnabled({ THUMBGATE_BILLING_SUMMARY_WORKER: '1' }), true);
  });
});

describe('billing summary child process', () => {
  const fixture = (name, body) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('kills a child that hangs', async () => {
    await assert.rejects(computeInChild(ask('today'), { modulePath: fixture('hang.js', 'setInterval(() => {}, 1000);'), timeoutMs: 300 }), /exceeded 300 ms/);
  });

  it('reports a child that runs out of memory instead of crashing with it', async () => {
    const modulePath = fixture('oom.js', 'process.stderr.write = () => true; const hold = []; for (;;) hold.push(new Array(1e6).fill(Math.random()));');
    await assert.rejects(computeInChild(ask('today'), { modulePath, heapMb: 32 }), /ended without a result/);
  });
});

describe('GET /v1/billing/summary with the worker on', () => {
  let handle;
  let origin;
  const get = (query, key = KEY) => fetch(`${origin}/v1/billing/summary${query}`, { headers: { authorization: `Bearer ${key}` } });

  before(async () => {
    const now = Date.now();
    const pings = [];
    for (let i = 0; i < 30000; i += 1) {
      pings.push(JSON.stringify({
        receivedAt: new Date(now - i * 1000).toISOString(), eventType: 'page_view', clientType: 'web', page: '/pricing',
        visitorId: `v${i % 900}`, sessionId: `s${i % 1200}`, utmSource: 'reddit', userAgent: 'Mozilla/5.0 (Macintosh)', seq: i,
      }));
    }
    fs.writeFileSync(path.join(tmpDir, 'telemetry-pings.jsonl'), `${pings.join('\n')}\n`);
    fs.writeFileSync(ENV._TEST_FUNNEL_LEDGER_PATH, `${JSON.stringify({ timestamp: new Date(now).toISOString(), stage: 'acquisition', event: 'checkout_session_created', evidence: 'cs_test_1', metadata: {} })}\n`);
    handle = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
  });

  after(() => { handle?.server.close(); });

  it('keeps answering /health while eight callers wait for one computation', async () => {
    const started = Date.now();
    const callers = Array.from({ length: 8 }, () => get('?window=all&timezone=UTC'));
    let slowestHealth = 0;
    let probes = 0;
    let done = false;
    const all = Promise.all(callers).finally(() => { done = true; });
    while (!done) {
      const at = Date.now();
      assert.equal((await fetch(`${origin}/health`)).status, 200);
      slowestHealth = Math.max(slowestHealth, Date.now() - at);
      probes += 1;
      await sleep(10);
    }
    const responses = await all;
    const elapsed = Date.now() - started;
    const bodies = await Promise.all(responses.map((res) => res.json()));
    assert.deepEqual(responses.map((res) => res.status), Array(8).fill(200));
    assert.equal(new Set(bodies.map((body) => body.summaries.lifetime.generatedAt)).size, 1, 'all callers share one computation');
    assert.ok(probes >= 3, `expected health probes during the computation, got ${probes} in ${elapsed} ms`);
    assert.ok(slowestHealth < elapsed / 2, `/health took ${slowestHealth} ms of a ${elapsed} ms computation`);
  });

  it('returns the same numbers as the in-process computation', async () => {
    const query = `?window=30d&timezone=UTC&now=${encodeURIComponent(new Date().toISOString())}`;
    const isolated = await (await get(query)).json();
    process.env.THUMBGATE_BILLING_SUMMARY_WORKER = '0';
    let inProcess;
    try {
      inProcess = await (await get(query)).json();
    } finally {
      process.env.THUMBGATE_BILLING_SUMMARY_WORKER = '1';
    }
    delete isolated.generatedAt;
    delete inProcess.generatedAt;
    assert.equal(isolated.window.window, '30d');
    assert.ok(Object.keys(isolated.trafficMetrics).length > 0);
    assert.deepEqual(isolated, inProcess);
  });

  it('still requires a key and still rejects a bad window', async () => {
    assert.equal((await get('?window=30d', 'wrong')).status, 401);
    assert.equal((await get('?window=bad-window')).status, 400);
  });
});
