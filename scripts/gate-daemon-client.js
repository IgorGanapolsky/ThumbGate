'use strict';

// Client half of the warm gate-check path (opt-in: THUMBGATE_GATE_DAEMON=1).
//
// A cold `thumbgate gate-check` costs about 140 ms p50, of which the gate logic is about 9 ms;
// the rest is Node start, module loading and first-run JIT (npm run bench:hooks). This client
// loads almost nothing: it sends the hook input, its env and its cwd to a long-lived
// scripts/gate-daemon.js over a Unix socket and prints the verdict. When the daemon is missing,
// slow or broken, it evaluates in this process exactly as the cold path does and starts a
// daemon for the next call, so a daemon problem costs speed, never a verdict.
//
// Parity with the cold path is checked by scripts/gate-verdict-diff.js (tests/gate-daemon.test.js).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PKG_ROOT = path.join(__dirname, '..');
// Longer than the engine's own slowest internal wait (metric gates race a 3 s timeout), so a
// healthy daemon is not abandoned mid-evaluation. THUMBGATE_GATE_DAEMON_TIMEOUT_MS is for tests.
const REPLY_TIMEOUT_MS = Number(process.env.THUMBGATE_GATE_DAEMON_TIMEOUT_MS) || 4500;
// Each daemon holds the gate engine in memory; past this many live sockets in one run dir the
// client answers cold instead of starting another.
const MAX_DAEMONS = 8;

function daemonEnabled(env = process.env) {
  if (process.platform === 'win32') return false;
  return /^(1|true|on|yes)$/i.test(String(env.THUMBGATE_GATE_DAEMON || '').trim());
}

