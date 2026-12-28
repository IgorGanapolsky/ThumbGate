#!/usr/bin/env node
'use strict';

// Splits the `npm test` chain into shards that run as parallel CI jobs, without dropping a step.
//   node scripts/ci-test-shards.js plan  --of 3      print each shard's steps
//   node scripts/ci-test-shards.js run   --shard 1 --of 3   run one shard, stop at its first failure
//   node scripts/ci-test-shards.js check --of 3      fail unless every step is in exactly one shard
// Balance uses .github/ci-test-weights.json (seconds per step). Correctness never depends on it:
// a step with no weight gets the median weight, and `check` proves the split is a partition.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WEIGHTS_FILE = path.join(ROOT, '.github', 'ci-test-weights.json');

function readChain(pkg = require(path.join(ROOT, 'package.json'))) {
  return String(pkg.scripts.test).split('&&').map((s) => s.trim()).filter(Boolean);
}

function stepName(step) {
  return step.startsWith('npm run ') ? step.slice(8).split(/\s+/)[0] : step;
}

function readWeights() {
  try { return JSON.parse(fs.readFileSync(WEIGHTS_FILE, 'utf8')).weights || {}; } catch { return {}; }
}

function plan(chain, weights, count) {
  const known = Object.values(weights).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1;
  const items = chain.map((step, index) => ({ step, index, weight: Number.isFinite(weights[stepName(step)]) ? weights[stepName(step)] : fallback }));
  // Longest first onto the lightest shard; ties by original order, so the plan is deterministic.
  const order = [...items].sort((a, b) => b.weight - a.weight || a.index - b.index);
  const shards = Array.from({ length: count }, () => ({ load: 0, items: [] }));
  for (const item of order) {
    const lightest = shards.reduce((best, s) => (s.load < best.load ? s : best), shards[0]);
    lightest.items.push(item);
    lightest.load += item.weight;
  }
  return shards.map((s) => ({ load: s.load, steps: s.items.sort((a, b) => a.index - b.index).map((i) => i.step) }));
}

function check(chain, shards) {
  const seen = new Map();
  for (const shard of shards) for (const step of shard.steps) seen.set(step, (seen.get(step) || 0) + 1);
  const problems = [];
  const chainCount = new Map();
  for (const step of chain) chainCount.set(step, (chainCount.get(step) || 0) + 1);
  for (const [step, n] of chainCount) if ((seen.get(step) || 0) !== n) problems.push(`${step}: in chain ${n}x, in shards ${seen.get(step) || 0}x`);
  for (const [step, n] of seen) if (!chainCount.has(step)) problems.push(`${step}: in shards ${n}x, not in the chain`);
  const total = shards.reduce((n, s) => n + s.steps.length, 0);
  if (total !== chain.length) problems.push(`shards hold ${total} steps, chain has ${chain.length}`);
  return problems;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
}

function main() {
  const [command] = process.argv.slice(2);
  const count = arg('of', 3);
  const chain = readChain();
  const shards = plan(chain, readWeights(), count);
  if (command === 'plan') {
    shards.forEach((s, i) => console.log(`shard ${i + 1}/${count}: ${s.steps.length} steps, ~${Math.round(s.load)}s`));
    return 0;
  }
  if (command === 'check') {
    const problems = check(chain, shards);
    if (problems.length) { console.error(problems.join('\n')); return 1; }
    console.log(`ok: ${chain.length} steps, each in exactly one of ${count} shards`);
    return 0;
  }
  if (command === 'run') {
    const n = arg('shard', 0);
    if (!(n >= 1 && n <= count)) { console.error('--shard must be 1..--of'); return 2; }
    const problems = check(chain, shards);
    if (problems.length) { console.error(`refusing to run, split is not a partition:\n${problems.join('\n')}`); return 1; }
    const mine = shards[n - 1].steps;
    console.log(`shard ${n}/${count}: running ${mine.length} of ${chain.length} steps`);
    for (const step of mine) {
      const result = spawnSync(step, { cwd: ROOT, stdio: 'inherit', shell: true, env: process.env });
      if (result.status !== 0) { console.error(`shard ${n}/${count} FAILED at: ${step}`); return result.status || 1; }
    }
    return 0;
  }
  console.error('usage: ci-test-shards.js plan|check|run [--shard N] [--of M]');
  return 2;
}

if (require.main === module) process.exit(main());
module.exports = { readChain, stepName, plan, check };
