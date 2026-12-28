#!/usr/bin/env node
'use strict';

/**
 * three-strikes-gate.js: stop an agent from retrying the same failing command
 * a fourth time or repeating guess-fix edits after two failed fixes
 * (docs/guides/anti-babysitting-gates.md).
 *
 *   post (PostToolUse / PostToolUseFailure):
 *     - Edit/Write/MultiEdit/NotebookEdit (success only): record pendingEdit.
 *     - Bash: record failure streak; after maxFixAttempts failed fixes
 *       (default 2), set fixHold until root cause is stated or command passes.
 *   pre  (PreToolUse):
 *     - Bash: deny a command that already failed maxStrikes (3) times in a row.
 *     - Edit/Write/MultiEdit/NotebookEdit: deny while fixHold is active unless
 *       post-hold assistant output states an explicit root cause.
 *
 * Same opt-in as reply-discipline-gates.js; fails open on internal errors.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reply = require('./reply-discipline-gates');

const DEFAULTS = Object.freeze({ maxStrikes: 3, strikeWindowMinutes: 30, maxFixAttempts: 2 });
const BASH_TOOLS = new Set(['Bash', 'Shell', 'bash']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_MAX_SCAN_BYTES = 512 * 1024;
const TRANSCRIPT_HALF_SCAN_BYTES = TRANSCRIPT_MAX_SCAN_BYTES / 2;
// Commands whose non-zero exit is an answer ("no match", "missing"), not a failure.
const PROBE_COMMANDS = new Set(['grep', 'rg', 'egrep', 'fgrep', 'ls', 'cat', 'head', 'tail', 'test', '[', '[[', 'which', 'type', 'diff', 'cmp', 'pgrep', 'find', 'stat', 'true', 'false']);
const ROOT_CAUSE_RE = /\b(?:root\s+cause|(?:actual|underlying)\s+cause|why\s+(?:it|this|the\s+\w+)\s+failed)\b\s*(?:is|was|:|-|—)\s*([^\n]{15,})/gi;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function parseJson(text, fallback = {}) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function loadConfig(options = {}) {
  const cfg = reply.loadConfig(options);
  const own = (cfg && typeof cfg.threeStrikes === 'object' && cfg.threeStrikes) || {};
  return { ...DEFAULTS, ...own, enabled: cfg.enabled === true && own.enabled !== false };
}

/** The part of a command that identifies the attempt, without output plumbing. */
function normalizeCommand(command) {
  let c = String(command || '').replace(/\s+/g, ' ').trim();
  c = c.replace(/^(?:cd\s+\S+\s*&&\s*)+/, '');
  c = c.replace(/\s*\|\s*(?:tail|head)(?:\s+-n)?(?:\s+-?\d+)?\s*$/, '');
  c = c.replace(/\s*[12]?>&[12]\s*/g, ' ');
  c = c.replace(/\s*[12]?>\s*\/dev\/null\s*/g, ' ');
  return c.replace(/\s+/g, ' ').trim();
}

/** True only when every part of the command (split on && || ; |) is a read-only probe. */
function isProbe(key) {
  const segments = String(key).split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => {
    const [first = '', second = ''] = seg.trim().split(' ');
    const name = path.basename(first);
    if (name === 'command') return second === '-v' || second === '-V';
    return PROBE_COMMANDS.has(name);
  });
}

function isTestFile(filePath) {
  const normalized = String(filePath || '').trim().replaceAll('\\', '/');
  return /(^|\/)(?:tests?|__tests__|specs?)\//i.test(normalized)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
}

function editedFilePath(payload = {}) {
  const input = payload.tool_input || {};
  const raw = input.file_path ?? input.path ?? input.notebook_path ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function commandOf(payload = {}) {
  const input = payload.tool_input || {};
  return typeof input.command === 'string' ? input.command : '';
}

function failed(payload = {}) {
  const name = String(payload.hook_event_name || payload.hookEventName || '');
  if (name === 'PostToolUseFailure') return true;
  if (typeof payload.error === 'string' && payload.error.trim()) return true;
  const r = payload.tool_response;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    for (const k of ['exit_code', 'exitCode', 'returnCode', 'code']) {
      if (typeof r[k] === 'number') return r[k] !== 0;
    }
    if (r.interrupted === true) return false; // the person stopped it; not a strike
  }
  return false;
}

function errorSnippet(payload = {}) {
  const r = payload.tool_response;
  const text = (typeof payload.error === 'string' && payload.error)
    || (r && typeof r === 'object' && (r.stderr || r.stdout))
    || (typeof r === 'string' ? r : '');
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.slice(-1)[0] || '').slice(0, 160);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function transcriptSize(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return 0;
  try { return fs.statSync(transcriptPath).size; } catch { return 0; }
}

