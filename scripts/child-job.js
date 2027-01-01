'use strict';

// Runs one slow, read-only computation of the web server in a child process.
//
// WHY: the hosted server is one thread. A computation that parses the account's logs on it stops every page until it ends
// (thumbgate.ai, 2026-12-21 and 22). Callers that overlap share one job; past a small queue they are told to come back
// (HTTP 503 with Retry-After). Used by scripts/lesson-export.js and scripts/metrics-real.js.

const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PERSIST_SCHEMA_VERSION = 1;
const DEFAULT_PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PERSISTED_ENTRIES = 32;
const DEFAULT_MAX_PERSISTED_BYTES = 10 * 1024 * 1024;

const DEFAULTS = Object.freeze({
  ttlMs: 0, // how long a finished answer is reused; 0 = never
  staleWhileRevalidateMs: 0, // how long after ttlMs an existing answer is served immediately while refreshing in the background
  failureCooldownMs: 30 * 1000, // after a failed job, the same request is refused this long instead of starting a new child
  jobTimeoutMs: 120 * 1000, // the child is killed after this
  maxQueuedJobs: 2, // jobs waiting behind the running one
  childHeapMb: 2048,
  persistDir: null, // optional directory or (request) => dir for cold-start fallback snapshots on persistent disk (/data)
  persistNamespace: null,
  persistKeyFor: null,
  persistMaxAgeMs: null,
  persistVersion: PERSIST_SCHEMA_VERSION,
  maxPersistedEntries: DEFAULT_MAX_PERSISTED_ENTRIES,
  maxPersistedBytes: DEFAULT_MAX_PERSISTED_BYTES,
  shouldCache: null,
  shouldPersist: null,
  shouldReplacePersisted: null,
  getRevision: null,
});
const SLOW_JOB_MS = 5000; // a job at least this long is logged with where its time went

function resolveNumericSetting(value, request, fallback = 0) {
  const raw = typeof value === 'function' ? value(request) : value;
  return Number.isFinite(raw) ? Math.max(0, raw) : fallback;
}

function resolveWarmCacheDir(feedbackDir = null, env = process.env) {
  if (env.THUMBGATE_WARM_CACHE === '0') return null;
  if (typeof env.THUMBGATE_WARM_CACHE_DIR === 'string' && env.THUMBGATE_WARM_CACHE_DIR.trim()) {
    return path.resolve(env.THUMBGATE_WARM_CACHE_DIR.trim());
  }
  if (typeof env.RAILWAY_VOLUME_MOUNT_PATH === 'string' && env.RAILWAY_VOLUME_MOUNT_PATH.trim()) {
    return path.join(path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH.trim()), 'warm-cache');
  }
  if (feedbackDir && (env.THUMBGATE_WARM_CACHE === '1' || (env.RAILWAY_ENVIRONMENT && !env.NODE_TEST_CONTEXT))) {
    return path.join(path.resolve(feedbackDir), '.warm-cache');
  }
  return null;
}

