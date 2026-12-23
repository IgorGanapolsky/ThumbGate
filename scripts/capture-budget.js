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

// The capture child prints this in front of the one line meant for the person; hookAnswer() takes it out again.
const PERSON_MARK = '[[thumbgate:person]] ';

function shortCommand(command) {
  const flat = require('./secret-scanner').redactText(String(command || '')).replace(/[\x00-\x1f\x7f`\s]+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}

/** What to tell the person after a typed thumbs-down, or null. Names a command only when
 * the engine enforces a check for it now: a disabled, expired or over-the-Free-limit rule gets the saved-lesson line. */
function personNote({ feedbackResult, failedCommand, loadGates = () => require('./gates-engine').loadGatesConfig().gates } = {}) {
  if (!feedbackResult || feedbackResult.accepted !== true || feedbackResult.duplicate) return null;
  let learned = null;
  if (failedCommand) {
    try {
      learned = (loadGates() || []).find((g) => g && g.active !== false && Number(g.humanCount) > 0
        && Array.isArray(g.incidentContexts) && g.incidentContexts.includes(failedCommand)) || null;
    } catch { learned = null; }
  }
  if (learned) return `ThumbGate learned from your thumbs-down. It will flag \`${shortCommand(failedCommand)}\` the next time your agent tries it in this project, in later sessions too.`;
  if (feedbackResult.promoted === false || !(feedbackResult.memoryRecord || feedbackResult.memoryId)) {
    return 'ThumbGate recorded your thumbs-down but has nothing to learn from yet. Add the reason: thumbs down: <what it did wrong>.';
  }
  return 'ThumbGate saved your thumbs-down as a lesson for later sessions.';
}

/**
 * The hook's final answer. Plain UserPromptSubmit output is read by the model and never shown to the person, so a
 * thumbs-down looked like nothing happened. In Claude Code the line for the person goes out as `systemMessage` and the
 * model's text, unchanged, as `additionalContext`. Any other host gets the plain text it always got.
 */
function hookAnswer(output, env = process.env) {
  const lines = String(output || '').split('\n');
  const at = lines.findIndex((line) => line.startsWith(PERSON_MARK));
  if (at < 0) return output;
  const note = lines[at].slice(PERSON_MARK.length);
  lines.splice(at, 1);
  const forModel = lines.join('\n');
  if (!env.CLAUDE_PROJECT_DIR) return forModel;
  return JSON.stringify({ systemMessage: note, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: forModel } });
}

module.exports = { PERSON_MARK, personNote, hookAnswer, captureBudgetMs, runCapture, DEFAULT_BUDGET_MS };
