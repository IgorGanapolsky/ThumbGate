#!/usr/bin/env node
'use strict';

/**
 * Embedding model benchmark on ThumbGate's own lesson-retrieval eval sets.
 *
 * For each eval set (config/evals/retrieval-ranking-*.json) it measures, per model:
 *   - lexical : the product's ranker with no dense list (what users get with no embedder)
 *   - dense   : cosine similarity alone
 *   - hybrid  : the product's ranker (pragmaticHybridSearch) fed the dense order
 * and reports recall@1, recall@5 and MRR, plus load time, per-query latency and dims.
 *
 * Usage:
 *   node scripts/embedding-eval.js --model minilm [--json out.json]
 *   node scripts/embedding-eval.js --model embeddinggemma --local-model-path /path/to/models
 *   node scripts/embedding-eval.js --lexical-only
 *   node scripts/embedding-eval.js --dense-cache rankings.json   (reuse saved dense orders, no model)
 *
 * The dense orders can be saved with --save-dense-cache so a run on one machine
 * (with the model weights) can be re-scored anywhere else.
 */

const fs = require('node:fs');
const path = require('node:path');
const { EMBEDDING_MODEL_PRESETS, resolveEmbeddingPreset, createLocalEmbedder } = require('./local-embedder');

const EVAL_DIR = path.join(__dirname, '..', 'config', 'evals');
const DEFAULT_SETS = [
  { name: 'gates', file: 'retrieval-ranking-golden-gates.json', role: 'tune' },
  { name: 'holdout', file: 'retrieval-ranking-holdout-gates.json', role: 'holdout' },
  { name: 'golden', file: 'retrieval-ranking-golden.json', role: 'smoke' },
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

const FIXED_TIMESTAMP = '2026-12-01T00:00:00.000Z';

function loadSets(sets = DEFAULT_SETS) {
  return sets.map((set) => {
    const data = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, set.file), 'utf8'));
    // A fixed timestamp keeps the recency term identical for every lesson; without it
    // each lesson gets "now" at rank time and ties break differently from run to run.
    const corpus = data.corpus.map((doc) => ({ timestamp: FIXED_TIMESTAMP, ...doc }));
    return { ...set, corpus, queries: data.queries };
  });
}

function docText(doc) {
  return `${doc.title || ''}. ${doc.content || ''}`.trim();
}

function relevantIds(queryCase) {
  return new Set(Object.keys(queryCase.qrels || {}).filter((id) => queryCase.qrels[id] > 0));
}

function scoreRankedIds(rankedIds, queryCase) {
  const rel = relevantIds(queryCase);
  const first = rankedIds.findIndex((id) => rel.has(id));
  return {
    hit1: first === 0 ? 1 : 0,
    hit5: first >= 0 && first < 5 ? 1 : 0,
    rr: first >= 0 ? 1 / (first + 1) : 0,
  };
}

function aggregate(rows) {
  const n = rows.length || 1;
  const sum = (key) => rows.reduce((acc, row) => acc + row[key], 0);
  return {
    n: rows.length,
    hitsAt1: sum('hit1'),
    hitsAt5: sum('hit5'),
    'recall@1': Number((sum('hit1') / n).toFixed(3)),
    'recall@5': Number((sum('hit5') / n).toFixed(3)),
    mrr: Number((sum('rr') / n).toFixed(3)),
  };
}

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
}

async function createEmbedder(preset, options = {}) {
  const embedder = await createLocalEmbedder(preset, options);
  return {
    loadMs: embedder.loadMs,
    embedQuery: (text) => embedder.embed(text, { kind: 'query' }),
    embedDocument: (text) => embedder.embed(text, { kind: 'document' }),
  };
}

