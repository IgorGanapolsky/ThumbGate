'use strict';

// Streamed (ring-style) memory-log scan: an old, strongly matching lesson past the
// tail window must be reachable when THUMBGATE_RETRIEVAL_SCAN is auto/streamed,
// default behavior must be unchanged, and memory must stay bounded by block + pool.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  chooseScanStrategy,
  forEachJsonlRecord,
  readRetrievalRecords,
  resolveScanStrategy,
  scanTopRecords,
} = require('../scripts/streamed-memory-scan');
const { retrieveRelevantLessons } = require('../scripts/lesson-retrieval');

// Deliberately not a risky command: the ship gate scans added lines for those.
const QUERY = 'publish release without changelog entry';
const ANCIENT = {
  id: 'ancient-changelog',
  title: 'publish release without changelog entry confused every customer',
  content: 'Running publish release without changelog entry left customers guessing; always add the changelog first.',
  category: 'learning',
  tags: ['release', 'changelog', 'negative'],
  timestamp: '2026-01-01T00:00:00.000Z',
  richContext: { domain: 'release-workflow', filePaths: [] },
};

function routine(index) {
  return {
    id: `routine-${index}`,
    title: `Routine note ${index}`,
    content: `Unrelated observation about documentation formatting number ${index}. ${'x'.repeat(200)}`,
    category: 'learning',
    tags: ['docs'],
    timestamp: new Date(1_770_000_000_000 + index * 60_000).toISOString(),
    richContext: { domain: 'documentation', filePaths: [] },
  };
}

function withLog(total, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-streamed-scan-'));
  try {
    const lines = [JSON.stringify(ANCIENT)];
    for (let i = 1; i < total; i += 1) lines.push(JSON.stringify(routine(i)));
    fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${lines.join('\n')}\n`);
    return run(dir, path.join(dir, 'memory-log.jsonl'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withEnv(value, run) {
  const prev = process.env.THUMBGATE_RETRIEVAL_SCAN;
  if (value == null) delete process.env.THUMBGATE_RETRIEVAL_SCAN;
  else process.env.THUMBGATE_RETRIEVAL_SCAN = value;
  try { return run(); } finally {
    if (prev == null) delete process.env.THUMBGATE_RETRIEVAL_SCAN;
    else process.env.THUMBGATE_RETRIEVAL_SCAN = prev;
  }
}

test('strategy: tail by default, all-gather when it fits, ring when it does not', () => {
  withEnv(null, () => assert.strictEqual(resolveScanStrategy({}), 'tail'));
  withEnv('bogus', () => assert.strictEqual(resolveScanStrategy({}), 'tail'));
  withEnv('AUTO', () => assert.strictEqual(resolveScanStrategy({}), 'auto'));
  assert.strictEqual(resolveScanStrategy({ scanStrategy: 'streamed' }), 'streamed');
  assert.strictEqual(chooseScanStrategy({ fileBytes: 10, tailBytes: 100, strategy: 'auto' }), 'tail');
  assert.strictEqual(chooseScanStrategy({ fileBytes: 101, tailBytes: 100, strategy: 'auto' }), 'streamed');
  assert.strictEqual(chooseScanStrategy({ fileBytes: 10, tailBytes: 100, strategy: 'streamed' }), 'streamed');
  assert.strictEqual(chooseScanStrategy({ fileBytes: 1e9, tailBytes: 100, strategy: 'tail' }), 'tail');
});

test('block reader parses every line across block boundaries and skips junk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-blocks-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const rows = Array.from({ length: 500 }, (_, i) => JSON.stringify({ id: i, pad: 'é'.repeat(i % 37) }));
    rows.splice(250, 0, '{not json', '');
    fs.writeFileSync(file, rows.join('\n')); // no trailing newline on purpose
    const seen = [];
    const stats = forEachJsonlRecord(file, (r) => seen.push(r.id), { blockBytes: 4096 });
    assert.strictEqual(seen.length, 500);
    assert.deepStrictEqual(seen, Array.from({ length: 500 }, (_, i) => i));
    assert.ok(stats.blocks > 1, 'fixture must span several blocks');
    assert.ok(stats.peakBufferBytes < 4096 * 2, `peak buffer ${stats.peakBufferBytes} not bounded`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pool stays bounded and keeps the best scores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pool-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    fs.writeFileSync(file, Array.from({ length: 1000 }, (_, i) => JSON.stringify({ id: i, s: i })).join('\n'));
    const { pool, stats } = scanTopRecords(file, (r) => r.s, { poolSize: 10, minScore: 0, blockBytes: 4096 });
    assert.deepStrictEqual(pool.map((p) => p.record.id), [999, 998, 997, 996, 995, 994, 993, 992, 991, 990]);
    assert.ok(stats.peakPool <= 20, `pool grew to ${stats.peakPool}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('default (tail) cannot see a lesson past the window; streamed can', () => {
  withLog(400, (dir, file) => {
    const tailOnly = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, {
      scanStrategy: 'tail', maxLines: 100,
    });
    assert.strictEqual(tailOnly.scan.strategy, 'tail');
    assert.ok(!tailOnly.records.some((r) => r.id === ANCIENT.id), 'fixture must sit outside the tail');

    const streamed = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, {
      scanStrategy: 'auto', maxLines: 100, blockBytes: 8192,
    });
    assert.strictEqual(streamed.scan.strategy, 'streamed', 'auto must stream once the line cap is hit');
    assert.ok(streamed.records.some((r) => r.id === ANCIENT.id), 'old strong match not recovered');
    // Superset of the tail: nothing the tail path saw is dropped.
    const ids = new Set(streamed.records.map((r) => r.id));
    for (const r of tailOnly.records) assert.ok(ids.has(r.id), `tail record ${r.id} dropped`);
    assert.strictEqual(streamed.records.length, tailOnly.records.length + streamed.scan.addedOlder);
  });
});

