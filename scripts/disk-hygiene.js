#!/usr/bin/env node
'use strict';

// Disk footprint and safe cleanup of ~/.thumbgate, for `thumbgate doctor --disk`, `--clean` and `--dry-run`.
//
// It reuses the runtime updater (scripts/runtime-auto-update.js) instead of inventing new rules: runtime.prev is the
// rollback copy refreshRuntime keeps, refreshInProgress plus the runtime.next-* staging folders say an update is
// running, and defaultSelfTest (version + a harmless gate-check + the Cursor shell hook, in a throwaway HOME) is the
// health check the active runtime must pass before its rollback copy may go.
//
// Only three kinds of artifacts are ever removed:
// - desktop/<name>-v<x.y.z>.mcpb bundles (file or unpacked folder) whose version is older than the current one;
// - runtime.prev, and only while the active runtime passes that health check and no update is running;
// - .thumbgate-clean-* leftovers in ~/.thumbgate or ~/.thumbgate/desktop from an earlier failed/interrupted clean.
// Everything else (the active runtime, feedback and memory JSONL logs, rules, mcp-pins.json, logs, current, newer and
// unrecognized bundles) is only counted. Symlinks are never followed, measured through, or removed.

const fs = require('fs');
const path = require('path');
const { runtimeDir, readRuntimeVersion, isOlder } = require('./check-update');

const REPORT_THRESHOLD_BYTES = 500 * 1024 * 1024;
const TOP_LEVEL = ['runtime', 'runtime.prev', 'desktop', 'logs'];
const BUNDLE_RE = /^(?:.*?[-_])?v?(\d+\.\d+\.\d+)\.mcpb$/i;
const CLEAN_LEFTOVER_RE = /^\.thumbgate-clean-(\d+)-(\d+)-(\d+)(?:-(\d+))?$/;
const CLEAN_IN_PROGRESS_TTL_MS = 10 * 60 * 1000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function thumbgateRoot(env = process.env) {
  return path.dirname(runtimeDir(env));
}

function lstat(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

/** Bytes under `p` (apparent size). Symlinks count as nothing and are never followed. */
function sizeOf(p) {
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    const st = lstat(cur);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(cur); } catch { continue; }
      for (const name of names) stack.push(path.join(cur, name));
    } else {
      total += st.size;
    }
  }
  return total;
}

/**
 * Total size of ~/.thumbgate and its top-level breakdown (runtime, runtime.prev, desktop, logs, other).
 * `overThreshold` is true above 500 MB, the point where doctor shows the breakdown unasked.
 */
function diskReport({ env = process.env, root = thumbgateRoot(env), thresholdBytes = REPORT_THRESHOLD_BYTES } = {}) {
  const breakdown = {};
  for (const name of TOP_LEVEL) breakdown[name] = 0;
  breakdown.other = 0;
  let names = [];
  let exists = false;
  try { names = fs.readdirSync(root); exists = true; } catch { /* no ~/.thumbgate yet */ }
  let totalBytes = 0;
  for (const name of names) {
    const bytes = sizeOf(path.join(root, name));
    totalBytes += bytes;
    if (TOP_LEVEL.includes(name)) breakdown[name] = bytes;
    else breakdown.other += bytes;
  }
  return { root, exists, totalBytes, breakdown, thresholdBytes, overThreshold: totalBytes > thresholdBytes };
}

function updateRunning(root, now) {
  try {
    const { readState, refreshInProgress, RUNTIME_AUTO_UPDATE_STATE_FILE } = require('./runtime-auto-update');
    if (refreshInProgress(readState(path.join(root, RUNTIME_AUTO_UPDATE_STATE_FILE)), now)) return true;
  } catch { return true; }
  try {
    return fs.readdirSync(root).some((name) => name.startsWith('runtime.next-') || name.startsWith('runtime.failed-'));
  } catch { return true; }
}

/** The lowest valid version among the inputs, so a bundle is stale only when it is older than every current copy. */
function lowestVersion(versions) {
  const valid = versions.filter((v) => VERSION_RE.test(String(v || '')));
  if (!valid.length) return null;
  return valid.reduce((low, v) => (isOlder(v, low) ? v : low));
}

