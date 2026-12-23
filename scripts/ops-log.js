'use strict';

/**
 * Owner-console operations log: server errors, Stripe webhook arrivals and failures, failed sign-ins, and a
 * once-a-minute heartbeat the uptime figure is computed from. Append-only JSON lines in the feedback directory,
 * trimmed to the newest half when a file passes MAX_BYTES (about 50,000 heartbeats: more than 30 days).
 * Holds no personal data: an event is a time, a kind and a short plain-words label.
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanFile } = require('./owner-telemetry');

const EVENTS_FILE = 'ops-events.jsonl';
const HEARTBEAT_FILE = 'uptime-heartbeats.jsonl';
const HEARTBEAT_MS = 60000;
const MAX_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86400000;
let directory = null;
let timer = null;

function setDirectory(dir) { directory = dir ? path.resolve(dir) : null; }

// The directory must already exist: a log write never recreates a directory someone removed.
function append(file, row) {
  if (!directory) return false;
  try {
    fs.appendFileSync(path.join(directory, file), JSON.stringify(row) + '\n');
    return true;
  } catch { return false; }
}

const stamp = () => new Date().toISOString();

// A server error in plain words, from the route that failed. Never a path with ids or query strings.
function describeError(pathname) {
  const route = String(pathname || '');
  if (/^\/v1\/billing\/webhook|^\/webhook\/stripe/.test(route)) return 'Stripe payment notification failed';
  if (/^\/v1\/(billing\/checkout|checkout)|^\/checkout|^\/go\//.test(route)) return 'Checkout failed';
  if (/^\/v1\/(cloud\/sso|auth)|^\/signin|^\/logout/.test(route)) return 'Sign-in or sign-out failed';
  if (/^\/v1\/telemetry/.test(route)) return 'Site telemetry was not saved';
  if (/^\/(v1\/admin|admin)/.test(route)) return 'Owner console request failed';
  if (/^\/(dashboard|cloud)/.test(route)) return 'Dashboard page failed';
  if (/^\/v1\//.test(route)) return 'API request failed';
  return 'Web page failed';
}

function recordError(pathname, status) { return append(EVENTS_FILE, { timestamp: stamp(), kind: 'error', what: describeError(pathname), status: Number.isFinite(status) ? status : null }); }
function recordWebhook(ok, status) { return append(EVENTS_FILE, { timestamp: stamp(), kind: 'webhook', ok: Boolean(ok), status: Number.isFinite(status) ? status : null }); }
function recordSignInFailure(reason) {
  const safe = /^[a-z0-9_]{1,48}$/.test(String(reason || '')) ? String(reason) : 'sign_in_failed';
  return append(EVENTS_FILE, { timestamp: stamp(), kind: 'sign_in_failed', reason: safe });
}

function trim(file) {
  if (!directory) return;
  const target = path.join(directory, file);
  try {
    const { size } = fs.statSync(target);
    if (size <= MAX_BYTES) return;
    const fd = fs.openSync(target, 'r');
    try {
      const keep = Math.floor(MAX_BYTES / 2);
      const buffer = Buffer.alloc(keep);
      fs.readSync(fd, buffer, 0, keep, size - keep);
      const text = buffer.toString('utf8');
      const firstNewline = text.indexOf('\n');
      fs.writeFileSync(target, firstNewline >= 0 ? text.slice(firstNewline + 1) : '');
    } finally { fs.closeSync(fd); }
  } catch { /* the log is best effort */ }
}

// One beat now and one a minute from now on, for as long as the process lives. Calling it again restarts the timer.
function startHeartbeat(dir) {
  if (dir) setDirectory(dir);
  if (timer) clearInterval(timer);
  const beat = () => { append(HEARTBEAT_FILE, { timestamp: stamp() }); trim(HEARTBEAT_FILE); trim(EVENTS_FILE); };
  beat();
  timer = setInterval(beat, HEARTBEAT_MS);
  timer.unref?.();
  return () => { clearInterval(timer); timer = null; };
}

// Logs each time the server thread stopped for a second or more, with what the process did meanwhile. A stop can begin just after
// a tick, so the length is up to one tick short and the test allows for that. Processor time near the
// length of the stop means our own code ran that long. Little of it with many page loads or blocks read means the disk was slow.
// With `server`, the line also names the requests that were open: one of them is the likely cause. The last few that ended since
// the last tick count as open, because an answer sent right after the stop can close before the next tick.
const MAX_NAMED = 5;

// "GET /v1/documents/...": the query string and the later parts of a path can hold a title, an email or a token.
function describeRequest({ method, url }) {
  const parts = String(url).split('?')[0].split('/').slice(1);
  const keep = ['v1', 'api'].includes(parts[0]) ? 2 : 1;
  return `${method} /${parts.slice(0, keep).join('/').slice(0, 40)}${parts.length > keep ? '/...' : ''}`;
}

function startStallLog({ server, everyMs = 100, minMs = 1000, log = console.warn, clock = () => performance.now(), usage = () => process.resourceUsage() } = {}) {
  let at = clock();
  let before = usage();
  const open = new Map();
  let ended = [];
  const track = (req, res) => {
    open.set(res, describeRequest(req));
    res.once('close', () => {
      ended = [open.get(res), ...ended].slice(0, MAX_NAMED);
      open.delete(res);
    });
  };
  // First in line, because the server's own handler may stop the thread before it returns.
  server?.prependListener('request', track);
  const stallTimer = setInterval(() => {
    const now = clock();
    const after = usage();
    const lateMs = now - at - everyMs;
    if (lateMs >= minMs - everyMs) {
      const cpuMs = (after.userCPUTime + after.systemCPUTime - before.userCPUTime - before.systemCPUTime) / 1000;
      const requests = [...ended, ...[...open.values()].slice(0, MAX_NAMED)];
      const more = open.size > MAX_NAMED ? ` and ${open.size - MAX_NAMED} more` : '';
      const names = requests.length ? `; open requests: ${requests.join(', ')}${more}` : '';
      log(`[stall] server thread stopped for about ${Math.round(lateMs)} ms: ${Math.round(cpuMs)} ms of processor time, ${after.majorPageFault - before.majorPageFault} page loads from disk, ${after.fsRead - before.fsRead} disk blocks read${names}`);
    }
    ended = [];
    at = now;
    before = after;
  }, everyMs);
  stallTimer.unref?.();
  return () => {
    clearInterval(stallTimer);
    server?.removeListener('request', track);
  };
}

// Every row of one log file inside the window, as {time, ...row}, newest first.
async function readLog(feedbackDir, file, { now = Date.now(), days = 30, signal } = {}) {
  const rows = [];
  const meta = await scanFile(path.join(feedbackDir, file), { edgeMs: now - days * DAY_MS, maxBytes: 8 * 1024 * 1024, signal, onEntry: (entry, time) => rows.push({ ...entry, time }) });
  return { rows, size: meta.size };
}

module.exports = { EVENTS_FILE, HEARTBEAT_FILE, HEARTBEAT_MS, MAX_BYTES, setDirectory, describeError, recordError, recordWebhook, recordSignInFailure, startHeartbeat, startStallLog, readLog };
