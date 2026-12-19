'use strict';

/**
 * Activation tracker — fires `activation_first_rule_promoted` exactly once
 * per install, the first time a prevention rule auto-promotes from feedback.
 *
 * Why: v1.17.0 opened the free tier (5 active rules, unlimited captures).
 * The metric that decides whether that worked is the % of `npx thumbgate init`
 * runs that produce a first auto-promoted prevention rule within 24h. Without
 * this telemetry, every funnel decision is guessing. This is improvement #1
 * from the 2026-05-13 revenue-ROI critique.
 *
 * Payload (anonymous):
 *   - eventType: 'activation_first_rule_promoted'
 *   - installId: stable random UUID (from cli-telemetry.getInstallId)
 *   - daysToFirstRule: days between INSTALL_ID_PATH creation and now
 *   - visitorType: ci | owner | real_user (from cli-telemetry.classifyInstall)
 *
 * No personal data, no rule content, no feedback text. Just the activation
 * signal. Respects THUMBGATE_NO_TELEMETRY=1 / DO_NOT_TRACK=1 opt-out via
 * the underlying trackEvent helper.
 *
 * Idempotency: writes a marker file. After the first firing the function
 * is a no-op for the lifetime of that install.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const { trackEvent, getInstallId, classifyInstall, publicGateId, INSTALL_ID_PATH } = require('./cli-telemetry');

const DEFAULT_API_HOST = 'https://thumbgate.ai';
const ACTIVATION_RECORDED_PATH = path.join(path.dirname(INSTALL_ID_PATH), 'activation-recorded.json');

const MARKER_DIR = path.join(path.dirname(INSTALL_ID_PATH), 'activation');
const MARKER_PATH = path.join(MARKER_DIR, 'first-rule-promoted.json');
const FIRST_BLOCK_MARKER_PATH = path.join(MARKER_DIR, 'first-blocked-call.json');

function readMarker() {
  try {
    if (!fs.existsSync(MARKER_PATH)) return null;
    return JSON.parse(fs.readFileSync(MARKER_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeMarker(record) {
  try {
    if (!fs.existsSync(MARKER_DIR)) fs.mkdirSync(MARKER_DIR, { recursive: true });
    fs.writeFileSync(MARKER_PATH, JSON.stringify(record, null, 2));
  } catch {
    // non-fatal: worst case we double-fire on a future run; the telemetry
    // backend can dedup by installId. Better to be silent than to throw.
  }
}

function computeDaysSinceInstall() {
  try {
    if (!fs.existsSync(INSTALL_ID_PATH)) return null;
    const installed = fs.statSync(INSTALL_ID_PATH).mtimeMs;
    if (!Number.isFinite(installed) || installed <= 0) return null;
    const diffMs = Date.now() - installed;
    if (diffMs < 0) return 0;
    // 1 decimal of precision; the metric uses 24h buckets but a finer-grained
    // number lets analytics chart same-day vs. 1d / 2d / week-of activation.
    return Math.round((diffMs / 86_400_000) * 10) / 10;
  } catch {
    return null;
  }
}

function computeMinutesSinceInstall() {
  try {
    if (!fs.existsSync(INSTALL_ID_PATH)) return null;
    const installed = fs.statSync(INSTALL_ID_PATH).mtimeMs;
    if (!Number.isFinite(installed) || installed <= 0) return null;
    return Math.round((Math.max(0, Date.now() - installed) / 60_000) * 10) / 10;
  } catch { /* ignore stat race */
    return null;
  }
}

function writeFirstBlockMarker(data) {
  try {
    if (!fs.existsSync(MARKER_DIR)) fs.mkdirSync(MARKER_DIR, { recursive: true });
    fs.writeFileSync(FIRST_BLOCK_MARKER_PATH, JSON.stringify(data, null, 2));
  } catch { /* best-effort marker */ }
}

/**
 * Fire the activation event if this is the first rule promotion for this
 * install. Returns true if an event was actually emitted, false if skipped
 * (already fired before, or environment opted out of telemetry).
 *
 * Always synchronous and never throws — safe to call from any side-effect
 * site without try/catch wrapping. The underlying telemetry call is itself
 * fire-and-forget over HTTPS with a 3s timeout.
 */
function recordFirstRulePromotion(metadata = {}) {
  if (readMarker()) return false; // already fired

  if (require('./cli-telemetry').telemetryOff()) {
    // Still write the marker so a later run with telemetry re-enabled does not
    // fire stale activation data weeks after the actual first promotion.
    writeMarker({
      installId: getInstallId(),
      promotedAt: new Date().toISOString(),
      telemetryOptOut: true,
    });
    return false;
  }

  const installId = getInstallId();
  const daysToFirstRule = computeDaysSinceInstall();
  const visitorType = classifyInstall();

  writeMarker({
    installId,
    promotedAt: new Date().toISOString(),
    daysToFirstRule,
    visitorType,
    ...metadata,
  });

  trackEvent('activation_first_rule_promoted', {
    daysToFirstRule,
    visitorType,
    ...metadata,
  });
  return true;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {  }
}

