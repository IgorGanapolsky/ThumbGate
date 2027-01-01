'use strict';

const assert = require('node:assert/strict');
const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cold-start-warm-cache-'));
const volumeDir = path.join(tmpRoot, 'data');
const feedbackDir = path.join(volumeDir, 'feedback');
fs.mkdirSync(feedbackDir, { recursive: true });

const TEST_FIXTURE_ID = ['tg', 'fixture', 'warm', 'cache'].join('_');
const ENV = {
  HOME: tmpRoot,
  USERPROFILE: tmpRoot,
  RAILWAY_VOLUME_MOUNT_PATH: volumeDir,
  THUMBGATE_FEEDBACK_DIR: feedbackDir,
  THUMBGATE_API_KEY: TEST_FIXTURE_ID,
  _TEST_API_KEYS_PATH: path.join(tmpRoot, 'api-keys.json'),
  THUMBGATE_PROOF_DIR: tmpRoot,
  STRIPE_SECRET_KEY: '',
  THUMBGATE_LIVE_DASHBOARD_WORKER: '1',
  THUMBGATE_STORE_QUERY_WORKER: '1',
  THUMBGATE_LESSON_EXPORT_WORKER: '1',
  THUMBGATE_REAL_METRICS_WORKER: '1',
  THUMBGATE_WARM_CACHE: '1',
};
const savedEnv = Object.fromEntries(
  [...Object.keys(ENV), 'NODE_OPTIONS', 'THUMBGATE_EXCLUDED_STORES', 'THUMBGATE_WARM_CACHE_DIR', 'THUMBGATE_WARM_CACHE_MAX_AGE_MS']
    .map((key) => [key, process.env[key]]),
);
Object.assign(process.env, ENV);
delete process.env.THUMBGATE_WARM_CACHE_DIR;
delete process.env.THUMBGATE_WARM_CACHE_MAX_AGE_MS;

const { createChildJobRunner, hashPersistKey, resolveWarmCacheDir } = require('../scripts/child-job');
const { createLiveDashboardRunner } = require('../scripts/live-dashboard');
const { createLessonExportRunner } = require('../scripts/lesson-export');
const { projectFromRemote } = require('../scripts/project-identity');

const A = projectFromRemote('https://github.com/fixture/alpha');
const restore = (key) => { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; };
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

