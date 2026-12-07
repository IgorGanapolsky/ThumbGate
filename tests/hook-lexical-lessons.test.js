'use strict';

// Hook latency (2 Dec 2026): the PreToolUse hook is a fresh Node process per tool call. Dense lesson
// retrieval loaded the local embedding model (onnxruntime) on every call just to embed the query,
// which was most of the ~340 ms gate-check time on Igor's Mac (p95 1,157 ms). The hook now ranks
// lessons lexically; THUMBGATE_HOOK_DENSE_LESSONS=1 brings dense recall back. Warm callers (the MCP
// server) still get dense retrieval through runAsync's default.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const retrievalPath = require.resolve('../scripts/lesson-retrieval');

function withFakeRetrieval(fn) {
  const calls = { sync: 0, dense: 0 };
  const saved = require.cache[retrievalPath];
  const real = require('../scripts/lesson-retrieval');
  require.cache[retrievalPath] = {
    id: retrievalPath, filename: retrievalPath, loaded: true,
    exports: {
      ...real,
      retrieveRelevantLessons: () => { calls.sync += 1; return []; },
      retrieveRelevantLessonsAsync: async () => { calls.dense += 1; return []; },
      calculateRetrievalEntropy: () => 0,
    },
  };
  return Promise.resolve(fn(calls)).finally(() => {
    if (saved) require.cache[retrievalPath] = saved; else delete require.cache[retrievalPath];
  });
}

function isolatedEnv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-lexical-'));
  return { home, env: { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), ...extra } };
}

const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls -la' }, session_id: 'hook-lexical-test' };

test('gate-check ranks lessons lexically by default, so the hook never loads the embedding model', async () => {
  const { home, env } = isolatedEnv({ THUMBGATE_HOOK_LESSONS: '1' });
  delete env.THUMBGATE_HOOK_DENSE_LESSONS;
  try {
    await withFakeRetrieval(async (calls) => {
      const { evaluateGateCheck } = require('../scripts/gate-check-core');
      await evaluateGateCheck({ ...input, cwd: home }, { env });
      assert.equal(calls.dense, 0, 'no dense (embedding) retrieval in the hook');
      assert.ok(calls.sync >= 1, 'lexical retrieval still runs, so lessons are still shown');
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('THUMBGATE_HOOK_DENSE_LESSONS=1 restores dense retrieval in the hook', async () => {
  const { home, env } = isolatedEnv({ THUMBGATE_HOOK_DENSE_LESSONS: '1', THUMBGATE_HOOK_LESSONS: '1' });
  try {
    await withFakeRetrieval(async (calls) => {
      const { evaluateGateCheck } = require('../scripts/gate-check-core');
      await evaluateGateCheck({ ...input, cwd: home }, { env });
      assert.equal(calls.dense, 1);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runAsync without options keeps dense retrieval for warm callers', async () => {
  await withFakeRetrieval(async (calls) => {
    const gatesEngine = require('../scripts/gates-engine');
    await gatesEngine.runAsync({ ...input, cwd: os.tmpdir() });
    assert.equal(calls.dense, 1);
  });
});
