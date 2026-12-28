'use strict';

const assert = require('node:assert/strict');
const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-store-query-worker-'));
const API_KEY = 'tg_admin_store_query_worker_test';
const ENV = {
  HOME: tmpDir,
  USERPROFILE: tmpDir,
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_API_KEY: API_KEY,
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  THUMBGATE_PROOF_DIR: tmpDir,
  STRIPE_SECRET_KEY: '',
  THUMBGATE_STORE_QUERY_WORKER: '1',
  THUMBGATE_REAL_METRICS_WORKER: '1',
};
const savedEnv = Object.fromEntries([...Object.keys(ENV), 'NODE_OPTIONS'].map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const { createStoreQueryRunner, storeQueryWorkerEnabled } = require('../scripts/store-query');
const { createPaidOrdersReader } = require('../scripts/metrics-real');

const restore = (key) => { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; };
after(() => {
  Object.keys(savedEnv).forEach(restore);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('store query runner', () => {
  const request = { kind: 'search', input: { query: 'x' } };

  it('shares a running job and passes on the error of the query itself without holding the request back', async () => {
    let calls = 0;
    const runner = createStoreQueryRunner({
      compute: async () => { calls += 1; return calls === 1 ? { value: { n: 1 } } : { error: { message: 'source must be one of', statusCode: 422 } }; },
    });
    assert.deepEqual(await Promise.all([runner.get(request), runner.get(request)]), [{ n: 1 }, { n: 1 }]);
    await assert.rejects(runner.get(request), { message: 'source must be one of', statusCode: 422 });
    await assert.rejects(runner.get(request), { message: 'source must be one of' });
    assert.equal(calls, 3);
  });

  it('reports a dead child as busy', async (t) => {
    t.mock.method(console, 'error', () => {});
    const runner = createStoreQueryRunner({ compute: async () => { throw new Error('out of memory'); } });
    await assert.rejects(runner.get(request), { code: 'STORE_QUERY_BUSY', statusCode: 503, retryAfterSeconds: 30 });
  });

  it('is on for the hosted service only, with an override both ways', () => {
    assert.equal(storeQueryWorkerEnabled({}), false);
    assert.equal(storeQueryWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production' }), true);
    assert.equal(storeQueryWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', THUMBGATE_STORE_QUERY_WORKER: '0' }), false);
    assert.equal(storeQueryWorkerEnabled({ THUMBGATE_STORE_QUERY_WORKER: '1' }), true);
  });
});

describe('paid-order count', () => {
  it('is kept for 10 minutes, and longer when a new one is worse or cannot be made', async (t) => {
    t.mock.method(console, 'error', () => {});
    const MINUTE = 60_000;
    let clock = 0;
    let answer = new Error('no child');
    let calls = 0;
    const read = createPaidOrdersReader({ now: () => clock, compute: async () => { calls += 1; if (answer instanceof Error) throw answer; return answer; } });
    const full = { allTime: 4, basis: 'stripe_reconciled' };
    const ledgerOnly = { allTime: 0, basis: 'ledger_only' };
    await assert.rejects(read(), { code: 'PAID_ORDERS_BUSY' });
    for (const [minutes, next, expected, expectedCalls] of [
      [1, ledgerOnly, ledgerOnly, 2], // nothing better yet
      [2.5, full, full, 3], // a count without Stripe is kept for a minute
      [12, ledgerOnly, full, 3], // still inside the 10 minutes
      [13, ledgerOnly, full, 4],
      [13.5, new Error('no child'), full, 4],
      [15, new Error('no child'), full, 5],
    ]) {
      clock = minutes * MINUTE;
      answer = next;
      assert.deepEqual(await read(), expected, `at ${minutes} minutes`);
      assert.equal(calls, expectedCalls, `at ${minutes} minutes`);
    }
  });

  it('keeps a higher count when a later Stripe read is partial and lower', async () => {
    const MINUTE = 60_000;
    for (const basis of ['stripe_reconciled', 'stripe_partial']) {
      let clock = 0;
      let answer = { allTime: 4, basis };
      const read = createPaidOrdersReader({ now: () => clock, compute: async () => answer });
      assert.equal((await read()).allTime, 4);
      clock = 11 * MINUTE;
      answer = { allTime: 1, basis: 'stripe_partial' };
      assert.equal((await read()).allTime, 4, basis);
      clock = 13 * MINUTE;
      answer = { allTime: 5, basis: 'stripe_reconciled' };
      assert.equal((await read()).allTime, 5, 'the kept value is retried a minute later');
    }
  });
});

describe('store routes with the worker on', () => {
  let handle;
  let origin;
  const headers = { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' };
  const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
  const load = ([route, options]) => fetch(`${origin}${route}`, { headers, ...options });
  const watchChildren = (t) => {
    const children = []; // announced before their arguments are set, so those are read at the end
    const count = ({ process: child }) => { children.push(child); };
    diagnosticsChannel.subscribe('child_process', count);
    t.after(() => diagnosticsChannel.unsubscribe('child_process', count));
    return (flag) => children.filter((child) => child.spawnargs.includes(flag)).length;
  };
  // Runs the requests and asks for /health all the while.
  const whilePagesAnswer = async (requests) => {
    const started = Date.now();
    let done = false;
    const callers = Promise.all(requests.map(load)).finally(() => { done = true; });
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
    assert.ok(probes >= 3, `expected answers meanwhile, got ${probes} in ${elapsed} ms`);
    assert.ok(slowest < elapsed / 2, `a page took ${slowest} ms while the requests took ${elapsed} ms`);
    return callers;
  };
  const outputPath = path.join(tmpDir, 'pairs', 'dpo.jsonl');
  const ROUTES = {
    'GET search': ['/v1/search?q=push&limit=5'],
    'GET search in one project': ['/v1/search?q=push&project=unassigned'],
    'POST search': ['/v1/search', post({ query: 'push', source: 'feedback', signal: 'down' })],
    'lesson search': ['/v1/lessons/search?q=push&limit=5&tags=git'],
    'DPO export': ['/v1/dpo/export', post({ includePairs: true, outputPath })],
    'project list': ['/v1/projects'],
  };

  before(async () => {
    const at = (i) => new Date(Date.now() - i * 60_000).toISOString();
    const write = (file, count, row) => fs.writeFileSync(path.join(tmpDir, file), Array.from({ length: count }, (_, i) => `${JSON.stringify(row(i))}\n`).join(''));
    write('telemetry-pings.jsonl', 8000, (i) => ({ receivedAt: at(i), eventType: 'cli_init', installId: `install-${i % 700}`, sessionId: `s${i % 1200}`, clientType: 'cli' }));
    write('audit-trail.jsonl', 8000, (i) => ({ id: `audit_${i}`, timestamp: at(i), decision: i % 5 ? 'allow' : 'deny', toolName: 'Bash', sessionId: `s${i % 300}` }));
    write('feedback-log.jsonl', 300, (i) => ({
      id: `fb_${1000 + i}_abc`, signal: i % 3 ? 'negative' : 'positive', reviewOrigin: 'human', context: `push number ${i} to main`, whatWentWrong: 'pushed to main', whatToChange: 'open a pull request',
      tags: ['git'], timestamp: at(i * 20), lastAction: { tool: 'Bash', content: `git push origin main ${i}` }, failedCommand: `git push origin main ${i}`,
    }));
    write('memory-log.jsonl', 300, (i) => ({
      id: `mem_${i}`, sourceFeedbackId: `fb_${1000 + i}_abc`, category: i % 3 ? 'error' : 'learning', title: `${i % 3 ? 'MISTAKE' : 'SUCCESS'}: push ${i}`, content: `What went wrong: push ${i}\nHow to avoid: open a pull request`, tags: ['git', 'feedback'], timestamp: at(i * 20),
    }));
    handle = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
    await (await fetch(`${origin}/`)).arrayBuffer();
  });

  after(() => { handle?.server.close(); });

  for (const [name, request] of Object.entries(ROUTES)) {
    it(`${name}: the same answer as a server that reads in place`, async (t) => {
      const started = watchChildren(t);
      const read = async () => {
        const res = await load(request);
        assert.equal(res.status, 200, await res.clone().text());
        const file = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null;
        fs.rmSync(outputPath, { force: true });
        return { body: await res.json(), file };
      };
      const hosted = await read();
      assert.equal(started('--store-query-child'), 1);
      process.env.THUMBGATE_STORE_QUERY_WORKER = '0';
      let local;
      try { local = await read(); } finally { process.env.THUMBGATE_STORE_QUERY_WORKER = '1'; }
      assert.equal(started('--store-query-child'), 1);
      const { results, projects, outputPath: written } = hosted.body;
      assert.ok(results?.length || projects?.length || (written && hosted.file !== null), JSON.stringify(hosted.body).slice(0, 300));
      const moving = new Set(['generatedAt', 'exportedAt', 'ageDays', 'recencyScore', 'score']);
      const settled = (body) => JSON.parse(JSON.stringify(body, (key, value) => (moving.has(key) ? undefined : value)));
      assert.deepEqual(settled(hosted.body), settled(local.body));
      assert.equal(hosted.file, local.file);
    });
  }

  it('answers a search that is not valid with 400 and its reason, each time', async () => {
    for (let i = 0; i < 2; i += 1) {
      const res = await load(['/v1/search?q=push&source=nowhere']);
      assert.equal(res.status, 400);
      assert.match((await res.json()).detail, /source must be one of/);
    }
  });

  it('keeps pages answering while the store is read', async (t) => {
    const started = watchChildren(t);
    const responses = await whilePagesAnswer([ROUTES['GET search'], ROUTES['GET search'], ROUTES['lesson search'], ROUTES['DPO export'], ROUTES['project list']]);
    assert.deepEqual(responses.map((res) => res.status), [200, 200, 200, 200, 200]);
    assert.equal(started('--store-query-child'), 4, 'two callers with one question share a child');
  });

  it('counts the paid orders of the public metrics outside the server too', async (t) => {
    const started = watchChildren(t);
    const [res] = await whilePagesAnswer([['/v1/metrics/real']]);
    assert.equal(res.status, 200);
    const { paidOrders } = await res.json();
    assert.equal(paidOrders.basis, 'ledger_only');
    assert.equal(paidOrders.allTime, 0);
    assert.equal(started('--paid-orders-child'), 1);
    await (await load(['/v1/metrics/real'])).arrayBuffer();
    assert.equal(started('--paid-orders-child'), 1, 'the server keeps the count');
  });

  it('says busy, with a time to come back, when the child cannot start', async (t) => {
    t.mock.method(console, 'error', () => {});
    process.env.NODE_OPTIONS = '--not-a-node-option';
    let res;
    try { res = await load(['/v1/lessons/search?q=nothing+else+asked']); } finally { restore('NODE_OPTIONS'); }
    assert.deepEqual([res.status, res.headers.get('retry-after')], [503, '30']);
  });
});
