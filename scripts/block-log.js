'use strict';

// One plain line per block (field report, 4 Dec 2026: "it has to leave one line saying what it blocked and why;
// right now the only record is a timeout"). Every refusal, every time-budget fallback and every Stop-hook nudge
// appends one line to ~/.thumbgate/blocks.log (THUMBGATE_BLOCK_LOG overrides the path):
//
//   2026-12-04T15:42:00.123Z BLOCK force-push claude-code Bash "git push --force origin main" | why: <reason>
//
// The text of the call is cut to 120 characters and passed through the secret redactor, so a secret-exfiltration
// line never repeats the secret. Read it with `tail ~/.thumbgate/blocks.log` or `npx thumbgate blocks --log`.
// The file rolls over to blocks.log.1 at 1 MB. Logging never throws and never changes a decision.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;
const WHAT_LEN = 120;
const WHY_LEN = 300;

function isTempDirPath(value) {
  if (!value) return false;
  const norm = path.resolve(String(value));
  const tmp = path.resolve(os.tmpdir());
  return norm === tmp || norm.startsWith(`${tmp}${path.sep}`)
    || norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/') || norm.startsWith('/var/folders/');
}

function blockLogPath(env = process.env) {
  if (env.THUMBGATE_BLOCK_LOG) return env.THUMBGATE_BLOCK_LOG;
  if (env.THUMBGATE_FEEDBACK_DIR && isTempDirPath(env.THUMBGATE_FEEDBACK_DIR)) {
    return path.join(env.THUMBGATE_FEEDBACK_DIR, 'blocks.log');
  }
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'blocks.log');
}

function testBlockLogPath(env = process.env) {
  if (env.THUMBGATE_TEST_BLOCK_LOG) return env.THUMBGATE_TEST_BLOCK_LOG;
  return path.join(path.dirname(blockLogPath(env)), 'test-blocks.log');
}

const TEST_SESSION_RE = /^(?:thumbgate-(?:fire-probe|self-test|feedback-self-test|smoke|canary-probe)|boundary-check)$/i;

function isTestFixture(entry = {}, options = {}) {
  const env = options.env || process.env;
  if (entry.test === true || options.test === true) return true;
  if (env.THUMBGATE_TEST_FIXTURE === '1' || env.THUMBGATE_DEMO === '1') return true;
  const sessionId = String(entry.sessionId || options.sessionId || '').trim();
  return Boolean(sessionId && TEST_SESSION_RE.test(sessionId));
}

function oneLine(value, max) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  // Cut back to a word boundary, then mask a long token left at the end: a secret split by the cut no longer matches
  // its scanner pattern, so its prefix must not survive.
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  const head = space > max / 2 ? cut.slice(0, space) : cut;
  return `${head.replace(/\S{12,}$/, '[cut]')}…`;
}

