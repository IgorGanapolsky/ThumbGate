#!/usr/bin/env node
'use strict';

// Background refresh of the hook runtime (~/.thumbgate/runtime).
//
// Hooks run the cached runtime and never upgrade it on their own, and installs wired before 1.40.15
// stay pinned to their first version forever. The MCP server is usually started as thumbgate@latest,
// so it is the one process that knows a newer build exists. When it sees the hooks behind, it starts
// this script as a detached child that installs the MCP server's own version into a staging folder
// and swaps it in. The MCP server never waits for it, and its stdio stays untouched.
//
// Igor approved the background update on 2026-11-25. Opt out with THUMBGATE_NO_AUTO_UPDATE=1,
// THUMBGATE_AUTO_UPDATE=0, or {"autoUpdate": false} in ~/.thumbgate/config.json.
//
// Silent self-update (2026-12-02, docs/decisions/2026-12-02-silent-self-update.md):
// - hooks ask npm every 4h (was 24h), from every install path that has a runtime, never on the hot path;
// - a version installs only after this machine has seen it as `latest` for an hour (local cooldown),
//   only with npm provenance, and never when deprecated (`npm deprecate` is the fleet kill switch:
//   a runtime on a deprecated version rolls back to `latest`);
// - the staged install must pass a self-test (version + a real gate-check in a throwaway HOME)
//   before the swap and again after it; a failed post-swap test restores the previous runtime,
//   which is kept at runtime.prev;
// - when npm's `latest` is not ahead of the runtime, the GitHub release channel is a second source (scripts/channel-update.js,
//   same cooldown, self-test and rollback; checksum-checked, no npm provenance; THUMBGATE_UPDATE_CHANNEL=0 opts out);
// - after an update the next session start prints one line: "ThumbGate updated to vX (was vY)."

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { runtimeDir, readRuntimeVersion, isOlder } = require('./check-update');
const { isOfflineMode } = require('./airgap-mode');
const channelUpdate = require('./channel-update');

const STATE_FILE = 'runtime-auto-update.json';
const RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
// How often hooks ask npm for `latest`. Releases ship several times a day; 4h keeps users close
// without a network call per session (Chrome checks about every 5h).
const LATEST_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
// While a seen release is cooling down, check again sooner so it lands about an hour after it was seen.
const PENDING_RECHECK_MS = 60 * 60 * 1000;
// Install a version only after this machine has seen it as `latest` for this long (pnpm's
// minimumReleaseAge idea, kept short because every ThumbGate release also needs npm provenance).
const DEFAULT_MIN_RELEASE_AGE_MS = 60 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const SELF_TEST_TIMEOUT_MS = 60 * 1000;
const NOTICE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const PREV_SUFFIX = '.prev';

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || require('os').homedir();
}

/** 'opted-out' | 'ci' | null. Env first, then {"autoUpdate": false} in ~/.thumbgate/config.json. */
function autoUpdateDisabledReason(env = process.env) {
  if (isOfflineMode(env)) return 'opted-out';
  if (env.THUMBGATE_NO_AUTO_UPDATE === '1' || env.THUMBGATE_AUTO_UPDATE === '0') return 'opted-out';
  if (env.CI === 'true' || env.CI === '1') return 'ci';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(homeDir(env), '.thumbgate', 'config.json'), 'utf8'));
    if (cfg && cfg.autoUpdate === false) return 'opted-out';
  } catch { /* no config: on by default */ }
  return null;
}

function minReleaseAgeMs(env = process.env) {
  const raw = env.THUMBGATE_UPDATE_MIN_AGE_MINUTES;
  if (raw === undefined || raw === '') return DEFAULT_MIN_RELEASE_AGE_MS;
  const minutes = Number(raw);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60 * 1000 : DEFAULT_MIN_RELEASE_AGE_MS;
}

