'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lesson-export-worker-'));
const KEY = 'tg_admin_lesson_export_test';
const ENV = {
  HOME: tmpDir,
  USERPROFILE: tmpDir,
  THUMBGATE_FEEDBACK_DIR: tmpDir,
  THUMBGATE_API_KEY: KEY,
  _TEST_API_KEYS_PATH: path.join(tmpDir, 'api-keys.json'),
  THUMBGATE_PROOF_DIR: tmpDir,
  STRIPE_SECRET_KEY: '',
  THUMBGATE_LESSON_EXPORT_WORKER: '1',
};
const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const { buildLessonExport, createLessonExportRunner, exportInChild, lessonExportWorkerEnabled } = require('../scripts/lesson-export');

const { projectFromRemote } = require('../scripts/project-identity');
const A = projectFromRemote('https://github.com/fixture/alpha');
const B = projectFromRemote('https://github.com/fixture/beta');
const write = (dir, name, rows) => fs.writeFileSync(path.join(dir, name), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

// A compute() the test releases by hand, so overlap is exact instead of timed.
function heldCompute() {
  const calls = [];
  const compute = (request) => new Promise((resolve, reject) => {
    const n = calls.length + 1;
    calls.push({ request, release: () => resolve({ n }), fail: reject });
  });
  return { calls, compute };
}
const ask = (over = {}) => ({ feedbackDir: '/data', projectKey: undefined, tags: [], signal: null, ...over });

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('lesson export bundle', () => {
  it('merges feedback and memory rows, where the memory row wins, and applies the filters', () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'bundle-'));
    write(dir, 'feedback-log.jsonl', [
      { ...A, id: 'fb_1', signal: 'negative', context: 'pushed to main', whatWentWrong: 'lost history', tags: ['git'], timestamp: '2026-12-01T00:00:00Z' },
      { ...B, id: 'fb_1', signal: 'positive', context: 'same id, other project', tags: ['sql'] },
      { ...A, signal: 'negative', context: 'no id' },
    ]);
    write(dir, 'memory-log.jsonl', [
      { ...A, id: 'fb_1', title: 'MISTAKE: force push', rule: 'ask first' },
      { ...A, id: 'mem_1', title: 'only a memory', signal: 'thumbs_up', tags: ['git'] },
    ]);
    const all = buildLessonExport({ feedbackDir: dir, tags: [], signal: null });
    assert.equal(all.lessonCount, 3);
    assert.equal(all.source.label, 'Account export');
    const first = all.lessons.find((lesson) => lesson.id === 'fb_1' && lesson.projectKey === A.projectKey);
    assert.deepEqual(
      [first.title, first.context, first.whatWentWrong, first.structuredRule, first.signal, first.tags, first.timestamp],
      ['MISTAKE: force push', 'pushed to main', 'lost history', 'ask first', 'down', ['git'], '2026-12-01T00:00:00Z'],
    );
    const ids = (request) => buildLessonExport({ feedbackDir: dir, tags: [], signal: null, ...request }).lessons.map((lesson) => `${lesson.projectName}:${lesson.id}`);
    assert.deepEqual(ids({ projectKey: B.projectKey }), ['fixture/beta:fb_1']);
    assert.deepEqual(ids({ tags: ['git'] }), ['fixture/alpha:fb_1', 'fixture/alpha:mem_1']);
    assert.deepEqual(ids({ signal: 'up' }), ['fixture/beta:fb_1', 'fixture/alpha:mem_1']);
  });
});