async function computeDenseRankings(sets, embedder) {
  const rankings = {};
  const latencies = [];
  let dims = null;
  for (const set of sets) {
    const docVectors = [];
    for (const doc of set.corpus) {
      const vector = await embedder.embedDocument(docText(doc));
      dims = vector.length;
      docVectors.push({ id: doc.id, vector });
    }
    rankings[set.name] = {};
    for (const queryCase of set.queries) {
      const started = process.hrtime.bigint();
      const queryVector = await embedder.embedQuery(queryCase.query);
      latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
      rankings[set.name][queryCase.id] = docVectors
        .map((doc) => ({ id: doc.id, score: cosine(doc.vector, queryVector) }))
        .sort((left, right) => right.score - left.score)
        .map((doc) => doc.id);
    }
  }
  latencies.sort((a, b) => a - b);
  const pick = (q) => (latencies.length ? Number(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))].toFixed(1)) : null);
  return { rankings, dims, queryMsP50: pick(0.5), queryMsP95: pick(0.95) };
}

function rankHybrid(set, queryCase, denseRankedIds, fusionOptions = {}) {
  const { rankCorpusForQuery } = require('./retrieval-ranking-eval');
  const { ranked } = rankCorpusForQuery(set.corpus, queryCase, {
    topK: 10,
    denseRankedIds: denseRankedIds || [],
    ...fusionOptions,
  });
  return ranked.map((row) => row.id);
}

function evaluate(sets, denseRankings, fusionOptions = {}) {
  const report = {};
  for (const set of sets) {
    const lexicalRows = [];
    const noModelRows = [];
    const denseRows = [];
    const hybridRows = [];
    for (const queryCase of set.queries) {
      // Pure word matching (ablation) and the product without a model (word matching
      // plus the free sparse-semantic lane). Compare model results against noModel.
      lexicalRows.push(scoreRankedIds(rankHybrid(set, queryCase, [], { sparseSemantic: false }), queryCase));
      noModelRows.push(scoreRankedIds(rankHybrid(set, queryCase, []), queryCase));
      const dense = denseRankings && denseRankings[set.name] && denseRankings[set.name][queryCase.id];
      if (dense) {
        denseRows.push(scoreRankedIds(dense, queryCase));
        hybridRows.push(scoreRankedIds(rankHybrid(set, queryCase, dense, fusionOptions), queryCase));
      }
    }
    report[set.name] = {
      role: set.role,
      noModel: aggregate(noModelRows),
      lexical: aggregate(lexicalRows),
      ...(denseRows.length ? { dense: aggregate(denseRows), hybrid: aggregate(hybridRows) } : {}),
    };
  }
  return report;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const sets = loadSets();
  const result = { generatedAt: new Date().toISOString(), node: process.version };

  let denseRankings = null;
  if (args['dense-cache']) {
    const cached = JSON.parse(fs.readFileSync(args['dense-cache'], 'utf8'));
    denseRankings = cached.rankings;
    Object.assign(result, { model: cached.model, dims: cached.dims, queryMsP50: cached.queryMsP50, queryMsP95: cached.queryMsP95, loadMs: cached.loadMs });
  } else if (!args['lexical-only']) {
    const preset = resolveEmbeddingPreset(args.model || 'minilm');
    if (preset && args['model-id']) preset.model = args['model-id'];
    if (!preset) {
      throw new Error(`Unknown --model. Known: ${Object.keys(EMBEDDING_MODEL_PRESETS).join(', ')}`);
    }
    const embedder = await createEmbedder(preset, { localModelPath: args['local-model-path'], dtype: args.dtype });
    const dense = await computeDenseRankings(sets, embedder);
    denseRankings = dense.rankings;
    Object.assign(result, {
      model: preset.model,
      preset: preset.id,
      dtype: args.dtype || preset.dtype,
      loadMs: embedder.loadMs,
      dims: dense.dims,
      queryMsP50: dense.queryMsP50,
      queryMsP95: dense.queryMsP95,
    });
    if (args['save-dense-cache']) {
      fs.writeFileSync(args['save-dense-cache'], JSON.stringify({ ...result, rankings: denseRankings }));
    }
  }

  result.sets = evaluate(sets, denseRankings);
  const text = JSON.stringify(result, null, 2);
  if (args.json) fs.writeFileSync(args.json, `${text}\n`);
  process.stdout.write(`${text}\n`);
  return result;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_SETS,
  loadSets,
  scoreRankedIds,
  aggregate,
  evaluate,
  rankHybrid,
  computeDenseRankings,
  createEmbedder,
  main,
};
