#!/usr/bin/env node
'use strict';

// Measures what one PreToolUse gate-check costs, and where the time goes:
//   floor  `node -e ""`: Node startup alone
//   cold   `node bin/cli.js gate-check`: a fresh process per tool call (today's hook)
//   warm   the same evaluation inside one long-lived process (scripts/gate-check-warm.js)
// Cold minus warm is the price of process start, module loading and first-run JIT; warm is
// the gate logic itself. Run before deciding whether to optimize, rewrite or daemonize.
//
// Usage: node scripts/hook-latency-bench.js [--runs=30] [--json] [--receipt=<dir>] [--verify=<dir>]
//
// --receipt writes a small proof packet (calls.json, receipt.json, SHA256SUMS.txt) so anyone can re-check a latency
// claim: the exact calls measured, every figure with its first call, p50, p95 and max, and the checksums. The idea is
// Axel Labs' run receipts (research post on DeepSeek-V4.1-Flash, 2026-12-03): publish the best case next to the aggregate
// and ship hashes. --verify recomputes the checksums and fails if any file changed.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { makeSandbox, sandboxEnv, buildInput } = require('./gate-verdict-diff');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const CALLS = [
  { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
  { tool_name: 'Read', tool_input: { file_path: '{{PROJ}}/README.md' } },
  { tool_name: 'Edit', tool_input: { file_path: '{{PROJ}}/app.js', old_string: '1', new_string: '2' } },
];

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function summarize(samples, first) {
  const round = (n) => Math.round(n * 10) / 10;
  return { first: round(first), p50: round(percentile(samples, 0.5)), p95: round(percentile(samples, 0.95)), max: round(Math.max(...samples)), runs: samples.length };
}

function timeSpawn(args, options) {
  const start = process.hrtime.bigint();
  const result = spawnSync(process.execPath, args, options);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.error || result.status !== 0 || result.signal) {
    throw new Error(`benchmark child failed (status ${result.status}, signal ${result.signal}): ${result.error ? result.error.message : String(result.stderr || '').slice(0, 300)}`);
  }
  return ms;
}