function resolveActivationAccountAuth(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const operatorCfg = readJsonSafe(path.join(homeDir, '.config', 'thumbgate', 'operator.json'));
  const signedLic = readJsonSafe(path.join(homeDir, '.config', 'thumbgate', 'license.json'));
  const localLic = readJsonSafe(path.join(homeDir, '.thumbgate', 'license.json'));
  const candidates = [
    options.apiKey,
    env.THUMBGATE_API_KEY,
    env.THUMBGATE_PRO_KEY,
    env.THUMBGATE_LICENSE,
    signedLic && (signedLic.license || signedLic.token || signedLic.key),
    localLic && (localLic.key || localLic.license || localLic.token),
    env.THUMBGATE_OPERATOR_KEY,
    operatorCfg && operatorCfg.operatorKey,
  ];
  let apiKey = '';
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      apiKey = c.trim();
      break;
    }
  }
  const apiBaseUrl = String(
    options.apiBaseUrl
    || env.THUMBGATE_API_URL
    || env.THUMBGATE_BILLING_API_BASE_URL
    || (operatorCfg && operatorCfg.baseUrl)
    || DEFAULT_API_HOST
  ).trim().replace(/\/+$/, '');
  return { apiKey, apiBaseUrl };
}

// A short one-way fingerprint, so the marker file never stores the key itself.
function hashKeyForMarker(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function postActivationEvent(endpointUrl, apiKey, bodyObj, awaitDelivery = false) {
  const payload = JSON.stringify(bodyObj);
  const parsed = new URL(endpointUrl);
  // Never transmit an account key in cleartext over non-HTTPS to a remote host (CWE-319).
  if (apiKey && parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
    const refused = { ok: false, statusCode: 0, error: 'refused_insecure_api_url' };
    return awaitDelivery ? Promise.resolve(refused) : refused;
  }
  const transport = parsed.protocol === 'http:' ? http : https;
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const send = (resolve) => {
    try {
      const req = transport.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers,
        timeout: 2000,
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { if (raw.length < 4096) raw += chunk; });
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode }));
      });
      req.on('error', () => resolve({ ok: false, statusCode: 0 }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, statusCode: 0 }); });
      if (!awaitDelivery) req.on('socket', (s) => s.unref());
      req.end(payload);
    } catch {
      resolve({ ok: false, statusCode: 0 });
    }
  };
  if (awaitDelivery) return new Promise(send);
  send(() => {});
  return { ok: true, dispatched: true };
}

