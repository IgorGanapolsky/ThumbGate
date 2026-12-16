#!/usr/bin/env node
/**
 * Benchmark one local embedding model on ThumbGate's lesson-retrieval eval.
 * Runs on CPU through transformers.js / ONNX, no API key.
 *
 * Usage:
 *   node scripts/eval-embedding-models.mjs <model-id> <dtype|default> <pooling> <queryPrefix|-> <docPrefix|-> [truncateDims] [--runs=3] [--per-query=out.json]
 *
 * Reports hit@1 (top result is the grade-2 lesson), recall@1, recall@5 and MRR
 * from scripts/ir-metrics.js (grade >= 1 counts as relevant), per-kind scores,
 * cold-load time, per-query latency and peak RSS. Downloads come from the
 * Hugging Face hub on first use and are cached by transformers.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const { lessonText } = require(path.join(ROOT, 'scripts/lesson-embedding-index.js'));
const { scoreRanking, aggregateRankingScores } = require(path.join(ROOT, 'scripts/ir-metrics.js'));

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flags = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v === undefined ? 'true' : v];
}));
const [modelId, dtypeArg, pooling = 'mean', qPre, dPre, truncArg] = args;
if (!modelId) {
  console.error('usage: node scripts/eval-embedding-models.mjs <model-id> <dtype|default> <pooling> <queryPrefix|-> <docPrefix|-> [truncateDims]');
  process.exit(2);
}

const { pipeline, env } = await import('@huggingface/transformers');
if (process.env.THUMBGATE_EMBED_BENCH_CACHE) env.cacheDir = process.env.THUMBGATE_EMBED_BENCH_CACHE;

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/evals/embedding-model-retrieval.json'), 'utf8'));
const corpus = data.corpus;
const queries = data.queries;

const rss0 = process.memoryUsage().rss;
let peak = rss0;
const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
const t0 = performance.now();
const pipe = await pipeline('feature-extraction', modelId, dtypeArg && dtypeArg !== 'default' ? { dtype: dtypeArg } : {});
const loadMs = performance.now() - t0;
const rssLoaded = process.memoryUsage().rss;

const embed = async (text) => Array.from((await pipe(text, { pooling, normalize: true })).data);
const decode = (p) => (p && p !== '-' ? p.replace(/\\n/g, '\n') : '');
const qp = decode(qPre);
const dp = decode(dPre);

const td0 = performance.now();
const docs = [];
for (const d of corpus) docs.push({ id: d.id, v: await embed(dp + lessonText(d)) });
const docMs = performance.now() - td0;

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const trunc = (v, d) => {
  if (!d || d >= v.length) return v;
  const s = v.slice(0, d);
  const n = Math.sqrt(s.reduce((x, y) => x + y * y, 0)) || 1;
  return s.map((x) => x / n);
};

await embed(`${qp}warmup query`);
const runs = Math.max(1, Number(flags.runs) || 3);
const qvecs = [];
const lat = [];
for (let r = 0; r < runs; r++) {
  for (let i = 0; i < queries.length; i++) {
    const s = performance.now();
    const v = await embed(qp + queries[i].query);
    lat.push(performance.now() - s);
    if (r === 0) qvecs.push(v);
  }
}
clearInterval(timer);
peak = Math.max(peak, process.memoryUsage().rss);
lat.sort((a, b) => a - b);
const pct = (p) => +lat[Math.min(lat.length - 1, Math.floor(lat.length * p))].toFixed(1);

const dimsList = [null, ...(truncArg ? truncArg.split(',').map(Number) : [])];
const mean = (arr, k) => +(arr.reduce((a, b) => a + b[k], 0) / arr.length).toFixed(4);
const out = {
  model: modelId,
  dtype: dtypeArg || 'default',
  pooling,
  queryPrefix: qp,
  docPrefix: dp,
  nativeDim: docs[0].v.length,
  loadMs: Math.round(loadMs),
  docEmbedTotalMs: Math.round(docMs),
  latencyRuns: runs,
  queryLatencyMeanMs: +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(1),
  queryLatencyP50Ms: pct(0.5),
  queryLatencyP95Ms: pct(0.95),
  rssStartMB: Math.round(rss0 / 1e6),
  rssLoadedMB: Math.round(rssLoaded / 1e6),
  peakRssMB: Math.round(peak / 1e6),
  corpus: corpus.length,
  queries: queries.length,
  results: {},
};
const perQueryOut = {};
for (const dim of dimsList) {
  const per = [];
  const byKind = {};
  queries.forEach((q, i) => {
    const qv = trunc(qvecs[i], dim);
    const ranked = docs
      .map((d) => ({ id: d.id, score: cos(qv, trunc(d.v, dim)) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .map((r) => r.id);
    const s = scoreRanking(ranked, q.qrels, { kValues: [1, 5] });
    const primary = Object.entries(q.qrels).filter(([, g]) => g >= 2).map(([k]) => k);
    s.primaryHit1 = primary.includes(ranked[0]) ? 1 : 0;
    s.primaryHit5 = primary.some((id) => ranked.slice(0, 5).includes(id)) ? 1 : 0;
    s.kind = q.kind;
    s.id = q.id;
    s.top1 = ranked[0];
    per.push(s);
    (byKind[q.kind] ||= []).push(s);
  });
  const agg = aggregateRankingScores(per, { kValues: [1, 5] });
  const summarize = (arr) => {
    const a = aggregateRankingScores(arr, { kValues: [1, 5] });
    return { n: arr.length, primaryHit1: mean(arr, 'primaryHit1'), primaryHit5: mean(arr, 'primaryHit5'), 'recall@1': +a['recall@1'].toFixed(4), 'recall@5': +a['recall@5'].toFixed(4), mrr: +a.mrr.toFixed(4) };
  };
  const kinds = {};
  for (const [k, v] of Object.entries(byKind)) kinds[k] = summarize(v);
  out.results[dim || 'full'] = { ...summarize(per), 'ndcg@5': +agg['ndcg@5'].toFixed(4), byKind: kinds };
  perQueryOut[dim || 'full'] = per.map((s) => ({ id: s.id, kind: s.kind, hit1: s.primaryHit1, hit5: s.primaryHit5, r1: s['recall@1'], r5: s['recall@5'], mrr: s.mrr, top1: s.top1 }));
}
if (flags['per-query']) fs.writeFileSync(flags['per-query'], JSON.stringify(perQueryOut));
console.log(JSON.stringify(out, null, 1));