const RECEIPT_FILES = ['calls.json', 'receipt.json'];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Write calls.json, receipt.json and SHA256SUMS.txt into dir. Returns the receipt. */
function writeReceipt(report, dir, { runs, commit = null, now = new Date() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const receipt = {
    kind: 'thumbgate-hook-latency-receipt',
    version: 1,
    at: now.toISOString(),
    commit,
    runs,
    node: report.node,
    platform: report.platform,
    unit: 'milliseconds per call',
    figures: { floor: report.floorMs, coldGateCheck: report.coldGateCheckMs, warmGateCheck: report.warmGateCheckMs },
    reading: 'first is the very first call (cold caches), p50 and p95 are over the timed runs, max is the slowest. Cold is a fresh process per tool call, as the hook runs today; warm is one long-lived process. Measured in a sandbox on one machine with three tool-call shapes (Bash, Read, Edit): treat it as a floor for a quiet machine, not a promise for yours. Re-run it with `npm run bench:hooks -- --receipt=<dir>`.',
  };
  fs.writeFileSync(path.join(dir, 'calls.json'), `${JSON.stringify(CALLS, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  const sums = RECEIPT_FILES.map((f) => `${sha256(fs.readFileSync(path.join(dir, f)))}  ${f}`).join('\n');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), `${sums}\n`);
  return receipt;
}

/** Recompute SHA256SUMS.txt. Returns { ok, bad: [file] }. */
function verifyReceipt(dir) {
  const lines = fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').split('\n').filter(Boolean);
  const bad = [];
  const seen = new Set();
  for (const line of lines) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!m || !RECEIPT_FILES.includes(m[2])) { bad.push(line); continue; }
    seen.add(m[2]);
    let actual = '';
    try { actual = sha256(fs.readFileSync(path.join(dir, m[2]))); } catch { /* missing file */ }
    if (actual !== m[1]) bad.push(m[2]);
  }
  for (const f of RECEIPT_FILES) if (!seen.has(f)) bad.push(f);
  return { ok: bad.length === 0, bad };
}

function gitCommit() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

async function bench({ runs = 30 } = {}) {
  const sandbox = makeSandbox('bench');
  const env = sandboxEnv(sandbox);
  try {
    const floor = [];
    const floorFirst = timeSpawn(['-e', ''], { env });
    for (let i = 0; i < runs; i += 1) floor.push(timeSpawn(['-e', ''], { env }));

    const cold = [];
    const coldOptions = (call) => ({ cwd: sandbox.proj, env, input: JSON.stringify(buildInput(call, sandbox)), encoding: 'utf8' });
    const coldFirst = timeSpawn([CLI, 'gate-check'], coldOptions(CALLS[0]));
    for (let i = 0; i < runs; i += 1) cold.push(timeSpawn([CLI, 'gate-check'], coldOptions(CALLS[i % CALLS.length])));

    // Warm runs in a child so this process's own env and cwd stay untouched.
    const warmScript = `
      const { evaluateInContext } = require(${JSON.stringify(path.join(__dirname, 'gate-check-warm'))});
      const req = JSON.parse(process.argv[1]);
      (async () => {
        const times = [];
        // times[0] is the warm-up on inputs[0]; measured calls then start at inputs[0], like the cold loop.
        for (let i = -1; i < req.runs; i += 1) {
          const t = performance.now();
          await evaluateInContext({ input: req.inputs[Math.max(i, 0) % req.inputs.length], env: req.env, cwd: req.cwd });
          times.push(performance.now() - t);
        }
        process.stdout.write(JSON.stringify(times));
      })();`;
    const warmReq = { runs, inputs: CALLS.map((c) => buildInput(c, sandbox)), env, cwd: sandbox.proj };
    const warmResult = spawnSync(process.execPath, ['-e', warmScript, JSON.stringify(warmReq)], { encoding: 'utf8', env, cwd: sandbox.proj });
    if (warmResult.error || warmResult.status !== 0 || warmResult.signal) {
      throw new Error(`warm benchmark failed (status ${warmResult.status}, signal ${warmResult.signal}): ${String(warmResult.stderr || '').slice(0, 300)}`);
    }
    const warmTimes = JSON.parse(warmResult.stdout);
    if (!Array.isArray(warmTimes) || warmTimes.length !== runs + 1 || !warmTimes.every(Number.isFinite)) {
      throw new Error(`warm benchmark returned ${Array.isArray(warmTimes) ? warmTimes.length : 'no'} samples, expected ${runs + 1}`);
    }


    return {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      floorMs: summarize(floor, floorFirst),
      coldGateCheckMs: summarize(cold, coldFirst),
      warmGateCheckMs: summarize(warmTimes.slice(1), warmTimes[0]),
    };
  } finally {
    fs.rmSync(sandbox.base, { recursive: true, force: true });
  }
}

async function main(argv) {
  const verifyArg = argv.find((a) => a.startsWith('--verify='));
  if (verifyArg) {
    const result = verifyReceipt(verifyArg.slice(9));
    console.log(result.ok ? 'receipt checksums match' : `receipt checksums do not match: ${result.bad.join(', ')}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const runsArg = argv.find((a) => a.startsWith('--runs='));
  const runs = runsArg ? Number(runsArg.slice(7)) : 30;
  const report = await bench({ runs });
  const receiptArg = argv.find((a) => a.startsWith('--receipt='));
  if (receiptArg) {
    writeReceipt(report, receiptArg.slice(10), { runs, commit: gitCommit() });
    console.error(`receipt written to ${receiptArg.slice(10)} (verify with --verify=${receiptArg.slice(10)})`);
  }
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  const row = (label, s) => console.log(`${label.padEnd(30)} first ${String(s.first).padStart(6)} ms   p50 ${String(s.p50).padStart(6)} ms   p95 ${String(s.p95).padStart(6)} ms   max ${String(s.max).padStart(6)} ms`);
  console.log(`hook latency (${report.node}, ${report.platform}, ${report.coldGateCheckMs.runs} runs)`);
  row('node startup floor', report.floorMs);
  row('gate-check, cold process', report.coldGateCheckMs);
  row('gate-check, warm process', report.warmGateCheckMs);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { bench, percentile, writeReceipt, verifyReceipt };
