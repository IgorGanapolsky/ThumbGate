'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  EMBEDDING_MODEL_PRESETS,
  resolveEmbeddingPreset,
  presetIdentity,
} = require('../scripts/local-embedder');
const {
  pragmaticHybridSearch,
  EMBEDDER_DENSE_WEIGHT,
  SPARSE_LANE_DENSE_WEIGHT,
} = require('../scripts/pragmatic-hybrid-search');
const { loadSets, evaluate, scoreRankedIds } = require('../scripts/embedding-eval');
const { EMBEDDING_PROFILES } = require('../scripts/local-model-profile');

test('presets resolve by short name, alias and Hub id', () => {
  assert.equal(resolveEmbeddingPreset('minilm').model, 'Xenova/all-MiniLM-L6-v2');
  assert.equal(resolveEmbeddingPreset('Xenova/all-MiniLM-L6-v2').id, 'minilm');
  assert.equal(resolveEmbeddingPreset('gemma').model, 'onnx-community/embeddinggemma-300m-ONNX');
  assert.equal(resolveEmbeddingPreset('qwen3').pooling, 'last_token');
  const custom = resolveEmbeddingPreset('someone/custom-embedder');
  assert.equal(custom.id, 'custom');
  assert.equal(custom.pooling, 'mean');
  assert.equal(resolveEmbeddingPreset('not-a-model'), null);
  assert.equal(resolveEmbeddingPreset(''), null);
});

test('EmbeddingGemma uses its own sentence_embedding output and trained prefixes', () => {
  const gemma = EMBEDDING_MODEL_PRESETS.embeddinggemma;
  assert.equal(gemma.pooling, 'sentence_embedding');
  assert.match(gemma.queryPrefix, /^task: search result \| query: $/);
  assert.match(gemma.documentPrefix, /^title: none \| text: $/);
  assert.match(presetIdentity(gemma), /embeddinggemma-300m-ONNX@q8#sentence_embedding/);
});

test('the embeddinggemma profile points at a real, public model id', () => {
  assert.equal(EMBEDDING_PROFILES.embeddinggemma.model, 'onnx-community/embeddinggemma-2-ONNX');
  assert.equal(resolveEmbeddingPreset('google/embeddinggemma-2').id, 'embeddinggemma2');
  assert.ok(!JSON.stringify(EMBEDDING_PROFILES).includes('embeddinggemma-2-270m'));
});

test('a real embedder order gets the stronger fusion weight; the sparse lane keeps the light one', () => {
  const corpus = [
    { id: 'a', title: 'secret files', content: 'Never print .env contents into logs', tags: [] },
    { id: 'b', title: 'drop table', content: 'Never drop production tables', tags: [] },
  ];
  const withEmbedder = pragmaticHybridSearch({ corpus, query: 'cat .env into the log', options: { denseRankedIds: ['b', 'a'] } });
  assert.equal(withEmbedder.meta.denseWeight, EMBEDDER_DENSE_WEIGHT);
  const sparseLane = pragmaticHybridSearch({ corpus, query: 'cat .env into the log', options: {} });
  if (sparseLane.meta.sparseSemanticLane) {
    assert.equal(sparseLane.meta.denseWeight, SPARSE_LANE_DENSE_WEIGHT);
  }
  const explicit = pragmaticHybridSearch({ corpus, query: 'cat .env into the log', options: { denseRankedIds: ['a'], denseWeight: 2 } });
  assert.equal(explicit.meta.denseWeight, 2);
});

test('fused ranking keeps a perfect dense order on the holdout set (no merge loss)', () => {
  const sets = loadSets().filter((set) => set.name === 'holdout');
  // Oracle dense order: the relevant doc first, then the rest. A correct merge must not bury it.
  const rankings = { holdout: {} };
  for (const queryCase of sets[0].queries) {
    const rel = Object.keys(queryCase.qrels).filter((id) => queryCase.qrels[id] > 0);
    rankings.holdout[queryCase.id] = [...rel, ...sets[0].corpus.map((doc) => doc.id).filter((id) => !rel.includes(id))];
  }
  const report = evaluate(sets, rankings).holdout;
  assert.equal(report.dense['recall@1'], 1);
  assert.ok(report.hybrid['recall@5'] >= 0.95, `hybrid recall@5 ${report.hybrid['recall@5']}`);
  assert.ok(report.hybrid['recall@1'] > report.lexical['recall@1']);
});

test('scoreRankedIds counts first-hit position', () => {
  assert.deepEqual(scoreRankedIds(['x', 'y'], { qrels: { y: 2 } }), { hit1: 0, hit5: 1, rr: 0.5 });
  assert.deepEqual(scoreRankedIds(['x'], { qrels: { y: 2 } }), { hit1: 0, hit5: 0, rr: 0 });
});
