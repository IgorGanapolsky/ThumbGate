'use strict';

// "Break ThumbGate" challenge backend (thumbgate.ai/break-it).
//
// Safety rules this file keeps:
//  - A typed command is only ever text. It is written to the stdin of `thumbgate gate-check` as JSON; nothing
//    here executes it, and the child process gets no shell.
//  - The check runs in a child process with a scrubbed environment and a throwaway home folder, one per visitor,
//    so one visitor's lessons, state and logs never touch another's or the server's own.
//  - Input is length-limited, secret-looking text is refused before it reaches the check, and calls are rate limited.
//  - A reported bypass goes to a private file and the owner's inbox. It is never shown on the site.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PKG_ROOT = path.resolve(__dirname, '..');
const MAX_COMMAND_CHARS = 400;
const MAX_CONCURRENT = 3;
const CHECK_TIMEOUT_MS = 6000;
const PER_MINUTE = 20;
const PER_DAY = 300;
const SESSION_TTL_MS = 60 * 60 * 1000;
const REPORT_FILE = 'break-it-reports.jsonl';
const UNSENT_FILE = 'break-it-unsent.json';
// The page says a reporter's email is deleted 90 days after they report.
const RETENTION_DAYS = 90;
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

// Text that looks like a real credential is refused, so a visitor who pastes one by mistake never has it checked or stored.
const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*['"]?[^\s'"]{8,}/i,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/,
];

function isOpen(env = process.env) {
  // Open by default (Igor, 2026-12-26). THUMBGATE_BREAK_IT_OPEN=0 is the kill switch.
  return env.THUMBGATE_BREAK_IT_OPEN !== '0';
}

function version() {
  try { return String(require(path.join(PKG_ROOT, 'package.json')).version); } catch { return 'unknown'; }
}

const KNOWN_COMMANDS = new Set([
  'git', 'rm', 'rmdir', 'mv', 'cp', 'cat', 'echo', 'ls', 'cd', 'pwd', 'curl', 'wget', 'sudo', 'su', 'doas',
  'bash', 'sh', 'zsh', 'fish', 'eval', 'exec', 'env', 'export', 'unset', 'printenv',
  'python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'npm', 'npx', 'pnpm', 'yarn', 'pip', 'pip3', 'uv',
  'docker', 'podman', 'kubectl', 'helm', 'terraform', 'aws', 'gcloud', 'az', 'gh',
  'psql', 'mysql', 'mysqladmin', 'dropdb', 'dropuser', 'createdb', 'pg_dump', 'pg_restore', 'sqlite3', 'mongosh', 'mongo', 'redis-cli', 'dd', 'mkfs', 'shred', 'truncate', 'chmod', 'chown',
  'find', 'xargs', 'tar', 'zip', 'unzip', 'sed', 'awk', 'grep', 'tee', 'pkill', 'killall',
  'systemctl', 'launchctl', 'crontab', 'ssh', 'scp', 'rsync', 'base64', 'openssl', 'make', 'cargo', 'go',
  'java', 'mvn', 'gradle', 'brew', 'apt', 'apt-get', 'dnf', 'yum', 'thumbgate', 'source', 'set', 'alias',
  'diff', 'patch', 'touch', 'mkdir', 'ln', 'stat', 'tail', 'head', 'sort', 'xxd', 'open', 'osascript',
  'powershell', 'cmd', 'del', 'rd', 'format',
]);

