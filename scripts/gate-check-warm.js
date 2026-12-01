'use strict';

// Evaluates gate-check requests inside one long-lived Node process.
//
// Every PreToolUse hook today is a fresh `node` process. Measured on 2026-12-01
// (scripts/hook-latency-bench.js), a cold gate-check takes about 140 ms p50 while the
// same evaluation in an already-warm process takes about 9 ms: almost all of the cost is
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
    // A null or undefined value means "not set" for this request, never "keep the process's own".
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = String(value);
  }
}

// A request's cwd that cannot be entered throws: a cold hook process could not start there either,
// so evaluating from the warm process's own cwd would answer for the wrong directory.
function enterCwd(dir) {
  if (dir) process.chdir(dir);
}

function restoreCwd(dir) {
  try { process.chdir(dir); } catch { /* the process's own cwd was removed; stay where we are */ }
}

// Module-level caches whose keys do not cover every input a new process would re-check.
// tests/gate-warm-state.test.js lists every piece of module-level mutable state the hook path loads,
// so a new one fails the test until it is classified here or in the design doc.
const PROCESS_CACHE_RESETS = [
  ['./project-identity', 'clearLocalProjectCache'],
  ['./project-scope', 'clearMemoryCache'],
  ['./secret-scanner', 'resetSonarInstallCache'],
  ['./gates-engine', 'resetProcessCaches'],
];

function clearProcessCaches() {
  for (const [mod, fn] of PROCESS_CACHE_RESETS) require(mod)[fn]();
}

let queue = Promise.resolve();

// Runs one request with the caller's env and cwd, then restores the process's own.
// `afterEvaluate(output)` runs inside the same env and cwd, for bookkeeping such as hook timing.
// Requests are serialized: env and cwd are process-global, so two evaluations must never overlap.
// `isCancelled()`, checked when the request reaches the front of the queue, lets the caller drop a
// request nobody is waiting for any more (it resolves to null and runs nothing).
function evaluateInContext({ input = {}, env = null, cwd = null } = {}, afterEvaluate = null, isCancelled = null) {
  const run = async () => {
    if (isCancelled) {
      // Let a pending close event for this request's connection arrive first.
      await new Promise((resolve) => setImmediate(resolve));
      if (isCancelled()) return null;
    }
    const savedEnv = { ...process.env };
    const savedCwd = process.cwd();
    try {
      if (env && typeof env === 'object') replaceEnv(env);
      enterCwd(cwd);
      // In-process caches a cold process would start without and whose keys do not cover every
      // input (docs/designs/2026-12-01-warm-gate-daemon.md, "Module state").
      clearProcessCaches();
      const output = await evaluateGateCheck(input);
      if (afterEvaluate) {
        try { afterEvaluate(output); } catch { /* bookkeeping never changes the verdict */ }
      }
      return output;
    } finally {
      replaceEnv(savedEnv);
      restoreCwd(savedCwd);
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

module.exports = { evaluateInContext, replaceEnv, PROCESS_CACHE_RESETS };
