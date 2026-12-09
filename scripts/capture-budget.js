'use strict';

// `thumbgate hook-auto-capture` runs on every prompt (UserPromptSubmit), and the host kills a hook after 30 s and
// throws its output away. Field report, 9 Dec 2026 (Claude Enterprise): "UserPromptSubmit hook timed out after 30s".
// Capturing a thumb scans the whole store several times (project attribution, the status-bar counts, lesson merge), so
// the time grows with the store: on a synthetic store, 9 logs of 50 MB took 15 s and 9 logs of 200 MB took 64 s.
//
// The hook runs the capture in a detached child that writes to a temp file, and waits up to
// THUMBGATE_CAPTURE_BUDGET_MS (default 8000 ms). A fast capture behaves exactly as before. A slow one is NOT killed
// (a killed capture would leave its event claim pending and a retry could not take it over): the hook answers within
// the budget with whatever the child had printed so far (a thumbs-down hold is placed before the heavy part), records a
// TIMEOUT line in blocks.log (so `doctor` counts it), and leaves the child to finish saving the thumb on its own.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const DEFAULT_BUDGET_MS = 8000;
const CHILD_HARD_LIMIT_MS = 5 * 60 * 1000;

function captureBudgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_CAPTURE_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUDGET_MS;
  return Math.max(500, Math.min(25000, Math.round(n)));
}

function readQuiet(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }

/**
 * Run the capture command under the budget. `cli` is the CLI entry file; `stdin` is the hook payload.
 * Resolves { timedOut, output } and never rejects.
 */
function runCapture({ cli, stdin, env = process.env, budgetMs = captureBudgetMs(env), spawn = cp.spawn } = {}) {
  return new Promise((resolve) => {
    let dir = null;
    let outFile = null;
    let outFd = null;
    let settled = false;
    const cleanup = () => {
      try { if (outFd !== null) fs.closeSync(outFd); } catch { /* already closed */ }
      try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    };
    const finish = (value, keepFiles) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!keepFiles) cleanup();
      resolve(value);
    };
    let timer = null;
    let child = null;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-'));
      outFile = path.join(dir, 'out.txt');
      outFd = fs.openSync(outFile, 'w');
      child = spawn(process.execPath, [cli, 'hook-auto-capture'], {
        detached: true,
        stdio: ['pipe', outFd, 'ignore'],
        env: { ...env, THUMBGATE_CAPTURE_CHILD: '1' },
        timeout: CHILD_HARD_LIMIT_MS,
      });
    } catch {
      cleanup();
      resolve({ timedOut: false, output: '' });
      return;
    }
    child.on('error', () => finish({ timedOut: false, output: readQuiet(outFile) }));
    child.on('close', () => finish({ timedOut: false, output: readQuiet(outFile) }));
    child.stdin.on('error', () => { /* a closed pipe is fine */ });
    child.stdin.end(stdin);

    timer = setTimeout(() => {
      const partial = readQuiet(outFile);
      child.unref();
      try { child.stdin.destroy(); } catch { /* fine */ }
      try {
        require('./block-log').appendBlockLine({
          decision: 'timeout', gate: 'hook-auto-capture', host: 'claude-code', tool: '', toolInput: {},
          reason: `capture did not finish within ${budgetMs} ms; it keeps running in the background`,
        }, { env });
      } catch { /* logging never blocks a prompt */ }
      const note = `ThumbGate: saving this thumb is taking over ${Math.round(budgetMs / 1000)} s, so it is finishing in the background.`;
      // The child keeps its own copy of the output file open, so the temp folder is left for the OS to clear.
      try { fs.closeSync(outFd); outFd = null; } catch { /* fine */ }
      finish({ timedOut: true, output: partial + (partial && !partial.endsWith('\n') ? '\n' : '') + note + '\n' }, true);
    }, budgetMs);
  });
}

module.exports = { captureBudgetMs, runCapture, DEFAULT_BUDGET_MS };