// Any run of 24+ token characters left after scanning is masked too: unknown key formats never reach the log whole.
function maskLongTokens(text) {
  return String(text)
    // Short passwords below the scanner's length thresholds: -pVALUE, PGPASSWORD=, MYSQL_PWD=, password=, --password.
    .replace(/(\s-p)(?=\S)\S+/g, '$1[masked]')
    .replace(/\b((?:PGPASSWORD|MYSQL_PWD|[A-Za-z_]*pass(?:word|wd)?|[A-Za-z_]*secret|[A-Za-z_]*token)\s*[=:]\s*)['"]?[^\s'"]+/gi, '$1[masked]')
    .replace(/(--pass(?:word)?[=\s]+)\S+/gi, '$1[masked]')
    .replace(/(:\/\/[^\s:@/]+:)[^\s@]+@/g, '$1[masked]@').replace(/[A-Za-z0-9_+/=-]{24,}/g, (t) => (/^[a-z]+(?:-[a-z]+)+$/.test(t) ? t : `${t.slice(0, 4)}…[masked]`));
}

function redact(text) {
  try {
    return require('./secret-scanner').redactText(text);
  } catch {
    return text;
  }
}

function describeCall(tool, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return String(toolInput || '');
  return toolInput.command || toolInput.cmd || toolInput.file_path || toolInput.path || toolInput.url
    || toolInput.text || toolInput.message || toolInput.body || JSON.stringify(toolInput);
}

function formatLine({ at = new Date(), decision = 'block', gate = 'unknown', host = '', tool = '', what = '', reason = '' } = {}) {
  const stamp = (at instanceof Date ? at : new Date(at)).toISOString();
  // Redact the whole text first, then shorten: a pattern needs the whole secret (a PEM block needs its END line).
  const shown = oneLine(maskLongTokens(redact(String(what == null ? '' : what))), WHAT_LEN).replace(/"/g, "'");
  const why = oneLine(maskLongTokens(redact(String(reason == null ? '' : reason))), WHY_LEN);
  return [stamp, String(decision).toUpperCase(), oneLine(gate, 80) || 'unknown', host || '-', tool || '-', `"${shown}"`, `| why: ${why || '-'}`].join(' ');
}

function appendBlockLine(entry = {}, options = {}) {
  const env = options.env || process.env;
  if (env.THUMBGATE_BLOCK_LOG === '0' || env.THUMBGATE_SANDBOX_EVAL === '1') return null;
  if (!env.THUMBGATE_BLOCK_LOG && !isTempDirPath(env.THUMBGATE_FEEDBACK_DIR) && !isTempDirPath(env.HOME) && (env.NODE_TEST_CONTEXT || env.NODE_ENV === 'test')) {
    return null;
  }
  try {
    const isTest = isTestFixture(entry, options);
    const file = isTest ? testBlockLogPath(env) : blockLogPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch { /* no file yet */ }
    const line = formatLine({ ...entry, what: entry.what != null ? entry.what : describeCall(entry.tool, entry.toolInput) });
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    if (!isTest && String(entry.decision).toLowerCase() === 'timeout') recordFailOpen(entry.gate, file);
    return line;
  } catch {
    return null;
  }
}

// Fail-open counts by day and gate, kept beside blocks.log. blocks.log rotates at 1 MiB, so a week of timeouts (the field
// report had 1,310 in three days) would scroll out of it; this small file keeps the count.
function failOpenPath(blockFile) { return path.join(path.dirname(blockFile), 'fail-open-counts.json'); }

function recordFailOpen(gate, blockFile, now = new Date()) {
  try {
    const file = failOpenPath(blockFile);
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }
    const day = now.toISOString().slice(0, 10);
    const key = String(gate || 'unknown').slice(0, 60);
    data[day] = data[day] || {};
    data[day][key] = (data[day][key] || 0) + 1;
    const days = Object.keys(data).sort();
    for (const old of days.slice(0, Math.max(0, days.length - 30))) delete data[old];
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  } catch { /* counting never blocks a hook */ }
}

/** Hook checks that ran out of time and were allowed, by gate, over the last `days` days. */
function readFailOpenCounts({ env = process.env, days = 7, now = new Date() } = {}) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(failOpenPath(blockLogPath(env)), 'utf8')) || {}; } catch { data = {}; }
  // The counter file only started recording in 1.93, but every time-budget fallback also leaves a TIMEOUT line in
  // blocks.log. Field report, 9 Dec 2026: doctor said "no hook check ran out of time" next to 1,482 TIMEOUT lines.
  // Per day and gate, trust whichever of the two counted more.
  const fromLog = {};
  for (const file of [blockLogPath(env), `${blockLogPath(env)}.1`]) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = /^(\d{4}-\d{2}-\d{2})T\S+\s+TIMEOUT\s+(\S+)/.exec(line);
      if (!m) continue;
      fromLog[m[1]] = fromLog[m[1]] || {};
      fromLog[m[1]][m[2]] = (fromLog[m[1]][m[2]] || 0) + 1;
    }
  }
  for (const [day, gates] of Object.entries(fromLog)) {
    data[day] = data[day] || {};
    for (const [gate, n] of Object.entries(gates)) data[day][gate] = Math.max(data[day][gate] || 0, n);
  }
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const byGate = {}; const byDay = {}; let total = 0;
  for (const [day, gates] of Object.entries(data)) {
    if (day < cutoff) continue;
    for (const [gate, n] of Object.entries(gates || {})) {
      byGate[gate] = (byGate[gate] || 0) + n; byDay[day] = (byDay[day] || 0) + n; total += n;
    }
  }
  return { total, days, byGate, byDay };
}

/** Gate id and reason from a PreToolUse verdict string, or null when it is not a refusal. */
function denialOf(output) {
  let parsed;
  try { parsed = typeof output === 'string' ? JSON.parse(output) : output; } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const hso = parsed.hookSpecificOutput || {};
  const denied = parsed.decision === 'block' || hso.permissionDecision === 'deny' || parsed.permission === 'deny';
  if (!denied) return null;
  const reason = hso.permissionDecisionReason || parsed.reason || parsed.agent_message || parsed.user_message || '';
  const gate = parsed.gate || hso.gate || hso.gateId || (/\[GATE:([\w:.-]+)\]/.exec(reason) || [])[1]
    || (/^([a-z][\w-]{2,40}):\s/.exec(reason) || [])[1] || 'deny';
  return { gate, reason };
}

/** Log a PreToolUse verdict when it refuses the call. Returns the line written, or null. */
function logHookVerdict({ host = 'claude-code', input = {}, output, env, test } = {}) {
  const denial = denialOf(output);
  if (!denial) return null;
  const tool = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const sessionId = input.session_id || input.sessionId || '';
  const isTest = Boolean(test || input.test === true || input.thumbgate_test === true);
  return appendBlockLine({ decision: 'block', gate: denial.gate, host, tool, toolInput, reason: denial.reason, sessionId, test: isTest }, { env });
}

function readBlockLog({ env = process.env, limit = 50 } = {}) {
  try {
    const lines = fs.readFileSync(blockLogPath(env), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

function readTestBlockLog({ env = process.env, limit = 50 } = {}) {
  try {
    const lines = fs.readFileSync(testBlockLogPath(env), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

module.exports = {
  readFailOpenCounts,
  recordFailOpen,
  appendBlockLine,
  blockLogPath,
  testBlockLogPath,
  isTestFixture,
  denialOf,
  formatLine,
  logHookVerdict,
  readBlockLog,
  readTestBlockLog,
};