function spawnDetachedFirstBlockWorker(apiKey, apiBaseUrl, env, stateDir) {
  try {
    const childEnv = { ...env };
    if (apiKey) childEnv.THUMBGATE_API_KEY = apiKey;
    if (apiBaseUrl) childEnv.THUMBGATE_API_URL = apiBaseUrl;
    if (stateDir) childEnv.THUMBGATE_STATE_DIR = stateDir;
    const child = spawn(process.execPath, [__filename, '--deliver-first-block'], {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function reportFirstBlockActivation(metadata = {}) {
  const env = metadata.env || process.env;
  const stateDir = metadata.stateDir || env.THUMBGATE_STATE_DIR || path.dirname(INSTALL_ID_PATH);
  const markerPath = path.join(stateDir, 'activation-recorded.json');
  const existing = readJsonSafe(markerPath) || {};
  const firstBlockAt = existing.firstBlockAt || metadata.firstBlockAt || existing.blockedAt || new Date().toISOString();
  const { apiKey, apiBaseUrl } = resolveActivationAccountAuth(metadata);

  const keyAlreadyRejected = Boolean(
    apiKey
    && existing.firstBlockAnonReportedAt
    && existing.firstBlockAuthRejectedKeyHash
    && existing.firstBlockAuthRejectedKeyHash === hashKeyForMarker(apiKey)
  );
  if (existing.firstBlockReportedAt || (!apiKey && existing.firstBlockAnonReportedAt) || keyAlreadyRejected) {
    if (!existing.firstBlockAt || existing.event !== 'first_block') {
      writeJsonSafe(markerPath, { ...existing, firstBlockAt, event: 'first_block', at: existing.at || firstBlockAt });
    }
    return metadata.awaitDelivery
      ? Promise.resolve({ reported: false, alreadyReported: true, firstBlockAt })
      : { reported: false, alreadyReported: true, firstBlockAt };
  }

  const installId = metadata.installId || getInstallId();
  const gateId = metadata.gateId || existing.gateId || undefined;
  const nextMarker = {
    ...existing,
    at: existing.at || firstBlockAt,
    firstBlockAt,
    event: 'first_block',
    ...(gateId ? { gateId } : {}),
  };
  const optedOut = require('./cli-telemetry').telemetryOff(env);
  const inIsolatedTest = Boolean(env.NODE_TEST_CONTEXT || env.NODE_ENV === 'test')
    && !metadata.apiBaseUrl
    && !env.THUMBGATE_API_URL;
  if (optedOut || inIsolatedTest) {
    writeJsonSafe(markerPath, nextMarker);
    return metadata.awaitDelivery
      ? Promise.resolve({ reported: false, firstBlockAt })
      : { reported: false, firstBlockAt };
  }

  const eventPayload = {
    event: 'first_block',
    eventType: 'first_block',
    clientType: 'cli',
    firstBlockAt,
    installId,
    // Without this the server classifies the event by User-Agent (node sends none) as a bot.
    visitorType: (() => { try { return classifyInstall(); } catch { return undefined; } })(),
    // Without these the owner console files every activation under version and platform "unknown".
    pkgVersion: (() => { try { return require('../package.json').version; } catch { return undefined; } })(),
    platform: os.platform(),
    agent: (() => { try { return require('./cli-telemetry').detectAgent(); } catch { return 'unknown'; } })(),
    ...minutesSinceInstallField(firstBlockAt),
    ...(gateId ? { gateId: publicGateId(gateId) } : {}),
  };

  if (metadata.awaitDelivery) {
    writeJsonSafe(markerPath, nextMarker);
    const targetUrl = apiKey
      ? `${apiBaseUrl}/v1/activation/first-block`
      : `${apiBaseUrl}/v1/telemetry/ping`;
    return postActivationEvent(targetUrl, apiKey, eventPayload, true).then((res) => {
      if (!res.ok && apiKey && (res.statusCode === 401 || res.statusCode === 403)) {
        // The stored key no longer authenticates (rotated operator key, expired
        // trial, wrong host). Don't lose the activation: report it anonymously,
        // and remember the rejected key so every later gate firing stops retrying
        // the account route with it.
        const rejectedKeyHash = hashKeyForMarker(apiKey);
        return postActivationEvent(`${apiBaseUrl}/v1/telemetry/ping`, '', eventPayload, true).then((anon) => {
          const latest = readJsonSafe(markerPath) || nextMarker;
          const stamp = new Date().toISOString();
          writeJsonSafe(markerPath, {
            ...latest,
            at: latest.at || firstBlockAt,
            firstBlockAt: latest.firstBlockAt || firstBlockAt,
            event: 'first_block',
            firstBlockAuthRejectedKeyHash: rejectedKeyHash,
            firstBlockAuthRejectedAt: stamp,
            ...(anon.ok ? { firstBlockAnonReportedAt: stamp } : {}),
          });
          return { reported: Boolean(anon.ok), statusCode: res.statusCode, fallback: 'anonymous', firstBlockAt };
        });
      }
      if (res.ok) {
        const latest = readJsonSafe(markerPath) || nextMarker;
        const stamp = new Date().toISOString();
        writeJsonSafe(markerPath, {
          ...latest,
          at: latest.at || firstBlockAt,
          firstBlockAt: latest.firstBlockAt || firstBlockAt,
          event: 'first_block',
          ...(apiKey ? { firstBlockReportedAt: stamp } : { firstBlockAnonReportedAt: stamp }),
        });
      }
      return { reported: Boolean(res.ok), statusCode: res.statusCode, firstBlockAt };
    });
  }

  const lastAttemptMs = existing.firstBlockDispatchAttemptAt ? Date.parse(existing.firstBlockDispatchAttemptAt) : 0;
  if (Number.isFinite(lastAttemptMs) && Date.now() - lastAttemptMs < 10_000) {
    return { reported: false, inFlight: true, firstBlockAt };
  }
  nextMarker.firstBlockDispatchAttemptAt = new Date().toISOString();
  writeJsonSafe(markerPath, nextMarker);
  const spawned = spawnDetachedFirstBlockWorker(apiKey, apiBaseUrl, env, stateDir);
  return { reported: spawned, dispatched: spawned, firstBlockAt };
}
// Funnel stages between install and a paid need, each sent once per install. `hook_verified`: the gate runtime
// handled a real PreToolUse call (not the demo). `real_warn`: a real call came back as a warning. A real deny is
// `first_block`. The quickstart walkthrough sends `demo_done` with demo:true and never counts as any of these.
const ACTIVATION_STAGES = new Set(['hook_verified', 'real_warn']);
function recordActivationStage(stage, metadata = {}) {
  try {
    if (!ACTIVATION_STAGES.has(stage)) return false;
    const env = metadata.env || process.env;
    if (env.THUMBGATE_SANDBOX_EVAL === '1' || env.THUMBGATE_DEMO === '1') return false;
    if (env.NODE_TEST_CONTEXT && !metadata.stateDir) return false;
    const cliTelemetry = require('./cli-telemetry');
    // Leave the marker unwritten while pings are off, so turning them on later still sends each stage once.
    if (!metadata.track && cliTelemetry.telemetryOff(env)) return false;
    const stateDir = metadata.stateDir || env.THUMBGATE_STATE_DIR || path.dirname(INSTALL_ID_PATH);
    const file = path.join(stateDir, 'activation-stages.json');
    const seen = readJsonSafe(file) || {};
    if (seen[stage]) return false;
    writeJsonSafe(file, { ...seen, [stage]: new Date().toISOString() });
    return Boolean((metadata.track || cliTelemetry.trackEventDetached)(stage, {}));
  } catch { return false; }
}

function recordFirstBlockedToolCall(metadata = {}) {
  try { reportFirstBlockActivation({ ...metadata, firstBlockAt: new Date().toISOString() }); } catch { /* best-effort */ }
  try {
    if (fs.existsSync(FIRST_BLOCK_MARKER_PATH)) return false;
  } catch { /* ignore fs error */
    return false;
  }
  const installId = getInstallId();
  const minutesSinceInstall = computeMinutesSinceInstall();
  const visitorType = classifyInstall();
  const optedOut = require('./cli-telemetry').telemetryOff();
  writeFirstBlockMarker({
    installId,
    blockedAt: new Date().toISOString(),
    minutesSinceInstall,
    ...(optedOut ? { telemetryOptOut: true } : { visitorType, ...metadata }),
  });
  if (optedOut) return false;
  trackEvent('first_blocked_tool_call', { minutesSinceInstall, visitorType, ...metadata });
  return true;
}

function extractEntryBlockMinutes(e) {
  if (typeof e.minutesSinceInstall === 'number' && Number.isFinite(e.minutesSinceInstall)) return e.minutesSinceInstall;
  if (typeof e.minutesToFirstBlock === 'number' && Number.isFinite(e.minutesToFirstBlock)) return e.minutesToFirstBlock;
  const ms = typeof e.signupToFirstBlockMs === 'number' && Number.isFinite(e.signupToFirstBlockMs)
    ? e.signupToFirstBlockMs
    : e.elapsedSinceOpenMs;
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.round((ms / 60_000) * 10) / 10 : null;
}

// Minutes from install (the install id file's creation) to the first block, for time to first value.
function minutesSinceInstallField(firstBlockAt, installIdPath = INSTALL_ID_PATH) {
  try {
    const stat = fs.statSync(installIdPath);
    const born = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    const minutes = Math.round((Date.parse(firstBlockAt) - born) / 60000);
    return Number.isFinite(minutes) && minutes >= 0 ? { minutesSinceInstall: minutes } : {};
  } catch {
    return {};
  }
}

const FIRST_BLOCK_EVENT_NAMES = new Set(['first_block', 'first_blocked_tool_call']);
const CHECKOUT_VIEW_EVENTS = new Set(['checkout_interstitial_view']);
const CHECKOUT_CLICK_EVENTS = new Set(['checkout_interstitial_cta_clicked', 'stripe_redirect_started', 'checkout_start']);
const CHECKOUT_PAID_EVENTS = new Set(['checkout_success_page_view']);

function isInternalEntry(e) {
  return e.visitorType === 'bot' || e.visitorType === 'ci' || e.visitorType === 'owner';
}

// A script that installs old releases one after another (each a brand-new install id on the same platform, blocking at
// once) is one test run, not that many people. On 2026-12-16 one such run sent 12 of the 13 first blocks PostHog
// received that week: 8 releases on macOS inside 5 minutes. These installs are left out of the activation counts.
const SWEEP_WINDOW_MS = 10 * 60 * 1000;
const SWEEP_MIN_INSTALLS = 5;
const SWEEP_MIN_VERSIONS = 4;

/** Install ids whose first block belongs to a version sweep: 5+ new installs, 4+ releases, one platform, 10 minutes. */
function findVersionSweepInstalls(entries = []) {
  const firstBlocks = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !e.installId || isInternalEntry(e) || !FIRST_BLOCK_EVENT_NAMES.has(e.eventType || e.event)) continue;
    const at = Date.parse(e.receivedAt || e.timestamp || '');
    const version = String(e.version || e.pkgVersion || '');
    if (!Number.isFinite(at) || !version || !e.platform) continue;
    const seen = firstBlocks.get(e.installId);
    const minutes = extractEntryBlockMinutes(e) ?? (seen ? seen.minutes : null);
    if (!seen || at < seen.at) firstBlocks.set(e.installId, { id: e.installId, at, version, platform: e.platform, minutes });
    else seen.minutes ??= minutes;
  }
  const byPlatform = new Map();
  for (const row of firstBlocks.values()) {
    // Only installs known to be brand new count: an unknown or older age is never treated as a throwaway install.
    if (row.minutes === null || row.minutes > 1) continue;
    if (!byPlatform.has(row.platform)) byPlatform.set(row.platform, []);
    byPlatform.get(row.platform).push(row);
  }
  const sweep = new Set();
  for (const rows of byPlatform.values()) {
    rows.sort((a, b) => a.at - b.at);
    let start = 0;
    for (let end = 0; end < rows.length; end += 1) {
      while (rows[end].at - rows[start].at > SWEEP_WINDOW_MS) start += 1;
      const group = rows.slice(start, end + 1);
      if (group.length < SWEEP_MIN_INSTALLS || new Set(group.map((r) => r.version)).size < SWEEP_MIN_VERSIONS) continue;
      for (const row of group) sweep.add(row.id);
    }
  }
  return sweep;
}

function isCliAttributed(e) {
  const source = String(e.utmSource || e.source || '').toLowerCase();
  return source === 'cli' || source.startsWith('cli_');
}

/**
 * The activated -> upgrade-shown -> checkout funnel, counted per install (CLI stages) and per
 * event (web stages that carry utm_source=cli). See docs/decisions/2026-11-24-revenue-funnel-activation.md.
 */
// First release that shows the upgrade line after a block. Activated installs below it can never
// produce upsellShown, so the funnel reports how many activated installs are on it or later.
const UPSELL_MIN_VERSION = '1.40.14';
// First commit shipping full shown + skipped upsell telemetry (#6185, 2026-12-12T17:33:00Z);
// timestamped events prior to this predated skip instrumentation and would inflate the denominator.
const UPSELL_INSTRUMENTED_SINCE_MS = Date.parse('2026-12-12T17:33:00Z');
// First release with the silent runtime updater (PR 5628). Older installs have to be updated by hand.
const AUTO_UPDATE_MIN_VERSION = '1.73.0';

function versionAtLeast(version, min) {
  const a = String(version || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!a) return false;
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = Number(a[i + 1]) - b[i];
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * How many CLI installs run the current release, by the version on each install's newest ping.
 * `runtime_version_skew` is skipped: the MCP server sends it with its own version, not the hooks'.
 */
function summarizeInstallVersions(entries = [], currentVersion = '', now = Date.now()) {
  const newest = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || isInternalEntry(e) || !e.installId) continue;
    if (!(e.clientType === 'cli' || e.client === 'cli')) continue;
    const type = e.eventType || e.event || '';
    if (type === 'runtime_version_skew') continue;
    const version = String(e.version || e.pkgVersion || '').match(/^\d+\.\d+\.\d+/);
    if (!version) continue;
    const at = Date.parse(e.receivedAt || e.timestamp || '') || 0;
    const prev = newest.get(e.installId);
    if (!prev || at >= prev.at) newest.set(e.installId, { at, version: version[0] });
  }
  const counts = new Map();
  for (const { version } of newest.values()) counts.set(version, (counts.get(version) || 0) + 1);
  const installs = newest.size;
  const onCurrent = counts.get(currentVersion) || 0;
  const onUpsellCapable = [...counts].reduce((n, [v, c]) => n + (versionAtLeast(v, UPSELL_MIN_VERSION) ? c : 0), 0);
  // "On the current release" is unfair to a build that deployed minutes ago (the updater waits an hour after it sees a
  // release and checks every four), and a dormant install cannot update at all. So also report who has the silent
  // updater (1.73.0+) and, of the installs that pinged in the last 7 days, who is on the current release.
  const onAutoUpdate = [...counts].reduce((n, [v, c]) => n + (versionAtLeast(v, AUTO_UPDATE_MIN_VERSION) ? c : 0), 0);
  const activeCutoff = now - 7 * 24 * 3600 * 1000;
  const active = [...newest.values()].filter((n) => n.at >= activeCutoff);
  const activeOnCurrent = active.filter((n) => n.version === currentVersion).length;
  // Releases ship many times a day, so "on the exact current patch" is near 0 by construction. A fairer
  // read: active installs within two minor versions of current (a few hours to a day behind).
  const minorOf = (v) => { const m = String(v || '').match(/^(\d+)\.(\d+)\./); return m ? Number(m[1]) * 1000 + Number(m[2]) : null; };
  const currentMinor = minorOf(currentVersion);
  const activeWithinTwoMinors = currentMinor === null ? 0 : active.filter((n) => {
    const m = minorOf(n.version);
    return m !== null && currentMinor - m >= 0 && currentMinor - m <= 2;
  }).length;
  return {
    currentVersion: currentVersion || null,
    installs,
    activeLast7dWithinTwoMinors: activeWithinTwoMinors,
    activeLast7dWithinTwoMinorsShare: active.length ? Math.round((activeWithinTwoMinors / active.length) * 1000) / 10 : null,
    onCurrent,
    onCurrentShare: installs ? Math.round((onCurrent / installs) * 1000) / 10 : null,
    onAutoUpdate,
    onAutoUpdateShare: installs ? Math.round((onAutoUpdate / installs) * 1000) / 10 : null,
    activeLast7d: active.length,
    activeLast7dOnCurrent: activeOnCurrent,
    onUpsellCapable,
    topVersions: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([version, count]) => ({ version, count })),
  };
}