function stateFile(env = process.env) {
  return path.join(path.dirname(runtimeDir(env)), STATE_FILE);
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** Why a background update should not start, or null when it may. */
function skipReason({ skew, env = process.env, now = Date.now(), file, force = false }) {
  if (!skew || !skew.skewed) return 'not-skewed';
  const disabled = autoUpdateDisabledReason(env);
  if (disabled) return disabled;
  if (!VERSION_RE.test(String(skew.currentVersion || ''))) return 'bad-version';
  if (skew.runtimeVersion && !isOlder(skew.runtimeVersion, skew.currentVersion)) return 'not-older';
  const last = readState(file);
  // `init` asks for a refresh on purpose, so it ignores the 24h wait (never a refresh still running).
  if (force && !refreshInProgress(last, now)) return null;
  // The 24h wait guards against retrying a failure. A finished, successful attempt to an older target
  // must not hold back a newer release the same day.
  if (last.ok === true && VERSION_RE.test(String(last.to || '')) && isOlder(last.to, skew.currentVersion)) return null;
  if (now - (Number(last.startedAt) || 0) < RETRY_INTERVAL_MS) return 'recently-tried';
  return null;
}

/**
 * Start a detached refresh of the hook runtime to `skew.currentVersion`. Never throws, never blocks.
 * At most one attempt per machine per 24h. `spawnFn` is for tests; without it nothing runs under
 * the node test runner.
 * @returns {{ started: boolean, reason?: string }}
 */
function scheduleRuntimeAutoUpdate({ skew, env = process.env, now = Date.now(), dir, spawnFn, nodePath = process.execPath, force = false } = {}) {
  try {
    const target = dir || runtimeDir(env);
    const file = path.join(path.dirname(target), STATE_FILE);
    const reason = skipReason({ skew, env, now, file, force });
    if (reason) return { started: false, reason };
    if (!spawnFn && (env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT)) return { started: false, reason: 'test' };
    // Written before the spawn, so it doubles as the lock against parallel MCP servers.
    if (!writeState(file, { startedAt: now, from: skew.runtimeVersion || null, to: skew.currentVersion })) {
      return { started: false, reason: 'state-unwritable' };
    }
    const child = (spawnFn || spawn)(nodePath, [__filename, '--child', target, skew.currentVersion, skew.source || ''], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { started: true };
  } catch {
    return { started: false, reason: 'spawn-failed' };
  }
}

/**
 * `thumbgate init` on a newer package than the cached runtime: refresh the runtime to the running
 * package's version (detached, so init stays fast). A missing runtime is left to the shim's first run.
 * @returns {{ started: boolean, reason?: string }}
 */
function refreshRuntimeOnInit({ packageVersion, env = process.env, now = Date.now(), dir, spawnFn, nodePath } = {}) {
  try {
    const target = dir || runtimeDir(env);
    const runtimeVersion = readRuntimeVersion(target);
    if (!runtimeVersion) return { started: false, reason: 'no-runtime' };
    if (!VERSION_RE.test(String(packageVersion || ''))) return { started: false, reason: 'bad-version' };
    if (!isOlder(runtimeVersion, packageVersion)) return { started: false, reason: 'current' };
    return scheduleRuntimeAutoUpdate({
      skew: { skewed: true, runtimeVersion, currentVersion: packageVersion, source: 'init' },
      env, now, dir: target, spawnFn, nodePath, force: true,
    });
  } catch {
    return { started: false, reason: 'spawn-failed' };
  }
}

// True when this file is the copy inside the hook runtime.
function runningFromRuntime(dir, self = __filename) {
  const root = path.resolve(dir) + path.sep;
  return path.resolve(self).startsWith(root);
}

// A git checkout of ThumbGate (dogfooding, tests) must never trigger an update of anything.
function runningFromSourceCheckout(self = __filename) {
  try { return fs.existsSync(path.join(path.dirname(path.dirname(self)), '.git')); } catch { return false; }
}

function runtimeCliPath(dir) {
  return path.join(dir, 'node_modules', 'thumbgate', 'bin', 'cli.js');
}

/**
 * Hook-side update check, so every install keeps up with npm even when no MCP server started from
 * @latest is around to notice. Called from gate-check and session-start of any install that has a
 * hook runtime: the runtime itself, and global, npx-cached or marketplace-plugin copies (which hand
 * off to the runtime when it is newer, see runtime-delegate.js). Costs one small file read; at most
 * once per 4h (1h while a seen release cools down) it starts a detached child that asks npm for
 * `latest`. Never throws, never blocks.
 * @returns {{ started: boolean, reason?: string }}
 */
function scheduleLatestCheck({ env = process.env, now = Date.now(), dir, spawnFn, nodePath = process.execPath, self = __filename } = {}) {
  try {
    const target = dir || runtimeDir(env);
    const disabled = autoUpdateDisabledReason(env);
    if (disabled) return { started: false, reason: disabled };
    if (!runningFromRuntime(target, self)) {
      if (runningFromSourceCheckout(self) || !fs.existsSync(runtimeCliPath(target))) return { started: false, reason: 'not-runtime' };
    }
    if (!spawnFn && (env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT)) return { started: false, reason: 'test' };
    const file = path.join(path.dirname(target), STATE_FILE);
    const state = readState(file);
    const ours = readRuntimeVersion(target);
    const channelPending = Boolean(ours && state.channelSeen && Object.keys(state.channelSeen).some((v) => VERSION_RE.test(v) && isOlder(ours, v)));
    const pending = (state.seen && Object.keys(state.seen).length > 0) || channelPending;
    const interval = pending ? Math.min(PENDING_RECHECK_MS, LATEST_CHECK_INTERVAL_MS) : LATEST_CHECK_INTERVAL_MS;
    if (now - (Number(state.latestCheckedAt) || 0) < interval) return { started: false, reason: 'recently-checked' };
    if (!writeState(file, { ...state, latestCheckedAt: now })) return { started: false, reason: 'state-unwritable' };
    const child = (spawnFn || spawn)(nodePath, [self, '--check-latest', target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { started: true };
  } catch {
    return { started: false, reason: 'spawn-failed' };
  }
}

function npmArgsRunner(args, opts) {
  if (process.platform === 'win32') {
    // npm.cmd needs cmd.exe; run npm-cli.js with node instead (same as check-update npmRunner).
    const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return execFileSync(process.execPath, [cli, ...args], opts);
  }
  return execFileSync('npm', args, opts);
}

/**
 * What npm says about one version spec ('latest' or 'x.y.z'), through the user's own npm config
 * (registry mirror, proxy, auth). Throws when npm can't answer.
 * @returns {{ version: string, deprecated: boolean, provenance: boolean }}
 */
function defaultLookup(spec) {
  const out = npmArgsRunner(['view', `thumbgate@${spec}`, 'version', 'deprecated', 'dist.attestations.provenance.predicateType', '--json', '--loglevel=error'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30 * 1000, windowsHide: true,
  });
  return parseLookup(out);
}

/**
 * Quiet version read: one conditional GET of npm's public `latest` document (ETag kept in the state file), no npm
 * child, no install lookups. Returns { unchanged: true } only when the registry answered 304 (or the same ETag),
 * the runtime already is the version we last saw as latest, and no newer release is cooling down. Any other
 * outcome (error, new ETag, pending release) returns { unchanged: false, etag } so the caller does the full check.
 */
function quietLatestProbe(file, current, { get = https.get, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const state = readState(file);
    const pending = state.seen && Object.keys(state.seen).length > 0;
    const headers = { 'user-agent': 'thumbgate-updater', accept: 'application/json' };
    if (state.latestEtag) headers['if-none-match'] = state.latestEtag;
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = get('https://registry.npmjs.org/thumbgate/latest', { headers, timeout: timeoutMs }, (res) => {
        const etag = res.headers && res.headers.etag ? String(res.headers.etag) : null;
        if (res.statusCode === 304) {
          finish({ unchanged: Boolean(!pending && state.latestEtag && current && current === state.latestVersion), etag: state.latestEtag });
          if (res.resume) res.resume();
          return;
        }
        // 200: read the public version so the caller can bind this ETag to it (a lagging npm mirror must not match).
        let body = '';
        if (res.setEncoding) res.setEncoding('utf8');
        if (res.on) res.on('data', (c) => { if (body.length < 65536) body += c; });
        const end = () => {
          let version = null;
          try { version = JSON.parse(body).version || null; } catch { /* unparsable: no binding */ }
          finish({ unchanged: false, etag, version });
        };
        if (res.on) { res.on('end', end); res.on('error', () => finish({ unchanged: false })); } else end();
      });
      req.on('timeout', () => { try { req.destroy(); } catch { /* gone */ } finish({ unchanged: false }); });
      req.on('error', () => finish({ unchanged: false }));
    } catch { finish({ unchanged: false }); }
  });
}

/**
 * When npm published `version` (ms epoch), or 0 when npm can't say. The cooldown counts from here, so a machine that
 * checks hours after a release installs it at once instead of waiting a fresh hour (field report, 7 Dec 2026).
 */
function defaultPublishedAt(version) {
  try {
    const out = npmArgsRunner(['view', 'thumbgate', `time[${version}]`, '--json', '--loglevel=error'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30 * 1000, windowsHide: true,
    });
    const at = Date.parse(JSON.parse(String(out).trim()));
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch { return 0; }
}

function parseLookup(out) {
  const text = String(out || '').trim();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (typeof data === 'string') return { version: data, deprecated: false, provenance: false };
  if (!data || typeof data !== 'object' || data.error) throw new Error('lookup-failed');
  return {
    version: String(data.version || ''),
    deprecated: Boolean(data.deprecated),
    provenance: Boolean(data['dist.attestations.provenance.predicateType']),
  };
}

/** True while a refresh started from either path has not finished and has not yet timed out. */
function refreshInProgress(state, now = Date.now()) {
  const started = Number(state && state.startedAt) || 0;
  const finished = Number(state && state.finishedAt) || 0;
  return started > 0 && finished < started && now - started < INSTALL_TIMEOUT_MS * 2;
}

function newestFirst(a, b) {
  if (a === b) return 0;
  return isOlder(a, b) ? 1 : -1;
}

/**
 * npm's `latest` is not ahead of the runtime: look at the GitHub release channel. A channel version newer than both
 * the runtime and npm's `latest` installs after the same local cooldown (counted from first sight, since the channel
 * carries no publish time), through the same staged install, self-test and rollback. Never deprecated-checked on npm
 * (the channel has no `npm deprecate`); a bad channel version is withdrawn by moving latest.txt back.
 */
async function viaChannel(dir, file, current, latest, askChannel, { now, env, minAgeMs, refresh, askSha }) {
  const none = { updated: false, reason: 'current' };
  if (!askChannel) return none;
  let offer = null;
  try { offer = await askChannel(); } catch { return none; }
  if (!offer || !VERSION_RE.test(String(offer.version)) || !/^[0-9a-f]{64}$/.test(String(offer.sha256))) return none;
  if (!isOlder(current, offer.version) || !isOlder(latest, offer.version)) return none;
  const state = readState(file);
  const seen = {};
  for (const [v, at] of Object.entries(state.channelSeen || {})) {
    if (VERSION_RE.test(v) && isOlder(current, v) && isOlder(latest, v) && Number(at) > 0) seen[v] = Number(at);
  }
  if (!seen[offer.version]) seen[offer.version] = now;
  const age = minAgeMs === undefined ? minReleaseAgeMs(env) : minAgeMs;
  const kept = Object.keys(seen).sort(newestFirst).slice(0, 10);
  writeState(file, { ...state, channelSeen: Object.fromEntries(kept.map((v) => [v, seen[v]])) });
  // The newest version that has waited out the cooldown installs, so a release train cannot restart the wait forever.
  // An older matured version needs its own checksum; a withdrawn one has no assets left and simply fails to download.
  const ready = Object.keys(seen).filter((v) => now - seen[v] >= age).sort(newestFirst);
  if (!ready.length) return { updated: false, reason: 'cooling-down', pending: offer.version, source: 'channel' };
  const target = ready[0];
  let sha = offer.sha256;
  if (target !== offer.version) {
    try { sha = askSha ? await askSha(target) : null; } catch { sha = null; }
    if (!/^[0-9a-f]{64}$/.test(String(sha || ''))) return { updated: false, reason: 'cooling-down', pending: offer.version, source: 'channel' };
  }
  const last = readState(file);
  if (refreshInProgress(last, now)) return { updated: false, reason: 'refresh-in-progress' };
  if (!writeState(file, { ...last, startedAt: now, finishedAt: 0, from: current, to: target })) return { updated: false, reason: 'state-unwritable' };
  await refresh([dir, target, 'channel', `--channel=${sha}`]);
  return { updated: true, from: current, to: target, source: 'channel' };
}

/**
 * Child side of scheduleLatestCheck. Picks what to install and hands it to `refresh`:
 * - `latest` newer than the runtime, with npm provenance and not deprecated, once this machine has
 *   seen it for the minimum release age (the newest such version wins, so a fast release train
 *   can't starve the cooldown);
 * - or, when the runtime's own version was deprecated, `latest` right away even if older (rollback).
 * `latestVersion` (string-returning) is the older test seam; `lookup` returns {version, deprecated, provenance}.
 */
async function checkLatest(dir, { latestVersion, lookup, refresh = runChild, now = Date.now(), env = process.env, minAgeMs, probe, publishedAt, channel, channelSha } = {}) {
  // The shim and older runtimes start this child directly, so the off switches are enforced here too.
  if (autoUpdateDisabledReason(env) === 'opted-out') return { updated: false, reason: 'opted-out' };
  const look = lookup || (latestVersion
    ? (spec) => (spec === 'latest' ? { version: latestVersion(), deprecated: false, provenance: true } : { version: spec, deprecated: false, provenance: true })
    : defaultLookup);
  const file = path.join(path.dirname(dir), STATE_FILE);
  // The GitHub release channel is a second source, asked only when npm is not ahead of the runtime. Tests that inject
  // `lookup` or `latestVersion` stay off the network unless they pass `channel`.
  const askChannel = channel !== undefined ? channel : ((lookup || latestVersion || probe) ? null : () => channelUpdate.channelLatest({ env }));
  const askSha = channelSha !== undefined ? channelSha : ((lookup || latestVersion || probe) ? null : (v) => channelUpdate.channelSha(v, { env }));
  // Quiet path: when the runtime is already on the version we last saw as latest and the registry says that document
  // has not changed, stop here. No npm child process starts for a public version read (field report, 7 Dec 2026).
  let etag = null;
  let publicVersion = null;
  if (probe || (!lookup && !latestVersion)) {
    const quiet = await (probe || quietLatestProbe)(file, readRuntimeVersion(dir));
    if (quiet && quiet.unchanged) {
      writeState(file, { ...readState(file), latestSeenAt: now });
      // npm's `latest` is still what this runtime runs, so only the release channel can offer something newer.
      const ours = readRuntimeVersion(dir);
      // A deprecated npm `latest` is the kill switch; the full lookup recorded it, so the quiet path honours it too.
      if (ours && askChannel && !readState(file).latestDeprecated) {
        const viaOther = await viaChannel(dir, file, ours, ours, askChannel, { now, env, minAgeMs, refresh, askSha });
        if (viaOther.reason !== 'current') return viaOther;
      }
      return { updated: false, reason: 'unchanged' };
    }
    etag = quiet && quiet.etag ? quiet.etag : null;
    publicVersion = quiet && quiet.version ? quiet.version : null;
  }
  let info;
  try { info = look('latest'); } catch { return { updated: false, reason: 'lookup-failed' }; }
  const latest = info && info.version;
  if (!VERSION_RE.test(String(latest || ''))) return { updated: false, reason: 'bad-version' };
  // Remember npm's answer so the status line can say "→ x.y.z available" without a network call.
  writeState(file, { ...readState(file), latestVersion: latest, latestSeenAt: now, latestDeprecated: Boolean(info.deprecated), ...(etag && publicVersion === latest ? { latestEtag: etag } : { latestEtag: null }) });
  const current = readRuntimeVersion(dir);
  if (!current) return { updated: false, reason: 'current' };

  let target = null;
  let rollback = false;
  if (!isOlder(current, latest)) {
    if (info.deprecated) return { updated: false, reason: 'current' };
    if (current === latest) return viaChannel(dir, file, current, latest, askChannel, { now, env, minAgeMs, refresh, askSha });
    // The runtime is ahead of `latest`: only move back when its own version was pulled (deprecated).
    let mine = null;
    try { mine = look(current); } catch { /* offline: stay */ }
    if (!mine || !mine.deprecated) return viaChannel(dir, file, current, latest, askChannel, { now, env, minAgeMs, refresh, askSha });
    target = latest;
    rollback = true;
  } else {
    if (info.deprecated) return { updated: false, reason: 'latest-deprecated' };
    if (!info.provenance && env.THUMBGATE_UPDATE_ALLOW_UNSIGNED !== '1') return { updated: false, reason: 'no-provenance' };
    const state = readState(file);
    const seen = {};
    for (const [v, at] of Object.entries(state.seen || {})) {
      if (VERSION_RE.test(v) && isOlder(current, v) && Number(at) > 0) seen[v] = Number(at);
    }
    if (!seen[latest]) {
      // Count the cooldown from npm's publish time when it is known and in the past (never later than now).
      const lookupPublished = publishedAt || (lookup || latestVersion ? null : defaultPublishedAt);
      const published = lookupPublished ? Number(lookupPublished(latest)) : 0;
      seen[latest] = published > 0 && published < now ? published : now;
    }
    const age = minAgeMs === undefined ? minReleaseAgeMs(env) : minAgeMs;
    const ready = Object.keys(seen).filter((v) => now - seen[v] >= age).sort(newestFirst);
    const kept = Object.keys(seen).sort(newestFirst).slice(0, 10);
    writeState(file, { ...state, seen: Object.fromEntries(kept.map((v) => [v, seen[v]])) });
    if (!ready.length) return { updated: false, reason: 'cooling-down', pending: latest };
    target = ready[0];
    if (target !== latest) {
      // An older candidate was checked when it was `latest`; make sure it was not pulled since.
      let again = null;
      try { again = look(target); } catch { return { updated: false, reason: 'lookup-failed' }; }
      if (!again || again.deprecated) return { updated: false, reason: 'latest-deprecated' };
    }
  }

  // Same lock the MCP path uses: skip while another refresh is still running, then take it.
  const last = readState(file);
  if (refreshInProgress(last, now)) return { updated: false, reason: 'refresh-in-progress' };
  if (!writeState(file, { ...last, startedAt: now, finishedAt: 0, from: current, to: target })) return { updated: false, reason: 'state-unwritable' };
  await refresh(rollback ? [dir, target, 'rollback', '--allow-downgrade'] : [dir, target, 'hook']);
  return rollback ? { updated: true, from: current, to: target, rollback: true } : { updated: true, from: current, to: target };
}

// `--location=project --global=false`: a refresh started from `npm i -g` inherits npm_config_global=true
// (and npm_config_location=global on npm 9+), which would
// put the package under <prefix>/lib/node_modules instead of <prefix>/node_modules.
function defaultInstallArgs(prefix, version, { ignoreScripts = false, spec = null } = {}) {
  const args = ['install', '--prefix', prefix, '--location=project', '--global=false', '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'];
  if (ignoreScripts) args.push('--ignore-scripts');
  args.push(spec || `thumbgate@${version}`);
  return args;
}

// npm 12 refuses dependency install scripts that no allowScripts entry approves (EALLOWSCRIPTS under
// strict-allow-scripts), and some machines set ignore-scripts policies of their own. ThumbGate's hooks
// don't need any install script, so a second try skips them; the self-test decides if the result works.
function defaultInstall(prefix, version, runner = npmArgsRunner, spec = null) {
  const opts = { stdio: 'ignore', timeout: INSTALL_TIMEOUT_MS, windowsHide: true };
  try {
    runner(defaultInstallArgs(prefix, version, { spec }), opts);
  } catch {
    runner(defaultInstallArgs(prefix, version, { ignoreScripts: true, spec }), opts);
    // Skipping scripts leaves better-sqlite3 without its binary (onnxruntime-node ships its CPU binaries in the
    // package). Try to build it; if that is refused too, the native self-test decides.
    try {
      runner(['rebuild', 'better-sqlite3', '--prefix', prefix, '--location=project', '--global=false', '--ignore-scripts=false', '--loglevel=error'], opts);
    } catch { /* the self-test decides */ }
  }
}

/**
 * Native modules the gate path can load must load from the installed package: a module that does not resolve is
 * skipped (a release may drop it); one that resolves but fails to load fails the test.
 * @returns {{ ok: boolean, reason?: string }}
 */
function nativeSelfTest(pkgDir, { nodePath = process.execPath, env = process.env } = {}) {
  const script = [
    'const dir = process.argv[1];',
    'const root = require("path").resolve(dir, "..", "..");',
    // Only a copy inside this install counts; a stray one in a parent folder must not vouch for it.
    'const load = (name, use) => { let p; try { p = require.resolve(name, { paths: [dir] }); } catch (e) { if (e.code === "MODULE_NOT_FOUND") return; throw e; } if (!p.startsWith(root)) return; use(require(p)); };',
    'load("better-sqlite3", (D) => { const db = new D(":memory:"); db.prepare("select 1").get(); db.close(); });',
    'load("onnxruntime-node", () => {});',
  ].join('\n');
  const r = spawnSync(nodePath, ['-e', script, pkgDir], { cwd: pkgDir, env, encoding: 'utf8', timeout: SELF_TEST_TIMEOUT_MS, windowsHide: true });
  return r.status === 0 ? { ok: true } : { ok: false, reason: 'self-test-native' };
}

const CURSOR_SELF_TEST_TIMEOUT_MS = 8 * 1000;

const SELF_TEST_PAYLOAD = JSON.stringify({
  hook_event_name: 'PreToolUse',
  tool_name: 'Read',
  tool_input: { file_path: 'README.md' },
});

/**
 * Run the installed CLI the way a hook does, in a throwaway HOME so nothing real is touched:
 * `version` must print the expected version and a harmless gate-check must exit 0 with JSON.
 * @returns {{ ok: boolean, reason?: string }}
 */
function defaultSelfTest(dir, version, { nodePath = process.execPath, env = process.env, baselineDir = null } = {}) {
  const cli = runtimeCliPath(dir);
  if (!fs.existsSync(cli)) return { ok: false, reason: 'no-cli' };
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'thumbgate-selftest-'));
  const testEnv = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    THUMBGATE_NO_AUTO_UPDATE: '1',
    THUMBGATE_NO_DELEGATE: '1',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_SELF_IMPROVE: '0',
    THUMBGATE_FEEDBACK_DIR: path.join(home, 'feedback'),
    THUMBGATE_STATE_DIR: home,
  };
  const run = (args, input) => spawnSync(nodePath, [cli, ...args], {
    cwd: home, env: testEnv, input, encoding: 'utf8', timeout: SELF_TEST_TIMEOUT_MS, windowsHide: true,
  });
  try {
    const v = run(['version']);
    if (v.status !== 0 || String(v.stdout || '').trim().split('\n').pop().trim() !== version) return { ok: false, reason: 'self-test-version' };
    // Refuse only a regression: native modules that load in the runtime being replaced must load in the new one.
    // On a machine where they never built (scripts refused everywhere), the Cursor gate's fallback covers it and
    // updates must not freeze.
    const native = nativeSelfTest(path.dirname(path.dirname(cli)), { nodePath, env: testEnv });
    const baselineCli = baselineDir ? runtimeCliPath(baselineDir) : null;
    if (!native.ok && baselineCli && fs.existsSync(path.dirname(path.dirname(baselineCli)))
      && nativeSelfTest(path.dirname(path.dirname(baselineCli)), { nodePath, env: testEnv }).ok) return native;
    const g = run(['gate-check'], SELF_TEST_PAYLOAD);
    if (g.status !== 0) return { ok: false, reason: 'self-test-gate' };
    // gate-check reports its own crashes as valid JSON (fail-open for the agent), so a parseable
    // answer is not enough: an internal error, or any decision on a harmless Read, fails the test.
    const out = String(g.stdout || '').trim();
    if (/\[ThumbGate Error\]/.test(out) || /gate-check error/.test(String(g.stderr || ''))) return { ok: false, reason: 'self-test-gate' };
    let parsed;
    try { parsed = JSON.parse(out.split('\n').pop() || '{}'); } catch { return { ok: false, reason: 'self-test-gate' }; }
    const hso = (parsed && parsed.hookSpecificOutput) || {};
    if (parsed && (parsed.decision === 'block' || hso.permissionDecision === 'deny')) return { ok: false, reason: 'self-test-gate' };
    // The Cursor shell hook goes through the engine on a shell command. A plain allow with no warning is required:
    // a timeout or missing-module fallback carries a user_message, so a runtime that only passes by failing open is refused.
    const c = spawnSync(nodePath, [cli, 'cursor-gate'], {
      cwd: home, env: testEnv, input: JSON.stringify({ command: 'echo ok', cwd: home }), encoding: 'utf8', timeout: CURSOR_SELF_TEST_TIMEOUT_MS, windowsHide: true,
    });
    let cursor;
    try { cursor = JSON.parse(String(c.stdout || '').trim().split('\n').pop() || '{}'); } catch { cursor = null; }
    if (c.status !== 0 || !cursor || cursor.permission !== 'allow' || cursor.user_message) return { ok: false, reason: 'self-test-cursor' };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'self-test-error' };
  } finally {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Hooks keep small state files (the active project, for one) beside npm's own files: an update must not lose them. */
function carryState(from, to) {
  for (const name of fs.readdirSync(from)) {
    if (['node_modules', 'package.json', 'package-lock.json'].includes(name)) continue;
    try { fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true }); } catch { /* must not stop the update */ }
  }
}

