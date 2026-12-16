'use strict';

// Default local embedding model, fallback, embedding-identity migration of the
// LanceDB feedback table, and the recorded retrieval benchmark decision.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  DEFAULT_EMBED_MODEL, FALLBACK_EMBED_MODEL, EMBEDDING_PROFILES, resolveEmbeddingProfile, resolveEmbeddingPooling,
} = require('../scripts/local-model-profile');

const PROVIDER_ENV = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'THUMBGATE_GEMINI_API_KEY',
  'THUMBGATE_OLLAMA_EMBED_MODEL', 'THUMBGATE_OPENAI_EMBED_API_KEY', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY',
  'THUMBGATE_EMBED_PROVIDER', 'THUMBGATE_EMBED_MODEL', 'THUMBGATE_VECTOR_STUB_EMBED',
  'THUMBGATE_EMBED_DTYPE', 'THUMBGATE_EMBED_POOLING', 'THUMBGATE_MODEL_FIT_PROFILE',
  'THUMBGATE_RAM_BYTES_OVERRIDE', 'THUMBGATE_CPU_COUNT_OVERRIDE', 'THUMBGATE_VECTOR_BACKEND',
];

function clearProviderEnv() {
  for (const key of PROVIDER_ENV) delete process.env[key];
}

const BIG_MACHINE = { THUMBGATE_RAM_BYTES_OVERRIDE: String(16 * 1024 ** 3), THUMBGATE_CPU_COUNT_OVERRIDE: '8' };

