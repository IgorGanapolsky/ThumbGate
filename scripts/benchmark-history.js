#!/usr/bin/env node
'use strict';
// Appends one dated line of real three-arm benchmark numbers to a JSONL history.
// Run daily by .github/workflows/learning-benchmark.yml. Never writes synthetic points.
// Usage: node scripts/benchmark-history.js [--out=FILE] [--from-json=FILE]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function pick(summary) {
  const arms = summary.arms || {};
  const find = (re) => Object.keys(arms).find((k) => re.test(k));
  const slim = (a) => a && Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'firstLesson').map(([k, v]) => [k, { n: v.n, noticed: v.noticed, anyCheck: v.anyCheck }]));
  return { arm_c: slim(arms[find(/^C accumulated/)]), arm_c_free_limits: slim(arms[find(/free/i)]) };
}

function buildEntry(summary, meta) {
  return { date: meta.date, sha: meta.sha, version: meta.version, ...pick(summary) };
}

function gitSha() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
}

function main() {
  const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1];
  const out = arg('out') || 'benchmark-history.jsonl';
  const fromJson = arg('from-json');
  const raw = fromJson
    ? fs.readFileSync(fromJson, 'utf8')
    : execFileSync(process.execPath, [path.join(__dirname, 'three-arm-benchmark.js'), '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const summary = JSON.parse(raw);
  const version = require('../package.json').version;
  const entry = buildEntry(summary, { date: new Date().toISOString().slice(0, 10), sha: gitSha(), version });
  fs.appendFileSync(out, `${JSON.stringify(entry)}\n`);
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

if (require.main === module) main();
module.exports = { buildEntry, pick };