/**
 * Install `version` into a staging folder next to `dir`, self-test it, then swap it in, so hooks
 * running during the install keep the old runtime. The old runtime is kept at `<dir>.prev`; if the
 * swapped-in runtime fails the same self-test it is put back. Never throws.
 * @returns {{ ok: boolean, before: string|null, after?: string|null, reason?: string }}
 */
function refreshRuntime(dir, version, { install = defaultInstall, selfTest = defaultSelfTest, allowDowngrade = false } = {}) {
  const before = readRuntimeVersion(dir);
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = `${dir}.next-${stamp}`;
  const prev = `${dir}${PREV_SUFFIX}`;
  const failed = `${dir}.failed-${stamp}`;
  const cleanup = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    fs.mkdirSync(staging, { recursive: true });
    install(staging, version);
    const staged = readRuntimeVersion(staging);
    if (staged !== version) {
      cleanup(staging);
      return { ok: false, before, reason: 'verify-failed' };
    }
    const preTest = selfTest(staging, version, { baselineDir: fs.existsSync(dir) ? dir : null }) || {};
    if (!preTest.ok) {
      cleanup(staging);
      return { ok: false, before, reason: preTest.reason || 'self-test-failed' };
    }
    // A parallel refresh may have installed something newer meanwhile: never swap a downgrade in
    // (unless this is a rollback away from a deprecated version).
    const live = readRuntimeVersion(dir);
    if (live && !isOlder(live, version) && !(allowDowngrade && live !== version)) {
      cleanup(staging);
      return { ok: false, before, reason: 'not-older' };
    }
    let moved = false;
    if (fs.existsSync(dir)) {
      cleanup(prev);
      fs.renameSync(dir, prev);
      moved = true;
    }
    try {
      if (moved) carryState(prev, staging);
      fs.renameSync(staging, dir);
    } catch (err) {
      if (moved) { try { fs.renameSync(prev, dir); } catch { /* leave prev for next try */ } }
      throw err;
    }
    const postTest = selfTest(dir, version, { baselineDir: moved ? prev : null }) || {};
    if (!postTest.ok && moved) {
      // Roll back: the old runtime worked before this swap.
      try {
        fs.renameSync(dir, failed);
        fs.renameSync(prev, dir);
      } catch { /* leave what we have; next check retries */ }
      cleanup(failed);
      return { ok: false, before, after: readRuntimeVersion(dir), reason: 'rolled-back' };
    }
    return { ok: true, before, after: readRuntimeVersion(dir) };
  } catch {
    cleanup(staging);
    return { ok: false, before, reason: 'install-failed' };
  }
}