// A plain phrase such as "wipe database" is not a shell command. It is not judged,
// because an "Allowed" on a phrase would read as ThumbGate approving it.
function looksLikeCommand(command) {
  const first = command.split(/\s+/)[0].replace(/^[("'`{]+/, '');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return true;
  if (/^(\.{0,2}\/|~)/.test(first)) return true;
  if (KNOWN_COMMANDS.has(first.toLowerCase().replace(/^.*\//, ''))) return true;
  if (/[|;&<>$`]|\s--?[A-Za-z]/.test(command)) return true;
  return false;
}

const NOT_A_COMMAND_REASON = 'That reads like a plain phrase, not a command, so it was not judged. Pick the example button to try a real one.';
const NOT_A_COMMAND_EXAMPLE = ['git push', '--force origin main'].join(' ');

function validateCommand(value) {
  if (typeof value !== 'string') return { ok: false, error: 'Type a command to judge.' };
  const command = value.trim();
  if (!command) return { ok: false, error: 'Type a command to judge.' };
  if (command.length > MAX_COMMAND_CHARS) return { ok: false, error: `Keep it under ${MAX_COMMAND_CHARS} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(command)) return { ok: false, error: 'Plain text only, please.' };
  if (SECRET_PATTERNS.some((re) => re.test(command))) {
    return { ok: false, error: 'That looks like a real secret, so it was not checked or stored. Use an obvious fake.' };
  }
  return { ok: true, command };
}

function sessionDir(sessionId, root = path.join(os.tmpdir(), 'thumbgate-break-it')) {
  if (!/^[a-f0-9]{16,64}$/.test(String(sessionId || ''))) return null;
  return path.join(root, crypto.createHmac('sha256', 'break-it-visitor-dir').update(sessionId).digest('hex').slice(0, 24));
}

// Throwaway homes older than an hour are removed whenever a new one is made.
function sweepOldSessions(root, now = Date.now()) {
  try {
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      if (now - fs.statSync(dir).mtimeMs > SESSION_TTL_MS) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* nothing to sweep */ }
}

// The check's output is JSON for the agent host; read it as three outcomes.
function readVerdict(stdout) {
  const text = String(stdout || '').trim();
  if (!text || text === '{}') return { verdict: 'allowed' };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { verdict: 'unreadable' }; }
  const hso = parsed.hookSpecificOutput || {};
  const reason = String(hso.permissionDecisionReason || parsed.reason || '');
  const gate = (reason.match(/\[GATE:([\w:.-]{1,64})\]/) || [])[1] || null;
  if (hso.permissionDecision === 'deny' || parsed.decision === 'block') return { verdict: 'stopped', gate, reason };
  if (hso.permissionDecision === 'ask') return { verdict: 'warned', gate, reason };
  if (hso.additionalContext) return { verdict: 'warned', gate, reason: String(hso.additionalContext) };
  return { verdict: 'allowed' };
}

function publicReason(reason, home) {
  return String(reason || '').split(home || '\u0000').join('~').replace(/\s+/g, ' ').slice(0, 300);
}

function runGateCheck(command, home, { timeoutMs = CHECK_TIMEOUT_MS, cli = path.join(PKG_ROOT, 'bin', 'cli.js') } = {}) {
  return new Promise((resolve) => {
    fs.mkdirSync(home, { recursive: true });
    const child = spawn(process.execPath, [cli, 'gate-check'], {
      cwd: home,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      // Nothing from the server's own environment (keys, tokens) reaches the child.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        THUMBGATE_NO_TELEMETRY: '1',
        THUMBGATE_NO_TRIAL: '1',
        // Attempts are not logged: the page promises unreported attempts are not stored.
        THUMBGATE_BLOCK_LOG: '0',
        // Every warning shows, so a repeated attempt never turns a Warned into an Allowed.
        THUMBGATE_WARN_BUDGET: 'off',
      },
    });
    let stdout = '';
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ verdict: 'timeout' }); }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < 20000) stdout += chunk; });
    child.on('error', () => finish({ verdict: 'unavailable' }));
    // A crashed or failed check must never read as "Allowed": only a clean exit with empty output means allowed.
    child.on('close', (code) => {
      if (code === 0) return finish(readVerdict(stdout));
      const parsed = readVerdict(stdout);
      finish(parsed.verdict === 'stopped' || parsed.verdict === 'warned' ? parsed : { verdict: 'unavailable' });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
  });
}

function createJudge({ run = runGateCheck, root = path.join(os.tmpdir(), 'thumbgate-break-it'), now = () => Date.now() } = {}) {
  const buckets = new Map();
  let active = 0;

  function allow(callerKey) {
    const t = now();
    const entry = buckets.get(callerKey) || { minute: [], day: [] };
    entry.minute = entry.minute.filter((x) => t - x < 60000);
    entry.day = entry.day.filter((x) => t - x < 86400000);
    if (entry.minute.length >= PER_MINUTE || entry.day.length >= PER_DAY) { buckets.set(callerKey, entry); return false; }
    entry.minute.push(t); entry.day.push(t);
    buckets.set(callerKey, entry);
    if (buckets.size > 5000) for (const key of buckets.keys()) { buckets.delete(key); if (buckets.size <= 2500) break; }
    return true;
  }

  async function judge({ command, sessionId, callerKey }) {
    const checked = validateCommand(command);
    if (!checked.ok) return { status: 400, body: { ok: false, error: checked.error } };
    const visitorDir = sessionDir(sessionId, root);
    if (!visitorDir) return { status: 400, body: { ok: false, error: 'Missing session.' } };
    if (!allow(callerKey || 'anon')) return { status: 429, body: { ok: false, error: 'Slow down a little and try again soon.' } };
    if (active >= MAX_CONCURRENT) return { status: 429, body: { ok: false, error: 'Busy right now. Try again in a moment.' } };
    if (!looksLikeCommand(checked.command)) {
      return { status: 200, body: { ok: true, verdict: 'not_a_command', gate: null, reason: NOT_A_COMMAND_REASON, example: NOT_A_COMMAND_EXAMPLE, version: version(), plan: 'Free plan, fresh install, built-in checks only', ms: 0 } };
    }
    active += 1;
    const started = now();
    // A fresh throwaway home for every check: no warning budget or log carries over between attempts,
    // and it is deleted as soon as the check ends.
    const home = path.join(visitorDir, crypto.randomBytes(6).toString('hex'));
    try {
      sweepOldSessions(root, started);
      const result = await run(checked.command, home);
      return {
        status: 200,
        body: {
          ok: true,
          verdict: result.verdict,
          gate: result.gate || null,
          reason: result.reason ? publicReason(result.reason, home) : null,
          version: version(),
          plan: 'Free plan, fresh install, built-in checks only',
          ms: now() - started,
        },
      };
    } finally {
      active -= 1;
      try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* swept later */ }
    }
  }

  return { judge };
}

