#!/usr/bin/env node
'use strict';

/**
 * Streamed memory-log scan for lesson retrieval (opt-in).
 *
 * Retrieval normally reads only the newest slice of memory-log.jsonl
 * (readJSONL: 4 MB tail and THUMBGATE_RETRIEVAL_MAX_LINES lines). That bounds
 * memory, but any lesson older than the slice can never be retrieved, however
 * well it matches the action.
 *
 * The idea is borrowed from long-context training (ring-style context
 * parallelism): the wall is working memory, not compute. So instead of
 * materializing the whole log, read it in fixed-size blocks, score each record
 * as it streams past, and keep only a bounded pool of the best older matches,
 * the same way ring attention keeps a running aggregate instead of the full
 * sequence. Peak memory is one block plus the pool, whatever the log size.
 *
 * Strategy choice mirrors "all-gather when it fits, ring when it doesn't":
 *   tail     : today's behavior, newest slice only (default).
 *   auto     : newest slice when the whole log fits in it; streamed otherwise.
 *   streamed : always stream the full log.
 *
 * The streamed result is a superset of the tail result (tail records plus the
 * best older matches), so turning it on can add old lessons but never drops a
 * lesson the tail path would have returned.
 *
 * Opt in with THUMBGATE_RETRIEVAL_SCAN=auto|streamed or options.scanStrategy.
 */

const fs = require('fs');

const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024; // matches readJSONL's default maxBytes
const DEFAULT_BLOCK_BYTES = 1024 * 1024;
const DEFAULT_POOL_SIZE = 200;
// A single JSONL record bigger than this is skipped through its next newline,
// so one oversized blob cannot grow the carry buffer without bound.
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const MIN_POOL_SCORE = 0.1; // same floor the classic retrieval path applies
const STRATEGIES = new Set(['tail', 'auto', 'streamed']);

function resolveScanStrategy(options = {}) {
  const raw = String(options.scanStrategy || process.env.THUMBGATE_RETRIEVAL_SCAN || 'tail')
    .trim()
    .toLowerCase();
  return STRATEGIES.has(raw) ? raw : 'tail';
}

/**
 * Pick how to read the log. Pure, so it is easy to test and to explain.
 * @returns {'tail'|'streamed'}
 */
function chooseScanStrategy({ fileBytes = 0, tailBytes = DEFAULT_TAIL_BYTES, strategy = 'tail' } = {}) {
  if (strategy === 'streamed') return 'streamed';
  if (strategy === 'auto') return fileBytes > tailBytes ? 'streamed' : 'tail';
  return 'tail';
}

/**
 * Read a JSONL file in fixed-size blocks and call onRecord for every parsed
 * line. Holds at most one block plus one partial line in memory.
 */
function forEachJsonlRecord(filePath, onRecord, {
  blockBytes = DEFAULT_BLOCK_BYTES,
  lineFilter = null,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  const size = Math.max(4096, Number(blockBytes) || DEFAULT_BLOCK_BYTES);
  const lineCap = Math.max(size, Number(maxLineBytes) || DEFAULT_MAX_LINE_BYTES);
  let discarding = false; // inside an oversized line, waiting for its newline
  let oversized = 0;
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.alloc(size);
  let carry = Buffer.alloc(0);
  let position = 0;
  let blocks = 0;
  let records = 0;
  let peakBufferBytes = 0;
  let skipped = 0;

  const emit = (lineBuf) => {
    if (lineBuf.length > lineCap) { oversized += 1; return; }
    const line = lineBuf.toString('utf-8').trim();
    if (!line) return;
    if (lineFilter && !lineFilter(line)) { skipped += 1; return; }
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    records += 1;
    onRecord(parsed);
  };

  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, size, position);
      if (read <= 0) break;
      position += read;
      blocks += 1;
      let chunk = carry.length ? Buffer.concat([carry, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      peakBufferBytes = Math.max(peakBufferBytes, chunk.length);
      let start = 0;
      if (discarding) {
        const end = chunk.indexOf(10);
        if (end === -1) { carry = Buffer.alloc(0); continue; }
        discarding = false;
        start = end + 1;
      }
      let nl = chunk.indexOf(10, start);
      while (nl !== -1) {
        emit(chunk.subarray(start, nl));
        start = nl + 1;
        nl = chunk.indexOf(10, start);
      }
      // Copy the partial tail: the next readSync overwrites `buffer`.
      carry = Buffer.from(chunk.subarray(start));
      if (carry.length > lineCap) {
        oversized += 1;
        discarding = true;
        carry = Buffer.alloc(0);
      }
    }
    if (carry.length && !discarding) emit(carry);
  } finally {
    fs.closeSync(fd);
  }
  return { blocks, records, skipped, oversized, peakBufferBytes, bytesRead: position };
}

/**
 * Cheap pre-filter before JSON.parse. Conservative by construction: it keeps
 * every line that could get any score from scoreRelevance (tool name, any query
 * token, any path signal, a structured rule) and skips only lines that cannot.
 * Like a sparse attention mask: most of a long log is never parsed.
 */
