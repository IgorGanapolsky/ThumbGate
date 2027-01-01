#!/usr/bin/env node
'use strict';

// Answers the routes that read an account's whole store and, on the hosted service, answers them outside the web server.
//
// WHY: search, lesson search, the DPO export and the project list each parse every log of the account. On 2026-12-23 they
// stopped thumbgate.ai for 2 to 5 seconds per call, and for 18 seconds right after a deploy, while the disk was cold (Railway
// "[stall]" log). Here one child process at a time answers them and callers that ask the same thing share the answer; past a
// small queue they get "busy" (HTTP 503 with Retry-After; scripts/child-job.js). An answer is never kept for a later caller.
// Tenants and local servers have small stores and are answered in place.

const fs = require('node:fs');
const path = require('node:path');
const { childJobEnabled, createChildJobRunner, isChildJob, resolveWarmCacheDir, runInChild, serveChildJob } = require('./child-job');
const { lessonExportStoreRevision, storeExclusionHash } = require('./lesson-export');
const { exportDpoFromMemories, homeStore } = require('./export-dpo-pairs');
const { buildProjectCatalog, readProjectRows } = require('./project-catalog');
const { projectForRecord } = require('./project-identity');

function readMemoriesFile(inputPath) {
  const parsed = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  return (Array.isArray(parsed) ? parsed : parsed.memories || []).map((row) => ({ ...row, ...projectForRecord(row) }));
}

// The answer of POST /v1/dpo/export. withHomeStore adds the user's main ~/.thumbgate store and is for a local server only.
function exportDpo({ projectOptions, feedbackDir, inputPath, outputPath, includePairs, withHomeStore }) {
  let memories = inputPath ? readMemoriesFile(inputPath) : readProjectRows(feedbackDir, 'memory-log.jsonl', projectOptions);
  let home = null;
  if (withHomeStore) {
    try {
      home = homeStore(feedbackDir, memories);
    } catch (error) {
      if (process.env.THUMBGATE_DEBUG_API === '1') console.warn(`[api] home store left out of the DPO export: ${error?.message || error}`);
    }
    if (home) memories = home.memories;
  }
  // Strict pairing reads this request's feedback-log.jsonl, not the default store.
  const result = exportDpoFromMemories(memories, inputPath ? projectOptions : { ...projectOptions, feedbackDir, extraFeedbackDirs: home ? home.feedbackDirs : [] });
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, result.jsonl);
  }
  const response = {
    pairs: result.pairs.length,
    pairCount: result.pairs.length,
    errors: result.errors.length,
    learnings: result.learnings.length,
    unpairedErrors: result.unpairedErrors.length,
    unpairedLearnings: result.unpairedLearnings.length,
    // Why each record did not become a pair (counts only, no content), e.g. no_rejected_action_recorded.
    droppedByReason: result.droppedByReason || {},
    // Unpaired KTO rows ({ prompt, completion, label }) from every thumbs record with a prompt and an agent action.
    ktoCount: (result.ktoRecords || []).length,
    ktoSkippedByReason: result.ktoSkippedByReason || {},
    homeStoreMemories: home ? home.memoriesAdded : 0,
    outputPath,
  };
  if (includePairs) {
    response.records = result.pairs;
    response.ktoRecords = result.ktoRecords || [];
  }
  return response;
}

const QUERIES = {
  dpoExport: exportDpo,
  // Loaded on use: the public package may come without it, and the server checks that first.
  lessonSearch: ({ query, options }) => require('./lesson-search').searchLessons(query, options),
  projects: ({ feedbackDir, projectOptions }) => buildProjectCatalog(feedbackDir, projectOptions),
  search: (options) => require('./thumbgate-search').searchThumbgateAsync(options),
};

// request: { kind, input }, plain data only, because it crosses to the child as JSON.
async function runStoreQuery({ kind, input }) {
  return QUERIES[kind](input);
}

const CHILD_FLAG = '--store-query-child';

// A query that throws (no search text, an unreadable input file) has answered: the caller gets that error as it would in place.
// Only a child that dies or runs out of time counts as a failed job, which holds the same request back for a while.
async function answerInChild(request) {
  try {
    return { value: await runStoreQuery(request) };
  } catch (error) {
    return { error: { message: error?.message || String(error), statusCode: error?.statusCode } };
  }
}

const SEARCH_WARM_TTL_MS = 60_000;
const SEARCH_WARM_SWR_MS = 30 * 60 * 1000;
const WARM_CACHEABLE_KINDS = new Set(['search', 'lessonSearch']);

function storeQueryFeedbackDir(request) {
  return request?.input?.feedbackDir || request?.input?.options?.feedbackDir || null;
}

function storeQueryWarmDir(request) {
  if (!request || !WARM_CACHEABLE_KINDS.has(request.kind)) return null;
  return resolveWarmCacheDir(storeQueryFeedbackDir(request));
}

function storeQueryCacheKey(request) {
  if (!storeQueryWarmDir(request)) return JSON.stringify(request);
  return JSON.stringify({ request, ex: storeExclusionHash(process.env, storeQueryFeedbackDir(request)) });
}

function createStoreQueryRunner(overrides = {}) {
  const runner = createChildJobRunner({
    name: 'Store query',
    code: 'STORE_QUERY_BUSY',
    maxQueuedJobs: 5, // four routes share this queue
    keyFor: storeQueryCacheKey,
    persistKeyFor: storeQueryCacheKey,
    getRevision: (request) => (storeQueryWarmDir(request) ? lessonExportStoreRevision(storeQueryFeedbackDir(request)).revisionHash : null),
    persistFreshOnRevisionMatch: false,
    ttlMs: (request) => (storeQueryWarmDir(request) ? SEARCH_WARM_TTL_MS : 0),
    staleWhileRevalidateMs: (request) => (storeQueryWarmDir(request) ? SEARCH_WARM_SWR_MS : 0),
    persistDir: storeQueryWarmDir,
    persistNamespace: 'store-query',
    maxPersistedEntries: 64,
    shouldCache: (_request, result) => Boolean(result && !result.error && result.value),
    shouldPersist: (request, result) => Boolean(storeQueryWarmDir(request) && result && !result.error && result.value),
    compute: (request, options) => runInChild(__filename, CHILD_FLAG, request, options),
    ...overrides,
  });
  async function getWithMeta(request) {
    const result = await runner.getWithMeta(request);
    const { value, error } = result.value || {};
    if (error) throw Object.assign(new Error(error.message), error.statusCode ? { statusCode: error.statusCode } : {});
    return { value, cacheStatus: result.cacheStatus, savedAt: result.savedAt };
  }
  return {
    async get(request) {
      return (await getWithMeta(request)).value;
    },
    getWithMeta,
    warm: runner.warm,
    clear: runner.clear,
    markStale: runner.markStale,
  };
}

// Hosted deployments only. THUMBGATE_STORE_QUERY_WORKER=1 or 0 overrides.
function storeQueryWorkerEnabled(env = process.env) {
  return childJobEnabled('THUMBGATE_STORE_QUERY_WORKER', env);
}

if (isChildJob(module, CHILD_FLAG)) serveChildJob(answerInChild);

module.exports = { createStoreQueryRunner, runStoreQuery, storeQueryWorkerEnabled };
