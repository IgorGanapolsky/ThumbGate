#!/usr/bin/env node
'use strict';

// Server half of the warm gate-check path (opt-in: THUMBGATE_GATE_DAEMON=1); the client is
// scripts/gate-daemon-client.js. One process per user and code stamp keeps the gate engine
// loaded and evaluates each hook request with that hook's own env and cwd
// (scripts/gate-check-warm.js), so a tool call pays about 9 ms of gate logic instead of a
// 140 ms Node cold start. Design: docs/designs/2026-12-01-warm-gate-daemon.md.
//
// The socket lives in a 0700 directory (~/.thumbgate/run, or THUMBGATE_RUN_DIR) and the daemon
// exits after IDLE_EXIT_MS without requests. Any failure here makes the client answer cold.

try {
  const nodeModule = require('node:module');
  if (typeof nodeModule.enableCompileCache === 'function') nodeModule.enableCompileCache();
} catch { /* best-effort */ }

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { socketPath } = require('./gate-daemon-client');
const { evaluateInContext } = require('./gate-check-warm');

const IDLE_EXIT_MS = Number(process.env.THUMBGATE_GATE_DAEMON_IDLE_MS) || 10 * 60 * 1000;

function prepareRunDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`run dir ${dir} is not a real directory`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`run dir ${dir} is not owned by this user`);
  }
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

function recordTiming(request, output, startedAt) {
  const decision = /"permissionDecision"\s*:\s*"(\w+)"/.exec(String(output));
  const input = request.input || {};
  require('./proof-scorecard').recordHookTiming({
    ms: (Number(request.clientMs) || 0) + (performance.now() - startedAt),
    tool: input.tool_name || null,
    decision: decision ? decision[1] : 'allow',
    session: input.session_id || null,
    warns: require('./warn-budget').countWarnLines(output),
  });
}

// Every source file this process has loaded, plus the package's config files, with the size and
// mtime first seen. A cold process would load the current files, so when any of them changes the
// daemon stops answering (the client's code stamp covers only the main files).
const CONFIG_DIRS = [path.join(__dirname, '..', 'config'), path.join(__dirname, '..', 'config', 'gates')];
const seenFiles = new Map();
let lastFreshCheck = 0;

function fileSig(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function watchedFiles() {
  const files = Object.keys(require.cache).filter((f) => path.isAbsolute(f));
  for (const dir of CONFIG_DIRS) {
    try {
      for (const name of fs.readdirSync(dir)) if (name.endsWith('.json')) files.push(path.join(dir, name));
    } catch { /* no config dir */ }
  }
  return files;
}

function codeIsFresh(now = Date.now()) {
  if (now - lastFreshCheck < 1000) return true;
  lastFreshCheck = now;
  for (const file of watchedFiles()) {
    const sig = fileSig(file);
    const seen = seenFiles.get(file);
    if (seen === undefined) seenFiles.set(file, sig);
    else if (seen !== sig) return false;
  }
  return true;
}

// Records files loaded since the last check right after the request that loaded them.
function recordNewFiles() {
  for (const file of watchedFiles()) if (!seenFiles.has(file)) seenFiles.set(file, fileSig(file));
}

function startServer({ sock, idleMs = IDLE_EXIT_MS } = {}) {
  const stats = { served: 0, errors: 0, refused: 0, cancelled: 0, startedAt: new Date().toISOString(), pid: process.pid };
  let idleTimer = null;
  let sockIno = null;
  const server = net.createServer((conn) => {
    let buffer = '';
    let closed = false;
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    conn.on('close', () => { closed = true; });
    conn.on('data', async (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      buffer = '';
      armIdle();
      let reply;
      try {
        const request = JSON.parse(line);
        if (request.op === 'stats') {
          reply = { stats };
        } else if (!codeIsFresh()) {
          // Give the name up before answering, so the client's next daemon can take it.
          releaseSocket();
          reply = { error: 'stale code' };
          setImmediate(shutdown);
        } else if (socketPath(request.env || {}, request.cwd) !== sock) {
          // Another project or state dir: this process's module-level paths would be wrong for it.
          stats.refused += 1;
          reply = { error: 'context mismatch' };
        } else {
          const startedAt = performance.now();
          const output = await evaluateInContext(request, (out) => {
            recordTiming(request, out, startedAt);
            // Same check a cold `gate-check` runs: one file read, at most one detached npm check per 24h.
            require('./runtime-auto-update').scheduleLatestCheck();
          }, () => closed);
          recordNewFiles();
          if (output === null) {
            // The client gave up before this request reached the front of the queue.
            stats.cancelled += 1;
            reply = { error: 'cancelled' };
          } else {
            stats.served += 1;
            reply = { output };
          }
        }
      } catch (err) {
        stats.errors += 1;
        reply = { error: String(err && err.message) };
      }
      conn.end(JSON.stringify(reply) + '\n');
    });
  });

  function armIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown(), idleMs);
    idleTimer.unref();
  }

  // Removes the socket name only if it is still ours: a client may have quarantined it and a
  // newer daemon may listen under the same name.
  function releaseSocket() {
    try {
      if (sockIno !== null && fs.lstatSync(sock).ino === sockIno) fs.unlinkSync(sock);
    } catch { /* already gone */ }
    sockIno = null;
  }

  function shutdown() {
    server.close();
    releaseSocket();
    process.exit(0);
  }

  return new Promise((resolve, reject) => {
    server.on('error', (err) => {
      if (err.code !== 'EADDRINUSE') return reject(err);
      // Another daemon may own the socket; if it answers, leave it. If not, the file is stale.
      const probe = net.createConnection(sock);
      probe.on('connect', () => { probe.destroy(); reject(Object.assign(new Error('daemon already running'), { code: 'ALREADY_RUNNING' })); });
      probe.on('error', () => {
        try { fs.unlinkSync(sock); } catch { /* raced with another cleanup */ }
        server.listen(sock);
      });
    });
    server.on('listening', () => {
      try { fs.chmodSync(sock, 0o600); } catch { /* the directory is already 0700 */ }
      try { sockIno = fs.lstatSync(sock).ino; } catch { /* checked on release */ }
      recordNewFiles();
      armIdle();
      resolve({ server, stats, sock, release: releaseSocket });
    });
    server.listen(sock);
  });
}

if (require.main === module) {
  process.title = 'thumbgate-gate-daemon';
  const socketArg = process.argv.find((a) => a.startsWith('--socket='));
  const sock = socketArg ? socketArg.slice(9) : socketPath();
  try {
    prepareRunDir(path.dirname(sock));
  } catch (err) {
    process.stderr.write(`[thumbgate] gate daemon not started: ${err.message}\n`);
    process.exit(1);
  }
  startServer({ sock }).then(({ release }) => {
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        release();
        process.exit(0);
      });
    }
  }).catch((err) => {
    process.exit(err && err.code === 'ALREADY_RUNNING' ? 0 : 1);
  });
}

module.exports = { startServer, prepareRunDir, codeIsFresh };