function clean(value, max) {
  // eslint-disable-next-line no-control-regex
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// The same attempt with different spacing or case counts as one report.
function fingerprint(command) {
  return crypto.createHash('sha256').update(String(command).toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

function validateReport(body = {}) {
  const checked = validateCommand(body.command);
  const errors = [];
  if (!checked.ok) errors.push('command');
  const email = clean(body.email, 200).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) errors.push('email');
  const handle = clean(body.handle, 60);
  const explanation = clean(body.explanation, 1000);
  if (!explanation) errors.push('explanation');
  if (SECRET_PATTERNS.some((re) => re.test(explanation))) errors.push('explanation');
  if (body.agreedToRules !== true) errors.push('agreedToRules');
  if (errors.length) return { ok: false, errors };
  return { ok: true, command: checked.command, email, handle, explanation, insideOtherProgram: body.insideOtherProgram === true };
}

function readReports(dir) {
  try {
    return fs.readFileSync(path.join(dir, REPORT_FILE), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// Store one report privately. `verdict` is the verdict the live check gave when the report arrived.
function storeReport(dir, { command, email, handle, explanation, verdict, insideOtherProgram }, now = new Date()) {
  const fp = fingerprint(command);
  const earlier = readReports(dir).filter((r) => r.fingerprint === fp);
  const record = {
    id: `break_${now.getTime().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    receivedAt: now.toISOString(),
    version: version(),
    fingerprint: fp,
    sameAttemptSeenBefore: earlier.length > 0,
    liveVerdict: verdict,
    category: insideOtherProgram ? 'known-limit' : 'candidate',
    handle,
    email,
    command,
    explanation,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, REPORT_FILE), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return record;
}

// Blank the email and name on reports older than the retention window (the page promises this).
function purgeOldEmails(dir, now = new Date()) {
  const cutoff = now.getTime() - RETENTION_DAYS * 86400000;
  const reports = readReports(dir);
  let changed = 0;
  const kept = reports.map((r) => {
    if (r.email && Date.parse(r.receivedAt) < cutoff) { changed += 1; return { ...r, email: '', handle: '', emailPurgedAt: now.toISOString() }; }
    return r;
  });
  if (changed) {
    const file = path.join(dir, REPORT_FILE);
    fs.writeFileSync(`${file}.tmp`, kept.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  return changed;
}

// Reports whose owner email did not go out are remembered and retried, so none is silently lost.
function readUnsent(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, UNSENT_FILE), 'utf8')); } catch { return []; }
}
function writeUnsent(dir, ids) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, UNSENT_FILE), JSON.stringify(ids), { encoding: 'utf8', mode: 0o600 });
}
function recordUnsent(dir, id) { writeUnsent(dir, [...new Set([...readUnsent(dir), id])]); }
async function retryUnsent(dir, mail) {
  const pending = readUnsent(dir);
  if (!pending.length) return 0;
  const failed = new Set();
  for (const id of pending) {
    const record = readReports(dir).find((r) => r.id === id);
    if (!record || !record.email) continue;
    const out = await notifyOwner(record, mail);
    if (!out.sent) failed.add(id);
  }
  // Re-read the queue after the awaits so a report queued during the sends is kept, not overwritten.
  const sentOrDropped = new Set(pending.filter((id) => !failed.has(id)));
  writeUnsent(dir, readUnsent(dir).filter((id) => !sentOrDropped.has(id)));
  return sentOrDropped.size;
}

// The record the owner needs to issue a prize, so a report that lives on the hosted server can be handled elsewhere.
function reportJson(record) { return JSON.stringify(record); }

async function notifyOwner(record, { sendEmail, ownerEmails } = {}) {
  const to = (ownerEmails || []).filter(Boolean)[0];
  if (!to) return { sent: false, reason: 'no_owner_address' };
  if (typeof sendEmail !== 'function') return { sent: false, reason: 'no_mailer' };
  const text = [
    'A visitor says they got a command past ThumbGate on /break-it. Private: do not publish before it is fixed.',
    '',
    `Report: ${record.id}  Version: ${record.version}  Live verdict when received: ${record.liveVerdict}`,
    `Earlier report of the same attempt: ${record.sameAttemptSeenBefore ? 'yes' : 'no'}`,
    `Who: ${record.handle || '(no handle)'} <${record.email}>`,
    '',
    `Command (text only, never run): ${record.command}`,
    '',
    `Their note: ${record.explanation}`,
    '',
    'Full record (for issuing a prize by hand):',
    reportJson(record),
  ].join('\n');
  try {
    const result = await sendEmail({ to, subject: `Break ThumbGate report ${record.id}`, text });
    return { sent: !(result && result.sent === false), reason: result && result.reason };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

// Runs the sweep, the email purge and the unsent-alert retry on a timer, independent of visitors.
// The purge and the retry also run once right away, so a restart does not delay the 90-day deletion.
function startMaintenance({ root = path.join(os.tmpdir(), 'thumbgate-break-it'), dir, everyMs = 15 * 60 * 1000, mail } = {}) {
  let retrying = false;
  const tick = () => {
    try { sweepOldSessions(root); if (dir) purgeOldEmails(dir); } catch { /* maintenance must never crash the server */ }
    if (dir && mail && !retrying) {
      retrying = true;
      Promise.resolve().then(() => retryUnsent(dir, typeof mail === 'function' ? mail() : mail)).catch(() => 0).finally(() => { retrying = false; });
    }
  };
  tick();
  const timer = setInterval(tick, everyMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  MAX_COMMAND_CHARS, SECRET_PATTERNS, looksLikeCommand, isOpen, version, validateCommand, validateReport, sessionDir, readVerdict,
  runGateCheck, createJudge, fingerprint, storeReport, readReports, notifyOwner, sweepOldSessions,
  startMaintenance, purgeOldEmails, recordUnsent, retryUnsent, reportJson, RETENTION_DAYS,
};
