'use strict';
/**
 * Claude Cookbook adoption #2 (2026-12-20):
 * "Batch processing with Message Batches API" (Oct 2024) —
 * large volumes asynchronously at 50% cost. ThumbGate use: offline
 * classify/triage/eval/synthetic-data only. NEVER the PreToolUse hot
 * path (latency budget: p95 750ms) and never irreversible decisions.
 * This module builds/validates/parses batches; it makes no network
 * call, so tests and dry-runs cost $0.
 */
const BATCHABLE = Object.freeze(['classify', 'triage', 'eval', 'synthetic']);
const MAX_BATCH = 10000; // Message Batches API request cap per batch
const BATCH_DISCOUNT = 0.5;

function sanitizeCustomId(id, i) {
  const clean = String(id || `req-${i}`).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
  if (!clean) throw new TypeError(`request[${i}] empty custom_id`);
  return clean;
}

/**
 * Build a Message Batches payload: { requests: [{custom_id, params}] }.
 * Rejects non-batchable task kinds, duplicate ids, oversize batches,
 * and requests without model/messages/max_tokens.
 */
function buildBatch(requests, { taskKind = 'classify' } = {}) {
  if (!BATCHABLE.includes(taskKind)) {
    throw new TypeError(`taskKind ${taskKind} is not batchable (hot-path/irreversible stay synchronous)`);
  }
  if (!Array.isArray(requests) || requests.length === 0) throw new TypeError('batch needs >=1 request');
  if (requests.length > MAX_BATCH) throw new TypeError(`batch ${requests.length} > cap ${MAX_BATCH}; chunk first`);
  const seen = new Set();
  const built = requests.map((r, i) => {
    const customId = sanitizeCustomId(r.custom_id || r.id, i);
    if (seen.has(customId)) throw new TypeError(`duplicate custom_id ${customId}`);
    seen.add(customId);
    const params = r.params || r;
    if (!params.model) throw new TypeError(`${customId}: missing model`);
    if (!Array.isArray(params.messages) || params.messages.length === 0) {
      throw new TypeError(`${customId}: missing messages`);
    }
    return {
      custom_id: customId,
      params: {
        model: params.model,
        max_tokens: params.max_tokens || 256,
        ...(params.system ? { system: params.system } : {}), // cache_control rides along untouched
        messages: params.messages,
      },
    };
  });
  return Object.freeze({ taskKind, requests: Object.freeze(built), count: built.length });
}

function chunk(requests, size = MAX_BATCH) {
  const out = [];
  for (let i = 0; i < requests.length; i += size) out.push(requests.slice(i, i + size));
  return out;
}

/** Cost estimate with the 50% batch discount applied explicitly. */
function estimateCost({ inputTokens = 0, outputTokens = 0, inputPerMTok = 0, outputPerMTok = 0 } = {}) {
  const sync = (inputTokens * inputPerMTok + outputTokens * outputPerMTok) / 1e6;
  return Object.freeze({
    syncUsd: Number(sync.toFixed(6)),
    batchUsd: Number((sync * (1 - BATCH_DISCOUNT)).toFixed(6)),
    savedUsd: Number((sync * BATCH_DISCOUNT).toFixed(6)),
    discount: BATCH_DISCOUNT,
  });
}

/**
 * Parse Message Batches results JSONL. Only `errored` is retryable;
 * `expired`/`canceled` need a fresh batch decision, not a blind retry.
 */
function parseBatchResults(jsonl) {
  const byId = {};
  const counts = { succeeded: 0, errored: 0, expired: 0, canceled: 0 };
  for (const line of String(jsonl).split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const type = row.result && row.result.type;
    if (!(type in counts)) throw new TypeError(`unknown result type ${type}`);
    counts[type] += 1;
    byId[row.custom_id] = row.result;
  }
  return Object.freeze({
    counts: Object.freeze(counts),
    byId: Object.freeze(byId),
    retryable: Object.freeze(Object.keys(byId).filter((id) => byId[id].type === 'errored')),
  });
}

module.exports = { buildBatch, chunk, estimateCost, parseBatchResults, BATCHABLE, MAX_BATCH, BATCH_DISCOUNT };