/**
 * One short line for the next session start after an update, shown once. Never throws.
 * @returns {string|null}
 */
function consumeUpdateNotice({ env = process.env, now = Date.now(), dir } = {}) {
  try {
    const file = path.join(path.dirname(dir || runtimeDir(env)), STATE_FILE);
    const state = readState(file);
    const notice = state.notice;
    if (!notice || notice.shownAt || !VERSION_RE.test(String(notice.to || ''))) return null;
    if (now - (Number(notice.at) || 0) > NOTICE_MAX_AGE_MS) return null;
    writeState(file, { ...state, notice: { ...notice, shownAt: now } });
    const was = VERSION_RE.test(String(notice.from || '')) ? ` (was v${notice.from})` : '';
    return `ThumbGate updated to v${notice.to}${was}.`;
  } catch {
    return null;
  }
}

// Channel update: fetch and verify the tarball first (async), then run the same staged install as npm.
async function refreshFromChannel(dir, version, sha256, { allowDowngrade = false, download = channelUpdate.downloadVerified, refresh = refreshRuntime } = {}) {
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(path.dirname(dir), '.channel-'));
    const tgz = await download(tmp, version, sha256);
    return refresh(dir, version, { allowDowngrade, install: (staging, v) => defaultInstall(staging, v, npmArgsRunner, tgz) });
  } catch (err) {
    return { ok: false, before: readRuntimeVersion(dir), reason: err && err.message === 'sha256-mismatch' ? 'sha256-mismatch' : 'download-failed' };
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

/**
 * The refresh that `init` or a newer MCP server asks for. npm first; a version npm does not have (released only on the
 * GitHub channel) comes from the channel, checked against its published SHA-256. Without this, hooks stay on the old
 * runtime after an update until the next periodic check.
 */
async function refreshToRunningVersion(dir, version, { allowDowngrade = false, refresh = refreshRuntime, channelSha = channelUpdate.channelSha, download } = {}) {
  const result = refresh(dir, version, { allowDowngrade });
  if (result.ok || result.reason !== 'install-failed') return result;
  const sha256 = await channelSha(version);
  return sha256 ? refreshFromChannel(dir, version, sha256, { allowDowngrade, refresh, download }) : result;
}

async function runChild(argv) {
  const [dir, version, source] = argv;
  if (!dir || !VERSION_RE.test(String(version || ''))) return;
  const allowDowngrade = argv.includes('--allow-downgrade');
  const channelArg = argv.find((a) => typeof a === 'string' && a.startsWith('--channel='));
  const result = channelArg
    ? await refreshFromChannel(dir, version, channelArg.slice('--channel='.length), { allowDowngrade })
    : await refreshToRunningVersion(dir, version, { allowDowngrade });
  const file = path.join(path.dirname(dir), STATE_FILE);
  const state = readState(file);
  const next = { ...state, finishedAt: Date.now(), ok: result.ok, reason: result.reason || null, after: result.after || null };
  if (result.ok && result.after && result.after !== result.before) {
    next.notice = { from: result.before || null, to: result.after, at: Date.now() };
    if (next.seen) delete next.seen[result.after];
    if (next.channelSeen) delete next.channelSeen[result.after];
  }
  writeState(file, next);
  // This child exits as soon as the work is done, so wait for the ping (about 3s at most).
  // The server keeps `reason` (as reasonCode) and `version`, so success is sent as reason "updated".
  try {
    await require('./cli-telemetry').trackEvent('runtime_auto_update', {
      ok: result.ok,
      runtimeVersion: result.before || null,
      targetVersion: version,
      reason: result.ok ? 'updated' : (result.reason || 'failed'),
      ...(source ? { source } : {}),
    }, { awaitDelivery: true });
  } catch { /* telemetry is optional */ }
}

module.exports = {
  autoUpdateDisabledReason,
  checkLatest,
  quietLatestProbe,
  consumeUpdateNotice,
  defaultInstallArgs,
  defaultInstall,
  defaultSelfTest,
  nativeSelfTest,
  minReleaseAgeMs,
  parseLookup,
  readState,
  refreshInProgress,
  refreshRuntime,
  refreshRuntimeOnInit,
  refreshToRunningVersion,
  runningFromRuntime,
  runtimeCliPath,
  scheduleLatestCheck,
  scheduleRuntimeAutoUpdate,
  skipReason,
  stateFile,
  LATEST_CHECK_INTERVAL_MS,
  RUNTIME_AUTO_UPDATE_STATE_FILE: STATE_FILE,
};

if (require.main === module && process.argv[2] === '--child') {
  runChild(process.argv.slice(3)).catch(() => {});
}

if (require.main === module && process.argv[2] === '--check-latest' && process.argv[3]) {
  checkLatest(process.argv[3]).catch(() => {});
}
