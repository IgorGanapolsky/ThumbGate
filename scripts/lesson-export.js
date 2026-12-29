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

const { childJobEnabled, createChildJobRunner, isChildJob, runInChild, serveChildJob } = require('./child-job');
const { projectForRecord, matchesProject } = require('./project-identity');
const { accountAttribution, readProjectRows } = require('./project-catalog');
const { normalizeFeedbackStrength } = require('./feedback-schema');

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
  return createChildJobRunner({ name: 'Lesson export', code: 'LESSON_EXPORT_BUSY', compute: exportInChild, ...overrides });
}

// Hosted deployments only. THUMBGATE_LESSON_EXPORT_WORKER=1 or 0 overrides.
function lessonExportWorkerEnabled(env = process.env) {
  return childJobEnabled('THUMBGATE_LESSON_EXPORT_WORKER', env);
}

if (isChildJob(module, CHILD_FLAG)) serveChildJob(buildLessonExport);

module.exports = { buildLessonExport, createLessonExportRunner, exportInChild, lessonExportWorkerEnabled, normalizeLessonSignal };
