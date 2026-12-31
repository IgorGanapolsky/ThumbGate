'use strict';

const assert = require('node:assert/strict');
const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-metrics-real-worker-'));
const ENV = {
  HOME: tmpDir,
  USERPROFILE: tmpDir,
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_API_KEY: 'tg_admin_metrics_real_worker_test',
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  THUMBGATE_PROOF_DIR: tmpDir,
  STRIPE_SECRET_KEY: '',
  THUMBGATE_REAL_METRICS_WORKER: '1',
};
const savedEnv = Object.fromEntries([...Object.keys(ENV), 'NODE_OPTIONS'].map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const { clearRealMetricsCache, createPaidOrdersReader, createRealMetricsRunner, realMetricsWorkerEnabled } = require('../scripts/metrics-real');
const { runInChild } = require('../scripts/child-job');
const { startStallLog } = require('../scripts/ops-log');

const restore = (key) => { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; };
after(() => {
  Object.keys(savedEnv).forEach(restore);
  clearRealMetricsCache();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('real metrics runner', () => {
  const request = { feedbackDir: '/data', paidOrders: null, currentVersion: '1.0.0' };

  it('reuses an answer for a minute, and builds a new one after that or once the data changed', async () => {
    let clock = 0;
    let calls = 0;
    const runner = createRealMetricsRunner({ now: () => clock, compute: async () => { calls += 1; return calls; } });
    assert.deepEqual(await Promise.all([runner.get(request), runner.get(request)]), [1, 1]);
    clock = 59_999;
    assert.equal(await runner.get(request), 1);
    assert.equal(await runner.get({ ...request, paidOrders: { allTime: 1 } }), 2, 'new paid order counts are not answered from the old result');
    clock = 60_000;
    assert.equal(await runner.get(request), 3);
    runner.clear();
    assert.equal(await runner.get(request), 4);
  });

  it('does not hand a job that started before the data changed to a later caller', async () => {
    const jobs = [];
    const runner = createRealMetricsRunner({ compute: () => new Promise((resolve) => { jobs.push(resolve); }) });
    const early = runner.get(request);
    await sleep(0);
    runner.clear();
    const late = runner.get(request);
    jobs[0]('before');
    assert.equal(await early, 'before');
    await sleep(0);
    jobs[1]('after');
    assert.equal(await late, 'after');
    assert.equal(await runner.get(request), 'after');
  });

  it('keeps its limits however often the data changes', async (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = 0;
    const jobs = [];
    const runner = createRealMetricsRunner({ now: () => clock, compute: () => new Promise((resolve, reject) => { jobs.push({ resolve, reject }); }) });
    const callers = [runner.get(request)];
    for (let i = 0; i < 10; i += 1) {
      await sleep(0);
      runner.clear();
      callers.push(runner.get(request));
    }
    assert.equal(jobs.length, 1, 'one job runs at a time');
    jobs[0].resolve('old');
    await sleep(0);
    jobs[1].reject(new Error('out of memory'));
    const answers = await Promise.allSettled(callers);
    assert.equal(jobs.length, 2, 'the ten later callers share the one waiting job');
    assert.equal(answers[0].value, 'old');
    assert.ok(answers.slice(1).every((answer) => answer.reason?.code === 'REAL_METRICS_BUSY'));
    runner.clear();
    await assert.rejects(runner.get(request), { code: 'REAL_METRICS_BUSY' }, 'a change does not cancel the pause after a failure');
    assert.equal(jobs.length, 2);
    clock = 60_000;
    const later = runner.get(request);
    await sleep(0);
    jobs[2].resolve('new');
    assert.equal(await later, 'new');
  });

  it('is on for the hosted service only, with an override both ways', () => {
    assert.equal(realMetricsWorkerEnabled({}), false);
    assert.equal(realMetricsWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production' }), true);
    assert.equal(realMetricsWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', NODE_TEST_CONTEXT: 'child' }), false);
    assert.equal(realMetricsWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', THUMBGATE_REAL_METRICS_WORKER: '0' }), false);
    assert.equal(realMetricsWorkerEnabled({ THUMBGATE_REAL_METRICS_WORKER: '1' }), true);
  });

  it('serves a stale answer immediately while refreshing once in the background when staleWhileRevalidateMs is set', async () => {
    let clock = 0;
    const jobs = [];
    const runner = createRealMetricsRunner({
      now: () => clock,
      staleWhileRevalidateMs: 30 * 60 * 1000,
      compute: () => new Promise((resolve) => { jobs.push(resolve); }),
    });
    const first = runner.get(request);
    await sleep(0);
    assert.equal(jobs.length, 1);
    jobs[0]('v1');
    assert.equal(await first, 'v1');

    // Past 1m TTL but inside 30m SWR window: returns v1 immediately and starts ONE background refresh.
    clock = 12 * 60 * 1000;
    assert.equal(await runner.get(request), 'v1');
    assert.equal(await runner.get(request), 'v1');
    await sleep(0);
    assert.equal(jobs.length, 2, 'concurrent stale reads share one background refresh');

    // Once background refresh finishes, subsequent reads get v2 immediately.
    jobs[1]('v2');
    await sleep(0);
    assert.equal(await runner.get(request), 'v2');

    // Past TTL + SWR window: waits for fresh value.
    clock += 32 * 60 * 1000;
    const expired = runner.get(request);
    await sleep(0);
    assert.equal(jobs.length, 3);
    jobs[2]('v3');
    assert.equal(await expired, 'v3');
  });

  it('serves stale paid orders immediately while refreshing in the background when staleWhileRevalidateMs is set', async () => {
    const MINUTE = 60_000;
    let clock = 0;
    const jobs = [];
    const read = createPaidOrdersReader({
      now: () => clock,
      staleWhileRevalidateMs: 60 * MINUTE,
      compute: () => new Promise((resolve) => { jobs.push(resolve); }),
    });
    const first = read();
    await sleep(0);
    jobs[0]({ allTime: 2, basis: 'stripe_reconciled' });
    assert.equal((await first).allTime, 2);

    // At 12m (past 10m TTL, inside 60m SWR): returns 2 immediately without blocking on Stripe.
    clock = 12 * MINUTE;
    assert.equal((await read()).allTime, 2);
    assert.equal((await read()).allTime, 2);
    await sleep(0);
    assert.equal(jobs.length, 2, 'one deduplicated background refresh');

    jobs[1]({ allTime: 3, basis: 'stripe_reconciled' });
    await sleep(0);
    assert.equal((await read()).allTime, 3);
  });

  it('ignores volatile paidOrders.asOf timestamps in the cache key and preserves SWR on markStale', async () => {
    let clock = 0;
    const jobs = [];
    const runner = createRealMetricsRunner({
      now: () => clock,
      staleWhileRevalidateMs: 30 * 60 * 1000,
      compute: () => new Promise((resolve) => { jobs.push(resolve); }),
    });
    const base = {
      feedbackDir: '/data',
      paidOrders: { allTime: 1, last30Days: 1, last7Days: 0, basis: 'stripe_reconciled', complete: true, asOf: '2026-12-31T08:00:00.000Z' },
      currentVersion: '1.107.2',
    };
    const first = runner.get(base);
    await sleep(0);
    jobs[0]('v1');
    assert.equal(await first, 'v1');

    const refreshedAsOf = { ...base, paidOrders: { ...base.paidOrders, asOf: '2026-12-31T08:10:00.000Z' } };
    assert.equal(await runner.get(refreshedAsOf), 'v1');
    assert.equal(jobs.length, 1);

    runner.markStale();
    assert.equal(await runner.get(refreshedAsOf), 'v1');
    await sleep(0);
    assert.equal(jobs.length, 2);
    jobs[1]('v2');
    await sleep(0);
    assert.equal(await runner.get(refreshedAsOf), 'v2');

    const changedCount = { ...refreshedAsOf, paidOrders: { ...refreshedAsOf.paidOrders, allTime: 2 } };
    const third = runner.get(changedCount);
    await sleep(0);
    assert.equal(jobs.length, 3);
    jobs[2]('v3');
    assert.equal(await third, 'v3');
  });

  it('drops non-SWR entries immediately on markStale', async () => {
    let calls = 0;
    const runner = createRealMetricsRunner({
      staleWhileRevalidateMs: 0,
      compute: async () => ++calls,
    });
    assert.equal(await runner.get(request), 1);
    runner.markStale();
    assert.equal(await runner.get(request), 2);
  });
});

describe('timing that tells a slow disk from slow code', () => {
  it('logs where a slow job spent its time, and stays quiet about a quick one', async (t) => {
    const file = path.join(tmpDir, 'job.js');
    fs.writeFileSync(file, "process.once('message', () => process.send({ result: 7, workMs: 12 }));");
    const logged = t.mock.method(console, 'warn', () => {});
    assert.equal(await runInChild(file, '--sample-child', {}), 7);
    assert.equal(logged.mock.callCount(), 0);
    assert.equal(await runInChild(file, '--sample-child', {}, { slowMs: 0 }), 7);
    assert.match(logged.mock.calls[0].arguments[0], /^\[sample\] slow job: \d+ ms, of which \d+ ms in fork\(\) and 12 ms of work in the child$/);
  });

  it('logs a stopped server thread with its processor time and disk reads', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let clock = 0;
    const totals = { userCPUTime: 0, systemCPUTime: 0, majorPageFault: 0, fsRead: 0 };
    const lines = [];
    const stop = startStallLog({ clock: () => clock, usage: () => ({ ...totals }), log: (line) => lines.push(line) });
    clock = 900;
    t.mock.timers.tick(100);
    assert.deepEqual(lines, [], 'a short delay is not a stall');
    clock += 100 + 6600;
    Object.assign(totals, { userCPUTime: 30_000, systemCPUTime: 10_000, majorPageFault: 900, fsRead: 7200 });
    t.mock.timers.tick(100);
    assert.deepEqual(lines, ['[stall] server thread stopped for about 6600 ms: 40 ms of processor time, 900 page loads from disk, 7200 disk blocks read']);
    clock += 1000;
    t.mock.timers.tick(100);
    assert.equal(lines.length, 2, 'a one-second stop that began right after a tick is logged too');
    stop();
    clock += 9000;
    t.mock.timers.tick(5000);
    assert.equal(lines.length, 2);
  });
});

describe('GET /v1/metrics/real with the worker on', () => {
  let handle;
  let origin;
  const load = () => fetch(`${origin}/v1/metrics/real`);

  before(async () => {
    const now = Date.now();
    const browsers = ['Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/160.0 Safari/537.36', 'curl/8.5.0', 'Googlebot/2.1', ''];
    const events = ['landing_page_view', 'cli_capture', 'first_block', 'cli_init', 'checkout_page_view'];
    fs.writeFileSync(path.join(tmpDir, 'telemetry-pings.jsonl'), Array.from({ length: 80000 }, (_, i) => `${JSON.stringify({
      receivedAt: new Date(now - i * 60_000).toISOString(),
      eventType: events[i % 5],
      installId: i % 3 ? `install-${i % 700}` : undefined,
      sessionId: `s${i % 1200}`,
      clientType: i % 4 ? 'web' : 'cli',
      userAgent: browsers[i % 4],
      visitorType: i % 11 ? undefined : 'ci',
      version: '1.102.1',
    })}\n`).join('') + '{not-json}\n');
    fs.writeFileSync(path.join(tmpDir, 'pilot-requests.jsonl'), `${JSON.stringify({ receivedAt: new Date(now).toISOString(), source: 'website' })}\n`);
    handle = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
    await (await fetch(`${origin}/`)).arrayBuffer();
  });

  after(() => { handle?.server.close(); });

  it('keeps pages answering while the metrics are computed, and shares one computation', async (t) => {
    const children = []; // announced before their arguments are set, so those are read at the end
    const count = ({ process: child }) => { children.push(child); };
    diagnosticsChannel.subscribe('child_process', count);
    t.after(() => diagnosticsChannel.unsubscribe('child_process', count));
    const started = Date.now();
    let done = false;
    const callers = Promise.all(Array.from({ length: 4 }, load)).finally(() => { done = true; });
    let slowest = 0;
    let probes = 0;
    while (!done) {
      const at = Date.now();
      const [home, health] = await Promise.all([fetch(`${origin}/`), fetch(`${origin}/health`)]);
      assert.deepEqual([home.status, health.status], [200, 200]);
      await home.arrayBuffer();
      slowest = Math.max(slowest, Date.now() - at);
      probes += 1;
      await sleep(10);
    }
    const responses = await callers;
    const elapsed = Date.now() - started;
    assert.deepEqual(responses.map((res) => res.status), Array(4).fill(200));
    assert.equal(children.filter((child) => child.spawnargs.includes('--real-metrics-child')).length, 1, 'the four callers share one child process');
    const bodies = await Promise.all(responses.map((res) => res.json()));
    assert.ok(bodies.every((body) => body.allTime.total >= 80000));
    assert.ok(probes >= 3, `expected page loads meanwhile, got ${probes} in ${elapsed} ms`);
    assert.ok(slowest < elapsed / 2, `a page took ${slowest} ms while the metrics took ${elapsed} ms`);
  });

  it('answers with the same numbers and fields, in the same order, as a server that computes them in place', async () => {
    const hosted = await (await load()).text();
    process.env.THUMBGATE_REAL_METRICS_WORKER = '0';
    let local;
    try { local = await (await load()).text(); } finally { process.env.THUMBGATE_REAL_METRICS_WORKER = '1'; }
    const [a, b] = [JSON.parse(hosted), JSON.parse(local)];
    assert.ok(a.allTime.uniqueInstalls > 0 && a.last30Days.activeInstalls > 0 && a.last7Days.paidPath.pilotRequests);
    // The page loads of the previous test are themselves telemetry, and the hosted answer is up to a minute old.
    for (const body of [a, b]) {
      assert.deepEqual(Object.keys(body), ['people', 'allTime', 'last30Days', 'last7Days', 'definitions', 'paidOrders', 'licenseRefresh', 'byEventType', 'byVisitorType']);
    }
    assert.deepEqual(Object.keys(a.last30Days), Object.keys(b.last30Days));
    assert.deepEqual([a.allTime.uniqueInstalls, a.allTime.activeInstalls, a.last30Days, a.paidOrders.allTime], [b.allTime.uniqueInstalls, b.allTime.activeInstalls, b.last30Days, b.paidOrders.allTime]);
  });

  it('answers 503 with Retry-After when the metrics cannot be computed', async (t) => {
    t.mock.method(console, 'error', () => {});
    // A freshly loaded server has no answer to reuse, and none of its children can start.
    const serverPath = require.resolve('../src/api/server');
    const loaded = require.cache[serverPath];
    delete require.cache[serverPath];
    t.after(() => { require.cache[serverPath] = loaded; });
    const fresh = await require(serverPath).startServer({ port: 0, host: '127.0.0.1' });
    t.after(() => { fresh.server.close(); });
    process.env.NODE_OPTIONS = '--not-a-node-option';
    let res;
    try { res = await fetch(`http://127.0.0.1:${fresh.port}/v1/metrics/real`); } finally { restore('NODE_OPTIONS'); }
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30');
  });
});
