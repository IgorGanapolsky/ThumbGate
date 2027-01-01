#!/usr/bin/env node
'use strict';

// Builds the bundle behind POST /v1/lessons/export and, on the hosted service, builds it outside the web server.
//
// WHY: attributing lessons to projects reads every signal log of the account, the telemetry log included. On
// 2026-12-21 one export held thumbgate.ai for about 4 seconds (Railway HTTP log), and the session-start sync of the CLI
// (scripts/hosted-feedback-sync.js) sends them in bursts, so every page froze for 8 seconds or more while most syncs hit
// their own 8 second limit. Here one child process at a time builds the bundle and callers that overlap share it; past
// a small queue they get "busy" (HTTP 503 with Retry-After; scripts/child-job.js). A finished bundle is never reused: the
// CLI imports each lesson once, into the checkout it was exported for, so an outdated project or folder exclusion would stick.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { childJobEnabled, createChildJobRunner, isChildJob, resolveWarmCacheDir, runInChild, serveChildJob } = require('./child-job');
const { projectForRecord, matchesProject } = require('./project-identity');
const { SIGNAL_FILES, accountAttribution, accountDirectories, readProjectRows } = require('./project-catalog');
const { normalizeFeedbackStrength } = require('./feedback-schema');

const LESSON_EXPORT_WARM_TTL_MS = 5 * 60 * 1000;
const LESSON_EXPORT_WARM_SWR_MS = 60 * 60 * 1000;
const REVISION_FILES = [...SIGNAL_FILES, 'thumbs-down-notes.jsonl'];