function buildLineFilter(toolName, actionContext) {
  const { buildActionSignature } = require('./lesson-retrieval');
  const sig = buildActionSignature(toolName, actionContext);
  const needles = new Set(['structuredrule']);
  if (sig.toolLower) needles.add(sig.toolLower);
  for (const token of sig.tokens) needles.add(token);
  for (const p of sig.paths) {
    needles.add(p.toLowerCase());
    // A shorter stored path inside the query path also scores, so keep its prefix.
    const prefix = p.match(/^(src|scripts|tests)\//);
    if (prefix) needles.add(prefix[0]);
  }
  // JSON escapes quotes, backslashes and control characters, so a needle that
  // contains one may not appear verbatim in the raw line: don't filter then.
  for (const n of needles) {
    if (/["\\\u0000-\u001f]/.test(n)) return null;
  }
  const list = [...needles].filter(Boolean);
  return (line) => {
    const lower = line.toLowerCase();
    return list.some((n) => lower.includes(n));
  };
}

// Only called for files at or under the tail byte budget (4 MB by default).
function countNonEmptyLines(filePath) {
  let count = 0;
  forEachJsonlRecord(filePath, () => {}, {
    lineFilter: () => { count += 1; return false; },
  });
  return count;
}

function recordKey(record) {
  if (record && record.id != null) return `id:${record.id}`;
  return `json:${JSON.stringify(record)}`;
}

/**
 * Stream the whole log and keep the best-scoring records in a bounded pool.
 * `score(record)` returns a number; records at or below minScore are dropped.
 */
function scanTopRecords(filePath, score, options = {}) {
  const poolSize = Math.max(1, Number(options.poolSize) || DEFAULT_POOL_SIZE);
  const minScore = Number.isFinite(options.minScore) ? options.minScore : MIN_POOL_SCORE;
  const accept = typeof options.accept === 'function' ? options.accept : () => true;
  let pool = [];
  let peakPool = 0;
  const compact = () => {
    pool.sort((a, b) => b.score - a.score);
    pool = pool.slice(0, poolSize);
  };
  const stats = forEachJsonlRecord(filePath, (record) => {
    if (!record || typeof record !== 'object' || !accept(record)) return;
    let s;
    try { s = Number(score(record)); } catch { return; }
    if (!Number.isFinite(s) || s <= minScore) return;
    pool.push({ record, score: s });
    peakPool = Math.max(peakPool, pool.length);
    // Amortized trim: let the pool grow to 2x before sorting it back down.
    if (pool.length >= poolSize * 2) compact();
  }, options);
  compact();
  return { pool, stats: { ...stats, peakPool, poolSize } };
}

/**
 * Read the records retrieval should consider.
 *
 * @param {string} filePath memory-log.jsonl
 * @param {object} query { toolName, actionContext }
 * @param {object} options { scanStrategy, maxLines, tailBytes, poolSize, blockBytes }
 * @returns {{ records: object[], scan: object }}
 */
function readRetrievalRecords(filePath, query = {}, options = {}) {
  const { readJSONL } = require('./feedback-loop');
  const { assertScopedDataPath } = require('./feedback-scope');
  const maxLines = options.maxLines;
  const tailBytes = Number(options.tailBytes) > 0 ? Number(options.tailBytes) : DEFAULT_TAIL_BYTES;
  const tail = readJSONL(filePath, { maxLines, maxBytes: tailBytes });
  const requested = resolveScanStrategy(options);

  let fileBytes = 0;
  try { fileBytes = fs.statSync(filePath).size; } catch { /* missing file */ }
  // Line cap counts too: a log can fit in bytes but still be over maxLines.
  // Count raw non-empty lines, not parsed records, so malformed lines can't
  // hide that the cap was hit.
  const overLines = requested === 'auto' && Number(maxLines) > 0
    && fileBytes > 0 && fileBytes <= tailBytes
    && countNonEmptyLines(filePath) > Number(maxLines);
  const strategy = chooseScanStrategy({
    fileBytes: overLines ? Math.max(fileBytes, tailBytes + 1) : fileBytes,
    tailBytes,
    strategy: requested,
  });
  const scan = { requested, strategy, fileBytes, tailRecords: tail.length, addedOlder: 0 };
  if (strategy !== 'streamed' || fileBytes === 0) return { records: tail, scan };

  const {
    scoreRelevance,
    buildActionSignature,
    isRetrievableMemory,
    selectRetrievalMemories,
  } = require('./lesson-retrieval');
  const toolName = query.toolName || '';
  const actionContext = query.actionContext || '';
  const actionSig = buildActionSignature(toolName, actionContext);
  assertScopedDataPath(filePath);

  // Tail records are returned anyway, so keep them out of the pool: otherwise
  // 200 strong tail matches could fill it and push every older match out.
  const seen = new Set(tail.map(recordKey));
  const { pool, stats } = scanTopRecords(
    filePath,
    (record) => scoreRelevance(record, toolName, actionContext, actionSig),
    {
      poolSize: options.poolSize,
      blockBytes: options.blockBytes,
      lineFilter: options.lineFilter === false ? null : buildLineFilter(toolName, actionContext),
      // Every eligibility rule retrieval applies later (content, scope, project,
      // demotion, metadata filters) runs before a record competes for the pool,
      // so out-of-scope records can never crowd eligible ones out of it.
      accept: (record) => !seen.has(recordKey(record))
        && isRetrievableMemory(record, options)
        && selectRetrievalMemories([record], options).length === 1,
    },
  );

  const older = [];
  for (const { record } of pool) {
    const key = recordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    older.push(record);
  }
  // Older matches go first so the tail keeps its newest-last order.
  return {
    records: [...older, ...tail],
    scan: { ...scan, ...stats, addedOlder: older.length },
  };
}

module.exports = {
  DEFAULT_MAX_LINE_BYTES,
  buildLineFilter,
  DEFAULT_BLOCK_BYTES,
  DEFAULT_POOL_SIZE,
  DEFAULT_TAIL_BYTES,
  chooseScanStrategy,
  forEachJsonlRecord,
  readRetrievalRecords,
  resolveScanStrategy,
  scanTopRecords,
};
