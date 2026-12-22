#!/usr/bin/env node
'use strict';

// Builds the bundle behind POST /v1/lessons/export and, on the hosted service, builds it outside the web server.
//
// WHY: attributing lessons to projects reads every signal log of the account, the telemetry log included. On
// 2026-12-21 one export held thumbgate.ai for about 4 seconds, and the session-start sync of the CLI
// (scripts/hosted-feedback-sync.js) sends them in bursts, so every page froze for 8 seconds or more while most syncs
// hit their own 8 second limit. Here one child process at a time builds the bundle and callers share it. A caller waits a
// bounded time and then gets "busy" (HTTP 503 with Retry-After). Same approach as scripts/billing-summary-worker.js.

const fs = require('node:fs');
const { fork } = require('node:child_process');
const { projectForRecord } = require('./project-identity');
const { SIGNAL_FILES, accountAttribution, readProjectRows, signalPaths } = require('./project-catalog');
const { excludedRoots } = require('./feedback-store-registry');

// The telemetry logs change every few seconds on the hosted service, so a change there is picked up by ttlMs instead.
const VERSIONED_FILES = SIGNAL_FILES.filter((name) => !name.startsWith('telemetry-'));
const DEFAULTS = Object.freeze({
  ttlMs: 60 * 1000, // enough for a burst of syncs; bounds how long a project named only in a telemetry log is missed
  failureCooldownMs: 30 * 1000, // after a failed job, the same export is refused this long instead of starting a new child
  waitMs: 7 * 1000, // below the 8 s timeout of scripts/hosted-feedback-sync.js
  jobTimeoutMs: 60 * 1000, // the child is killed after this
  maxQueuedJobs: 2, // jobs waiting behind the running one
  maxCachedExports: 4,
  childHeapMb: 2048,
});

function normalizeLessonSignal(signal) {
  const value = String(signal || '').toLowerCase();
  if (value === 'up' || value === 'positive' || value === 'thumbs_up') return 'up';
  if (value === 'down' || value === 'negative' || value === 'thumbs_down') return 'down';
  return 'down';
}

// request: { feedbackDir, projectKey, tags, signal, localPathEvidence }. The last one is set by a local server only and lets
// rows without a machine id keep the project of their session.
function buildLessonExport({ feedbackDir, projectKey, tags, signal, localPathEvidence }) {
  // Both files share one attribution: building it is nearly all of the cost.
  const options = { projectKey, localPathEvidence };
  options.attribution = accountAttribution(feedbackDir, options);
  const feedbacks = readProjectRows(feedbackDir, 'feedback-log.jsonl', options);
  const memories = readProjectRows(feedbackDir, 'memory-log.jsonl', options);

  // Merge into unified lesson records; the memory row wins where both have a field.
  const merged = new Map();
  for (const rec of [...feedbacks, ...memories]) {
    if (!rec.id) continue;
    const key = `${rec.projectKey}:${rec.id}`;
    merged.set(key, { ...merged.get(key), ...rec });
  }

  let lessons = [...merged.values()];
  if (Array.isArray(tags) && tags.length > 0) {
    lessons = lessons.filter((lesson) => Array.isArray(lesson.tags) && tags.some((tag) => lesson.tags.includes(tag)));
  }
  if (signal) lessons = lessons.filter((lesson) => normalizeLessonSignal(lesson.signal) === signal);

  return {
    version: '1.0.0',
    exportedAt: new Date().toISOString(),
    source: {
      projectKey,
      label: projectKey ? 'Project export' : 'Account export',
    },
    lessonCount: lessons.length,
    lessons: lessons.map((lesson) => ({
      ...projectForRecord(lesson),
      id: lesson.id,
      signal: normalizeLessonSignal(lesson.signal),
      title: lesson.title || lesson.context || '',
      context: lesson.context || '',
      whatWentWrong: lesson.whatWentWrong || '',
      whatWorked: lesson.whatWorked || '',
      whatToChange: lesson.whatToChange || '',
      tags: Array.isArray(lesson.tags) ? lesson.tags : [],
      timestamp: lesson.timestamp || null,
      failureType: lesson.failureType || null,
      skill: lesson.skill || null,
      structuredRule: lesson.structuredRule || lesson.rule || null,
      diagnosis: lesson.diagnosis || null,
    })),
  };
}

function busyError(message, retryAfterSeconds = 30) {
  return Object.assign(new Error(message), { code: 'LESSON_EXPORT_BUSY', statusCode: 503, retryAfterSeconds });
}