function assistantFallbackText(payload = {}) {
  if (typeof payload.last_assistant_message === 'string') return payload.last_assistant_message;
  if (typeof payload.assistant_text === 'string') return payload.assistant_text;
  return '';
}

/**
 * Strip fenced code blocks, blockquotes, and quoted echoes while unwrapping
 * inline backticks so technical diagnoses naming symbols still match.
 */
function stripQuotedAndCode(text) {
  const out = [];
  let inFence = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence || /^\s*>/.test(line)) continue;
    out.push(
      line
        .replace(/`([^`]*)`/g, '$1')
        .replace(/["“][^"”]{3,240}["”]/g, ' '),
    );
  }
  return out.join('\n');
}

function hasRootCauseStatement(text) {
  const cleaned = stripQuotedAndCode(text);
  for (const m of cleaned.matchAll(ROOT_CAUSE_RE)) {
    const tail = (m[1] || '').trim();
    if (tail.replace(/\s+/g, '').length >= 15 && tail.split(/\s+/).filter(Boolean).length >= 3) {
      return true;
    }
  }
  return false;
}

function extractAssistantTextFromRecord(record) {
  if (!record || record.type !== 'assistant' || !record.message || !Array.isArray(record.message.content)) {
    return '';
  }
  return record.message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function scanTranscriptRange(fd, start, limit, size, initialSkip) {
  const buf = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES);
  let offset = start;
  let skip = Boolean(initialSkip);
  let sawNewline = false;
  let lastLineEnd = start;
  let pending = [];
  let pendingBytes = 0;

  while (offset < limit) {
    const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, limit - offset);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    const chunkStart = offset;
    offset += bytesRead;
    const slice = buf.subarray(0, bytesRead);
    let pos = 0;
    while (pos < bytesRead) {
      const nl = slice.indexOf(0x0a, pos);
      if (nl === -1) break;
      sawNewline = true;
      if (skip) {
        skip = false;
        pending = [];
        pendingBytes = 0;
      } else {
        const tail = slice.subarray(pos, nl);
        const line = pendingBytes > 0
          ? Buffer.concat([...pending, tail], pendingBytes + tail.length).toString('utf8')
          : tail.toString('utf8');
        pending = [];
        pendingBytes = 0;
        const text = extractAssistantTextFromRecord(parseJson(line, null));
        if (text && hasRootCauseStatement(text)) {
          return { found: true, nextOffset: chunkStart + nl + 1, nextSkip: false };
        }
      }
      lastLineEnd = chunkStart + nl + 1;
      pos = nl + 1;
    }
    if (!skip && pos < bytesRead) {
      pending.push(Buffer.from(slice.subarray(pos, bytesRead)));
      pendingBytes += bytesRead - pos;
    }
  }

  if (offset >= size && !skip && pendingBytes > 0) {
    const line = Buffer.concat(pending, pendingBytes).toString('utf8');
    const text = extractAssistantTextFromRecord(parseJson(line, null));
    if (text && hasRootCauseStatement(text)) {
      return { found: true, nextOffset: offset, nextSkip: false };
    }
  }

  if (sawNewline) return { found: false, nextOffset: lastLineEnd, nextSkip: false };
  if (skip || offset < size) return { found: false, nextOffset: offset, nextSkip: true };
  return { found: false, nextOffset: start, nextSkip: false };
}

/**
 * Scan newly appended bytes of transcript_path in bounded 64 KiB chunks so
 * large transcripts stay under the hook latency budget, advance persisted scan
 * progress across >512 KiB outputs, and inspect the tail so recent diagnoses
 * after large tool outputs release the hold immediately.
 */
function assistantTextHasRootCause(payload, hold) {
  const tp = payload && payload.transcript_path;
  if (tp && typeof tp === 'string' && fs.existsSync(tp)) {
    const size = transcriptSize(tp);
    const prevOffset = Number(
      hold.transcriptScanOffset !== undefined ? hold.transcriptScanOffset : (hold.transcriptByteOffset || 0),
    );
    const prevSkip = Boolean(hold.transcriptSkipPartialLine);
    const rotated = size < prevOffset;
    const baseStart = rotated ? Math.max(0, size - TRANSCRIPT_MAX_SCAN_BYTES) : prevOffset;
    const useSplitWindow = !rotated && (size - baseStart) > TRANSCRIPT_MAX_SCAN_BYTES;
    const forwardBudget = useSplitWindow ? TRANSCRIPT_HALF_SCAN_BYTES : TRANSCRIPT_MAX_SCAN_BYTES;
    const forwardStart = rotated && baseStart > 0 ? baseStart - 1 : baseStart;
    const forwardSkip = rotated ? baseStart > 0 : prevSkip;
    const forwardLimit = Math.min(size, baseStart + forwardBudget);

    let fd = null;
    try {
      fd = fs.openSync(tp, 'r');
      const forward = scanTranscriptRange(fd, forwardStart, forwardLimit, size, forwardSkip);
      if (forward.found) return { found: true, changed: false };

      if (useSplitWindow) {
        const tailBase = Math.max(forwardLimit, size - TRANSCRIPT_HALF_SCAN_BYTES);
        const tailStart = tailBase > 0 ? tailBase - 1 : 0;
        const tail = scanTranscriptRange(fd, tailStart, size, size, tailBase > 0);
        if (tail.found) return { found: true, changed: false };
      }

      const changed = rotated
        || forward.nextOffset !== prevOffset
        || forward.nextSkip !== prevSkip;
      if (changed) {
        hold.transcriptScanOffset = forward.nextOffset;
        hold.transcriptSkipPartialLine = forward.nextSkip;
      }
      return { found: false, changed };
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
  const fallback = assistantFallbackText(payload);
  if (!fallback || sha256(fallback) === hold.heldMessageHash) return { found: false, changed: false };
  return { found: hasRootCauseStatement(fallback), changed: false };
}

// --- Ledger (per session, other sessions' entries survive each write)

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 500;
const LOCK_RETRY_MS = 5;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch { /* fallback no-op */ }
}

/**
 * Serialize ledger read-modify-write across concurrent edit and command hooks
 * using an exclusive lockfile with stale-lock recovery and bounded wait so
 * hook latency stays fail-open under a wedged lock.
 */
function withLedgerLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return fn();
      sleepMs(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

function ledgerPath(options = {}) {
  const env = options.env || process.env;
  const dir = env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline');
  return path.join(dir, 'three-strikes.json');
}

function readLedger(file) {
  return parseJson(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}', {});
}

function writeLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function recordEditResult(payload, options = {}) {
  if (failed(payload)) return null;
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid] || { commands: {} };
    const now = options.now || Date.now();
    const filePath = editedFilePath(payload);
    const prev = sessionState.pendingEdit || { files: [], hasNonTest: false };
    const files = filePath && !prev.files.includes(filePath) ? [...prev.files, filePath] : prev.files;
    const hasNonTest = prev.hasNonTest || !filePath || !isTestFile(filePath);
    sessionState.pendingEdit = { files, hasNonTest, at: now };
    ledger[sid] = sessionState;
    writeLedger(file, ledger);
    return sessionState.pendingEdit;
  });
}

function recordResult(payload, options = {}) {
  const toolName = payload.tool_name || '';
  if (EDIT_TOOLS.has(toolName)) return recordEditResult(payload, options);
  if (!BASH_TOOLS.has(toolName)) return null;
  const key = normalizeCommand(commandOf(payload));
  if (!key || isProbe(key)) return null;
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid] || { commands: {} };
    sessionState.commands = sessionState.commands || {};
    const now = options.now || Date.now();
    const cfg = { ...DEFAULTS, ...(options.config || {}) };
    const windowMs = cfg.strikeWindowMinutes * 60 * 1000;
    const existing = sessionState.commands[key];
    const fresh = !existing || now - Number(existing.lastFailedAt || 0) > windowMs;
    const prevStrikes = fresh ? 0 : Number(existing.strikes || 0);
    const fixFresh = !existing || !existing.lastFixFailedAt || now - Number(existing.lastFixFailedAt) > windowMs;
    const prevFixAttempts = fixFresh ? 0 : Number(existing.fixAttempts || 0);

    if (!failed(payload)) {
      let clearedFixHold = false;
      if (sessionState.fixHold && sessionState.fixHold.command === key) {
        delete sessionState.fixHold;
        clearedFixHold = true;
      }
      if (!existing && !clearedFixHold) return null;
      if (existing) delete sessionState.commands[key];
      if ((existing && !fresh) || clearedFixHold) delete sessionState.pendingEdit;
      ledger[sid] = sessionState;
      writeLedger(file, ledger);
      return { strikes: 0 };
    }

    const prev = fresh ? { strikes: 0, attempts: [] } : existing;
    const attempts = [...(prev.attempts || []), { at: new Date(now).toISOString(), error: errorSnippet(payload) }].slice(-5);
    let fixAttempts = prevFixAttempts;
    let lastFixFailedAt = fixFresh ? undefined : existing.lastFixFailedAt;
    let countedFixAttempt = false;

    if (sessionState.pendingEdit && cfg.maxFixAttempts > 0) {
      if (prevFixAttempts === 0 && prevStrikes === 0 && !sessionState.pendingEdit.hasNonTest) {
        delete sessionState.pendingEdit;
      } else {
        fixAttempts = prevFixAttempts + 1;
        lastFixFailedAt = now;
        countedFixAttempt = true;
        delete sessionState.pendingEdit;
      }
    }

    sessionState.commands[key] = {
      strikes: prevStrikes + 1,
      lastFailedAt: now,
      attempts,
      ...(fixAttempts > 0 ? { fixAttempts, lastFixFailedAt } : {}),
    };

    if (countedFixAttempt && fixAttempts >= cfg.maxFixAttempts && cfg.maxFixAttempts > 0) {
      sessionState.fixHold = {
        command: key,
        attempts: fixAttempts,
        heldAt: now,
        transcriptByteOffset: transcriptSize(payload.transcript_path),
        heldMessageHash: sha256(assistantFallbackText(payload)),
        lastError: errorSnippet(payload),
      };
    }

    ledger[sid] = sessionState;
    writeLedger(file, ledger);
    return sessionState.commands[key];
  });
}

function evaluateEditPre(payload, options = {}, cfg = DEFAULTS) {
  if (cfg.maxFixAttempts <= 0) return { deny: false };
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid];
    const hold = sessionState && sessionState.fixHold;
    if (!hold) return { deny: false };
    const now = options.now || Date.now();
    if (now - Number(hold.heldAt || 0) > cfg.strikeWindowMinutes * 60 * 1000) {
      delete sessionState.fixHold;
      writeLedger(file, ledger);
      return { deny: false };
    }
    const scan = assistantTextHasRootCause(payload, hold);
    if (scan.found) {
      delete sessionState.fixHold;
      if (sessionState.commands && sessionState.commands[hold.command]) {
        delete sessionState.commands[hold.command].fixAttempts;
        delete sessionState.commands[hold.command].lastFixFailedAt;
      }
      writeLedger(file, ledger);
      return { deny: false };
    }
    if (scan.changed) writeLedger(file, ledger);
    const errNote = hold.lastError ? ` (${hold.lastError})` : '';
    return {
      deny: true,
      rule: 'debugging-nudge',
      reason: `ThumbGate debugging nudge: ${hold.attempts} fix attempts failed for "${String(hold.command || '').slice(0, 120)}"${errNote}. `
        + 'Hold the next edit until you state the root cause (for example, Root cause: <what actually caused the failure and why earlier edits missed it>).',
    };
  });
}

function evaluatePre(payload, options = {}) {
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const toolName = payload.tool_name || '';
  if (EDIT_TOOLS.has(toolName)) return evaluateEditPre(payload, options, cfg);
  if (!BASH_TOOLS.has(toolName)) return { deny: false };
  const key = normalizeCommand(commandOf(payload));
  if (!key || isProbe(key)) return { deny: false };
  const sessionState = readLedger(ledgerPath(options))[payload.session_id || 'unknown'];
  const streak = sessionState && sessionState.commands && sessionState.commands[key];
  if (!streak || streak.strikes < cfg.maxStrikes) return { deny: false };
  const now = options.now || Date.now();
  if (now - Number(streak.lastFailedAt || 0) > cfg.strikeWindowMinutes * 60 * 1000) return { deny: false };
  const tried = streak.attempts.map((a, i) => `${i + 1}. ${a.error || '(no error text)'}`).join(' ');
  return {
    deny: true,
    rule: 'three-strikes',
    reason: `ThumbGate three strikes: "${key.slice(0, 120)}" failed ${streak.strikes} times in a row. `
      + 'Three failed rounds usually means the approach is wrong, so a fourth identical try is blocked. '
      + 'Change the approach (a different fix, a narrower command, a different tool) or stop and report the attempts and what you would try next. '
      + `Recent errors: ${tried}`,
  };
}

async function main(mode = process.argv[2], options = {}) {
  const payload = parseJson(options.stdin !== undefined ? options.stdin : readStdin(), {});
  const config = loadConfig({ cwd: payload.cwd, env: options.env });
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  if (!config.enabled) { out({}); return 0; }
  try {
    if (mode === 'pre') {
      const r = evaluatePre(payload, { ...options, config });
      if (r.deny) out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } });
      else out({});
    } else if (mode === 'post') {
      recordResult(payload, { ...options, config });
      out({});
    } else out({});
  } catch (err) {
    process.stderr.write(`three-strikes-gate: ${err && err.message}\n`);
    out({}); // fail open
  }
  return 0;
}

module.exports = {
  DEFAULTS,
  EDIT_TOOLS,
  loadConfig,
  normalizeCommand,
  isProbe,
  isTestFile,
  editedFilePath,
  stripQuotedAndCode,
  hasRootCauseStatement,
  failed,
  recordResult,
  evaluatePre,
  ledgerPath,
  main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
