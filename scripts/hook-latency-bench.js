#!/usr/bin/env node
'use strict';

// Measures what one PreToolUse gate-check costs, and where the time goes:
//   floor  `node -e ""`: Node startup alone
//   cold   `node bin/cli.js gate-check`: a fresh process per tool call (today's hook)
//   warm   the same evaluation inside one long-lived process (scripts/gate-check-warm.js)
// Cold minus warm is the price of process start, module loading and first-run JIT; warm is
// the gate logic itself. Run before deciding whether to optimize, rewrite or daemonize.
//
// Usage: node scripts/hook-latency-bench.js [--runs=30] [--json]

const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { makeSandbox, sandboxEnv, buildInput } = require('./gate-verdict-diff');
const { waitForDaemon, stopDaemon } = require('./gate-daemon-client');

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
  return { first: round(first), p50: round(percentile(samples, 0.5)), p95: round(percentile(samples, 0.95)), runs: samples.length };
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
    const warmResult = spawnSync(process.execPath, ['-e', warmScript, JSON.stringify(warmReq)], { encoding: 'utf8', env: process.env });
    if (warmResult.error || warmResult.status !== 0 || warmResult.signal) {
      throw new Error(`warm benchmark failed (status ${warmResult.status}, signal ${warmResult.signal}): ${String(warmResult.stderr || '').slice(0, 300)}`);
    }
    const warmTimes = JSON.parse(warmResult.stdout);
    if (!Array.isArray(warmTimes) || warmTimes.length !== runs + 1 || !warmTimes.every(Number.isFinite)) {
      throw new Error(`warm benchmark returned ${Array.isArray(warmTimes) ? warmTimes.length : 'no'} samples, expected ${runs + 1}`);
    }

    // Opt-in daemon path: a real `thumbgate gate-check` process that hands the call to a warm daemon.
    const daemonEnv = { ...env, THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: path.join(sandbox.base, 'run') };
    const daemonOptions = (call) => ({ ...coldOptions(call), env: daemonEnv });
    const daemonFirst = timeSpawn([CLI, 'gate-check'], daemonOptions(CALLS[0]));
    if (!(await waitForDaemon(daemonEnv, 10000, sandbox.proj))) throw new Error('daemon did not start');
    const daemon = [];
    for (let i = 0; i < runs; i += 1) daemon.push(timeSpawn([CLI, 'gate-check'], daemonOptions(CALLS[i % CALLS.length])));
    const daemonStats = await stopDaemon(daemonEnv, sandbox.proj);
    // Cold fallbacks must not be reported as daemon numbers.
    if (!daemonStats || daemonStats.served !== runs) {
      throw new Error(`daemon answered ${daemonStats ? daemonStats.served : 0} of ${runs} calls`);
    }

    return {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      floorMs: summarize(floor, floorFirst),
      coldGateCheckMs: summarize(cold, coldFirst),
      warmGateCheckMs: summarize(warmTimes.slice(1), warmTimes[0]),
      daemonGateCheckMs: summarize(daemon, daemonFirst),
    };
  } finally {
    fs.rmSync(sandbox.base, { recursive: true, force: true });
  }
}

async function main(argv) {
  const runsArg = argv.find((a) => a.startsWith('--runs='));
  const report = await bench({ runs: runsArg ? Number(runsArg.slice(7)) : 30 });
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  const row = (label, s) => console.log(`${label.padEnd(30)} first ${String(s.first).padStart(6)} ms   p50 ${String(s.p50).padStart(6)} ms   p95 ${String(s.p95).padStart(6)} ms`);
  console.log(`hook latency (${report.node}, ${report.platform}, ${report.coldGateCheckMs.runs} runs)`);
  row('node startup floor', report.floorMs);
  row('gate-check, cold process', report.coldGateCheckMs);
  row('gate-check, warm process', report.warmGateCheckMs);
  row('gate-check via daemon (opt-in)', report.daemonGateCheckMs);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { bench, percentile };