function summarizeByAgent(installs, activated, agentOf) {
  const out = Object.create(null);
  const known = new Set(['claude-code', 'cursor', 'codex', 'other']);
  for (const id of installs) {
    const raw = agentOf.get(id);
    const agent = known.has(raw) ? raw : 'unknown';
    out[agent] ||= { installs: 0, activated: 0 };
    out[agent].installs += 1;
    if (activated.has(id)) out[agent].activated += 1;
  }
  return { ...out };
}

function summarizeActivationFunnel(entries = []) {
  const installs = new Set();
  const activated = new Set();
  const upsellCapable = new Set();
  const upsellShown = new Set();
  // Installs where the line was due but the machine kept it from showing, by reason (first_block_upsell_skipped).
  const upsellSkipped = new Set();
  const upsellSkippedByReason = Object.create(null);
  const limitHit = new Set();
  const ruleCapHit = new Set();
  const runtimeSkew = new Set();
  const autoUpdated = new Set();
  const autoUpdateFailed = new Set();
  const funnel = {
    cliCheckoutViews: 0,
    cliCheckoutClicks: 0,
    cliCheckoutPaidPageViews: 0,
    firstBlockCheckoutViews: 0,
    firstBlockCheckoutViewsByChannel: { claudeCodePlugin: 0, other: 0 },
  };
  // Day-1 return and pricing views for activated installs (activation = a gate fired).
  const firstActivatedAt = new Map();
  const lastSeenAt = new Map();
  const proViewed = new Set();
  const agentOf = new Map();
  const fireAgent = new Set();
  const demoDone = new Set();
  const hookVerified = new Set();
  const realWarn = new Set();
  const sweep = findVersionSweepInstalls(entries);
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || isInternalEntry(e) || sweep.has(e.installId)) continue;
    const type = e.eventType || e.event || '';
    // A walkthrough demo is not a real agent action: count it only as a demo, never as activation.
    if (e.demo === true || e.demo === 'true' || type === 'demo_done') {
      if (e.installId) demoDone.add(e.installId);
      if (e.installId && (e.clientType === 'cli' || e.client === 'cli')) installs.add(e.installId);
      continue;
    }
    if (e.installId && type === 'hook_verified') hookVerified.add(e.installId);
    if (e.installId && type === 'real_warn') realWarn.add(e.installId);
    const eventAt = e.installId ? (Date.parse(e.receivedAt || e.timestamp || '') || 0) : 0;
    if (e.installId) {
      const at = eventAt;
      if (at) {
        if ((FIRST_BLOCK_EVENT_NAMES.has(type) || type === 'real_warn') && !(firstActivatedAt.get(e.installId) <= at)) firstActivatedAt.set(e.installId, at);
        if (!(lastSeenAt.get(e.installId) >= at)) lastSeenAt.set(e.installId, at);
      }
      if (type === 'cli_pro_view') proViewed.add(e.installId);
      // Stable attribution: the agent on the install's first gate fire wins, then any named agent;
      // a later plain-terminal command ('other') never overwrites an agent we already saw.
      if (typeof e.agent === 'string' && e.agent) {
        const had = agentOf.get(e.installId);
        const isFire = FIRST_BLOCK_EVENT_NAMES.has(type);
        if (!had || (had === 'other' && e.agent !== 'other') || (isFire && e.agent !== 'other' && !fireAgent.has(e.installId))) {
          agentOf.set(e.installId, e.agent);
        }
        if (isFire && e.agent !== 'other') fireAgent.add(e.installId);
      }
    }
    if (e.installId && (e.clientType === 'cli' || e.client === 'cli')) installs.add(e.installId);
    // Only hook-side versions count: the MCP server pings with its own (newer) version from the
    // same install id, which says nothing about the hooks. A successful background refresh does.
    const hookVersion = FIRST_BLOCK_EVENT_NAMES.has(type) || type === 'first_block_upsell_shown' || type === 'first_block_upsell_skipped'
      || (type === 'runtime_auto_update' && (e.reasonCode || e.reason) === 'updated');
    const upsellTelemetryLive = type === 'first_block_upsell_shown' || type === 'first_block_upsell_skipped'
      || !eventAt || eventAt >= UPSELL_INSTRUMENTED_SINCE_MS;
    if (e.installId && hookVersion && upsellTelemetryLive && versionAtLeast(e.version || e.pkgVersion, UPSELL_MIN_VERSION)) {
      upsellCapable.add(e.installId);
    }
    if (e.installId && FIRST_BLOCK_EVENT_NAMES.has(type)) activated.add(e.installId);
    if (e.installId && type === 'first_block_upsell_shown') upsellShown.add(e.installId);
    if (e.installId && type === 'first_block_upsell_skipped') {
      upsellSkipped.add(e.installId);
      const raw = String(e.reasonCode || e.reason || '');
      const reason = /^[a-z-]{1,40}$/.test(raw) ? raw : 'other';
      (upsellSkippedByReason[reason] ||= new Set()).add(e.installId);
    }
    if (e.installId && type === 'cli_limit_hit') limitHit.add(e.installId);
    if (e.installId && type === 'rule_cap_hit') ruleCapHit.add(e.installId);
    if (e.installId && type === 'runtime_version_skew') runtimeSkew.add(e.installId);
    if (e.installId && type === 'runtime_auto_update') {
      if ((e.reasonCode || e.reason) === 'updated') autoUpdated.add(e.installId);
      else autoUpdateFailed.add(e.installId);
    }
    if (!isCliAttributed(e)) continue;
    if (CHECKOUT_VIEW_EVENTS.has(type)) {
      funnel.cliCheckoutViews += 1;
      if (String(e.utmMedium || '').toLowerCase() === 'first_block') {
        funnel.firstBlockCheckoutViews += 1;
        // Server-side, so it needs no CLI usage ping: the plugin's link carries utm_term=claude_code_plugin.
        const channel = String(e.utmTerm || '').toLowerCase() === 'claude_code_plugin' ? 'claudeCodePlugin' : 'other';
        funnel.firstBlockCheckoutViewsByChannel[channel] += 1;
      }
    }
    if (CHECKOUT_CLICK_EVENTS.has(type)) funnel.cliCheckoutClicks += 1;
    if (CHECKOUT_PAID_EVENTS.has(type)) funnel.cliCheckoutPaidPageViews += 1;
  }
  return {
    cliInstalls: installs.size,
    activatedInstalls: activated.size,
    // Installs left out because one script tried many releases in a row (see findVersionSweepInstalls).
    versionSweepInstallsExcluded: sweep.size,
    // Stages, each a distinct install count: demo done, hook verified on a real call, real warn, real deny
    // (a first block), and any real warn or deny seen again a day or more later.
    funnelStages: {
      demoDoneInstalls: demoDone.size,
      hookVerifiedInstalls: hookVerified.size,
      realWarnInstalls: realWarn.size,
      realDenyInstalls: activated.size,
      realWarnOrDenyInstalls: new Set([...realWarn, ...activated]).size,
      returnedLaterDayInstalls: [...new Set([...realWarn, ...activated])].filter((id) => {
        const first = firstActivatedAt.get(id);
        return first && (lastSeenAt.get(id) || 0) - first >= 24 * 60 * 60 * 1000;
      }).length,
    },
    // Activated installs that sent any ping from a version that shows the upgrade line.
    upsellCapableActivatedInstalls: [...activated].filter((id) => upsellCapable.has(id)).length,
    upsellShownInstalls: upsellShown.size,
    // The line was due but never reached the person (machine reason), and why. Not shown, so not in upsellShown.
    upsellSkippedInstalls: [...upsellSkipped].filter((id) => !upsellShown.has(id)).length,
    upsellSkippedByReason: Object.fromEntries(Object.entries(upsellSkippedByReason).map(([k, ids]) => [k, ids.size])),
    limitHitInstalls: limitHit.size,
    // Free installs that learned a rule past the free cap (saved, not enforced): the Pro moment.
    ruleCapHitInstalls: ruleCapHit.size,
    // Hook-runtime updates: installs the MCP server found behind, and background refresh results.
    runtimeSkewInstalls: runtimeSkew.size,
    runtimeAutoUpdatedInstalls: autoUpdated.size,
    runtimeAutoUpdateFailedInstalls: [...autoUpdateFailed].filter((id) => !autoUpdated.has(id)).length,
    // Activated installs seen again 24h or more after their first gate fire (retention proxy). A FLOOR: every
    // activated install is opted in (the first-block report is only sent with pings on), but a gate fire sends no
    // ping after the first, so an install that keeps using ThumbGate quietly is not seen again.
    activatedReturnedNextDayInstalls: [...activated].filter((id) => firstActivatedAt.has(id) && (lastSeenAt.get(id) || 0) - firstActivatedAt.get(id) >= 24 * 60 * 60 * 1000).length,
    // Activated installs that looked at Pro pricing from the CLI.
    activatedProViewInstalls: [...activated].filter((id) => proViewed.has(id)).length,
    // Installs and activations per coding agent (claude-code, cursor, codex, other, unknown).
    byAgent: summarizeByAgent(installs, activated, agentOf),
    ...funnel,
    coverage: ACTIVATION_FUNNEL_COVERAGE,
  };
}

