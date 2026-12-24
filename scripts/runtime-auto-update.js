'use strict';

const fs = require('fs');
const path = require('path');
const { runtimeDir, readRuntimeVersion, isOlder } = require('./check-update');

const STATE_FILE = 'runtime-auto-update.json';
const LATEST_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_MIN_RELEASE_AGE_MS = 60 * 60 * 1000;
const NOTICE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || require('os').homedir();
}

/** 'opted-out' | 'ci' | null. Env first, then {"autoUpdate": false} in ~/.thumbgate/config.json. */
function autoUpdateDisabledReason(env = process.env) {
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

function skipReason() { return 'explicit-update-only'; }
function scheduleRuntimeAutoUpdate() { return {started:false,reason:skipReason()}; }
const scheduleLatestCheck=scheduleRuntimeAutoUpdate;
const refreshRuntimeOnInit=scheduleRuntimeAutoUpdate;
async function checkLatest() { return {updated:false,reason:skipReason()}; }
async function refreshToRunningVersion() { return {ok:false,reason:skipReason()}; }
function runningFromRuntime(dir, self = __filename) {
  const root = path.resolve(dir) + path.sep;
  return path.resolve(self).startsWith(root);
}

function runningFromSourceCheckout(self = __filename) {
  try { return fs.existsSync(path.join(path.dirname(path.dirname(self)), '.git')); } catch { return false; }
}

function runtimeCliPath(dir) {
  return path.join(dir, 'node_modules', 'thumbgate', 'bin', 'cli.js');
}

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


module.exports={autoUpdateDisabledReason,checkLatest,consumeUpdateNotice,minReleaseAgeMs,
  readState,refreshRuntimeOnInit,refreshToRunningVersion,runningFromRuntime,runtimeCliPath,
  scheduleLatestCheck,scheduleRuntimeAutoUpdate,skipReason,stateFile,
  LATEST_CHECK_INTERVAL_MS,RUNTIME_AUTO_UPDATE_STATE_FILE:STATE_FILE};
