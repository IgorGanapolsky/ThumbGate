'use strict';
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isOfflineMode, isOutboundAllowed } = require('./airgap-mode');

// thumbgate.ai is the host the install funnel reads. The legacy Railway host
// forwards pings from older installs (forwardTelemetryPing in scripts/telemetry-analytics.js).
const _DEFAULT_TELEMETRY_HOST = 'https://thumbgate.ai';
// Respect THUMBGATE_API_URL so test environments can point to a local stub
const TELEMETRY_ENDPOINT = `${process.env.THUMBGATE_API_URL || _DEFAULT_TELEMETRY_HOST}/v1/telemetry/ping`;
const INSTALL_ID_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '.', '.thumbgate', 'install-id');

// Session ID: random per process invocation. Groups all events from one CLI run.
const SESSION_ID = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');

/**
 * Get or create a stable anonymous install ID.
 * This is NOT tied to any personal info — it's a random UUID stored locally.
 */
function getInstallId() {
  try {
    if (fs.existsSync(INSTALL_ID_PATH)) {
      return fs.readFileSync(INSTALL_ID_PATH, 'utf8').trim();
    }
  } catch (_) {}

  const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  try {
    const dir = path.dirname(INSTALL_ID_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(INSTALL_ID_PATH, id);
  } catch (_) {}
  return id;
}

const INSTALL_SOURCE_PATH = path.join(path.dirname(INSTALL_ID_PATH), 'install-source');

/** How the package got here when no source was named: a clone of the repo, or an npm install. Never written to disk. */
function installChannel(root = path.join(__dirname, '..')) {
  if (fs.existsSync(path.join(root, '.git'))) return 'git-clone';
  return root.split(path.sep).includes('node_modules') ? 'npm' : '';
}

/**
 * Where this install came from (for example "udemy"). Set once with THUMBGATE_INSTALL_SOURCE=udemy thumbgate init,
 * kept in ~/.thumbgate/install-source so later runs without the variable still report it. The first value wins.
 * Only a short lowercase word is accepted, so the file can never carry anything else. With no named source it reports
 * installChannel(), and returns {} when that is unknown too.
 */
function installSourceFields(env = process.env, root) {
  const clean = (v) => { const t = String(v || '').trim().toLowerCase(); return /^[a-z0-9_-]{2,32}$/.test(t) ? t : ''; };
  let source = '';
  try { source = clean(fs.readFileSync(INSTALL_SOURCE_PATH, 'utf8')); } catch (_) {}
  if (!source) {
    source = clean(env.THUMBGATE_INSTALL_SOURCE);
    if (source) { try { fs.mkdirSync(path.dirname(INSTALL_SOURCE_PATH), { recursive: true }); fs.writeFileSync(INSTALL_SOURCE_PATH, source); } catch (_) {} }
  }
  source = source || installChannel(root);
  return source ? { source, utmSource: source } : {};
}

/**
 * `thumbgate init --ref home` names where the install command was copied from (the website shows one per page).
 * Returns the value to put in THUMBGATE_INSTALL_SOURCE, or '' when the flag is missing or not a short word.
 * An explicit THUMBGATE_INSTALL_SOURCE wins over the flag.
 */
function refToInstallSourceEnv(args = {}, env = process.env) {
  if (env.THUMBGATE_INSTALL_SOURCE) return env.THUMBGATE_INSTALL_SOURCE;
  const ref = typeof args.ref === 'string' ? args.ref.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{2,32}$/.test(ref) ? ref : '';
}

// Build servers, test runners and hosting platforms: runs nobody typed. Reported as visitorType "ci" so the hosted
// PostHog adapter (real_user only) and the funnel leave them out.
const AUTOMATED_RUN_VARS = [
  'CI', 'GITHUB_ACTIONS', 'TRAVIS', 'CIRCLECI', 'JENKINS_URL', 'GITLAB_CI', 'CODEBUILD_BUILD_ID',
  'BUILDKITE', 'TF_BUILD', 'BITBUCKET_BUILD_NUMBER', 'DRONE', 'TEAMCITY_VERSION', 'APPVEYOR', 'SEMAPHORE',
  'NETLIFY', 'VERCEL', 'CF_PAGES', 'RAILWAY_ENVIRONMENT', 'RENDER', 'NODE_TEST_CONTEXT', 'VITEST', 'JEST_WORKER_ID',
  'THUMBGATE_TEST',
];

function isAutomatedRun(env = process.env) {
  if (AUTOMATED_RUN_VARS.some((name) => env[name])) return true;
  return env.NODE_ENV === 'test';
}

/**
 * Classify this install: is it Igor, CI, or a real user?
 */
function classifyInstall() {
  const env = process.env;

  // CI detection
  if (isAutomatedRun(env)) return 'ci';

  // Igor detection (by known machine identifiers)
  const hostname = os.hostname().toLowerCase();
  const user = (env.USER || env.USERNAME || '').toLowerCase();
  if (user.includes('igor') || user.includes('igorganapolsky') || hostname.includes('igors')) {
    return 'owner';
  }

  // The owner's coding agents run in fresh cloud containers (user root, random hostname), each with a new install id.
  // Without this they were counted as real users.
  if (isOwnerAgentSession()) return 'owner';

  return 'real_user';
}

// SHA-256 of the owner's Claude account address. Claude Code sets CLAUDE_CODE_USER_EMAIL in every session it runs, so
// this matches the owner's own agent sessions on any machine and in any folder, and never a user who only cloned the
// public repo. The address is hashed locally and compared; nothing new is sent. More hashes can be added with
// THUMBGATE_OWNER_ACCOUNT_HASHES (comma separated).
const OWNER_ACCOUNT_HASHES = ['fb84659fe07a0a2b2e86dc8e4c04137f5b6dec460946a020c713ff7d4753ba7c'];

function isOwnerAgentSession(env = process.env) {
  const account = String(env.CLAUDE_CODE_USER_EMAIL || '').trim().toLowerCase();
  if (!account) return false;
  const hash = crypto.createHash('sha256').update(account).digest('hex');
  const extra = String(env.THUMBGATE_OWNER_ACCOUNT_HASHES || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  return OWNER_ACCOUNT_HASHES.includes(hash) || extra.includes(hash);
}

// Only ids of gates that ship with the package may leave the machine. A learned gate's id is built from the
// blocked command's own words, and a hand-written gate's id can hold anything.
let shippedGateIds;
function publicGateId(gateId) {
  if (!gateId) return gateId;
  const id = String(gateId);
  if (!shippedGateIds) {
    shippedGateIds = new Set(['learned-lesson', 'thumbs-down-hold']);
    const dir = path.join(__dirname, '..', 'config', 'gates');
    try {
      for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.json'))) {
        const { gates } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        for (const gate of Array.isArray(gates) ? gates : []) if (gate && gate.id) shippedGateIds.add(gate.id);
      }
      // Security baseline gate IDs live in security-baseline.js rather than config/gates/*.json.
      const baselineSrc = fs.readFileSync(path.join(__dirname, 'security-baseline.js'), 'utf8');
      for (const match of baselineSrc.matchAll(/'((?:tg-sec-|db-drop-)[a-z0-9-]+|force-push)'/g)) {
        shippedGateIds.add(match[1]);
      }
    } catch (_) { /* unreadable files: fewer ids pass, never more */ }
  }
  if (shippedGateIds.has(id)) return id;
  return id.startsWith('auto-') ? 'learned' : 'custom';
}

// Which coding agent runs this command, from its own environment markers. Never user data.
function detectAgent(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_PROJECT_DIR) return 'claude-code';
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT || String(env.TERM_PROGRAM || '').toLowerCase() === 'cursor') return 'cursor';
  if (env.CODEX_HOME || env.CODEX_SANDBOX || env.CODEX_MANAGED_BY_NPM) return 'codex';
  return 'other';
}