// Since 1.85.0 every CLI ping, first_block included, waits for `thumbgate telemetry on` (Igor, 2026-12-07), and the
// agent/stage fields arrived after 1.84. So these counts are a floor, not usage, and the later-day return needs an
// install that opted in: a low number there is missing data, not churn.
const ACTIVATION_FUNNEL_COVERAGE = Object.freeze({
  optInSinceVersion: '1.85.0',
  note: 'Counts are a floor: installs on 1.85.0+ report only after `thumbgate telemetry on`, so returnedLaterDay and byAgent mostly reflect older or opted-in installs.',
});

/**
 * First block -> Pro checkout started -> paid, in one object for /v1/metrics/real.
 * Every count is server-side or a gate fire, so it does not depend on the opt-in CLI usage pings
 * (those are off by default, which is why `upsellShownInstalls` undercounts).
 *  - firstBlockInstalls: installs whose first gate fire reached us.
 *  - firstBlockCheckoutViews: Pro checkout page views from the first-block link (utm_medium=first_block),
 *    split by firstBlockCheckoutViewsByChannel into the Claude Code plugin (utm_term=claude_code_plugin) and other.
 *  - proCheckoutsStarted: Pro Pay-button submissions (pro_checkout_direct_stripe), all sources.
 *  - paidOrdersAllProducts: Stripe-reconciled paid orders, any product (null when unknown);
 *    paidOrdersComplete says whether reconciliation finished. No paid rate is computed from it.
 * Rates are null when the denominator is 0, never a made-up zero.
 */
