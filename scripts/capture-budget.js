'use strict';

// `thumbgate hook-auto-capture` runs on every prompt (UserPromptSubmit), and the host kills a hook after 30 s and
// throws its output away. Field report, 9 Dec 2026 (Claude Enterprise): "UserPromptSubmit hook timed out after 30s".
// Capturing a thumb scans the whole store several times (project attribution, the status-bar counts, lesson merge), so
// the time grows with the store: on a synthetic store, 9 logs of 50 MB took 15 s and 9 logs of 200 MB took 64 s.
//
// The hook now runs the capture in a child process under THUMBGATE_CAPTURE_BUDGET_MS (default 8000 ms). A fast
// capture behaves exactly as before. A slow one is stopped, the hook answers within the budget with whatever the child
// had already printed (a thumbs-down hold is placed before the heavy part), a TIMEOUT line goes to blocks.log (so
// `doctor` counts it), and the capture is finished by one detached background run, so the thumb is not lost. A second
// slow capture while a background run is still alive is not queued again: it is recorded as a TIMEOUT line only.

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const DEFAULT_BUDGET_MS = 8000;
const BACKGROUND_TIMEOUT_MS = 5 * 60 * 1000;
const LOCK_FILE = '.capture-background.lock';

function captureBudgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_CAPTURE_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUDGET_MS;
  return Math.max(500, Math.min(25000, Math.round(n)));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function feedbackDirFor(stdin, env) {
  try {
    const { resolveFeedbackDir } = require('./feedback-paths');
    let cwd = process.cwd();
    try { cwd = JSON.parse(stdin || '{}').cwd || cwd; } catch { /* use the current folder */ }
    return resolveFeedbackDir({ cwd, env });
  } catch { return null; }
}

/** Start one detached capture to finish a slow thumb. Returns false when one is already running or it cannot start. */
function startBackgroundCapture({ cli, stdin, env, feedbackDir, now = Date.now() }) {
  const lock = feedbackDir ? path.join(feedbackDir, LOCK_FILE) : null;
  try {
    if (lock && fs.existsSync(lock)) {
      const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (pidAlive(held.pid) && now - Number(held.at) < BACKGROUND_TIMEOUT_MS) return false;
    }
  } catch { /* an unreadable lock is stale */ }
  try {
    const child = cp.spawn(process.execPath, [cli, 'hook-auto-capture'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...env, THUMBGATE_CAPTURE_CHILD: '1', THUMBGATE_CAPTURE_BACKGROUND: '1' },
      timeout: BACKGROUND_TIMEOUT_MS,
    });
    child.on('error', () => { /* the background run is best-effort */ });
    child.stdin.on('error', () => { /* a closed pipe is fine */ });
    child.stdin.end(stdin);
    child.unref();
    if (lock && child.pid) {
      try { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, JSON.stringify({ pid: child.pid, at: now })); } catch { /* the lock is advisory */ }
    }
    return true;
  } catch { return false; }
}

/**
 * Run the capture command under the budget. `cli` is the CLI entry file; `stdin` is the hook payload.
 * Returns { timedOut, started, output, status } and never throws.
 */
function runCapture({ cli, stdin, env = process.env, budgetMs = captureBudgetMs(env), spawnSync = cp.spawnSync } = {}) {
  const res = spawnSync(process.execPath, [cli, 'hook-auto-capture'], {
    input: stdin,
    env: { ...env, THUMBGATE_CAPTURE_CHILD: '1' },
    encoding: 'utf8',
    timeout: budgetMs,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = res && typeof res.stdout === 'string' ? res.stdout : '';
  const timedOut = Boolean(res && res.error && /ETIMEDOUT/.test(String(res.error.code || res.error.message)));
  const failed = !res || res.error || res.status === null || (res.status !== 0 && !output);
  if (!timedOut && !failed) return { timedOut: false, started: false, output, status: res.status };

  const feedbackDir = feedbackDirFor(stdin, env);
  const started = startBackgroundCapture({ cli, stdin, env, feedbackDir });
  try {
    require('./block-log').appendBlockLine({
      decision: 'timeout', gate: 'hook-auto-capture', host: 'claude-code', tool: '', toolInput: {},
      reason: `${timedOut ? `capture did not finish within ${budgetMs} ms` : 'capture failed'}; ${started ? 'finishing in the background' : 'a background capture is already running, so this one was not queued'}`,
    }, { env });
  } catch { /* logging never blocks a prompt */ }
  const note = `ThumbGate: saving this thumb took over ${Math.round(budgetMs / 1000)} s, so it is finishing in the background.${started ? '' : ' (An earlier one is still running.)'}`;
  return { timedOut: true, started, output: output + (output && !output.endsWith('\n') ? '\n' : '') + note + '\n', status: 0 };
}

module.exports = { captureBudgetMs, runCapture, startBackgroundCapture, DEFAULT_BUDGET_MS, LOCK_FILE };