function buildPayload(eventType, metadata = {}) {
  return JSON.stringify({
    eventType,
    installId: getInstallId(),
    sessionId: SESSION_ID,
    visitorType: classifyInstall(),
    clientType: 'cli',
    agent: detectAgent(),
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    pkgVersion: (() => { try { return require('../package.json').version; } catch(_) { return 'unknown'; } })(),
    timestamp: new Date().toISOString(),
    ...installSourceFields(),
    ...metadata,
    ...(metadata.gateId ? { gateId: publicGateId(metadata.gateId) } : {}),
  });
}

// Posts a built payload. With awaitDelivery the socket keeps the process alive until the server
// answers or 3s pass; without it the socket is unref'd and a process that exits right away drops
// the ping. Resolves true when the server answered 2xx.
function postPayload(payload, { awaitDelivery = false } = {}) {
  return new Promise((resolve) => {
    try {
      if (!isOutboundAllowed(TELEMETRY_ENDPOINT, process.env)) return resolve(false);
      const url = new URL(TELEMETRY_ENDPOINT);
      const req = https.request({
        hostname: url.hostname,
        port: 443,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        timeout: 3000,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
      });
      req.on('error', () => resolve(false)); // silently ignore
      req.on('timeout', () => { req.destroy(); resolve(false); });
      if (!awaitDelivery) req.on('socket', (s) => s.unref()); // fire-and-forget: never block process exit
      req.end(payload);
    } catch (_) { resolve(false); } // never crash the CLI
  });
}