function storeExclusionHash(env = process.env, feedbackDir = null) {
  const hash = crypto.createHash('sha256');
  const envVal = String(env.THUMBGATE_EXCLUDED_STORES || '').trim();
  hash.update(envVal);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  let hasExclusions = Boolean(envVal);
  const file = path.join(home, '.thumbgate', 'excluded-stores.txt');
  try {
    const stat = fs.statSync(file);
    if (stat.isFile()) {
      hash.update(`\0excluded:${fs.realpathSync(file)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      if (stat.size <= 64 * 1024) {
        const text = fs.readFileSync(file, 'utf8');
        hash.update(text);
        if (text.trim()) hasExclusions = true;
      } else if (stat.size > 0) hasExclusions = true;
    }
  } catch { /* file absent */ }
  if (hasExclusions) {
    for (const rel of [path.join('.thumbgate', 'cache', 'project-origins.json'), path.join('.thumbgate', 'cache', 'project-identity.json')]) {
      const originFile = path.join(home, rel);
      try {
        const stat = fs.statSync(originFile);
        if (stat.isFile()) hash.update(`\0${rel}:${fs.realpathSync(originFile)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      } catch { /* file absent */ }
    }
    if (feedbackDir) {
      for (const dir of accountDirectories(feedbackDir)) {
        for (const name of ['agent-registry.jsonl', 'feedback-log.jsonl', 'memory-log.jsonl']) {
          const sigFile = path.join(dir, name);
          try {
            const stat = fs.lstatSync(sigFile);
            if (stat.isFile() && !stat.isSymbolicLink()) hash.update(`\0${sigFile}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
          } catch { /* absent */ }
        }
      }
    }
  }
  return hash.digest('hex').slice(0, 16);
}

function lessonExportExcludedHash(env = process.env, feedbackDir = null) {
  const hash = crypto.createHash('sha256');
  hash.update(storeExclusionHash(env, feedbackDir));
  const home = env.HOME || env.USERPROFILE || os.homedir();
  for (const rel of [
    path.join('.thumbgate', 'cache', 'project-origins.json'),
    path.join('.thumbgate', 'cache', 'project-identity.json'),
  ]) {
    const file = path.join(home, rel);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) hash.update(`\0${rel}:${fs.realpathSync(file)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
    } catch { /* file absent */ }
  }
  if (feedbackDir) {
    for (const dir of accountDirectories(feedbackDir)) {
      const reg = path.join(dir, 'agent-registry.jsonl');
      try {
        const stat = fs.lstatSync(reg);
        if (stat.isFile() && !stat.isSymbolicLink()) hash.update(`\0${reg}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      } catch { /* absent */ }
    }
  }
  return hash.digest('hex').slice(0, 16);
}

// Fast (<1ms) stat-based revision fingerprint for lesson export inputs. Validates symlinks fail-closed
// (matching signalPaths) and skips high-churn web page-view telemetry-pings.jsonl size/mtime noise.
function lessonExportStoreRevision(feedbackDir, env = process.env) {
  const hash = crypto.createHash('sha256');
  const excludedHash = lessonExportExcludedHash(env);
  hash.update(excludedHash);
  if (!feedbackDir) return { revisionHash: hash.digest('hex').slice(0, 24), excludedHash };
  for (const dir of accountDirectories(feedbackDir)) {
    hash.update(`\0dir:${dir}`);
    for (const filename of REVISION_FILES) {
      const file = path.join(dir, filename);
      let stat;
      try {
        stat = fs.lstatSync(file);
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error('Symlink signal file refused');
      if (!stat.isFile()) continue;
      if (filename === 'telemetry-pings.jsonl') continue;
      hash.update(`\0${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
    }
  }
  return { revisionHash: hash.digest('hex').slice(0, 24), excludedHash };
}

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
  // Hosted thumbs-down notes export as feedback events, so `sync-hosted` turns them into local lessons.
  const notes = require('./hosted-notes').noteRows(feedbackDir).feedback
    .map((note) => ({ ...note, ...projectForRecord(note) }))
    .filter((note) => matchesProject(note, projectKey));
  const feedbacks = [...readProjectRows(feedbackDir, 'feedback-log.jsonl', options), ...notes];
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
      strength: normalizeFeedbackStrength(lesson.strength),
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

const CHILD_FLAG = '--lesson-export-child';

// Builds the bundle in a child process. Rejects when the child fails, never throws into the server.
function exportInChild(request, { modulePath = __filename, ...options } = {}) {
  return runInChild(modulePath, CHILD_FLAG, request, options);
}

function createLessonExportRunner(overrides = {}) {
  const warmDir = (request) => resolveWarmCacheDir(request?.feedbackDir);
  const scopedKey = (request) => (warmDir(request)
    ? JSON.stringify({ ...request, excludedHash: lessonExportExcludedHash(process.env, request?.feedbackDir) })
    : JSON.stringify(request));
  return createChildJobRunner({
    name: 'Lesson export',
    code: 'LESSON_EXPORT_BUSY',
    keyFor: scopedKey,
    ttlMs: (request) => (warmDir(request) ? LESSON_EXPORT_WARM_TTL_MS : 0),
    staleWhileRevalidateMs: (request) => (warmDir(request) ? LESSON_EXPORT_WARM_SWR_MS : 0),
    persistDir: warmDir,
    persistNamespace: 'lesson-export',
    maxPersistedEntries: 16,
    persistKeyFor: scopedKey,
    getRevision: (request) => (warmDir(request) ? lessonExportStoreRevision(request?.feedbackDir).revisionHash : null),
    shouldPersist: (_request, value) => Boolean(value && typeof value === 'object' && Array.isArray(value.lessons)),
    compute: exportInChild,
    ...overrides,
  });
}

// Hosted deployments only. THUMBGATE_LESSON_EXPORT_WORKER=1 or 0 overrides.
function lessonExportWorkerEnabled(env = process.env) {
  return childJobEnabled('THUMBGATE_LESSON_EXPORT_WORKER', env);
}

if (isChildJob(module, CHILD_FLAG)) serveChildJob(buildLessonExport);

module.exports = {
  buildLessonExport,
  createLessonExportRunner,
  exportInChild,
  lessonExportExcludedHash,
  lessonExportStoreRevision,
  lessonExportWorkerEnabled,
  normalizeLessonSignal,
  storeExclusionHash,
};
