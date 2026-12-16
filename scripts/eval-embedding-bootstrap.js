#!/usr/bin/env node
'use strict';

/**
 * Paired bootstrap 95% confidence intervals for the embedding-model benchmark.
 *
 * Input: per-query files written by scripts/eval-embedding-models.mjs --per-query.
 * For each model and dimension it reports hit@1 (top result is a lesson graded
 * 2 or a related grade-1 lesson counts separately as hit@1-any), recall@5 and
 * MRR, with percentile bootstrap CIs over queries (default 5000 resamples,
 * fixed seed), plus the paired difference against the baseline with its CI.
 * A model beats the baseline on a metric only when the CI of the difference
 * is entirely above zero.
 *
 * Usage: node scripts/eval-embedding-bootstrap.js <dir-with-pq-files> [--baseline=minilm-fp32] [--resamples=5000] [--json]
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const golden = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/evals/embedding-model-retrieval.json'), 'utf8'));
const qrelsById = new Map(golden.queries.map((q) => [q.id, q.qrels]));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadRun(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const [dim, rows] of Object.entries(data)) {
    out[dim] = rows.map((row) => {
      const qrels = qrelsById.get(row.id) || {};
      const grade = qrels[row.top1] || 0;
      return { id: row.id, hit1: row.hit1, hit1any: grade >= 1 ? 1 : 0, r5: row.r5, mrr: row.mrr };
    });
  }
  return out;
}

const METRICS = ['hit1', 'hit1any', 'r5', 'mrr'];

function meanOf(rows, key, idx) {
  let s = 0;
  for (const i of idx) s += rows[i][key];
  return s / idx.length;
}

function ci(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return [sorted[Math.floor(0.025 * sorted.length)], sorted[Math.min(sorted.length - 1, Math.floor(0.975 * sorted.length))]];
}

function bootstrap(runs, baselineName, resamples) {
  const base = runs[baselineName] && runs[baselineName].full;
  if (!base) throw new Error(`baseline ${baselineName} (full) not found`);
  const n = base.length;
  const rand = mulberry32(20261215);
  const samples = [];
  for (let b = 0; b < resamples; b++) {
    const idx = new Array(n);
    for (let i = 0; i < n; i++) idx[i] = Math.floor(rand() * n);
    samples.push(idx);
  }
  const all = Array.from({ length: n }, (_, i) => i);
  const report = [];
  for (const [name, dims] of Object.entries(runs)) {
    for (const [dim, rows] of Object.entries(dims)) {
      if (rows.length !== n || rows.some((r, i) => r.id !== base[i].id)) throw new Error(`${name}@${dim} queries do not match baseline`);
      const entry = { run: name, dim, n };
      for (const m of METRICS) {
        const point = meanOf(rows, m, all);
        const boots = samples.map((idx) => meanOf(rows, m, idx));
        const diffs = samples.map((idx) => meanOf(rows, m, idx) - meanOf(base, m, idx));
        const d = point - meanOf(base, m, all);
        const dci = ci(diffs);
        entry[m] = { value: +point.toFixed(4), ci95: ci(boots).map((x) => +x.toFixed(4)) };
        entry[`${m}_diff_vs_baseline`] = { value: +d.toFixed(4), ci95: dci.map((x) => +x.toFixed(4)), beatsBaseline: dci[0] > 0, worseThanBaseline: dci[1] < 0 };
      }
      report.push(entry);
    }
  }
  return report;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  const flag = (name, fallback) => {
    const f = args.find((a) => a.startsWith(`--${name}=`));
    return f ? f.split('=')[1] : fallback;
  };
  const baseline = flag('baseline', 'minilm-fp32');
  const resamples = Number(flag('resamples', 5000));
  const runs = {};
  for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('pq-') && f.endsWith('.json')).sort()) {
    runs[f.slice(3, -5)] = loadRun(path.join(dir, f));
  }
  const report = bootstrap(runs, baseline, resamples);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ baseline, resamples, report }, null, 1));
  } else {
    const f = (x) => `${x.value.toFixed(3)} [${x.ci95[0].toFixed(3)}, ${x.ci95[1].toFixed(3)}]`;
    const d = (x) => `${x.value >= 0 ? '+' : ''}${x.value.toFixed(3)} [${x.ci95[0].toFixed(3)}, ${x.ci95[1].toFixed(3)}]${x.beatsBaseline ? ' WIN' : x.worseThanBaseline ? ' worse' : ''}`;
    console.log(`baseline ${baseline}, ${resamples} resamples, n=${report[0] && report[0].n}`);
    for (const e of report) {
      console.log(`${e.run}@${e.dim}`);
      for (const m of METRICS) console.log(`  ${m.padEnd(7)} ${f(e[m])}   diff ${d(e[`${m}_diff_vs_baseline`])}`);
    }
  }
}

module.exports = { bootstrap, loadRun };