describe('default local embedding model', () => {
  it('defaults to BGE-small-en-v1.5 fp32 with CLS pooling and keeps MiniLM as the fallback', () => {
    assert.equal(DEFAULT_EMBED_MODEL, 'Xenova/bge-small-en-v1.5');
    assert.equal(FALLBACK_EMBED_MODEL, 'Xenova/all-MiniLM-L6-v2');
    for (const id of ['balanced', 'quality']) {
      assert.equal(EMBEDDING_PROFILES[id].model, DEFAULT_EMBED_MODEL, id);
      assert.equal(EMBEDDING_PROFILES[id].dtype, 'fp32', id);
    }
    const resolved = resolveEmbeddingProfile({ ...BIG_MACHINE, CI: '' });
    assert.equal(resolved.selectedProfile.model, DEFAULT_EMBED_MODEL);
    assert.equal(resolved.selectedProfile.pooling, 'cls');
    assert.equal(resolved.selectedProfile.dtype, 'fp32');
    assert.equal(resolved.fallbackProfile.model, FALLBACK_EMBED_MODEL);
    assert.equal(resolved.fallbackProfile.pooling, 'mean');
  });

  it('uses MiniLM on low-memory machines', () => {
    const resolved = resolveEmbeddingProfile({ THUMBGATE_RAM_BYTES_OVERRIDE: String(4 * 1024 ** 3), THUMBGATE_CPU_COUNT_OVERRIDE: '8' });
    assert.equal(resolved.selectedProfile.id, 'compact');
    assert.equal(resolved.selectedProfile.model, FALLBACK_EMBED_MODEL);
    assert.equal(resolved.selectedProfile.pooling, 'mean');
  });

  it('picks pooling per model and honors explicit overrides', () => {
    assert.equal(resolveEmbeddingPooling('Xenova/bge-small-en-v1.5'), 'cls');
    assert.equal(resolveEmbeddingPooling('BAAI/bge-base-en-v1.5'), 'cls');
    assert.equal(resolveEmbeddingPooling('Xenova/all-MiniLM-L6-v2'), 'mean');
    const resolved = resolveEmbeddingProfile({
      ...BIG_MACHINE, THUMBGATE_EMBED_MODEL: 'Xenova/all-MiniLM-L6-v2', THUMBGATE_EMBED_DTYPE: 'q8', THUMBGATE_EMBED_POOLING: 'CLS',
    });
    assert.equal(resolved.selectedProfile.model, 'Xenova/all-MiniLM-L6-v2');
    assert.equal(resolved.selectedProfile.dtype, 'q8');
    assert.equal(resolved.selectedProfile.pooling, 'cls');
    assert.equal(resolved.fallbackProfile.model, FALLBACK_EMBED_MODEL);
  });

  it('keeps the .env.example default in step with the code', () => {
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(example, new RegExp(`# THUMBGATE_EMBED_MODEL=${DEFAULT_EMBED_MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });
});

// --- helpers for vector-store tests with a fake transformers pipeline and real LanceDB ---

function freshVectorStore(dir) {
  delete require.cache[require.resolve('../scripts/vector-store')];
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  return require('../scripts/vector-store');
}

function fakeLoader(calls, { failModels = [], options = [], pooling = [], delayMs = 0 } = {}) {
  return async (_task, model, opts) => {
    calls.push(model);
    options.push({ model, ...opts });
    if (failModels.includes(model)) throw new Error(`download failed for ${model}`);
    const dim = /gemma|nomic/i.test(model) ? 768 : 384;
    const seed = [...model].reduce((a, c) => a + c.charCodeAt(0), 0);
    return async (text, callOpts = {}) => {
      pooling.push({ model, pooling: callOpts.pooling });
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const t = [...String(text)].reduce((a, c) => a + c.charCodeAt(0), 0);
      return { data: Float32Array.from({ length: dim }, (_, i) => Math.sin(i * 0.37 + seed + t * 0.01)) };
    };
  };
}

async function readTable(dir) {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(path.join(dir, 'lancedb'));
  if (!(await db.tableNames()).includes('thumbgate_memories')) return [];
  const table = await db.openTable('thumbgate_memories');
  const rows = await table.query().toArray();
  return rows.map((row) => ({ id: row.id, vector: Array.from(row.vector, Number) }));
}

function readIdentityFile(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'lancedb', 'embedding-identity.json'), 'utf8'));
  } catch {
    return null;
  }
}

function readIdentity(dir) {
  const file = readIdentityFile(dir);
  return file ? file.identity : null;
}

function useBigMachine() {
  Object.assign(process.env, BIG_MACHINE);
  delete process.env.CI;
}

const event = (id, context) => ({ id, signal: 'negative', context, tags: ['git'], timestamp: '2026-12-15T00:00:00Z' });

describe('embedding model fallback', () => {
  it('loads the BGE default as fp32 with CLS pooling by default', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-default-load-'));
    const savedCi = process.env.CI;
    clearProviderEnv();
    try {
      useBigMachine();
      const vs = freshVectorStore(dir);
      const calls = []; const options = []; const pooling = [];
      vs.setPipelineLoaderForTests(fakeLoader(calls, { options, pooling }));
      const vector = await vs.embed('git push --force origin main', { kind: 'query' });
      assert.equal(vector.length, 384);
      assert.deepEqual(calls, [DEFAULT_EMBED_MODEL]);
      assert.equal(options[0].dtype, 'fp32');
      assert.equal(options[0].quantized, undefined);
      assert.equal(pooling[0].pooling, 'cls');
      assert.equal(vs.currentEmbeddingIdentity(vector).endsWith(`${DEFAULT_EMBED_MODEL}#cls@fp32:384`), true);
    } finally {
      if (savedCi === undefined) delete process.env.CI; else process.env.CI = savedCi;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to MiniLM with mean pooling when the BGE default fails to download', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-default-fallback-'));
    const savedCi = process.env.CI;
    const originalWarn = console.warn;
    clearProviderEnv();
    try {
      useBigMachine();
      const vs = freshVectorStore(dir);
      const calls = []; const pooling = [];
      vs.setPipelineLoaderForTests(fakeLoader(calls, { failModels: [DEFAULT_EMBED_MODEL], pooling }));
      console.warn = () => {};
      await vs.embed('rm -rf /', { kind: 'query' });
      console.warn = originalWarn;
      assert.deepEqual(calls, [DEFAULT_EMBED_MODEL, FALLBACK_EMBED_MODEL]);
      assert.deepEqual(pooling, [{ model: FALLBACK_EMBED_MODEL, pooling: 'mean' }]);
      assert.equal(vs.getLastEmbeddingProfile().fallbackUsed, true);
    } finally {
      console.warn = originalWarn;
      if (savedCi === undefined) delete process.env.CI; else process.env.CI = savedCi;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to MiniLM with a clear log line when a configured model fails to load', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-fallback-'));
    const warnings = [];
    const originalWarn = console.warn;
    clearProviderEnv();
    try {
      const vs = freshVectorStore(dir);
      process.env.THUMBGATE_EMBED_MODEL = 'onnx-community/does-not-download';
      const calls = [];
      vs.setPipelineLoaderForTests(fakeLoader(calls, { failModels: ['onnx-community/does-not-download'] }));
      console.warn = (...args) => warnings.push(args.join(' '));
      const vector = await vs.embed('git push --force origin main', { kind: 'query' });
      console.warn = originalWarn;
      assert.equal(vector.length, 384);
      assert.deepEqual(calls, ['onnx-community/does-not-download', FALLBACK_EMBED_MODEL]);
      const profile = vs.getLastEmbeddingProfile();
      assert.equal(profile.fallbackUsed, true);
      assert.equal(profile.activeProfile.model, FALLBACK_EMBED_MODEL);
      assert.ok(
        warnings.some((w) => w.includes('onnx-community/does-not-download failed to load') && w.includes(`falling back to ${FALLBACK_EMBED_MODEL}`)),
        `expected fallback log line, got: ${warnings.join(' | ')}`,
      );
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not crash when the fallback model also fails; degrades to feature hashing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-fallback-all-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    try {
      const vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(async () => { throw new Error('offline'); });
      console.warn = () => {};
      const vector = await vs.embed('rm -rf ~/');
      console.warn = originalWarn;
      assert.equal(vector.length, 384);
      assert.equal(vs.getLastEmbeddingProfile().activeProfile.qualityTier, 'degraded');
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LanceDB embedding identity migration', () => {
  it('records the identity and re-embeds stored rows when the model changes at the same dimension', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-identity-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      await vs.upsertFeedback(event('b', 'drop table users'));
      assert.match(readIdentity(dir), /Xenova\/all-MiniLM-L6-v2#mean@fp32:384$/);
      const before = await readTable(dir);
      assert.equal(before.length, 2);

      // Upgrade to the BGE default: same dimension, different vector space.
      vs = freshVectorStore(dir);
      delete process.env.THUMBGATE_EMBED_MODEL;
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const hits = await vs.searchSimilar('force push', 5);
      assert.equal(hits.length, 2);
      assert.match(readIdentity(dir), /Xenova\/bge-small-en-v1.5#cls@fp32:384$/);
      const file = readIdentityFile(dir);
      assert.equal(file.model, DEFAULT_EMBED_MODEL);
      assert.equal(file.dimension, 384);
      assert.equal(file.pooling, 'cls');
      assert.equal(file.dtype, 'fp32');
      const after = await readTable(dir);
      assert.deepEqual(after.map((r) => r.id).sort(), ['a', 'b']);
      for (const row of after) {
        const old = before.find((r) => r.id === row.id);
        assert.equal(row.vector.length, 384);
        assert.notDeepEqual(row.vector, old.vector, `row ${row.id} should be re-embedded`);
      }

      // Switching back to MiniLM re-embeds again rather than mixing.
      vs = freshVectorStore(dir);
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.searchSimilar('drop table', 5);
      assert.match(readIdentity(dir), /Xenova\/all-MiniLM-L6-v2#mean@fp32:384$/);
      const restored = await readTable(dir);
      for (const row of restored) {
        const old = before.find((r) => r.id === row.id);
        row.vector.forEach((v, i) => assert.ok(Math.abs(v - old.vector[i]) < 1e-5));
      }
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts a legacy MiniLM table without an identity file, and re-embeds it when the BGE default is active', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-legacy-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      fs.rmSync(path.join(dir, 'lancedb', 'embedding-identity.json'));
      const before = await readTable(dir);

      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.searchSimilar('force push', 5);
      assert.match(readIdentity(dir), /Xenova\/all-MiniLM-L6-v2#mean@fp32:384$/, 'legacy default space is adopted');
      assert.deepEqual((await readTable(dir))[0].vector, before[0].vector);

      fs.rmSync(path.join(dir, 'lancedb', 'embedding-identity.json'));
      vs = freshVectorStore(dir);
      delete process.env.THUMBGATE_EMBED_MODEL;
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.searchSimilar('force push', 5);
      assert.match(readIdentity(dir), /bge-small-en-v1.5#cls@fp32:384$/);
      assert.notDeepEqual((await readTable(dir))[0].vector, before[0].vector);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-embeds when only the pooling override changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-pooling-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      assert.match(readIdentity(dir), /bge-small-en-v1.5#cls@fp32:384$/);

      process.env.THUMBGATE_EMBED_POOLING = 'mean';
      vs = freshVectorStore(dir);
      const pooling = [];
      vs.setPipelineLoaderForTests(fakeLoader([], { pooling }));
      await vs.searchSimilar('force push', 5);
      assert.match(readIdentity(dir), /bge-small-en-v1.5#mean@fp32:384$/);
      assert.ok(pooling.filter((p) => p.pooling === 'mean').length >= 2, 'stored row and query both embedded with mean pooling');
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-embeds every row on a backend whose unbounded query caps at 10 rows (Hotdata)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-hotdata-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_VECTOR_BACKEND = 'hotdata';
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      for (let i = 0; i < 12; i += 1) await vs.upsertFeedback(event('r' + i, 'risky command number ' + i));
      const snapshot = path.join(dir, 'hotdata', 'thumbgate_memories.hotdata.jsonl');
      const countRows = () => fs.readFileSync(snapshot, 'utf8').trim().split('\n').length;
      assert.equal(countRows(), 12);

      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.searchSimilar('risky command', 5);
      assert.equal(countRows(), 12, 'all 12 rows survive the migration');
      const identity = JSON.parse(fs.readFileSync(path.join(dir, 'hotdata', 'embedding-identity.json'), 'utf8')).identity;
      assert.match(identity, /bge-small-en-v1.5#cls@fp32:384$/);
    } finally {
      console.warn = originalWarn;
      delete process.env.THUMBGATE_VECTOR_BACKEND;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores the original rows when a re-embed was interrupted after dropping the table', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-recover-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      await vs.upsertFeedback(event('b', 'drop table users'));
      const before = await readTable(dir);
      const oldIdentity = readIdentity(dir);

      // Simulate a crash between dropTable and createTable: backup written, table gone.
      const lancedb = await import('@lancedb/lancedb');
      const db = await lancedb.connect(path.join(dir, 'lancedb'));
      const table = await db.openTable('thumbgate_memories');
      const rows = (await table.query().toArray()).map((r) => ({ ...r, vector: Array.from(r.vector, Number) }));
      fs.writeFileSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json'), JSON.stringify({ previousIdentity: oldIdentity, rows }));
      await db.dropTable('thumbgate_memories');

      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const hits = await vs.searchSimilar('force push', 5);
      assert.equal(hits.length, 2);
      const after = await readTable(dir);
      assert.deepEqual(after.map((r) => r.id).sort(), ['a', 'b']);
      for (const row of after) {
        const old = before.find((r) => r.id === row.id);
        row.vector.forEach((v, i) => assert.ok(Math.abs(v - old.vector[i]) < 1e-5));
      }
      assert.equal(readIdentity(dir), oldIdentity);
      assert.equal(fs.existsSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json')), false);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the original rows when writing the rebuilt table fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-createfail-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const before = await readTable(dir);
      const oldIdentity = readIdentity(dir);

      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const lancedb = await import('@lancedb/lancedb');
      let failNext = true;
      vs.setLanceLoaderForTests(async () => ({
        connect: async (uri) => {
          const db = await lancedb.connect(uri);
          return new Proxy(db, {
            get(target, prop) {
              if (prop === 'createTable') {
                return async (...args) => {
                  if (failNext) { failNext = false; throw new Error('disk full'); }
                  return target.createTable(...args);
                };
              }
              const v = target[prop];
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        },
      }));
      const hits = await vs.searchSimilar('force push', 5);
      assert.deepEqual(hits, [], 'no ranking across spaces after a failed rebuild');
      const after = await readTable(dir);
      assert.equal(after.length, 1);
      after[0].vector.forEach((v, i) => assert.ok(Math.abs(v - before[0].vector[i]) < 1e-5));
      assert.equal(readIdentity(dir), oldIdentity);
      assert.equal(fs.existsSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json')), false);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not lose a feedback write that overlaps a migration triggered by a search', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-race-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_VECTOR_BACKEND = 'hotdata';
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('old', 'git push --force origin main'));

      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([], { delayMs: 25 }));
      const [, write] = await Promise.all([
        vs.searchSimilar('force push', 5),
        vs.upsertFeedback(event('new', 'drop table users')),
      ]);
      assert.equal(write.ok, true);
      const snapshot = path.join(dir, 'hotdata', 'thumbgate_memories.hotdata.jsonl');
      const ids = fs.readFileSync(snapshot, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id).sort();
      assert.deepEqual(ids, ['new', 'old']);
      assert.equal(fs.existsSync(path.join(dir, 'hotdata', 'embedding-store.lock')), false);
    } finally {
      console.warn = originalWarn;
      delete process.env.THUMBGATE_VECTOR_BACKEND;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the migration throws before replacing the table', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-throw-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const oldIdentity = readIdentity(dir);

      // Make the backup write fail: a directory sits where the temp file goes.
      fs.mkdirSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json.' + process.pid + '.tmp'));
      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, false);
      assert.equal(write.skipped, 'embedding_identity_mismatch');
      assert.deepEqual(await vs.searchSimilar('force push', 5), []);
      const rows = await readTable(dir);
      assert.deepEqual(rows.map((r) => r.id), ['a']);
      assert.equal(readIdentity(dir), oldIdentity);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds the embedding identity to each vector, not to the last embedding call', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-bound-'));
    clearProviderEnv();
    try {
      useBigMachine();
      const vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      const mini = await vs.embed('git push --force origin main');
      delete process.env.THUMBGATE_EMBED_MODEL;
      const bge = await vs.embed('git push --force origin main');
      assert.match(vs.currentEmbeddingIdentity(mini), /all-MiniLM-L6-v2#mean@fp32:384$/);
      assert.match(vs.currentEmbeddingIdentity(bge), /bge-small-en-v1.5#cls@fp32:384$/);
      assert.equal(Object.keys(mini).length, 384, 'fingerprint is not an enumerable field');
      const { resolveProviderFingerprint } = require('../scripts/lesson-embedding-index');
      assert.equal(resolveProviderFingerprint({}, mini), mini.embeddingFingerprint);
    } finally {
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back a re-embed that wrote the rebuilt table but not the new identity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-uncommitted-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const before = await readTable(dir);
      const oldIdentity = readIdentity(dir);

      // Crash state: backup written, table rebuilt with other vectors, identity not yet updated.
      const lancedb = await import('@lancedb/lancedb');
      const db = await lancedb.connect(path.join(dir, 'lancedb'));
      const table = await db.openTable('thumbgate_memories');
      const rows = (await table.query().toArray()).map((r) => ({ ...r, vector: Array.from(r.vector, Number) }));
      fs.writeFileSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json'), JSON.stringify({
        previousIdentity: oldIdentity,
        targetIdentity: oldIdentity.replace(/[^:]+:384$/, 'Xenova/bge-small-en-v1.5#cls@fp32:384'),
        rows,
      }));
      await db.dropTable('thumbgate_memories');
      await db.createTable('thumbgate_memories', rows.map((r) => ({ ...r, vector: r.vector.map((v) => -v) })));

      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, true);
      const after = await readTable(dir);
      const a = after.find((r) => r.id === 'a');
      a.vector.forEach((v, i) => assert.ok(Math.abs(v - before[0].vector[i]) < 1e-5, 'original MiniLM vector restored'));
      assert.equal(readIdentity(dir), oldIdentity);
      assert.equal(fs.existsSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json')), false);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back and fails closed when the new identity cannot be recorded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-idfail-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const before = await readTable(dir);
      const oldIdentity = readIdentity(dir);

      // Make the identity sidecar write fail: a directory sits where its temp file goes.
      const blocker = path.join(dir, 'lancedb', 'embedding-identity.json.' + process.pid + '.tmp');
      fs.mkdirSync(blocker);
      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, false);
      assert.equal(write.skipped, 'embedding_identity_mismatch');
      const rows = await readTable(dir);
      assert.deepEqual(rows.map((r) => r.id), ['a']);
      rows[0].vector.forEach((v, i) => assert.ok(Math.abs(v - before[0].vector[i]) < 1e-5, 'original vector kept'));
      assert.equal(readIdentity(dir), oldIdentity);
      assert.equal(fs.existsSync(path.join(dir, 'lancedb', 'embedding-reembed-backup.json')), false);

      // Once the sidecar can be written again, the migration completes.
      fs.rmSync(blocker, { recursive: true, force: true });
      await vs.searchSimilar('force push', 5);
      assert.match(readIdentity(dir), /bge-small-en-v1.5#cls@fp32:384$/);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not mix a degraded feature-hash vector into a table from a recorded model', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-degraded-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const identity = readIdentity(dir);

      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(async () => { throw new Error('offline'); });
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, false);
      assert.deepEqual(await vs.searchSimilar('force push', 5), []);
      assert.deepEqual((await readTable(dir)).map((r) => r.id), ['a']);
      assert.equal(readIdentity(dir), identity);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the first identity cannot be recorded, so no unlabeled table is created', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-firstid-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      fs.mkdirSync(path.join(dir, 'lancedb', 'embedding-identity.json.' + process.pid + '.tmp'), { recursive: true });
      const vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const write = await vs.upsertFeedback(event('a', 'git push --force origin main'));
      assert.equal(write.ok, false);
      assert.deepEqual(await readTable(dir), []);
      assert.equal(readIdentity(dir), null);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never reclaims the store lock from a live owner, and reclaims it from a dead one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-lock-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      const vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const lockPath = path.join(dir, 'lancedb', 'embedding-store.lock');
      const old = new Date(Date.now() - 10 * 60 * 1000);

      // A live owner (this process, other token) with an old heartbeat keeps the lock.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live-owner' }));
      fs.utimesSync(lockPath, old, old);
      const lock = vs.__storeLockForTests;
      const token = await lock.acquire(lockPath, 200);
      assert.equal(token, null, 'live owner keeps its lock');
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'live-owner');

      // A dead owner's stale lock is reclaimed.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), token: 'dead-owner' }));
      fs.utimesSync(lockPath, old, old);
      const reclaimed = await lock.acquire(lockPath, 2000);
      assert.ok(reclaimed);
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, reclaimed);
      fs.rmSync(lockPath, { force: true });
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the stored vector dimension cannot be read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-unknown-dim-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const oldIdentity = readIdentity(dir);

      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const lancedb = await import('@lancedb/lancedb');
      vs.setLanceLoaderForTests(async () => ({
        connect: async (uri) => {
          const db = await lancedb.connect(uri);
          return new Proxy(db, {
            get(target, prop) {
              if (prop === 'openTable') {
                return async (...args) => {
                  const table = await target.openTable(...args);
                  return new Proxy(table, {
                    get(t, p) {
                      if (p === 'query' || p === 'schema') return () => { throw new Error('read failed'); };
                      const v = t[p];
                      return typeof v === 'function' ? v.bind(t) : v;
                    },
                  });
                };
              }
              const v = target[prop];
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        },
      }));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, false);
      assert.equal(readIdentity(dir), oldIdentity);
      assert.deepEqual((await readTable(dir)).map((r) => r.id), ['a']);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases the in-process queue even when removing the lock file fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-unlock-fail-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    const originalRm = fs.rmSync;
    try {
      useBigMachine();
      const vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      let failOnce = true;
      fs.rmSync = function patchedRm(target, ...rest) {
        if (failOnce && String(target).endsWith('embedding-store.lock')) {
          failOnce = false;
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return originalRm.call(fs, target, ...rest);
      };
      const first = await vs.upsertFeedback(event('a', 'git push --force origin main'));
      fs.rmSync = originalRm;
      assert.equal(first.ok, true);
      assert.equal(failOnce, false, 'lock removal failure was injected');
      // The failed removal leaves this process's own lock behind; clear it so the
      // next call tests the in-process queue rather than the 30 s file-lock wait.
      fs.rmSync(path.join(dir, 'lancedb', 'embedding-store.lock'), { force: true });
      const second = await Promise.race([
        vs.upsertFeedback(event('b', 'drop table users')),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
      ]);
      assert.notEqual(second, 'timeout', 'queue must not hang after a failed lock removal');
    } finally {
      fs.rmSync = originalRm;
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not create or reclaim the store lock while another waiter holds the reclaim guard', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-guard-'));
    clearProviderEnv();
    try {
      const vs = freshVectorStore(dir);
      const lockPath = path.join(dir, 'embedding-store.lock');
      fs.mkdirSync(lockPath + '.reclaim');
      assert.equal(await vs.__storeLockForTests.acquire(lockPath, 200), null, 'free lock is not taken while the guard is held');
      const old = new Date(Date.now() - 10 * 60 * 1000);
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 54321, host: os.hostname(), token: 'dead-owner' }));
      fs.utimesSync(lockPath, old, old);
      assert.equal(await vs.__storeLockForTests.acquire(lockPath, 200), null, 'stale lock is not reclaimed while the guard is held');
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'dead-owner');
      fs.utimesSync(lockPath + '.reclaim', old, old);
      const token = await vs.__storeLockForTests.acquire(lockPath, 2000);
      assert.ok(token, 'an abandoned guard is cleared and the stale lock reclaimed');
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, token);
    } finally {
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when reading table compatibility metadata throws', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-meta-throw-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const oldIdentity = readIdentity(dir);

      delete process.env.THUMBGATE_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const lancedb = await import('@lancedb/lancedb');
      let failCount = true;
      vs.setLanceLoaderForTests(async () => ({
        connect: async (uri) => {
          const db = await lancedb.connect(uri);
          return new Proxy(db, {
            get(target, prop) {
              if (prop === 'openTable') {
                return async (...args) => {
                  const table = await target.openTable(...args);
                  return new Proxy(table, {
                    get(t, p) {
                      if (p === 'countRows') {
                        return async () => {
                          if (failCount) { failCount = false; throw new Error('transient read failure'); }
                          return t.countRows();
                        };
                      }
                      const v = t[p];
                      return typeof v === 'function' ? v.bind(t) : v;
                    },
                  });
                };
              }
              const v = target[prop];
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        },
      }));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(failCount, false, 'countRows failure was injected');
      assert.equal(write.ok, false);
      assert.equal(readIdentity(dir), oldIdentity);
      assert.deepEqual((await readTable(dir)).map((r) => r.id), ['a']);
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the identity sidecar exists but cannot be read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-id-unreadable-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      useBigMachine();
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));
      const before = await readTable(dir);
      // Corrupt sidecar: present, but not parseable.
      fs.writeFileSync(path.join(dir, 'lancedb', 'embedding-identity.json'), '{not json');

      process.env.THUMBGATE_EMBED_MODEL = FALLBACK_EMBED_MODEL;
      vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      const write = await vs.upsertFeedback(event('b', 'drop table users'));
      assert.equal(write.ok, false);
      assert.deepEqual(await vs.searchSimilar('force push', 5), []);
      assert.deepEqual(await readTable(dir), before);
      assert.equal(fs.readFileSync(path.join(dir, 'lancedb', 'embedding-identity.json'), 'utf8'), '{not json');
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-embeds stored rows on a dimension change and records the new identity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-dim-'));
    clearProviderEnv();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      let vs = freshVectorStore(dir);
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('a', 'git push --force origin main'));

      vs = freshVectorStore(dir);
      process.env.THUMBGATE_EMBED_MODEL = 'onnx-community/embeddinggemma-2-ONNX';
      vs.setPipelineLoaderForTests(fakeLoader([]));
      await vs.upsertFeedback(event('c', 'kubectl delete ns production'));
      const rows = await readTable(dir);
      assert.ok(rows.every((r) => r.vector.length === 768));
      assert.deepEqual(rows.map((r) => r.id).sort(), ['a', 'c'], 'old rows are re-embedded, not dropped');
      assert.match(readIdentity(dir), /embeddinggemma-2-ONNX#mean@fp32:768$/);
      const hits = await vs.searchSimilar('delete namespace', 5);
      assert.ok(hits.every((h) => Array.from(h.vector).length === 768));
    } finally {
      console.warn = originalWarn;
      clearProviderEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('embedding benchmark decision', () => {
  const bench = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/benchmarks/embedding-model-retrieval-2026-12-15.json'), 'utf8'));
  const run = (name) => bench.runs.find((r) => r.run === name);
  const boot = (name, dim = 'full') => bench.bootstrap.report.find((r) => r.run === name && String(r.dim) === dim);

  it('uses a few hundred lessons with hard negatives, every label pointing at a real lesson', () => {
    const evalSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/evals/embedding-model-retrieval.json'), 'utf8'));
    const ids = new Set(evalSet.corpus.map((d) => d.id));
    assert.ok(evalSet.corpus.length >= 300, `corpus ${evalSet.corpus.length}`);
    assert.ok(evalSet.queries.length >= 200, `queries ${evalSet.queries.length}`);
    const kinds = new Set(evalSet.queries.map((q) => q.kind));
    for (const k of ['command', 'paraphrase', 'obfuscated', 'near-miss-safe', 'same-verb-other-target']) assert.ok(kinds.has(k), k);
    for (const q of evalSet.queries) {
      const grades = Object.entries(q.qrels);
      assert.ok(grades.some(([, g]) => g >= 2), `${q.id} has no grade-2 lesson`);
      for (const [id] of grades) assert.ok(ids.has(id), `${q.id} references missing ${id}`);
    }
    assert.equal(bench.runs[0].corpus, evalSet.corpus.length);
    assert.equal(bench.runs[0].queries, evalSet.queries.length);
  });

  it('switches to the BGE default only because it beat MiniLM outside the 95% CI within the RAM and latency bar', () => {
    assert.equal(bench.bootstrap.baseline, 'minilm-fp32');
    assert.ok(bench.bootstrap.resamples >= 5000);
    const bge = boot('bge-small-fp32');
    assert.ok(bge.hit1_diff_vs_baseline.ci95[0] > 0, 'hit@1 CI must be above zero');
    assert.ok(bge.mrr_diff_vs_baseline.ci95[0] > 0, 'MRR CI must be above zero');
    const r = run('bge-small-fp32');
    assert.equal(r.model, DEFAULT_EMBED_MODEL);
    assert.equal(r.pooling, 'cls');
    assert.ok(r.peakRssMB < 1000, `peak RSS ${r.peakRssMB}`);
    assert.ok(r.queryLatencyMeanMs < 100, `latency ${r.queryLatencyMeanMs}`);
  });

  it('records that EmbeddingGemma did not pass the practicality bar', () => {
    const gemmaRuns = bench.runs.filter((r) => /gemma/.test(r.run));
    assert.ok(gemmaRuns.length >= 3);
    for (const g of gemmaRuns) {
      assert.ok(g.peakRssMB > 500 || g.queryLatencyMeanMs > 100, `${g.run} looks practical; revisit the doc`);
    }
    assert.ok(boot('gemma2-q4', '128').hit1_diff_vs_baseline.ci95[1] < 0, 'gemma2 at 128 dims should be significantly worse');
  });

  it('documents the measured numbers, not the removed EmbeddingGemma claims', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs/agents/embeddinggemma-multimodal-firewall.md'), 'utf8');
    assert.doesNotMatch(doc, /0\.8368|sub-0\.5ms MRL|ThumbGate Mandate/);
    assert.match(doc, /does not load EmbeddingGemma 2/);
    for (const name of ['minilm-fp32', 'bge-small-fp32']) {
      const m = run(name).results.full;
      assert.ok(doc.includes(m.primaryHit1.toFixed(3)), `${name} hit@1 missing from doc`);
      assert.ok(doc.includes(m.mrr.toFixed(3)), `${name} MRR missing from doc`);
    }
  });
});

describe('embedding eval tooling', () => {
  const { execFileSync } = require('node:child_process');
  it('keeps the committed eval set in sync with its generator', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-embedding-retrieval-eval.js'), '--check'], { encoding: 'utf8' });
    assert.match(out, /430 lessons, 210 queries/);
  });

  it('computes paired bootstrap CIs from per-query results', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-boot-'));
    try {
      const evalSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/evals/embedding-model-retrieval.json'), 'utf8'));
      const queries = evalSet.queries.slice(0, 60);
      const mk = (name, ranks) => fs.writeFileSync(path.join(dir, `pq-${name}.json`), JSON.stringify({
        full: queries.map((q, i) => ({ id: q.id, hit1: ranks[i] === 1 ? 1 : 0, r5: ranks[i] <= 5 ? 1 : 0, mrr: 1 / ranks[i], top1: ranks[i] === 1 ? Object.keys(q.qrels)[0] : 'none' })),
      }));
      mk('minilm-fp32', queries.map((_, i) => (i % 2 ? 3 : 1)));
      mk('better', queries.map(() => 1));
      const out = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'scripts/eval-embedding-bootstrap.js'), dir, '--resamples=500', '--json'], { encoding: 'utf8' }));
      const better = out.report.find((r) => r.run === 'better');
      assert.equal(better.hit1.value, 1);
      assert.ok(better.hit1_diff_vs_baseline.ci95[0] > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