test('auto keeps the plain tail read when the whole log fits', () => {
  withLog(20, (dir, file) => {
    const out = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, { scanStrategy: 'auto' });
    assert.strictEqual(out.scan.strategy, 'tail');
    assert.strictEqual(out.records.length, 20);
  });
});

test('end to end: retrieval surfaces a lesson past the line cap only when opted in', () => {
  const { MAX_RETRIEVAL_MEMORY_LINES } = require('../scripts/lesson-retrieval');
  withLog(MAX_RETRIEVAL_MEMORY_LINES + 500, (dir) => {
    const opts = { feedbackDir: dir, maxResults: 5 };
    const off = withEnv(null, () => retrieveRelevantLessons('Bash', QUERY, opts));
    assert.ok(!off.some((l) => l.id === ANCIENT.id), 'default path changed behavior');
    const on = withEnv('auto', () => retrieveRelevantLessons('Bash', QUERY, opts));
    assert.ok(on.some((l) => l.id === ANCIENT.id), 'opt-in streamed retrieval missed the old lesson');
  });
});

test('line pre-filter skips lines that share no scoring signal, keeps ones that do', () => {
  const { buildLineFilter } = require('../scripts/streamed-memory-scan');
  const keep = buildLineFilter('Bash', QUERY);
  assert.ok(keep('{"title":"Never PUBLISH a build on Friday"}'));
  assert.ok(keep('{"title":"note","metadata":{"toolsUsed":["Bash"]}}'), 'tool name alone can score');
  assert.ok(keep('{"title":"x","structuredRule":{"a":1}}'), 'structured rules score without text overlap');
  assert.ok(!keep('{"title":"Routine docs note"}'));
});

test('pre-filter keeps path-only matches (short words, tmp paths, src prefixes)', () => {
  const { buildLineFilter } = require('../scripts/streamed-memory-scan');
  const { scoreRelevance, buildActionSignature } = require('../scripts/lesson-retrieval');
  const lesson = { title: 'Do not rm -rf /tmp/a', content: 'it held the cache' };
  const ctx = 'rm -rf /tmp/a';
  assert.ok(scoreRelevance(lesson, 'Bash', ctx, buildActionSignature('Bash', ctx)) > 0.1, 'fixture must score');
  assert.ok(buildLineFilter('Bash', ctx)(JSON.stringify(lesson)), 'path-only match was filtered out');
  const srcKeep = buildLineFilter('Edit', 'edit src/api/server.js now');
  assert.ok(srcKeep('{"metadata":{"filesInvolved":["src/api"]}}'), 'shorter stored path must pass');
  const backslash = String.fromCharCode(92);
  assert.strictEqual(buildLineFilter('Bash', `echo abc${backslash}def quoted`), null, 'escaped needles disable the filter');
});