// The daemon must run the same code a cold process would load, so its socket is keyed by the
// package root, its version and the mtimes of the files that decide verdicts. Editing a source
// checkout or upgrading the package points new calls at a fresh daemon.
function codeStamp() {
  const parts = [PKG_ROOT];
  for (const rel of ['package.json', 'bin/cli.js', 'scripts/gate-check-core.js', 'scripts/gates-engine.js', 'scripts/gate-check-warm.js', 'scripts/gate-daemon.js', 'config/gates/default.json']) {
    try {
      const stat = fs.statSync(path.join(PKG_ROOT, rel));
      parts.push(`${rel}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

function runDir(env = process.env) {
  return env.THUMBGATE_RUN_DIR || path.join(os.homedir(), '.thumbgate', 'run');
}

// Some modules fix paths from the environment once, when first loaded (gates-engine's state dir
// comes from THUMBGATE_STATE_DIR, XDG_STATE_HOME, CODEX_SANDBOX or HOME). A daemon therefore only
// serves calls whose path-deciding env and project match the ones it started with: they are part
// of its socket name, and the daemon refuses any request that maps to another socket.
const CONTEXT_ENV_KEYS = ['HOME', 'USERPROFILE', 'CODEX_SANDBOX', 'TMPDIR', 'TMP', 'TEMP', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_PROJECT_DIR'];

function contextKey(env = process.env, cwd = process.cwd()) {
  const parts = CONTEXT_ENV_KEYS.map((key) => `${key}=${env[key] || ''}`);
  for (const key of Object.keys(env).filter((k) => k.startsWith('THUMBGATE_')).sort()) parts.push(`${key}=${env[key]}`);
  parts.push(`project=${env.CLAUDE_PROJECT_DIR || cwd || ''}`);
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12);
}

function socketPath(env = process.env, cwd = process.cwd()) {
  return path.join(runDir(env), `gate-${codeStamp()}-${contextKey(env, cwd)}.sock`);
}

function ownedByMe(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

// The client sends the hook input and its environment to whatever listens on the socket and
// prints the reply as the verdict, so it only talks to a socket that this user owns, inside a
// run dir that is a real directory (not a symlink), owned by this user and closed to others.
// Anything else: answer cold and start nothing.
function runDirTrusted(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && ownedByMe(stat) && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function socketTrusted(sock) {
  if (!runDirTrusted(path.dirname(sock))) return false;
  try {
    const stat = fs.lstatSync(sock);
    return stat.isSocket() && ownedByMe(stat);
  } catch {
    return false;
  }
}

// Creates the run dir (0700) when it is missing. Returns false when it exists but is not trusted.
function ensureRunDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch { /* checked below */ }
  return runDirTrusted(dir);
}

function liveDaemonCount(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => /^gate-[0-9a-f]+-[0-9a-f]+\.sock$/.test(name)).length;
  } catch {
    return 0;
  }
}

function startDaemon(env = process.env, cwd = process.cwd()) {
  try {
    const sock = socketPath(env, cwd);
    const dir = path.dirname(sock);
    if (!ensureRunDir(dir) || liveDaemonCount(dir) >= MAX_DAEMONS) return false;
    const { spawn } = require('node:child_process');
    // The daemon's stderr (gate warnings a cold process would print) goes to a private log.
    let log = 'ignore';
    try { log = fs.openSync(path.join(dir, 'daemon.log'), 'a', 0o600); } catch { /* no log */ }
    const child = spawn(process.execPath, [path.join(__dirname, 'gate-daemon.js'), `--socket=${sock}`], {
      detached: true,
      stdio: ['ignore', 'ignore', log],
      env,
      cwd: os.homedir(),
    });
    child.unref();
    if (typeof log === 'number') fs.closeSync(log);
    return true;
  } catch {
    return false; /* the cold path already answered this call */
  }
}

// A daemon that took the request and then did not answer in time is stuck (or still busy):
// move new calls off it by removing its socket name, if that name still points at the same
// socket. The stuck process exits on its idle timer, since nothing can reach it any more.
function quarantine(sock, ino) {
  try {
    if (fs.lstatSync(sock).ino === ino) fs.unlinkSync(sock);
  } catch { /* already gone or replaced */ }
}

function askDaemon(request, sock = socketPath(request.env || process.env, request.cwd || process.cwd())) {
  if (!socketTrusted(sock)) return Promise.resolve(null);
  let ino = null;
  try { ino = fs.lstatSync(sock).ino; } catch { return Promise.resolve(null); }
  return new Promise((resolve) => {
    const net = require('node:net');
    let settled = false;
    let sent = false;
    let buffer = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = net.createConnection(sock);
    const timer = setTimeout(() => {
      if (sent) quarantine(sock, ino);
      finish(null);
    }, REPLY_TIMEOUT_MS);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      sent = true;
      socket.write(JSON.stringify(request) + '\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        finish(typeof reply.output === 'string' ? reply.output : null);
      } catch {
        finish(null);
      }
    });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
  });
}

// What the cold `thumbgate gate-check` prints, for one parsed input.
async function evaluateCold(input) {
  const { evaluateGateCheck } = require('./gate-check-core');
  return evaluateGateCheck(input);
}

function errorOutput(err) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `[ThumbGate Error] ${err.message}` },
  });
}

function recordTiming(input, output, ms) {
  try {
    const decision = /"permissionDecision"\s*:\s*"(\w+)"/.exec(String(output));
    require('./proof-scorecard').recordHookTiming({
      ms, tool: input.tool_name || null, decision: decision ? decision[1] : 'allow',
      session: input.session_id || null,
      warns: require('./warn-budget').countWarnLines(output),
    });
  } catch { /* timing never breaks the hook */ }
}

// For tests and the bench: wait until a daemon answers, read its counters, stop it.
async function waitForDaemon(env, timeoutMs = 10000, cwd = process.cwd()) {
  const sock = socketPath(env, cwd);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sock) && (await askStats(sock))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function askStats(sock) {
  return new Promise((resolve) => {
    const socket = require('node:net').createConnection(sock);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write('{"op":"stats"}\n'));
    socket.on('data', (c) => { buffer += c; });
    socket.on('end', () => { try { resolve(JSON.parse(buffer).stats || null); } catch { resolve(null); } });
    socket.on('error', () => resolve(null));
  });
}

async function stopDaemon(env, cwd = process.cwd()) {
  const sock = socketPath(env, cwd);
  if (!socketTrusted(sock)) return null;
  const stats = await askStats(sock);
  if (stats && stats.pid) {
    try { process.kill(stats.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  return stats;
}

async function runGateCheckClient() {
  let input = {};
  let output;
  try {
    let payload = '';
    try { payload = fs.readFileSync(0, 'utf8'); } catch { payload = ''; }
    input = payload ? JSON.parse(payload) : {};
    // The daemon records hook timing itself; this process only does so when it answers cold.
    output = await askDaemon({ input, env: { ...process.env }, cwd: process.cwd(), clientMs: performance.now() });
    if (output === null) {
      try { require('./runtime-auto-update').scheduleLatestCheck(); } catch { /* best-effort */ }
      output = await evaluateCold(input);
      process.stdout.write(output + '\n');
      recordTiming(input, output, performance.now());
      // Started after the verdict is printed, so its module loading does not slow this answer.
      startDaemon();
      return;
    }
  } catch (err) {
    process.stderr.write(`gate-check error: ${err.message}\n`);
    output = errorOutput(err);
  }
  process.stdout.write(output + '\n');
}

module.exports = { daemonEnabled, contextKey, socketPath, runDir, codeStamp, askDaemon, startDaemon, runGateCheckClient, waitForDaemon, askStats, stopDaemon, runDirTrusted, socketTrusted, MAX_DAEMONS };