function realpath(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function leftoverActive(name, now) {
  const m = CLEAN_LEFTOVER_RE.exec(name);
  if (!m) return false;
  const pid = Number(m[1]);
  const startedAt = Number(m[2]);
  return Number.isFinite(startedAt) && pid !== process.pid && Math.abs(now - startedAt) < CLEAN_IN_PROGRESS_TTL_MS && pidAlive(pid);
}

function planLeftover(p, name, now, candidates, kept, skipped) {
  if (!CLEAN_LEFTOVER_RE.test(name)) return false;
  const st = lstat(p);
  if (!st) return true;
  if (st.isSymbolicLink()) { skipped.push({ path: p, reason: 'symlink' }); return true; }
  if (!st.isFile() && !st.isDirectory()) { kept.push({ path: p, reason: 'unrecognized' }); return true; }
  if (leftoverActive(name, now)) { skipped.push({ path: p, reason: 'cleanup-in-progress' }); return true; }
  candidates.push({ kind: 'cleanup-leftover', path: p, bytes: sizeOf(p) });
  return true;
}

/**
 * What `--clean` would remove, without removing anything. The runtime health check runs here (it only touches a
 * throwaway HOME), so a dry run reports the same bytes a real clean would reclaim.
 * @returns {{ root, currentVersion, runtimeVersion, candidates: Array, kept: Array, skipped: Array }}
 */
function planCleanup({ env = process.env, root = thumbgateRoot(env), packageVersion = null, selfTest, now = Date.now() } = {}) {
  const candidates = [];
  const kept = [];
  const skipped = [];
  const rootStat = lstat(root);
  const runtime = path.join(root, 'runtime');
  const runtimeVersion = readRuntimeVersion(runtime);
  const currentVersion = lowestVersion([packageVersion, runtimeVersion]);
  const plan = { root, currentVersion, runtimeVersion, candidates, kept, skipped };
  if (!rootStat) return plan;

  const desktop = path.join(root, 'desktop');
  const desktopStat = lstat(desktop);
  if (desktopStat && desktopStat.isSymbolicLink()) {
    skipped.push({ path: desktop, reason: 'symlink' });
  } else if (desktopStat && desktopStat.isDirectory()) {
    let names = [];
    try { names = fs.readdirSync(desktop).sort(); } catch { /* unreadable: nothing to plan */ }
    for (const name of names) {
      const p = path.join(desktop, name);
      if (planLeftover(p, name, now, candidates, kept, skipped)) continue;
      const m = BUNDLE_RE.exec(name);
      if (!m) { kept.push({ path: p, reason: 'unrecognized' }); continue; }
      const st = lstat(p);
      if (!st) continue;
      if (st.isSymbolicLink()) { skipped.push({ path: p, reason: 'symlink' }); continue; }
      if (!st.isFile() && !st.isDirectory()) { kept.push({ path: p, reason: 'unrecognized' }); continue; }
      if (!currentVersion) { skipped.push({ path: p, reason: 'no-current-version' }); continue; }
      if (!isOlder(m[1], currentVersion)) { kept.push({ path: p, reason: 'current-or-newer', version: m[1] }); continue; }
      candidates.push({ kind: 'desktop-bundle', path: p, version: m[1], bytes: sizeOf(p) });
    }
  }

  const prev = path.join(root, 'runtime.prev');
  const prevStat = lstat(prev);
  if (prevStat) {
    if (prevStat.isSymbolicLink()) skipped.push({ path: prev, reason: 'symlink' });
    else if (!prevStat.isDirectory()) skipped.push({ path: prev, reason: 'unrecognized' });
    else if (!runtimeVersion) skipped.push({ path: prev, reason: 'runtime-missing' });
    else if (updateRunning(root, now)) skipped.push({ path: prev, reason: 'update-in-progress' });
    else {
      const test = selfTest || require('./runtime-auto-update').defaultSelfTest;
      const runtimeStat = lstat(runtime);
      const testRuntime = (!runtimeStat || runtimeStat.isSymbolicLink()) ? runtime : (realpath(runtime) || runtime);
      const testPrev = realpath(prev) || prev;
      let health;
      try { health = test(testRuntime, runtimeVersion, { env, baselineDir: testPrev }) || {}; } catch { health = { ok: false, reason: 'self-test-error' }; }
      if (!health.ok) skipped.push({ path: prev, reason: 'runtime-unhealthy', detail: health.reason || 'self-test-failed' });
      else candidates.push({ kind: 'runtime-prev', path: prev, version: readRuntimeVersion(prev), bytes: sizeOf(prev) });
    }
  }

  if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
    let rootNames = [];
    try { rootNames = fs.readdirSync(root).sort(); } catch { /* unreadable: nothing to plan */ }
    for (const name of rootNames) {
      planLeftover(path.join(root, name), name, now, candidates, kept, skipped);
    }
  }
  return plan;
}

