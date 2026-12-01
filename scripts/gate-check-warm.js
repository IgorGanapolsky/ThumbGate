'use strict';

// Evaluates gate-check requests inside one long-lived Node process.
//
// Every PreToolUse hook today is a fresh `node` process. Measured on 2026-12-01
// (scripts/hook-latency-bench.js), a cold gate-check takes about 140 ms p50 while the
// same evaluation in an already-warm process takes about 6 ms: almost all of the cost is
// process start, module loading and first-run JIT, not gate logic. A warm process removes
// that cost, but only if each request sees exactly the environment and working directory
// its own hook process would have seen. This module does that swap, one request at a
// time, so the gate code itself does not change.
//
// scripts/gate-verdict-diff.js replays a corpus through this path and through cold
// processes and requires byte-identical verdicts before the warm path is trusted.

const { evaluateGateCheck } = require('./gate-check-core');

function replaceEnv(next) {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined || value === null) continue;
    process.env[key] = String(value);
  }
}

function safeChdir(dir) {
  if (!dir) return;
  try { process.chdir(dir); } catch { /* missing cwd: evaluate from the current one, as a cold process started elsewhere would */ }
}

let queue = Promise.resolve();

// Runs one request with the caller's env and cwd, then restores the process's own.
// `afterEvaluate(output)` runs inside the same env and cwd, for bookkeeping such as hook timing.
// Requests are serialized: env and cwd are process-global, so two evaluations must never overlap.
function evaluateInContext({ input = {}, env = null, cwd = null } = {}, afterEvaluate = null) {
  const run = async () => {
    const savedEnv = { ...process.env };
    const savedCwd = process.cwd();
    try {
      if (env && typeof env === 'object') replaceEnv(env);
      safeChdir(cwd);
      const output = await evaluateGateCheck(input);
      if (afterEvaluate) {
        try { afterEvaluate(output); } catch { /* bookkeeping never changes the verdict */ }
      }
      return output;
    } finally {
      replaceEnv(savedEnv);
      safeChdir(savedCwd);
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

module.exports = { evaluateInContext, replaceEnv };