// Builds the bundle in a child process. Rejects when the child fails, never throws into the server.
function exportInChild(request, { timeoutMs = DEFAULTS.jobTimeoutMs, heapMb = DEFAULTS.childHeapMb, modulePath = __filename } = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(modulePath, ['--lesson-export-child'], {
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
    const timer = setTimeout(() => finish(reject, new Error(`lesson export child exceeded ${timeoutMs} ms`)), timeoutMs);
    child.once('error', (error) => finish(reject, error));
    child.once('exit', (code, signal) => finish(reject, new Error(`lesson export child ended without a result (${signal || code})`)));
    child.once('message', (message) => {
      if (message?.bundle) finish(resolve, message.bundle);
      else finish(reject, new Error(message?.error || 'lesson export child failed'));
    });
    child.send({ request }, (error) => { if (error) finish(reject, error); });
  });
}

// Changes when a lesson or project evidence is recorded, edited or deleted, or the owner excludes a folder, so the very
// next export has the new thumb and leaves out an excluded project. A wrong project matters: the CLI imports each lesson
// once, into the checkout it was exported for.
function exportVersion(feedbackDir) {
  const files = VERSIONED_FILES.flatMap((name) => signalPaths(feedbackDir, name)).map((file) => {
    const { size, mtimeMs } = fs.statSync(file);
    return [file, size, mtimeMs];
  });
  return [excludedRoots(process.env), files];
}

function createLessonExportRunner(overrides = {}) {
  const settings = { ...DEFAULTS, compute: exportInChild, version: exportVersion, now: Date.now, ...overrides };
  const cache = new Map(); // key -> { bundle, expiresAt }
  const pending = new Map(); // key -> promise of the bundle
  const failedUntil = new Map(); // key -> time before which a failed job is not repeated
  let queuedJobs = 0;
  let tail = Promise.resolve();

  function store(key, bundle) {
    const now = settings.now();
    for (const [old, entry] of cache) if (entry.expiresAt <= now) cache.delete(old);
    while (cache.size >= settings.maxCachedExports) cache.delete(cache.keys().next().value);
    cache.set(key, { bundle, expiresAt: now + settings.ttlMs });
  }

  function startJob(key, request) {
    const now = settings.now();
    for (const [old, until] of failedUntil) if (until <= now) failedUntil.delete(old);
    if (failedUntil.has(key)) throw busyError('Lesson export could not be built. Try again shortly.');
    // One runs, maxQueuedJobs wait; anything past that is told to come back.
    if (queuedJobs > settings.maxQueuedJobs) throw busyError('Lesson export is busy. Try again shortly.');
    queuedJobs += 1;
    const job = tail.then(() => settings.compute(request, { timeoutMs: settings.jobTimeoutMs, heapMb: settings.childHeapMb })).then((bundle) => {
      store(key, bundle);
      return bundle;
    }).catch((error) => {
      // Logged here, once, because the callers may all have given up by now.
      console.error('[lesson-export] worker failed:', error?.message || error);
      failedUntil.set(key, settings.now() + settings.failureCooldownMs);
      throw busyError('Lesson export could not be built. Try again shortly.');
    }).finally(() => {
      queuedJobs -= 1;
      pending.delete(key);
    });
    tail = job.catch(() => {});
    pending.set(key, job);
    return job;
  }

  async function get(request) {
    const key = JSON.stringify([request, settings.version(request.feedbackDir)]);
    const hit = cache.get(key);
    if (hit && hit.expiresAt > settings.now()) return hit.bundle;
    const job = pending.get(key) || startJob(key, request);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(busyError('Lesson export is still being built. Try again shortly.', 10)), settings.waitMs);
      timer.unref?.();
    });
    // A caller that gives up leaves the job running, so the next caller finds the bundle ready.
    try { return await Promise.race([job, timeout]); } finally { clearTimeout(timer); }
  }

  return { get };
}

// Hosted deployments only (Railway sets RAILWAY_ENVIRONMENT). THUMBGATE_LESSON_EXPORT_WORKER=1 or 0 overrides.
function lessonExportWorkerEnabled(env = process.env) {
  if (env.THUMBGATE_LESSON_EXPORT_WORKER === '1') return true;
  if (env.THUMBGATE_LESSON_EXPORT_WORKER === '0') return false;
  return Boolean(env.RAILWAY_ENVIRONMENT) && !env.NODE_TEST_CONTEXT;
}

function runChild() {
  // The server went away: stop at the next turn of the event loop instead of finishing work nobody reads.
  process.once('disconnect', () => process.exit(1));
  process.once('message', ({ request }) => {
    let reply;
    try {
      reply = { bundle: buildLessonExport(request) };
    } catch (error) {
      reply = { error: error?.message || String(error) };
    }
    process.send(reply, () => process.exit(reply.bundle ? 0 : 1));
  });
}

if (require.main === module && process.argv.includes('--lesson-export-child') && process.send) runChild();

module.exports = { buildLessonExport, createLessonExportRunner, exportInChild, lessonExportWorkerEnabled, normalizeLessonSignal };
