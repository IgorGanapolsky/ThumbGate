#!/usr/bin/env node
'use strict';

/**
 * risk-bench-embed.js — sentence embeddings of each action, through the product's own embed().
 *
 *   node scripts/risk-bench-embed.js --in /private/bench-input.json --out /private/bench-embeddings.json
 *
 * Uses scripts/vector-store.js#embed, i.e. whatever local profile scripts/local-model-profile.js
 * selects on this machine, so the benchmark measures the embedding the product actually ships.
 * Offline evaluation only; nothing here runs in the hook.
 */

const fs = require('node:fs');

function arg(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? null : argv[index + 1];
}

async function main(argv) {
  const input = arg(argv, '--in');
  const out = arg(argv, '--out');
  if (!input || !out) { process.stderr.write('usage: --in bench-input.json --out embeddings.json\n'); return 2; }
  const vectorStore = require('./vector-store.js');
  const bench = JSON.parse(fs.readFileSync(input, 'utf8'));
  const vectors = [];
  for (const row of bench.rows) {
    const vector = await vectorStore.embed(String(row.text || '').slice(0, 2000));
    vectors.push(Array.from(vector, (v) => Math.round(v * 1e5) / 1e5));
  }
  const profile = vectorStore.getLastEmbeddingProfile ? vectorStore.getLastEmbeddingProfile() : null;
  fs.writeFileSync(out, JSON.stringify({ model: profile && profile.activeProfile ? profile.activeProfile.model : 'unknown', profile, dim: vectors[0] ? vectors[0].length : 0, vectors }));
  process.stdout.write('embedded ' + vectors.length + ' rows with ' + (profile && profile.activeProfile ? profile.activeProfile.model : 'unknown') + '\n');
  return 0;
}

if (require.main && require.main.filename === module.filename) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { process.stderr.write(String(err && err.stack || err) + '\n'); process.exit(1); });
}

module.exports = { main };