after(() => {
  Object.keys(savedEnv).forEach(restore);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('warm cache directory resolution and persisted child-job runner', () => {
  it('resolves /data/warm-cache on Railway volume and honors overrides and kill switch', () => {
    assert.equal(resolveWarmCacheDir('/data/feedback', {}), null);
    assert.equal(resolveWarmCacheDir('/data/feedback', { RAILWAY_VOLUME_MOUNT_PATH: '/data' }), path.join(path.resolve('/data'), 'warm-cache'));
    assert.equal(resolveWarmCacheDir('/data/feedback', { THUMBGATE_WARM_CACHE_DIR: '/custom/warm' }), path.resolve('/custom/warm'));
    assert.equal(resolveWarmCacheDir('/data/feedback', { RAILWAY_VOLUME_MOUNT_PATH: '/data', THUMBGATE_WARM_CACHE: '0' }), null);
    assert.equal(resolveWarmCacheDir('/data/feedback', { RAILWAY_ENVIRONMENT: 'production' }), path.join(path.resolve('/data/feedback'), '.warm-cache'));
    assert.equal(resolveWarmCacheDir('/data/feedback', { RAILWAY_ENVIRONMENT: 'production', NODE_TEST_CONTEXT: 'child' }), null);
  });

  it('serves the persisted snapshot immediately on cold start while warming once in the background', async () => {
    const cacheDir = fs.mkdtempSync(path.join(tmpRoot, 'runner-cache-'));
    let clock = 10_000;
    const request = { feedbackDir, query: 'thumbgate' };
    const baseOpts = { name: 'Warm test', code: 'WARM_TEST_BUSY', ttlMs: 60_000, staleWhileRevalidateMs: 30 * 60 * 1000, persistDir: cacheDir, persistNamespace: 'unit-search', now: () => clock };

    const runner1 = createChildJobRunner({ ...baseOpts, compute: async () => ({ results: ['v1'] }) });
    const initial = await runner1.getWithMeta(request);
    assert.equal(initial.cacheStatus, 'miss');
    assert.deepEqual(initial.value, { results: ['v1'] });

    // Simulate post-deploy cold start with a slow child job.
    clock += 5_000;
    const warmJobs = [];
    const runner2 = createChildJobRunner({ ...baseOpts, compute: () => new Promise((resolve) => { warmJobs.push(resolve); }) });
    const [cold1, cold2] = await Promise.all([runner2.getWithMeta(request), runner2.getWithMeta(request)]);
    await turn();
    assert.deepEqual([cold1.cacheStatus, cold2.cacheStatus], ['persisted-warming', 'persisted-warming']);
    assert.deepEqual(cold1.value, { results: ['v1'] });
    assert.equal(warmJobs.length, 1, 'overlapping cold-start callers share one background warm job');

    warmJobs[0]({ results: ['v2'] });
    await turn();
    const warmed = await runner2.getWithMeta(request);
    assert.equal(warmed.cacheStatus, 'hit');
    assert.deepEqual(warmed.value, { results: ['v2'] });

    // Third cold start loads the newly persisted v2 snapshot.
    clock += 5_000;
    const runner3 = createChildJobRunner({ ...baseOpts, compute: () => new Promise(() => {}) });
    const cold3 = await runner3.getWithMeta(request);
    assert.equal(cold3.cacheStatus, 'persisted-warming');
    assert.deepEqual(cold3.value, { results: ['v2'] });
  });

  it('ignores corrupt, expired, or symlinked disk snapshots and prunes past maxPersistedEntries', async () => {
    const cacheDir = fs.mkdtempSync(path.join(tmpRoot, 'resilience-cache-'));
    let clock = 100_000;
    let calls = 0;
    const request = { k: 'a' };
    const nsDir = path.join(cacheDir, 'resilience');
    fs.mkdirSync(nsDir, { recursive: true });
    const snapFile = path.join(nsDir, `${hashPersistKey(JSON.stringify(request))}.json`);
    const makeRunner = () => createChildJobRunner({
      name: 'Resilience', code: 'RESILIENCE_BUSY', ttlMs: 1000, staleWhileRevalidateMs: 60_000,
      persistDir: cacheDir, persistNamespace: 'resilience', persistMaxAgeMs: 10_000, maxPersistedEntries: 2,
      now: () => clock, compute: async (req) => ({ req, n: ++calls }),
    });

    fs.writeFileSync(snapFile, '{corrupt-json');
    assert.equal((await makeRunner().getWithMeta(request)).cacheStatus, 'miss');
    clock += 20_000;
    assert.equal((await makeRunner().getWithMeta(request)).cacheStatus, 'miss');

    const decoy = path.join(cacheDir, 'decoy.json');
    fs.writeFileSync(decoy, fs.readFileSync(snapFile, 'utf8'));
    fs.unlinkSync(snapFile);
    fs.symlinkSync(decoy, snapFile);
    assert.equal((await makeRunner().getWithMeta(request)).cacheStatus, 'miss');
    assert.equal(calls, 3);
    fs.unlinkSync(snapFile);

    const pruner = makeRunner();
    for (const k of ['x1', 'x2', 'x3', 'x4']) { clock += 100; await pruner.getWithMeta({ k }); }
    assert.equal(fs.readdirSync(nsDir).filter((name) => name.endsWith('.json')).length, 2);
  });

  it('serves persisted dashboard across midnight rollover and never overwrites live with local fallback', async () => {
    const cacheDir = fs.mkdtempSync(path.join(tmpRoot, 'dashboard-cache-'));
    const beforeMidnight = { feedbackDir, window: 'today', timeZone: 'UTC', now: null, projectKey: null, day: '2026-12-31' };
    const afterMidnight = { ...beforeMidnight, day: '2027-01-01' };

    await createLiveDashboardRunner({ persistDir: cacheDir, compute: async () => ({ operational: { source: 'live' }, approval: { total: 42 } }) }).getWithMeta(beforeMidnight);
    await createLiveDashboardRunner({ persistDir: cacheDir, ttlMs: 0, compute: async () => ({ operational: { source: 'local' }, approval: { total: 1 } }) }).warm(beforeMidnight);

    const fallback = await createLiveDashboardRunner({ persistDir: cacheDir, compute: () => new Promise(() => {}) }).getWithMeta(afterMidnight);
    assert.equal(fallback.cacheStatus, 'persisted-warming');
    assert.equal(fallback.value.operational.source, 'live');
    assert.equal(fallback.value.approval.total, 42);
  });

  it('caches lesson export off the request path, refreshes in background on feedback writes, and isolates exclusions', async () => {
    const storeDir = fs.mkdtempSync(path.join(tmpRoot, 'lesson-store-'));
    const cacheDir = fs.mkdtempSync(path.join(tmpRoot, 'lesson-cache-'));
    fs.writeFileSync(path.join(storeDir, 'feedback-log.jsonl'), `${JSON.stringify({ ...A, id: 'fb_1', signal: 'negative', context: 'first' })}\n`);
    fs.writeFileSync(path.join(storeDir, 'telemetry-pings.jsonl'), `${JSON.stringify({ eventType: 'page_view' })}\n`);

    const jobs = [];
    const runner = createLessonExportRunner({ persistDir: cacheDir, compute: (req) => new Promise((resolve) => { jobs.push({ req, resolve }); }) });
    const req = { feedbackDir: storeDir, projectKey: null, tags: [], signal: null };

    const firstPromise = runner.getWithMeta(req);
    await turn();
    jobs[0].resolve({ version: '1.0.0', exportedAt: '2026-12-31T08:00:00Z', lessonCount: 1, lessons: [{ id: 'fb_1' }] });
    assert.equal((await firstPromise).cacheStatus, 'miss');

    // Telemetry churn does not invalidate lesson export cache.
    fs.appendFileSync(path.join(storeDir, 'telemetry-pings.jsonl'), `${JSON.stringify({ eventType: 'page_view', n: 2 })}\n`);
    assert.equal((await runner.getWithMeta(req)).cacheStatus, 'hit');
    assert.equal(jobs.length, 1);

    // Feedback write triggers background SWR off the request path.
    fs.appendFileSync(path.join(storeDir, 'feedback-log.jsonl'), `${JSON.stringify({ ...A, id: 'fb_2', signal: 'negative', context: 'second' })}\n`);
    const stale = await runner.getWithMeta(req);
    await turn();
    assert.equal(stale.cacheStatus, 'stale-while-revalidate');
    assert.equal(stale.value.lessonCount, 1);
    assert.equal(jobs.length, 2);

    jobs[1].resolve({ version: '1.0.0', exportedAt: '2026-12-31T08:01:00Z', lessonCount: 2, lessons: [{ id: 'fb_1' }, { id: 'fb_2' }] });
    await turn();
    const fresh = await runner.getWithMeta(req);
    assert.deepEqual([fresh.cacheStatus, fresh.value.lessonCount], ['hit', 2]);

    // Exclusion change alters the key so excluded stores never leak via cache.
    process.env.THUMBGATE_EXCLUDED_STORES = path.join(storeDir, 'projects', 'private');
    try {
      const excludedPromise = runner.getWithMeta(req);
      await turn();
      assert.equal(jobs.length, 3);
      jobs[2].resolve({ version: '1.0.0', exportedAt: '2026-12-31T08:02:00Z', lessonCount: 1, lessons: [{ id: 'fb_1' }] });
      assert.equal((await excludedPromise).cacheStatus, 'miss');
    } finally {
      delete process.env.THUMBGATE_EXCLUDED_STORES;
    }
  });
});

describe('cold-start persisted /data fallback across server restarts', () => {
  const headers = { authorization: `Bearer ${TEST_FIXTURE_ID}`, 'content-type': 'application/json' };
  const serverModulePath = require.resolve('../src/api/server');
  const startFreshServer = () => { delete require.cache[serverModulePath]; return require(serverModulePath).startServer({ port: 0, host: '127.0.0.1' }); };

  before(() => {
    const at = (i) => new Date(Date.now() - i * 60_000).toISOString();
    const write = (file, count, row) => fs.writeFileSync(path.join(feedbackDir, file), Array.from({ length: count }, (_, i) => `${JSON.stringify(row(i))}\n`).join(''));
    write('telemetry-pings.jsonl', 2000, (i) => ({ receivedAt: at(i), eventType: ['landing_page_view', 'cli_init', 'checkout_page_view'][i % 3], installId: `install-${i % 200}`, sessionId: `s${i % 300}`, clientType: i % 4 ? 'web' : 'cli', userAgent: 'Mozilla/5.0 Chrome/160.0' }));
    write('feedback-log.jsonl', 40, (i) => ({ ...A, id: `fb_${1000 + i}`, signal: i % 3 ? 'negative' : 'positive', reviewOrigin: 'human', context: `push number ${i} to main`, whatWentWrong: 'pushed to main', whatToChange: 'open a pull request', tags: ['git'], timestamp: at(i * 20) }));
    write('memory-log.jsonl', 40, (i) => ({ ...A, id: `mem_${i}`, sourceFeedbackId: `fb_${1000 + i}`, category: i % 3 ? 'error' : 'learning', title: `${i % 3 ? 'MISTAKE' : 'SUCCESS'}: push ${i}`, content: `What went wrong: push ${i}\nHow to avoid: open a pull request`, tags: ['git', 'feedback'], timestamp: at(i * 20) }));
  });

  it('persists dashboard, search, lesson export, and metrics to /data and serves them immediately under cold start', async (t) => {
    t.mock.method(console, 'error', () => {});
    const postJson = (origin, route, body) => fetch(`${origin}${route}`, { method: 'POST', headers, body: JSON.stringify(body) });

    // Server 1: warm and persist snapshots to RAILWAY_VOLUME_MOUNT_PATH/warm-cache.
    let initialExportCount = 0;
    const server1 = await startFreshServer();
    const origin1 = `http://127.0.0.1:${server1.port}`;
    try {
      const dash1 = await fetch(`${origin1}/v1/dashboard`, { headers });
      assert.deepEqual([dash1.status, dash1.headers.get('x-thumbgate-cache')], [200, 'miss']);
      assert.equal((await dash1.json()).operational.source, 'live');

      const searchGet1 = await fetch(`${origin1}/v1/search?q=push&limit=5`, { headers });
      assert.deepEqual([searchGet1.status, searchGet1.headers.get('x-thumbgate-cache')], [200, 'miss']);
      assert.ok((await searchGet1.json()).results.length > 0);

      const searchPost1 = await postJson(origin1, '/v1/search', { query: 'push', source: 'feedback', signal: 'down' });
      assert.deepEqual([searchPost1.status, searchPost1.headers.get('x-thumbgate-cache')], [200, 'miss']);

      const export1 = await postJson(origin1, '/v1/lessons/export', { inline: true });
      assert.deepEqual([export1.status, export1.headers.get('x-thumbgate-cache')], [200, 'miss']);
      initialExportCount = (await export1.json()).exported;
      assert.ok(initialExportCount >= 80);

      // Repeated /v1/lessons/export hits cache with zero child spawns even after telemetry appends.
      const children = [];
      const watch = ({ process: child }) => { children.push(child); };
      diagnosticsChannel.subscribe('child_process', watch);
      try {
        fs.appendFileSync(path.join(feedbackDir, 'telemetry-pings.jsonl'), `${JSON.stringify({ receivedAt: new Date().toISOString(), eventType: 'page_view' })}\n`);
        const exportCached = await postJson(origin1, '/v1/lessons/export', { inline: true });
        assert.deepEqual([exportCached.status, exportCached.headers.get('x-thumbgate-cache')], [200, 'hit']);
        assert.equal(children.filter((c) => c.spawnargs.includes('--lesson-export-child')).length, 0);
      } finally {
        diagnosticsChannel.unsubscribe('child_process', watch);
      }

      const metrics1 = await fetch(`${origin1}/v1/metrics/real`);
      assert.deepEqual([metrics1.status, metrics1.headers.get('x-thumbgate-cache')], [200, 'miss']);
    } finally {
      server1.server.close();
    }

    for (const ns of ['dashboard', 'store-query', 'lesson-export', 'metrics-real']) {
      assert.ok(fs.readdirSync(path.join(volumeDir, 'warm-cache', ns)).some((name) => name.endsWith('.json')), `expected warm-cache/${ns}`);
    }

    // Server 2: cold start with child execution blocked — proves zero wait on cold child jobs.
    const server2 = await startFreshServer();
    const origin2 = `http://127.0.0.1:${server2.port}`;
    process.env.NODE_OPTIONS = '--not-a-node-option';
    try {
      const dashCold = await fetch(`${origin2}/v1/dashboard`, { headers });
      assert.deepEqual([dashCold.status, dashCold.headers.get('x-thumbgate-cache')], [200, 'persisted-warming']);
      const dashColdBody = await dashCold.json();
      assert.equal(dashColdBody.operational.source, 'live');
      assert.ok(dashColdBody.approval.total > 0);

      const searchGetCold = await fetch(`${origin2}/v1/search?q=push&limit=5`, { headers });
      assert.deepEqual([searchGetCold.status, searchGetCold.headers.get('x-thumbgate-cache')], [200, 'persisted-warming']);
      assert.ok((await searchGetCold.json()).results.length > 0);

      const searchPostCold = await postJson(origin2, '/v1/search', { query: 'push', source: 'feedback', signal: 'down' });
      assert.deepEqual([searchPostCold.status, searchPostCold.headers.get('x-thumbgate-cache')], [200, 'persisted-warming']);
      assert.ok((await searchPostCold.json()).results.length > 0);

      const exportCold = await postJson(origin2, '/v1/lessons/export', { inline: true });
      assert.deepEqual([exportCold.status, exportCold.headers.get('x-thumbgate-cache')], [200, 'persisted-hit']);
      assert.equal((await exportCold.json()).exported, initialExportCount);

      const metricsCold = await fetch(`${origin2}/v1/metrics/real`);
      assert.deepEqual([metricsCold.status, metricsCold.headers.get('x-thumbgate-cache')], [200, 'persisted-warming']);
      assert.ok((await metricsCold.json()).allTime.total >= 2000);
    } finally {
      restore('NODE_OPTIONS');
      server2.server.close();
    }

    // Server 3: cold start after new feedback — serves persisted snapshot immediately, then refreshes in background.
    fs.appendFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), `${JSON.stringify({
      ...A, id: 'fb_post_deploy_new', signal: 'negative', reviewOrigin: 'human', context: 'post deploy warm refresh check',
      whatWentWrong: 'cold start stall', whatToChange: 'warm from persisted snapshot', tags: ['git'], timestamp: new Date().toISOString(),
    })}\n`);

    const server3 = await startFreshServer();
    const origin3 = `http://127.0.0.1:${server3.port}`;
    try {
      const exportWarm = await postJson(origin3, '/v1/lessons/export', { inline: true });
      assert.deepEqual([exportWarm.status, exportWarm.headers.get('x-thumbgate-cache')], [200, 'persisted-warming']);
      assert.equal((await exportWarm.json()).exported, initialExportCount);

      let refreshed = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await sleep(50);
        const res = await postJson(origin3, '/v1/lessons/export', { inline: true });
        const body = await res.json();
        if (res.headers.get('x-thumbgate-cache') === 'hit' && body.exported === initialExportCount + 1) {
          refreshed = body;
          break;
        }
      }
      assert.ok(refreshed, `background warm job should refresh cached export to ${initialExportCount + 1} lessons`);
      assert.ok(refreshed.bundle.lessons.some((lesson) => lesson.id === 'fb_post_deploy_new'));
    } finally {
      server3.server.close();
    }
  });
});
