'use strict';

// Runs one slow, read-only computation of the web server in a child process.
//
// WHY: the hosted server is one thread. A computation that parses the account's logs on it stops every page until it ends
// (thumbgate.ai, 2026-12-21 and 22). Callers that overlap share one job; past a small queue they are told to come back
// (HTTP 503 with Retry-After). Used by scripts/lesson-export.js and scripts/metrics-real.js.

const { fork } = require('node:child_process');

const DEFAULTS = Object.freeze({
  ttlMs: 0, // how long a finished answer is reused; 0 = never
  staleWhileRevalidateMs: 0, // how long after ttlMs an existing answer is served immediately while refreshing in the background
  failureCooldownMs: 30 * 1000, // after a failed job, the same request is refused this long instead of starting a new child
  jobTimeoutMs: 120 * 1000, // the child is killed after this
  maxQueuedJobs: 2, // jobs waiting behind the running one
  childHeapMb: 2048,
});
const SLOW_JOB_MS = 5000; // a job at least this long is logged with where its time went

// Runs `node modulePath flag` and resolves with its answer. Rejects when the child fails, never throws into the server.
function runInChild(modulePath, flag, request, { timeoutMs = DEFAULTS.jobTimeoutMs, heapMb = DEFAULTS.childHeapMb, slowMs = SLOW_JOB_MS } = {}) {
  const label = flag.replace(/^--|-child$/g, '');
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const child = fork(modulePath, [flag], {
      execArgv: [`--max-old-space-size=${heapMb}`],
      env: process.env,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const forkMs = performance.now() - startedAt;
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
    const timer = setTimeout(() => finish(reject, new Error(`${label} child exceeded ${timeoutMs} ms`)), timeoutMs);
    child.once('error', (error) => finish(reject, error));
    child.once('exit', (code, signal) => finish(reject, new Error(`${label} child ended without a result (${signal || code})`)));
    child.once('message', (message) => {
      const totalMs = performance.now() - startedAt;
      if (totalMs >= slowMs) {
        console.warn(`[${label}] slow job: ${Math.round(totalMs)} ms, of which ${Math.round(forkMs)} ms in fork() and ${Math.round(message?.workMs || 0)} ms of work in the child`);
      }
      if (message && 'result' in message) finish(resolve, message.result);
      else finish(reject, new Error(message?.error || `${label} child failed`));
    });
    child.send({ request }, (error) => { if (error) finish(reject, error); });
  });
}

// The child's side: answers the one request it is sent, then exits.
function serveChildJob(build) {
  // The server went away: stop at the next turn of the event loop instead of finishing work nobody reads.
  process.once('disconnect', () => process.exit(1));
  process.once('message', async ({ request }) => {
    const startedAt = performance.now();
    let reply;
    try {
      reply = { result: await build(request) };
    } catch (error) {
      reply = { error: error?.message || String(error) };
    }
    process.send({ ...reply, workMs: performance.now() - startedAt }, () => process.exit('result' in reply ? 0 : 1));
  });
}

function isChildJob(mainModule, flag) {
  return require.main === mainModule && process.argv.includes(flag) && Boolean(process.send);
}

// compute(request, { timeoutMs, heapMb }) -> promise. `name` starts the messages, `code` marks the "busy" error.
function createChildJobRunner({ name, code, compute, now = Date.now, keyFor = JSON.stringify, ...overrides }) {
  const settings = { ...DEFAULTS, ...overrides };
  const pending = new Map(); // key -> { promise, started }: the job a new caller can share
  const failedUntil = new Map(); // key -> time before which a failed job is not repeated
  const finished = new Map(); // key -> { value, until }; empty while ttlMs is 0
  let open = 0; // jobs running or waiting, those clear() took out of `pending` included
  let tail = Promise.resolve();
  const busy = (message) => Object.assign(new Error(message), { code, statusCode: 503, retryAfterSeconds: 30 });

  function startJob(key, request) {
    const entry = { promise: null, started: false };
    const job = tail.then(() => {
      entry.started = true;
      return compute(request, { timeoutMs: settings.jobTimeoutMs, heapMb: settings.childHeapMb });
    }).then((value) => {
      if (settings.ttlMs > 0 && pending.get(key) === entry) {
        const doneAt = now();
        const until = doneAt + settings.ttlMs;
        const rawSwr = typeof settings.staleWhileRevalidateMs === 'function'
          ? settings.staleWhileRevalidateMs()
          : settings.staleWhileRevalidateMs;
        const swrMs = Number.isFinite(rawSwr) ? Math.max(0, rawSwr) : 0;
        finished.set(key, { value, until, staleUntil: until + swrMs });
      }
      return value;
    }, (error) => {
      // Logged here, once, because the callers may all have given up by now.
      console.error(`[${name.toLowerCase().replaceAll(' ', '-')}] worker failed:`, error?.message || error);
      failedUntil.set(key, now() + settings.failureCooldownMs);
      throw busy(`${name} could not be built. Try again shortly.`);
    }).finally(() => {
      open -= 1;
      if (pending.get(key) === entry) pending.delete(key);
    });
    open += 1;
    entry.promise = job;
    tail = job.catch(() => {});
    pending.set(key, entry);
    return job;
  }

  async function get(request) {
    const key = keyFor(request);
    const at = now();
    for (const [old, entry] of finished) if (entry.staleUntil <= at) finished.delete(old);
    for (const [old, until] of failedUntil) if (until <= at) failedUntil.delete(old);
    const cached = finished.get(key);
    if (cached) {
      if (cached.until <= at && !pending.has(key) && !failedUntil.has(key) && open <= settings.maxQueuedJobs) {
        startJob(key, request).catch(() => {});
      }
      return cached.value;
    }
    if (pending.has(key)) return pending.get(key).promise;
    if (failedUntil.has(key)) throw busy(`${name} could not be built. Try again shortly.`);
    // One runs, maxQueuedJobs wait; anything past that is told to come back.
    if (open > settings.maxQueuedJobs) throw busy(`${name} is busy. Try again shortly.`);
    return startJob(key, request);
  }

  // The data changed: the next caller gets an answer built from here on. A job still waiting its turn will read the new data, so
  // it stays shared, and a failed job keeps its cooldown: however often this is called, at most one job runs and one waits per request.
  function clear() {
    finished.clear();
    for (const [key, entry] of pending) if (entry.started) pending.delete(key);
  }

  function markStale() {
    for (const [key, entry] of finished) {
      if (entry.staleUntil > entry.until) entry.until = 0;
      else finished.delete(key);
    }
  }

  return { get, clear, markStale };
}

// Hosted deployments only (Railway sets RAILWAY_ENVIRONMENT); the named variable, 1 or 0, overrides.
function childJobEnabled(variable, env = process.env) {
  if (env[variable] === '1') return true;
  if (env[variable] === '0') return false;
  return Boolean(env.RAILWAY_ENVIRONMENT) && !env.NODE_TEST_CONTEXT;
}

module.exports = { childJobEnabled, createChildJobRunner, isChildJob, runInChild, serveChildJob };