test('scope filters apply before records compete for the bounded pool', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scope-pool-'));
  try {
    const file = path.join(dir, 'memory-log.jsonl');
    const rows = [{ ...ANCIENT, id: 'eligible-old', tags: ['release'] }];
    for (let i = 0; i < 30; i += 1) rows.push({ ...ANCIENT, id: `demoted-${i}`, demoted: true });
    for (let i = 0; i < 50; i += 1) rows.push(routine(i));
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n'));
    const out = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, {
      scanStrategy: 'streamed', maxLines: 10, poolSize: 5,
    });
    assert.ok(out.records.some((r) => r.id === 'eligible-old'), 'ineligible records crowded out the eligible one');
    assert.ok(!out.records.some((r) => String(r.id).startsWith('demoted-')), 'demoted records entered the pool');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized single line is skipped without growing the buffer past the cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-oversize-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const huge = JSON.stringify({ id: 'huge', blob: 'z'.repeat(3 * 1024 * 1024) });
    fs.writeFileSync(file, [JSON.stringify({ id: 'a' }), huge, JSON.stringify({ id: 'b' })].join('\n'));
    const seen = [];
    const stats = forEachJsonlRecord(file, (r) => seen.push(r.id), { blockBytes: 4096, maxLineBytes: 64 * 1024 });
    assert.deepStrictEqual(seen, ['a', 'b']);
    assert.strictEqual(stats.oversized, 1);
    assert.ok(stats.peakBufferBytes <= 64 * 1024 + 4096 * 2, `peak buffer ${stats.peakBufferBytes} not bounded`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a complete line just over the cap is skipped even when its newline is in the next block', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-boundary-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const big = JSON.stringify({ id: 'big', pad: 'q'.repeat(4097 - 20) });
    assert.ok(big.length > 4096, 'fixture must exceed the cap');
    fs.writeFileSync(file, `${big}\n${JSON.stringify({ id: 'after' })}\n`);
    const seen = [];
    const stats = forEachJsonlRecord(file, (r) => seen.push(r.id), { blockBytes: 4096, maxLineBytes: 4096 });
    assert.deepStrictEqual(seen, ['after']);
    assert.strictEqual(stats.oversized, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('strong tail matches do not fill the pool and push older matches out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tail-pool-'));
  try {
    const file = path.join(dir, 'memory-log.jsonl');
    const rows = [{ ...ANCIENT, id: 'older-match', tags: ['release'] }];
    for (let i = 0; i < 30; i += 1) rows.push(routine(i));
    for (let i = 0; i < 10; i += 1) rows.push({ ...ANCIENT, id: `tail-strong-${i}` });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n'));
    const out = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, {
      scanStrategy: 'streamed', maxLines: 10, poolSize: 5,
    });
    assert.ok(out.records.some((r) => r.id === 'older-match'), 'tail records crowded the older match out of the pool');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto streams when the raw line cap is hit even if some lines are malformed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-malformed-'));
  try {
    const file = path.join(dir, 'memory-log.jsonl');
    const lines = [JSON.stringify(ANCIENT)];
    for (let i = 0; i < 9; i += 1) lines.push(JSON.stringify(routine(i)));
    lines.push('{not json');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const out = readRetrievalRecords(file, { toolName: 'Bash', actionContext: QUERY }, {
      scanStrategy: 'auto', maxLines: 10,
    });
    assert.strictEqual(out.scan.strategy, 'streamed', 'malformed line hid the cap');
    assert.ok(out.records.some((r) => r.id === ANCIENT.id));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