describe('lesson export runner', () => {
  it('shares one job between overlapping callers and reuses it until the version changes or it expires', async () => {
    let clock = 0;
    let version = 1;
    const { calls, compute } = heldCompute();
    const runner = createLessonExportRunner({ compute, version: () => version, now: () => clock, ttlMs: 1000 });
    const callers = Array.from({ length: 5 }, () => runner.get(ask()));
    await turn();
    assert.equal(calls.length, 1);
    calls[0].release();
    assert.deepEqual((await Promise.all(callers)).map((bundle) => bundle.n), [1, 1, 1, 1, 1]);
    clock = 999;
    assert.equal((await runner.get(ask())).n, 1);

    version = 2;
    const changed = runner.get(ask());
    await turn();
    calls[1].release();
    assert.equal((await changed).n, 2, 'a new lesson is exported at once');

    clock = 1999;
    const expired = runner.get(ask());
    await turn();
    calls[2].release();
    assert.equal((await expired).n, 3);
  });

  it('never shares a bundle across projects, filters or stores', async () => {
    const { calls, compute } = heldCompute();
    const runner = createLessonExportRunner({ compute, version: () => 1, maxQueuedJobs: 9 });
    const requests = [ask(), ask({ projectKey: 'a' }), ask({ projectKey: 'b' }), ask({ tags: ['a'] }), ask({ signal: 'up' }), ask({ feedbackDir: '/other' })];
    const answers = requests.map((request) => runner.get(request));
    for (let i = 0; i < requests.length; i += 1) {
      await turn();
      assert.equal(calls.length, i + 1, 'jobs run one after another');
      calls[i].release();
      assert.equal((await answers[i]).n, i + 1);
      assert.deepEqual(calls[i].request, requests[i]);
    }
  });

  it('turns extra jobs and long waits away with a retry hint, then serves the finished bundle', async () => {
    const { calls, compute } = heldCompute();
    const runner = createLessonExportRunner({ compute, version: () => 1, maxQueuedJobs: 0, waitMs: 20 });
    // The wait timer is unref'd in the server; keep this process alive while it runs.
    const keepAlive = setInterval(() => {}, 5);
    try {
      const waiting = assert.rejects(runner.get(ask()), (error) => error.statusCode === 503 && error.retryAfterSeconds > 0);
      await assert.rejects(runner.get(ask({ projectKey: 'a' })), { code: 'LESSON_EXPORT_BUSY' });
      await waiting;
    } finally {
      clearInterval(keepAlive);
    }
    calls[0].release();
    await turn();
    assert.equal((await runner.get(ask())).n, 1);
    assert.equal(calls.length, 1);
  });

  it('logs a failed job once and does not repeat it during the cooldown', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    let clock = 0;
    let calls = 0;
    let fail = true;
    const compute = async () => { calls += 1; if (fail) throw new Error('child died'); return { n: calls }; };
    const runner = createLessonExportRunner({ compute, version: () => 1, now: () => clock, failureCooldownMs: 50 });
    await Promise.all([1, 2].map(() => assert.rejects(runner.get(ask()), { statusCode: 503 })));
    fail = false;
    await assert.rejects(runner.get(ask()), { statusCode: 503 });
    assert.equal(calls, 1);
    assert.equal(logged.mock.callCount(), 1);
    clock = 50;
    assert.equal((await runner.get(ask())).n, 2);
  });

  it('is on for the hosted service only, with an override both ways', () => {
    assert.equal(lessonExportWorkerEnabled({}), false);
    assert.equal(lessonExportWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production' }), true);
    assert.equal(lessonExportWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', NODE_TEST_CONTEXT: 'child' }), false);
    assert.equal(lessonExportWorkerEnabled({ RAILWAY_ENVIRONMENT: 'production', THUMBGATE_LESSON_EXPORT_WORKER: '0' }), false);
    assert.equal(lessonExportWorkerEnabled({ THUMBGATE_LESSON_EXPORT_WORKER: '1' }), true);
  });
});

describe('lesson export child process', () => {
  const fixture = (name, body) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('kills a child that hangs and reports one that dies or fails', async () => {
    await assert.rejects(exportInChild(ask(), { modulePath: fixture('hang.js', 'setInterval(() => {}, 1000);'), timeoutMs: 300 }), /exceeded 300 ms/);
    await assert.rejects(exportInChild(ask(), { modulePath: fixture('die.js', 'process.exit(3);') }), /ended without a result \(3\)/);
    await assert.rejects(exportInChild(ask({ feedbackDir: null })), /path|argument/i);
  });
});

describe('POST /v1/lessons/export with the worker on', () => {
  let handle;
  let origin;
  const post = (body = {}, key = KEY) => fetch(`${origin}/v1/lessons/export`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  before(async () => {
    const now = Date.now();
    write(tmpDir, 'telemetry-pings.jsonl', Array.from({ length: 60000 }, (_, i) => ({
      id: `ping_${i}`, receivedAt: new Date(now - i * 1000).toISOString(), eventType: 'page_view', page: '/pricing', sessionId: `s${i % 1200}`, seq: i,
    })));
    write(tmpDir, 'feedback-log.jsonl', Array.from({ length: 300 }, (_, i) => ({
      ...(i % 2 ? A : B), id: `fb_${i}`, signal: i % 3 ? 'negative' : 'positive', context: `lesson ${i}`, tags: ['t'], timestamp: new Date(now - i * 1000).toISOString(),
    })));
    write(tmpDir, 'memory-log.jsonl', [{ ...A, id: 'mem_1', title: 'memory', tags: [] }]);
    handle = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
  });

  after(() => { handle?.server.close(); });

  it('keeps pages answering while a burst of syncs waits for one export', async () => {
    const started = Date.now();
    let done = false;
    const burst = Promise.all(Array.from({ length: 5 }, () => post({ inline: true }))).finally(() => { done = true; });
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
    const responses = await burst;
    const elapsed = Date.now() - started;
    const bodies = await Promise.all(responses.map((res) => res.json()));
    assert.deepEqual(responses.map((res) => res.status), Array(5).fill(200));
    assert.equal(bodies[0].exported, 301);
    assert.equal(new Set(bodies.map((body) => body.exportedAt)).size, 1, 'the burst shares one export');
    assert.ok(probes >= 3, `expected page loads during the export, got ${probes} in ${elapsed} ms`);
    assert.ok(slowest < elapsed / 2, `a page took ${slowest} ms of a ${elapsed} ms export`);
  });

  it('returns the same bundle as the in-process export', async () => {
    const request = { projectKey: A.projectKey, signal: 'down', tags: ['t'] };
    const hosted = await (await post(request)).json();
    process.env.THUMBGATE_LESSON_EXPORT_WORKER = '0';
    let local;
    try { local = await (await post(request)).json(); } finally { process.env.THUMBGATE_LESSON_EXPORT_WORKER = '1'; }
    const comparable = (body) => ({ ...body, exportedAt: null, bundle: { ...body.bundle, exportedAt: null } });
    assert.ok(hosted.exported > 0);
    assert.deepEqual(comparable(hosted), comparable(local));
  });

  it('keeps the project a local server derives from the session, in both modes', async () => {
    const session = { sessionId: 'local-session-7', source: 'claude' };
    fs.appendFileSync(path.join(tmpDir, 'feedback-log.jsonl'), [
      { ...session, id: 'fb_anchor', remoteUrl: 'https://github.com/fixture/alpha', signal: 'negative', context: 'names its repository', timestamp: '2026-12-01T10:00:00Z' },
      { ...session, id: 'fb_session', signal: 'negative', context: 'only the session', timestamp: '2026-12-01T10:05:00Z' },
      { ...session, id: 'fb_anchor_2', remoteUrl: 'https://github.com/fixture/alpha', signal: 'negative', context: 'later', timestamp: '2026-12-01T10:10:00Z' },
    ].map((row) => `${JSON.stringify(row)}\n`).join(''));
    const projectOf = async () => (await (await post()).json()).bundle.lessons.find((lesson) => lesson.id === 'fb_session')?.projectKey;
    assert.equal(await projectOf(), A.projectKey);
    process.env.THUMBGATE_LESSON_EXPORT_WORKER = '0';
    try { assert.equal(await projectOf(), A.projectKey); } finally { process.env.THUMBGATE_LESSON_EXPORT_WORKER = '1'; }
  });

  it('includes a thumb recorded a moment ago', async () => {
    await (await post()).json();
    fs.appendFileSync(path.join(tmpDir, 'feedback-log.jsonl'), `${JSON.stringify({ ...A, id: 'fb_new', signal: 'negative', context: 'just now' })}\n`);
    const body = await (await post()).json();
    assert.ok(body.bundle.lessons.some((lesson) => lesson.id === 'fb_new'));
  });

  it('uses project evidence and folder exclusions recorded a moment ago', async () => {
    const exported = async (id) => (await (await post()).json()).bundle.lessons.find((lesson) => lesson.id === id);
    fs.appendFileSync(path.join(tmpDir, 'feedback-log.jsonl'), `${JSON.stringify({ id: 'fb_agent', agentId: 'agent-9', signal: 'negative', context: 'by an agent' })}\n`);
    assert.equal((await exported('fb_agent')).projectKey, 'unassigned');
    write(tmpDir, 'agent-registry.jsonl', [{ id: 'agent-9', remoteUrl: 'https://github.com/fixture/alpha', registeredAt: '2026-12-01T00:00:00Z' }]);
    assert.equal((await exported('fb_agent')).projectKey, A.projectKey);

    const store = path.join(tmpDir, 'projects', 'private');
    fs.mkdirSync(store, { recursive: true });
    write(store, 'feedback-log.jsonl', [{ ...B, id: 'fb_private', signal: 'negative', context: 'private work' }]);
    assert.ok(await exported('fb_private'));
    fs.mkdirSync(path.join(tmpDir, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.thumbgate', 'excluded-stores.txt'), `${store}\n`);
    try { assert.equal(await exported('fb_private'), undefined); } finally { fs.unlinkSync(path.join(tmpDir, '.thumbgate', 'excluded-stores.txt')); }
  });

  it('answers 503 with Retry-After when the export cannot be built, and still checks the key first', async (t) => {
    t.mock.method(console, 'error', () => {});
    const file = path.join(tmpDir, 'telemetry-log.jsonl');
    fs.symlinkSync(path.join(tmpDir, 'memory-log.jsonl'), file); // the catalog refuses symlinked logs
    fs.appendFileSync(path.join(tmpDir, 'memory-log.jsonl'), `${JSON.stringify({ ...A, id: 'mem_2', title: 'changes the version' })}\n`);
    try {
      const res = await post();
      assert.equal(res.status, 503);
      assert.ok(Number(res.headers.get('retry-after')) > 0);
      assert.equal((await post({}, 'wrong')).status, 401, 'the key is still checked first during the cooldown');
      assert.equal((await fetch(`${origin}/health`)).status, 200);
    } finally {
      fs.unlinkSync(file);
    }
  });
});