function resolvePersistMaxAgeMs(fallback = DEFAULT_PERSIST_MAX_AGE_MS, env = process.env) {
  const raw = Number(env.THUMBGATE_WARM_CACHE_MAX_AGE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function sanitizeNamespace(namespace) {
  const cleaned = String(namespace || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'default';
}

function hashPersistKey(cacheSpec) {
  return crypto.createHash('sha256').update(String(cacheSpec)).digest('hex');
}

function snapshotFilePath(baseDir, namespace, keyHash) {
  if (!baseDir || !/^[a-f0-9]{64}$/.test(keyHash)) return null;
  const nsDir = path.join(path.resolve(baseDir), sanitizeNamespace(namespace));
  const file = path.join(nsDir, `${keyHash}.json`);
  if (!file.startsWith(`${nsDir}${path.sep}`)) return null;
  return { nsDir, file };
}

function readPersistedSnapshot(baseDir, namespace, keyHash, { maxAgeMs, now = Date.now, version = PERSIST_SCHEMA_VERSION, maxBytes = DEFAULT_MAX_PERSISTED_BYTES } = {}) {
  const target = snapshotFilePath(baseDir, namespace, keyHash);
  if (!target) return null;
  try {
    const stat = fs.lstatSync(target.file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
    const parsed = JSON.parse(fs.readFileSync(target.file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== version || parsed.keyHash !== keyHash) return null;
    if (!Number.isFinite(parsed.savedAt) || !('value' in parsed)) return null;
    if (parsed.meta !== undefined && parsed.meta !== null && (typeof parsed.meta !== 'object' || Array.isArray(parsed.meta))) return null;
    const ageMs = now() - parsed.savedAt;
    if (ageMs > maxAgeMs) return null;
    return { value: parsed.value, savedAt: parsed.savedAt, meta: parsed.meta || null };
  } catch {
    return null;
  }
}

function prunePersistedSnapshots(nsDir, maxEntries) {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) return;
  try {
    const entries = fs.readdirSync(nsDir)
      .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      .map((name) => {
        const file = path.join(nsDir, name);
        try {
          const stat = fs.lstatSync(file);
          return stat.isFile() && !stat.isSymbolicLink() ? { file, mtimeMs: stat.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (entries.length <= maxEntries) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const stale of entries.slice(0, entries.length - maxEntries)) {
      try { fs.unlinkSync(stale.file); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

function writePersistedSnapshot(baseDir, namespace, keyHash, {
  value,
  savedAt,
  meta = null,
  version = PERSIST_SCHEMA_VERSION,
  maxAgeMs = DEFAULT_PERSIST_MAX_AGE_MS,
  maxEntries = DEFAULT_MAX_PERSISTED_ENTRIES,
  maxBytes = DEFAULT_MAX_PERSISTED_BYTES,
  shouldReplace = null,
} = {}) {
  const target = snapshotFilePath(baseDir, namespace, keyHash);
  if (!target) return false;
  let tmp = null;
  try {
    if (typeof shouldReplace === 'function') {
      const existing = readPersistedSnapshot(baseDir, namespace, keyHash, {
        maxAgeMs,
        now: () => savedAt,
        version,
        maxBytes,
      });
      if (existing && shouldReplace(existing.value, value) === false) return false;
    }
    const payload = JSON.stringify({ version, savedAt, keyHash, meta, value });
    if (Buffer.byteLength(payload, 'utf8') > maxBytes) return false;
    fs.mkdirSync(target.nsDir, { recursive: true });
    tmp = `${target.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, target.file);
    tmp = null;
    prunePersistedSnapshots(target.nsDir, maxEntries);
    return true;
  } catch {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    return false;
  }
}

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
  const persistNamespace = settings.persistNamespace || name;
  const pending = new Map(); // key -> { promise, started }: the job a new caller can share
  const failedUntil = new Map(); // key -> time before which a failed job is not repeated
  const finished = new Map(); // key -> { value, until, staleUntil, revision, savedAt, persisted }
  let open = 0; // jobs running or waiting, those clear() took out of `pending` included
  let staleEpoch = 0;
  let tail = Promise.resolve();
  const busy = (message) => Object.assign(new Error(message), { code, statusCode: 503, retryAfterSeconds: 30 });

  function resolvePersistDir(request) {
    if (!settings.persistDir) return null;
    const raw = typeof settings.persistDir === 'function' ? settings.persistDir(request) : settings.persistDir;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  }

  function readRevision(request) {
    if (typeof settings.getRevision !== 'function') return { value: null, error: null };
    try {
      return { value: settings.getRevision(request), error: null };
    } catch (error) {
      return { value: null, error };
    }
  }

  function persistKeyHashFor(request) {
    return hashPersistKey((settings.persistKeyFor || keyFor)(request));
  }

  function rememberFinished(key, rec) {
    finished.delete(key);
    finished.set(key, rec);
    const cap = Number.isInteger(settings.maxPersistedEntries) && settings.maxPersistedEntries > 0 ? settings.maxPersistedEntries : DEFAULT_MAX_PERSISTED_ENTRIES;
    while (finished.size > cap) finished.delete(finished.keys().next().value);
  }

  function startJob(key, request) {
    const entry = { promise: null, started: false };
    let startedRevision = { error: false, value: null }, startEpoch = staleEpoch;
    const startBaseDir = resolvePersistDir(request);
    const startKeyHash = startBaseDir ? persistKeyHashFor(request) : null;
    const job = tail.then(() => {
      entry.started = true;
      startedRevision = readRevision(request);
      startEpoch = staleEpoch;
      return compute(request, { timeoutMs: settings.jobTimeoutMs, heapMb: settings.childHeapMb });
    }).then((value) => {
      if (pending.get(key) === entry) {
        const doneAt = now();
        const ttlMs = resolveNumericSetting(settings.ttlMs, request, 0);
        const swrMs = resolveNumericSetting(settings.staleWhileRevalidateMs, request, 0);
        const revision = startedRevision.error ? null : startedRevision.value;
        const cacheOk = !settings.shouldCache || settings.shouldCache(request, value);
        if (ttlMs > 0 && cacheOk) {
          const until = startEpoch === staleEpoch ? doneAt + ttlMs : 0;
          rememberFinished(key, { value, until, staleUntil: doneAt + ttlMs + swrMs, revision, savedAt: doneAt, persisted: false });
        }
        const persistOk = cacheOk && (!settings.shouldPersist || settings.shouldPersist(request, value));
        if (startBaseDir && startKeyHash && persistOk && startEpoch === staleEpoch) {
          writePersistedSnapshot(startBaseDir, persistNamespace, startKeyHash, {
            value,
            savedAt: doneAt,
            meta: revision !== null ? { revision } : null,
            version: settings.persistVersion,
            maxAgeMs: resolveNumericSetting(settings.persistMaxAgeMs, request, resolvePersistMaxAgeMs()),
            maxEntries: settings.maxPersistedEntries,
            maxBytes: settings.maxPersistedBytes,
            shouldReplace: settings.shouldReplacePersisted,
          });
        }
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

  async function getWithMeta(request) {
    const key = keyFor(request);
    const at = now();
    for (const [old, entry] of finished) if (entry.staleUntil <= at) finished.delete(old);
    for (const [old, until] of failedUntil) if (until <= at) failedUntil.delete(old);

    const revisionState = readRevision(request);
    if (!revisionState.error) {
      const cached = finished.get(key);
      if (cached) {
        const staleByTime = cached.until <= at;
        const staleByRevision = Boolean(settings.getRevision && cached.revision !== revisionState.value);
        if (staleByTime || staleByRevision) {
          if (!pending.has(key) && !failedUntil.has(key) && open <= settings.maxQueuedJobs) {
            startJob(key, request).catch(() => {});
          }
          return {
            value: cached.value,
            cacheStatus: cached.persisted ? 'persisted-warming' : 'stale-while-revalidate',
            savedAt: cached.savedAt,
          };
        }
        return {
          value: cached.value,
          cacheStatus: cached.persisted ? 'persisted-hit' : 'hit',
          savedAt: cached.savedAt,
        };
      }

      const baseDir = resolvePersistDir(request);
      if (baseDir) {
        const keyHash = hashPersistKey((settings.persistKeyFor || keyFor)(request));
        const maxAgeMs = resolveNumericSetting(settings.persistMaxAgeMs, request, resolvePersistMaxAgeMs());
        const persisted = readPersistedSnapshot(baseDir, persistNamespace, keyHash, {
          maxAgeMs,
          now,
          version: settings.persistVersion,
          maxBytes: settings.maxPersistedBytes,
        });
        if (persisted) {
          const ttlMs = resolveNumericSetting(settings.ttlMs, request, 0);
          const swrMs = resolveNumericSetting(settings.staleWhileRevalidateMs, request, 0);
          const persistedRevision = persisted.meta && typeof persisted.meta === 'object' && 'revision' in persisted.meta ? persisted.meta.revision : null;
          const revisionMatches = !settings.getRevision || persistedRevision === revisionState.value;
          const persistedFresh = Boolean(settings.getRevision && settings.persistFreshOnRevisionMatch !== false && revisionMatches && ttlMs > 0 && (at - persisted.savedAt) < ttlMs);
          const staleUntil = Math.max(persisted.savedAt + maxAgeMs, at + Math.max(ttlMs + swrMs, 60_000));
          rememberFinished(key, {
            value: persisted.value,
            until: persistedFresh ? persisted.savedAt + ttlMs : 0,
            staleUntil,
            revision: persistedRevision,
            savedAt: persisted.savedAt,
            persisted: true,
          });
          if (!persistedFresh && !pending.has(key) && !failedUntil.has(key) && open <= settings.maxQueuedJobs) {
            startJob(key, request).catch(() => {});
          }
          return {
            value: persisted.value,
            cacheStatus: persistedFresh ? 'persisted-hit' : 'persisted-warming',
            savedAt: persisted.savedAt,
          };
        }
      }
    }

    if (pending.has(key)) return { value: await pending.get(key).promise, cacheStatus: 'miss', savedAt: now() };
    if (failedUntil.has(key)) throw busy(`${name} could not be built. Try again shortly.`);
    // One runs, maxQueuedJobs wait; anything past that is told to come back.
    if (open > settings.maxQueuedJobs) throw busy(`${name} is busy. Try again shortly.`);
    return { value: await startJob(key, request), cacheStatus: 'miss', savedAt: now() };
  }

  async function get(request) {
    return (await getWithMeta(request)).value;
  }

  function warm(request) {
    const key = keyFor(request);
    const at = now();
    for (const [old, entry] of finished) if (entry.staleUntil <= at) finished.delete(old);
    for (const [old, until] of failedUntil) if (until <= at) failedUntil.delete(old);
    const revisionState = readRevision(request);
    if (revisionState.error) return Promise.resolve(false);
    const cached = finished.get(key);
    const fresh = cached
      && cached.until > at
      && (!settings.getRevision || cached.revision === revisionState.value);
    if (fresh || pending.has(key) || failedUntil.has(key) || open > settings.maxQueuedJobs) {
      return Promise.resolve(false);
    }
    return startJob(key, request).then(() => true, () => false);
  }

  // The data changed: the next caller gets an answer built from here on. A job still waiting its turn will read the new data, so
  // it stays shared, and a failed job keeps its cooldown: however often this is called, at most one job runs and one waits per request.
  function clear({ purgePersisted = null } = {}) {
    staleEpoch += 1;
    finished.clear();
    for (const [key, entry] of pending) if (entry.started) pending.delete(key);
    if (typeof purgePersisted === 'string' && purgePersisted.trim()) {
      const nsDir = path.join(path.resolve(purgePersisted.trim()), sanitizeNamespace(persistNamespace));
      try {
        for (const name of fs.readdirSync(nsDir)) {
          if (/^[a-f0-9]{64}\.json$/.test(name)) try { fs.unlinkSync(path.join(nsDir, name)); } catch { /* best effort */ }
        }
      } catch { /* dir absent */ }
    }
  }

  function markStale() {
    staleEpoch += 1;
    for (const [key, entry] of finished) {
      if (entry.staleUntil > entry.until) entry.until = 0;
      else finished.delete(key);
    }
  }

  return { get, getWithMeta, warm, clear, markStale };
}

// Hosted deployments only (Railway sets RAILWAY_ENVIRONMENT); the named variable, 1 or 0, overrides.
function childJobEnabled(variable, env = process.env) {
  if (env[variable] === '1') return true;
  if (env[variable] === '0') return false;
  return Boolean(env.RAILWAY_ENVIRONMENT) && !env.NODE_TEST_CONTEXT;
}

module.exports = {
  childJobEnabled,
  createChildJobRunner,
  hashPersistKey,
  isChildJob,
  readPersistedSnapshot,
  resolvePersistMaxAgeMs,
  resolveWarmCacheDir,
  runInChild,
  serveChildJob,
  writePersistedSnapshot,
};
