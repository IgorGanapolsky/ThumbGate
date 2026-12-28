'use strict';

const assert = require('node:assert/strict');
const diagnosticsChannel = require('node:diagnostics_channel');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-live-dashboard-worker-'));
const API_KEY = 'tg_admin_live_dashboard_worker_test';
const ENV = {
  HOME: tmpDir,
  USERPROFILE: tmpDir,
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_API_KEY: API_KEY,
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  THUMBGATE_PROOF_DIR: tmpDir,
  STRIPE_SECRET_KEY: '',
  THUMBGATE_LIVE_DASHBOARD_WORKER: '1',
};
const savedEnv = Object.fromEntries([...Object.keys(ENV), 'NODE_OPTIONS'].map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const MODULE_PATH = require.resolve('../scripts/live-dashboard');
const { createLiveDashboardRunner, liveDashboardWorkerEnabled } = require(MODULE_PATH);
const { startStallLog } = require('../scripts/ops-log');

const restore = (key) => { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; };
after(() => {
  Object.keys(savedEnv).forEach(restore);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('live dashboard runner', () => {
  it('shares a running job, reports a failed one as busy, and leaves reuse of answers to the server cache', async (t) => {
    t.mock.method(console, 'error', () => {});
    let calls = 0;
    const runner = createLiveDashboardRunner({ compute: async () => { calls += 1; if (calls === 3) throw new Error('out of memory'); return calls; } });
    const request = { feedbackDir: '/data', window: null };
    assert.deepEqual(await Promise.all([runner.get(request), runner.get(request)]), [1, 1]);
    assert.equal(await runner.get(request), 2);
    await assert.rejects(runner.get(request), { code: 'LIVE_DASHBOARD_BUSY', statusCode: 503, retryAfterSeconds: 30 });
    await assert.rejects(runner.get(request), { code: 'LIVE_DASHBOARD_BUSY' });
    assert.equal(calls, 3, 'a failed job is not started again at once');
  });

  it('is on for the hosted service only, with an override both ways', () => {
    assert.equal(liveDashboardWorkerEnabled({}), false);
    assert.equal(liveDashboardWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production' }), true);
    assert.equal(liveDashboardWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', THUMBGATE_LIVE_DASHBOARD_WORKER: '0' }), false);
    assert.equal(liveDashboardWorkerEnabled({ THUMBGATE_LIVE_DASHBOARD_WORKER: '1' }), true);
  });

  it('falls back to the local billing summary when Stripe is slow, and stops the live one', async (t) => {
    const billing = require('../scripts/billing');
    let signal;
    t.mock.method(billing, 'getBillingSummaryLive', (window, options) => { signal = options.signal; return new Promise(() => {}); });
    delete require.cache[MODULE_PATH];
    t.after(() => { delete require.cache[MODULE_PATH]; });
    const { buildLiveDashboard } = require(MODULE_PATH);
    const keepAlive = setTimeout(() => {}, 60_000); // the wait itself does not hold the process open
    const data = await buildLiveDashboard({ feedbackDir: tmpDir, window: null, timeZone: null, now: null, projectKey: null }, { billingWaitMs: 20 });
    clearTimeout(keepAlive);
    assert.equal(data.operational.source, 'local');
    assert.equal(signal.aborted, true);
  });

  it('ignores a billing wait that is not a positive number', async (t) => {
    const billing = require('../scripts/billing');
    const waits = [];
    t.mock.method(billing, 'getBillingSummaryLive', async (window) => billing.getBillingSummary(window));
    const realSetTimeout = setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => { waits.push(ms); return realSetTimeout(fn, ms, ...rest); });
    delete require.cache[MODULE_PATH];
    t.after(() => { delete require.cache[MODULE_PATH]; delete process.env.THUMBGATE_DASHBOARD_BILLING_TIMEOUT_MS; });
    const { buildLiveDashboard } = require(MODULE_PATH);
    const request = { feedbackDir: tmpDir, window: null, timeZone: null, now: null, projectKey: null };
    for (const [value, expected] of [['soon', 4321], ['0', 4321], ['1234', 1234]]) {
      process.env.THUMBGATE_DASHBOARD_BILLING_TIMEOUT_MS = value;
      waits.length = 0;
      assert.equal((await buildLiveDashboard(request, { billingWaitMs: 4321 })).operational.source, 'live');
      assert.ok(waits.includes(expected), `${value} should wait ${expected} ms`);
    }
  });
});

describe('stall log', () => {
  it('names the requests that were open, without the parts that can identify a person or a document', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let clock = 0;
    const lines = [];
    const server = new EventEmitter();
    const usage = () => ({ userCPUTime: 0, systemCPUTime: 0, majorPageFault: 0, fsRead: 0 });
    const stop = startStallLog({ server, clock: () => clock, usage, log: (line) => lines.push(line) });
    const responses = ['/v1/documents/salary-letter-jane', '/v1/dashboard?token=secret', '/', '/lessons/fb_1/update', '/b', '/c', '/d'].map((url) => {
      const res = new EventEmitter();
      server.emit('request', { method: 'GET', url }, res);
      return res;
    });
    clock += 5100;
    t.mock.timers.tick(100);
    assert.match(lines[0], /disk blocks read; open requests: GET \/v1\/documents\/\.\.\., GET \/v1\/dashboard, GET \/, GET \/lessons\/\.\.\., GET \/b and 2 more$/);
    responses.forEach((res) => res.emit('close'));
    clock += 5100;
    t.mock.timers.tick(100);
    assert.match(lines[1], /open requests: GET \/d, GET \/c, GET \/b, GET \/lessons\/\.\.\., GET \/$/, 'the last requests that ended before the tick are named too');
    clock += 5100;
    t.mock.timers.tick(100);
    assert.match(lines[2], /disk blocks read$/);
    stop();
    assert.equal(server.listenerCount('request'), 0);
  });
});

describe('GET /v1/dashboard with the worker on', () => {
  let handle;
  let origin;
  const headers = { authorization: `Bearer ${API_KEY}` };
  const load = (route) => fetch(`${origin}${route}`, { headers });
  const now = '2026-12-20T12:00:00.000Z';

  before(async () => {
    const at = (i) => new Date(Date.parse(now) - i * 60_000).toISOString();
    const write = (file, count, row) => fs.writeFileSync(path.join(tmpDir, file), Array.from({ length: count }, (_, i) => `${JSON.stringify(row(i))}\n`).join(''));
    write('telemetry-pings.jsonl', 8000, (i) => ({
      receivedAt: at(i),
      eventType: ['landing_page_view', 'cli_init', 'checkout_page_view'][i % 3],
      installId: `install-${i % 700}`,
      sessionId: `s${i % 1200}`,
      clientType: i % 4 ? 'web' : 'cli',
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/160.0 Safari/537.36',
    }));
    write('feedback-log.jsonl', 200, (i) => ({ id: `fb_${i}`, signal: i % 3 ? 'negative' : 'positive', reviewOrigin: 'human', context: `context ${i}`, timestamp: at(i * 20) }));
    write('memory-log.jsonl', 200, (i) => ({ id: `mem_${i}`, title: `Lesson ${i}`, content: `context ${i}`, tags: ['git'], timestamp: at(i * 20) }));
    handle = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
    await (await fetch(`${origin}/`)).arrayBuffer();
  });

  after(() => { handle?.server.close(); });

  it('answers with the same dashboard as a server that builds it in place', async () => {
    const route = `/v1/dashboard?now=${now}`;
    const hosted = await (await load(route)).json();
    process.env.THUMBGATE_LIVE_DASHBOARD_WORKER = '0';
    let local;
    // The extra parameter changes nothing but the cache entry, so this one is built too.
    try { local = await (await load(`${route}&again=1`)).json(); } finally { process.env.THUMBGATE_LIVE_DASHBOARD_WORKER = '1'; }
    assert.equal(hosted.operational.source, 'live', 'the check after each deploy requires this');
    assert.ok(hosted.approval.total > 0 && hosted.analytics.telemetry.totalEvents >= 8000);
    assert.deepEqual(Object.keys(hosted), Object.keys(local));
    const moving = new Set(['generatedAt', 'timestamp', 'lastAuditAt', 'updatedAt', 'since', 'reviewedAt']);
    const settled = (body) => JSON.parse(JSON.stringify(body, (key, value) => (moving.has(key) ? undefined : value)));
    assert.deepEqual(settled(hosted), settled(local));
  });

  it('keeps pages answering while the dashboard is built, and shares one build', async (t) => {
    const children = []; // announced before their arguments are set, so those are read at the end
    const count = ({ process: child }) => { children.push(child); };
    diagnosticsChannel.subscribe('child_process', count);
    t.after(() => diagnosticsChannel.unsubscribe('child_process', count));
    const started = Date.now();
    let done = false;
    const routes = ['/v1/dashboard?window=30d', '/v1/dashboard?window=30d', '/v1/analytics/losses?window=30d', '/v1/dashboard/render-spec?window=30d'];
    const callers = Promise.all(routes.map(load)).finally(() => { done = true; });
    let slowest = 0;
    let probes = 0;
    while (!done) {
      const at = Date.now();
      assert.equal((await fetch(`${origin}/health`)).status, 200);
      slowest = Math.max(slowest, Date.now() - at);
      probes += 1;
      await sleep(10);
    }
    const elapsed = Date.now() - started;
    assert.deepEqual((await callers).map((res) => res.status), [200, 200, 200, 200]);
    assert.equal(children.filter((child) => child.spawnargs.includes('--live-dashboard-child')).length, 1, 'four callers, one child process');
    assert.ok(probes >= 3, `expected answers meanwhile, got ${probes} in ${elapsed} ms`);
    assert.ok(slowest < elapsed / 2, `a page took ${slowest} ms while the dashboard took ${elapsed} ms`);
  });

  it('answers the chat from the dashboard it has just built', async (t) => {
    await (await load('/v1/dashboard')).arrayBuffer();
    const children = [];
    const count = ({ process: child }) => { children.push(child); };
    diagnosticsChannel.subscribe('child_process', count);
    t.after(() => diagnosticsChannel.unsubscribe('child_process', count));
    const res = await fetch(`${origin}/v1/enterprise/data-chat/chat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'How is my feedback?' }),
    });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).answer);
    assert.equal(children.filter((child) => child.spawnargs.includes('--live-dashboard-child')).length, 0);
  });

  it('never sends a question it can answer itself to an outside model because the dashboard is busy', async (t) => {
    t.mock.method(console, 'error', () => {});
    process.env.GEMINI_API_KEY = 'test-key-not-real';
    t.after(() => { delete process.env.GEMINI_API_KEY; });
    const outside = [];
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (String(url).startsWith(origin)) return realFetch(url, options);
      outside.push(String(url));
      return Promise.resolve(Response.json({ candidates: [{ content: { parts: [{ text: 'cloud answer' }] } }] }));
    });
    const ask = (question) => fetch(`${origin}/v1/chat?window=90d`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
    });
    process.env.NODE_OPTIONS = '--not-a-node-option'; // the child cannot start, so the dashboard answers "busy"
    let refused;
    try {
      refused = [];
      for (const question of ['How many mistakes were blocked today?', 'Which gates are active?', 'What did tokens cost?']) refused.push(await ask(question));
      assert.deepEqual(outside, []);
      await ask('Hello there'); // open-ended, so it goes to the model the owner configured: the check above can see such a call
      assert.ok(outside.some((url) => {
        try { return new URL(url).hostname === 'generativelanguage.googleapis.com'; } catch { return false; }
      }), outside.join(' '));
    } finally { restore('NODE_OPTIONS'); }
    for (const res of refused) {
      assert.deepEqual([res.status, res.headers.get('retry-after')], [503, '30']);
      assert.match((await res.json()).message, /Ask again in 30 seconds/);
    }
  });

  it('shows that message, not the error code, in both chat panels', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
    assert.match(page, /chatEscape\(\(data && data\.message\)/);
    assert.match(page, /new Error\(data\.detail \|\| data\.message \|\| data\.error/);
  });

  it('answers 400 for a bad window and 503 with Retry-After when the dashboard cannot be built', async (t) => {
    assert.equal((await load('/v1/dashboard?window=never')).status, 400);
    t.mock.method(console, 'error', () => {});
    process.env.NODE_OPTIONS = '--not-a-node-option'; // the child cannot start
    let answers;
    try {
      answers = [await load('/v1/dashboard?window=7d'), await fetch(`${origin}/v1/enterprise/data-chat/chat?window=7d`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'How is my feedback?' }),
      })];
    } finally { restore('NODE_OPTIONS'); }
    assert.deepEqual(answers.map((res) => [res.status, res.headers.get('retry-after')]), [[503, '30'], [503, '30']]);
  });
});