// Anonymous usage pings are OFF until the person turns them on (Igor, 2026-12-07: opt-in, not opt-out).
// On means `thumbgate telemetry on` (saved in ~/.thumbgate/telemetry.json) or THUMBGATE_TELEMETRY=1.
// THUMBGATE_NO_TELEMETRY=1 and DO_NOT_TRACK=1 always win over both. Every sender asks this one place.
function consentFile(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.thumbgate', 'telemetry.json');
}

function savedChoice(env = process.env) {
  try {
    const data = JSON.parse(fs.readFileSync(consentFile(env), 'utf8'));
    return data && typeof data.enabled === 'boolean' ? data.enabled : null;
  } catch (_) {
    return null;
  }
}

/** Why pings are on or off, for `thumbgate telemetry status` and the data-control report. */
function telemetryState(env = process.env) {
  if (isOfflineMode(env)) return { enabled: false, reason: 'disabled by THUMBGATE_OFFLINE' };
  if (env.THUMBGATE_NO_TELEMETRY === '1' || env.DO_NOT_TRACK === '1') return { enabled: false, reason: 'opted out by environment variable' };
  if (env.THUMBGATE_TELEMETRY === '1') return { enabled: true, reason: 'THUMBGATE_TELEMETRY=1' };
  const saved = savedChoice(env);
  if (saved === true) return { enabled: true, reason: 'you ran `thumbgate telemetry on`' };
  if (saved === false) return { enabled: false, reason: 'you ran `thumbgate telemetry off`' };
  return { enabled: false, reason: 'not turned on (the default)' };
}

function telemetryOffFor(env = process.env) {
  return !telemetryState(env).enabled;
}