// Last check before a removal: only the planned kinds, directly in the real root or desktop (no symlinked parent).
function removable(candidate, realRoot, root, now) {
  const p = candidate.path;
  const st = lstat(p);
  if (!st || st.isSymbolicLink()) return false;
  if (candidate.kind === 'runtime-prev') {
    return p === path.join(root, 'runtime.prev') && st.isDirectory() && realpath(path.dirname(p)) === realRoot;
  }
  if (candidate.kind === 'desktop-bundle') {
    const parent = path.dirname(p);
    const parentStat = lstat(parent);
    return parent === path.join(root, 'desktop') && parentStat && !parentStat.isSymbolicLink()
      && realpath(parent) === path.join(realRoot, 'desktop') && BUNDLE_RE.test(path.basename(p));
  }
  if (candidate.kind === 'cleanup-leftover') {
    const parent = path.dirname(p);
    const base = path.basename(p);
    if (!CLEAN_LEFTOVER_RE.test(base) || leftoverActive(base, now)) return false;
    if (!st.isFile() && !st.isDirectory()) return false;
    if (parent === root) return realpath(parent) === realRoot;
    const parentStat = lstat(parent);
    return parent === path.join(root, 'desktop') && Boolean(parentStat && !parentStat.isSymbolicLink())
      && realpath(parent) === path.join(realRoot, 'desktop');
  }
  return false;
}

/**
 * `doctor --clean`: remove what planCleanup found. With `dryRun` nothing is touched and `reclaimableBytes` is reported;
 * otherwise `reclaimedBytes` counts only items that were actually deleted. New items are renamed aside first (atomic,
 * so a runtime update that starts meanwhile never sees half a runtime.prev), then deleted; if deletion fails the
 * `.thumbgate-clean-*` leftover is left retryable for the next clean run.
 */
function cleanDisk(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const now = options.now ?? Date.now();
  const plan = planCleanup({ ...options, now });
  const reclaimableBytes = plan.candidates.reduce((sum, c) => sum + c.bytes, 0);
  const result = { ...plan, dryRun, reclaimableBytes, reclaimedBytes: 0, removed: [], errors: [] };
  if (dryRun || !plan.candidates.length) return result;
  const root = plan.root;
  const realRoot = realpath(root);
  plan.candidates.forEach((c, i) => {
    if (!realRoot || !removable(c, realRoot, root, now)) { result.skipped.push({ path: c.path, reason: 'changed' }); return; }
    if (c.kind === 'runtime-prev' && (updateRunning(root, now) || readRuntimeVersion(path.join(root, 'runtime')) !== plan.runtimeVersion)) {
      result.skipped.push({ path: c.path, reason: 'update-in-progress' });
      return;
    }
    let target = c.path;
    if (c.kind !== 'cleanup-leftover') {
      target = path.join(path.dirname(c.path), `.thumbgate-clean-${process.pid}-${now}-${i}`);
      for (let n = 1; lstat(target); n += 1) {
        target = path.join(path.dirname(c.path), `.thumbgate-clean-${process.pid}-${now}-${i}-${n}`);
      }
      try {
        fs.renameSync(c.path, target);
      } catch (err) {
        result.errors.push({ path: c.path, error: err.code || err.message });
        return;
      }
    }
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      result.errors.push({ path: target, error: err.code || err.message });
      return;
    }
    result.removed.push(c);
    result.reclaimedBytes += c.bytes;
  });
  return result;
}

function formatBytes(n) {
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function formatDiskReport(report) {
  if (!report.exists) return `Disk: ${report.root} does not exist.`;
  const lines = [`Disk: ${report.root} uses ${formatBytes(report.totalBytes)}${report.overThreshold ? ` (over ${formatBytes(report.thresholdBytes)})` : ''}`];
  for (const [name, bytes] of Object.entries(report.breakdown)) lines.push(`  ${name.padEnd(14)} ${formatBytes(bytes)}`);
  if (report.overThreshold) lines.push('  Run `thumbgate doctor --clean --dry-run` to see what can be removed safely.');
  return lines.join('\n');
}

function formatCleanResult(result) {
  const lines = [];
  const items = result.dryRun ? result.candidates : result.removed;
  lines.push(result.dryRun
    ? `Clean (dry run): ${formatBytes(result.reclaimableBytes)} reclaimable in ${items.length} item(s); nothing was removed.`
    : `Clean: reclaimed ${formatBytes(result.reclaimedBytes)} from ${items.length} item(s).`);
  for (const c of items) lines.push(`  ${result.dryRun ? 'would remove' : 'removed'} ${c.path} (${formatBytes(c.bytes)})`);
  for (const s of result.skipped) lines.push(`  kept ${s.path}: ${s.reason}${s.detail ? ` (${s.detail})` : ''}`);
  for (const e of result.errors || []) lines.push(`  error ${e.path}: ${e.error}`);
  return lines.join('\n');
}

module.exports = {
  BUNDLE_RE,
  REPORT_THRESHOLD_BYTES,
  cleanDisk,
  diskReport,
  formatBytes,
  formatCleanResult,
  formatDiskReport,
  planCleanup,
  sizeOf,
  thumbgateRoot,
};