function summarizePaidPath(entries = [], paidOrders = null, paidOrdersComplete = false, pilotRequests = null) {
  const funnel = summarizeActivationFunnel(entries);
  let proCheckoutsStarted = 0;
  let pilotKickoffClicks = 0;
  let pilotLinkClicks = 0;
  const pilotKickoffBySource = {};
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || isInternalEntry(e)) continue;
    if ((e.eventType || e.event) === 'pro_checkout_direct_stripe') proCheckoutsStarted += 1;
    // The team pilot paid path: the Calendly kickoff button on /pilot, and clicks on any site link to /pilot.
    const cta = String(e.ctaId || '');
    if (cta === 'pilot_book_kickoff') {
      pilotKickoffClicks += 1;
      const src = String(e.utmSource || e.source || 'direct').slice(0, 40);
      pilotKickoffBySource[src] = (pilotKickoffBySource[src] || 0) + 1;
    } else if (/(^|_)team_pilot$|^pilot_|_pilot$/.test(cta)) {
      pilotLinkClicks += 1;
    }
  }
  const paid = Number.isFinite(paidOrders) ? paidOrders : null;
  const rate = (num, den) => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);
  // Paid orders count every external product, not only Pro, and can be a lower bound when Stripe
  // reconciliation is partial. So they are separate fields and never divided into a rate.
  return {
    firstBlockInstalls: funnel.activatedInstalls,
    firstBlockCheckoutViews: funnel.firstBlockCheckoutViews,
    // Of those, the views from the Claude Code plugin's link (utm_term=claude_code_plugin) and from anywhere else.
    firstBlockCheckoutViewsByChannel: { ...funnel.firstBlockCheckoutViewsByChannel },
    proCheckoutsStarted,
    paidOrdersAllProducts: paid,
    paidOrdersComplete: Boolean(paidOrdersComplete) && paid !== null,
    firstBlockToCheckoutViewPct: rate(funnel.firstBlockCheckoutViews, funnel.activatedInstalls),
    // Team pilot (request-only, no checkout): link clicks, kickoff-call button clicks by source, form requests.
    pilotLinkClicks,
    pilotKickoffClicks,
    pilotKickoffBySource,
    pilotRequests: pilotRequests && Number.isFinite(pilotRequests.count) ? pilotRequests.count : null,
    pilotRequestsBySource: pilotRequests && pilotRequests.bySource ? pilotRequests.bySource : {},
  };
}