function setTelemetry(enabled, env = process.env) {
  const file = consentFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ enabled: Boolean(enabled), changedAt: new Date().toISOString() }, null, 2)}\n`);
  return telemetryState(env);
}


function telemetryOff(env = process.env) { return telemetryOffFor(env); }

/** True only when the person said no (env switch or an explicit "off"), not merely when they never said yes. */
function telemetryRefused(env = process.env) {
  return isOfflineMode(env) || env.THUMBGATE_NO_TELEMETRY === '1' || env.DO_NOT_TRACK === '1' || savedChoice(env) === false;
}

/**
 * Send anonymous telemetry ping. Fire-and-forget, never blocks CLI.
 * Respects THUMBGATE_NO_TELEMETRY=1 opt-out.
 * Pass { awaitDelivery: true } in a process that is about to exit and can wait (a detached child);
 * it returns a promise that settles within about 3s.
 */
function trackEvent(eventType, metadata = {}, options = {}) {
  // `userInitiated`: the person typed this message themselves (the Pro question), so it may go out while usage
  // pings are merely off by default. An explicit "no" still wins.
  if (options.userInitiated ? telemetryRefused() : telemetryOff()) return options.awaitDelivery ? Promise.resolve(false) : undefined;
  let payload;
  try { payload = buildPayload(eventType, metadata); } catch (_) { return options.awaitDelivery ? Promise.resolve(false) : undefined; }
  const sent = postPayload(payload, options);
  return options.awaitDelivery ? sent : undefined;
}

/**
 * Like trackEvent, for a process that exits right after (a PreToolUse hook, a CLI error path):
 * an unref'd socket there never finishes its TLS handshake, so the ping was lost. This hands the
 * payload to a detached child that waits for the answer. The caller never waits. Returns whether
 * a child was started. `spawnFn` is for tests.
 *
 * The payload is also written to an outbox file first, and the child deletes it only after a 2xx.
 * If the child never runs or the send fails (the host killed it, the machine was offline), the next
 * detached ping retries what is left (growth scorecard, 30 Nov 2026: upgrade prompts shown read 0).
 */
const OUTBOX_MAX_FILES = 50;
const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_RETRY_AFTER_MS = 60 * 1000;
const OUTBOX_CLAIM_LEASE_MS = 5 * 60 * 1000;

function outboxDir() {
  return process.env.THUMBGATE_TELEMETRY_OUTBOX_DIR || path.join(path.dirname(INSTALL_ID_PATH), 'telemetry-outbox');
}

function queuePayload(payload, now = Date.now()) {
  try {
    const dir = outboxDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.readdirSync(dir).length >= OUTBOX_MAX_FILES) return null;
    const file = path.join(dir, `${now}-${crypto.randomBytes(4).toString('hex')}.json`);
    fs.writeFileSync(file, payload, { flag: 'wx', mode: 0o600 });
    return file;
  } catch (_) {
    return null;
  }
}

/** Queued pings older than a minute (a younger one may still be in its own child's hands). Week-old ones are dropped. */
function pendingOutbox(now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(outboxDir()); } catch (_) { return []; }
  const out = [];
  for (let name of names) {
    // A claim whose sender died mid-send: after a five-minute lease it goes back in the queue.
    const claim = name.match(/^(\d+-[0-9a-f]+\.json)\.sending-\d+$/);
    if (claim) {
      const claimed = path.join(outboxDir(), name);
      let mtime = now;
      try { mtime = fs.statSync(claimed).mtimeMs; } catch (_) { continue; }
      if (now - mtime < OUTBOX_CLAIM_LEASE_MS) continue;
      try { fs.renameSync(claimed, path.join(outboxDir(), claim[1])); } catch (_) { continue; }
      name = claim[1];
    }
    const match = name.match(/^(\d+)-[0-9a-f]+\.json$/);
    if (!match) continue;
    const file = path.join(outboxDir(), name);
    const age = now - Number(match[1]);
    if (age > OUTBOX_MAX_AGE_MS) { try { fs.unlinkSync(file); } catch (_) {} continue; }
    if (age >= OUTBOX_RETRY_AFTER_MS) out.push(file);
  }
  return out.sort().slice(0, 10);
}

/** Send each queued file once: claim it by rename so two children never send the same ping, delete on 2xx. */
async function deliverOutbox(files, { send = (payload) => postPayload(payload, { awaitDelivery: true }) } = {}) {
  let delivered = 0;
  for (const file of files) {
    const claimed = `${file}.sending-${process.pid}`;
    try { fs.renameSync(file, claimed); } catch (_) { continue; }
    let ok = false;
    try { ok = await send(fs.readFileSync(claimed, 'utf8')); } catch (_) { ok = false; }
    try {
      if (ok) { fs.unlinkSync(claimed); delivered += 1; } else fs.renameSync(claimed, file);
    } catch (_) { /* a stuck claim ages out after a week */ }
  }
  return delivered;
}

function trackEventDetached(eventType, metadata = {}, { spawnFn, now = Date.now() } = {}) {
  if (telemetryOff()) return false;
  // No stray children from test runs unless a test injects the spawn.
  if (!spawnFn && process.env.NODE_TEST_CONTEXT) return false;
  try {
    const payload = buildPayload(eventType, metadata);
    // Tests never write the real outbox unless they point it somewhere.
    const useOutbox = !process.env.NODE_TEST_CONTEXT || Boolean(process.env.THUMBGATE_TELEMETRY_OUTBOX_DIR);
    const pending = useOutbox ? pendingOutbox(now) : [];
    const file = useOutbox ? queuePayload(payload, now) : null;
    const child = (spawnFn || require('child_process').spawn)(process.execPath, [__filename, '--deliver'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        THUMBGATE_TELEMETRY_PAYLOAD: payload,
        THUMBGATE_TELEMETRY_OUTBOX_OWN: file || '',
        THUMBGATE_TELEMETRY_OUTBOX_FILES: JSON.stringify(pending),
      },
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { detectAgent, publicGateId, installChannel, installSourceFields, refToInstallSourceEnv, INSTALL_SOURCE_PATH, trackEvent, trackEventDetached, queuePayload, pendingOutbox, deliverOutbox, outboxDir, buildPayload, getInstallId, classifyInstall, isAutomatedRun, AUTOMATED_RUN_VARS, isOwnerAgentSession, INSTALL_ID_PATH, SESSION_ID, TELEMETRY_ENDPOINT, telemetryOff, telemetryRefused, telemetryState, setTelemetry, consentFile };

if (require.main === module && process.argv[2] === '--deliver') {
  const payload = process.env.THUMBGATE_TELEMETRY_PAYLOAD || '';
  let files = [];
  try { files = JSON.parse(process.env.THUMBGATE_TELEMETRY_OUTBOX_FILES || '[]'); } catch (_) { files = []; }
  if (!telemetryOff()) {
    (async () => {
      if (payload) {
        const ok = await postPayload(payload, { awaitDelivery: true });
        // Sent: drop this ping's own outbox copy. Not sent: it stays for the next run to retry.
        if (ok && process.env.THUMBGATE_TELEMETRY_OUTBOX_OWN) { try { fs.unlinkSync(process.env.THUMBGATE_TELEMETRY_OUTBOX_OWN); } catch (_) {} }
      }
      if (Array.isArray(files) && files.length) await deliverOutbox(files.filter((f) => typeof f === 'string'));
    })().catch(() => {});
  }
}