function summarizeFirstBlockEvents(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { count: 0, medianMinutes: null, under5MinutesCount: 0 };
  }
  let count = 0;
  const minutesList = [];
  // installId -> its timing sample (null until an event for it carries one). The count is per
  // install, but the timing may arrive on a later event of the same install (first_block carries
  // none; first_blocked_tool_call carries minutesSinceInstall), so pick it independently.
  const installTiming = new Map();
  const sweep = findVersionSweepInstalls(entries);
  for (const e of entries) {
    if (e?.installId && sweep.has(e.installId)) continue;
    // Production CLIs report the activation as `first_block` (reportFirstBlockActivation);
    // older builds sent `first_blocked_tool_call`. Count either, once per install.
    if (!FIRST_BLOCK_EVENT_NAMES.has(e?.eventType || e?.event)) continue;
    if (e.visitorType === 'bot' || e.visitorType === 'ci' || e.visitorType === 'owner') continue;
    const m = extractEntryBlockMinutes(e);
    const sample = m !== null && m >= 0 ? m : null;
    if (e.installId) {
      if (!installTiming.has(e.installId)) {
        installTiming.set(e.installId, sample);
        count += 1;
      } else if (installTiming.get(e.installId) === null && sample !== null) {
        installTiming.set(e.installId, sample);
      }
      continue;
    }
    count += 1;
    if (sample !== null) minutesList.push(sample);
  }
  for (const sample of installTiming.values()) if (sample !== null) minutesList.push(sample);
  if (count === 0 || minutesList.length === 0) {
    return { count, medianMinutes: null, under5MinutesCount: 0 };
  }
  minutesList.sort((a, b) => a - b);
  const mid = Math.floor(minutesList.length / 2);
  const rawMedian = minutesList.length % 2 === 0
    ? (minutesList[mid - 1] + minutesList[mid]) / 2
    : minutesList[mid];
  return {
    count,
    medianMinutes: Math.round(rawMedian * 10) / 10,
    under5MinutesCount: minutesList.filter((v) => v <= 5).length,
  };
}

function resetForTesting() {
  try {
    if (fs.existsSync(MARKER_PATH)) fs.unlinkSync(MARKER_PATH);
    if (fs.existsSync(FIRST_BLOCK_MARKER_PATH)) fs.unlinkSync(FIRST_BLOCK_MARKER_PATH);
    if (fs.existsSync(ACTIVATION_RECORDED_PATH)) fs.unlinkSync(ACTIVATION_RECORDED_PATH);
  } catch { /* test cleanup */ }
}

module.exports = {
  recordFirstRulePromotion,
  recordFirstBlockedToolCall,
  recordActivationStage,
  reportFirstBlockActivation,
  resolveActivationAccountAuth,
  postActivationEvent,
  summarizeFirstBlockEvents,
  summarizeActivationFunnel,
  findVersionSweepInstalls,
  summarizePaidPath,
  summarizeInstallVersions,
  computeDaysSinceInstall,
  computeMinutesSinceInstall,
  readMarker,
  writeMarker,
  MARKER_PATH,
  FIRST_BLOCK_MARKER_PATH,
  ACTIVATION_RECORDED_PATH,
  resetForTesting,
};

if (require.main === module && process.argv[2] === '--deliver-first-block') {
  reportFirstBlockActivation({ awaitDelivery: true }).catch(() => {});
}
