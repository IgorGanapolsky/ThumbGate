'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPORT_THRESHOLD_BYTES = 500 * 1024 * 1024;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DESKTOP_BUNDLE_RE = /^thumbgate-claude-desktop-v(.+)\.mcpb$/;
const BREAKDOWN_DIRS = [
  ['runtime', 'runtime'],
  ['runtime.prev', 'runtime.prev'],
  ['desktop', 'desktop'],
  ['logs', 'logs'],
];

function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER_RE.exec(version);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : null;
  if (prerelease && prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) return null;
  return { core: [match[1], match[2], match[3]], prerelease };
}

function compareNumericStrings(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    const compared = compareNumericStrings(left.core[i], right.core[i]);
    if (compared !== 0) return compared;
  }
  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  const count = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < count; i += 1) {
    if (left.prerelease[i] === undefined) return -1;
    if (right.prerelease[i] === undefined) return 1;
    const leftPart = left.prerelease[i];
    const rightPart = right.prerelease[i];
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const compared = compareNumericStrings(leftPart, rightPart);
      if (compared !== 0) return compared;
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    } else if (leftPart !== rightPart) {
      return leftPart < rightPart ? -1 : 1;
    }
  }
  return 0;
}

function statOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function isRealDirectory(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isProtectedStateFile(name) {
  const normalized = name.toLowerCase();
  return normalized.endsWith('.jsonl') || normalized === 'prevention-rules.md' || normalized === 'mcp-pins.json';
}

// lstat is deliberate: totals include a symlink's own entry but never traverse its target.
function inspectPath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { bytes: 0, exists: false, complete: true, containsProtectedState: false, kind: 'missing' };
    return { bytes: 0, exists: true, complete: false, containsProtectedState: false, kind: 'unreadable' };
  }
  if (stat.isSymbolicLink()) return { bytes: stat.size, exists: true, complete: true, containsProtectedState: false, kind: 'symlink' };
  if (stat.isFile()) return { bytes: stat.size, exists: true, complete: true, containsProtectedState: isProtectedStateFile(path.basename(target)), kind: 'file' };
  if (!stat.isDirectory()) return { bytes: 0, exists: true, complete: true, containsProtectedState: false, kind: 'other' };

  let names;
  try {
    names = fs.readdirSync(target);
  } catch {
    return { bytes: 0, exists: true, complete: false, containsProtectedState: false, kind: 'directory' };
  }
  let bytes = 0;
  let complete = true;
  let containsProtectedState = false;
  for (const name of names) {
    const child = inspectPath(path.join(target, name));
    bytes += child.bytes;
    if (!child.complete) complete = false;
    if (child.containsProtectedState) containsProtectedState = true;
  }
  return { bytes, exists: true, complete, containsProtectedState, kind: 'directory' };
}

function getDiskUsage(rootDir) {
  const root = path.resolve(rootDir);
  const whole = inspectPath(root);
  const safeRoot = isRealDirectory(root);
  const breakdownBytes = {};
  let namedBytes = 0;
  let complete = whole.complete;
  for (const [key, relative] of BREAKDOWN_DIRS) {
    const measured = safeRoot ? inspectPath(path.join(root, relative)) : { bytes: 0, complete: true };
    breakdownBytes[key] = measured.bytes;
    namedBytes += measured.bytes;
    if (!measured.complete) complete = false;
  }
  breakdownBytes.other = Math.max(0, whole.bytes - namedBytes);
  return { totalBytes: whole.bytes, breakdownBytes, complete, safeRoot };
}

function listStaleDesktopBundles(rootDir, currentVersion) {
  const current = parseVersion(currentVersion);
  const desktopDir = path.join(rootDir, 'desktop');
  if (!current || !isRealDirectory(desktopDir)) return [];
  let names;
  try {
    names = fs.readdirSync(desktopDir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const name of names) {
    const match = DESKTOP_BUNDLE_RE.exec(name);
    if (!match) continue;
    const version = parseVersion(match[1]);
    if (!version || compareVersions(version, current) >= 0) continue;
    const filePath = path.join(desktopDir, name);
    let stat;
    try {
      stat = statOrNull(filePath);
    } catch {
      continue;
    }
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    candidates.push({ kind: 'bundle', path: filePath, relativePath: `desktop/${name}`, bytes: stat.size });
  }
  return candidates;
}

function safeRuntimeVersion(runtimeDir) {
  const nodeModules = path.join(runtimeDir, 'node_modules');
  const packageDir = path.join(nodeModules, 'thumbgate');
  const packageFile = path.join(packageDir, 'package.json');
  if (!isRealDirectory(nodeModules) || !isRealDirectory(packageDir)) return null;
  let packageStat;
  try {
    packageStat = statOrNull(packageFile);
  } catch {
    return null;
  }
  if (!packageStat || !packageStat.isFile() || packageStat.isSymbolicLink()) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    return pkg.name === 'thumbgate' && typeof pkg.version === 'string' && parseVersion(pkg.version) ? pkg.version : null;
  } catch {
    return null;
  }
}

function runtimePrevCandidate(rootDir, currentVersion, selfTest) {
  const prevPath = path.join(rootDir, 'runtime.prev');
  let prevStat;
  try {
    prevStat = statOrNull(prevPath);
  } catch {
    return { candidate: null, reason: 'runtime.prev could not be inspected safely' };
  }
  if (!prevStat) return { candidate: null, reason: null };
  if (!prevStat.isDirectory() || prevStat.isSymbolicLink()) {
    return { candidate: null, reason: 'runtime.prev is not a real directory' };
  }
  if (!parseVersion(currentVersion)) return { candidate: null, reason: 'current version is ambiguous' };

  const activeRuntime = path.join(rootDir, 'runtime');
  if (!isRealDirectory(activeRuntime)) {
    return { candidate: null, reason: 'active runtime is missing or is not a real directory' };
  }
  const activeVersion = safeRuntimeVersion(activeRuntime);
  if (!activeVersion) return { candidate: null, reason: 'active runtime version is unknown' };

  let check = selfTest;
  if (typeof check !== 'function') {
    try {
      check = require('./runtime-auto-update').defaultSelfTest;
    } catch {
      return { candidate: null, reason: 'active runtime health check is unavailable' };
    }
  }
  let health;
  try {
    health = check(activeRuntime, activeVersion);
  } catch {
    return { candidate: null, reason: 'active runtime health check failed' };
  }
  if (!health || health.ok !== true) return { candidate: null, reason: 'active runtime health check failed' };

  const measured = inspectPath(prevPath);
  if (!measured.complete) return { candidate: null, reason: 'runtime.prev could not be measured completely' };
  if (measured.containsProtectedState) return { candidate: null, reason: 'runtime.prev contains protected local state' };
  return {
    candidate: { kind: 'runtime-prev', path: prevPath, relativePath: 'runtime.prev', bytes: measured.bytes },
    reason: null,
  };
}

function removeCandidate(rootDir, candidate, currentVersion) {
  if (path.basename(rootDir) !== '.thumbgate' || !isRealDirectory(rootDir)) return false;
  if (candidate.kind === 'bundle') {
    const desktopDir = path.join(rootDir, 'desktop');
    if (!isRealDirectory(desktopDir) || path.dirname(candidate.path) !== desktopDir) return false;
    const match = DESKTOP_BUNDLE_RE.exec(path.basename(candidate.path));
    const version = match && parseVersion(match[1]);
    const current = parseVersion(currentVersion);
    if (!version || !current || compareVersions(version, current) >= 0) return false;
    const stat = statOrNull(candidate.path);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
    fs.unlinkSync(candidate.path);
    return true;
  }
  if (candidate.kind === 'runtime-prev') {
    const prevPath = path.join(rootDir, 'runtime.prev');
    if (candidate.path !== prevPath || !isRealDirectory(prevPath)) return false;
    fs.rmSync(prevPath, { recursive: true, force: false });
    return true;
  }
  return false;
}

function runDiskHygiene(options = {}) {
  const env = options.env || process.env;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const rootDir = path.resolve(options.rootDir || path.join(home, '.thumbgate'));
  const currentVersion = options.currentVersion === undefined
    ? require('../package.json').version
    : options.currentVersion;
  const clean = options.clean === true;
  const dryRun = options.dryRun === true;
  const action = dryRun ? 'dry-run' : clean ? 'clean' : null;
  const before = getDiskUsage(rootDir);
  const candidates = [];
  let runtimePrev = null;

  if (action && before.safeRoot && path.basename(rootDir) === '.thumbgate' && parseVersion(currentVersion)) {
    candidates.push(...listStaleDesktopBundles(rootDir, currentVersion));
    const previous = runtimePrevCandidate(rootDir, currentVersion, options.selfTest);
    runtimePrev = { eligible: Boolean(previous.candidate), reason: previous.reason };
    if (previous.candidate) candidates.push(previous.candidate);
  }

  const reclaimableBytes = action ? candidates.reduce((total, item) => total + item.bytes, 0) : 0;
  const removedFiles = [];
  let reclaimedBytes = 0;
  let after = before;
  if (clean && !dryRun) {
    for (const candidate of candidates) {
      try {
        if (removeCandidate(rootDir, candidate, currentVersion)) {
          removedFiles.push(candidate.relativePath);
          reclaimedBytes += candidate.bytes;
        }
      } catch {
        // A failed removal is left for the next explicit cleanup; doctor must keep running.
      }
    }
    after = getDiskUsage(rootDir);
  }

  const threshold = Number.isFinite(options.reportThresholdBytes) && options.reportThresholdBytes >= 0
    ? options.reportThresholdBytes
    : REPORT_THRESHOLD_BYTES;
  const shouldReport = Boolean(options.disk) || before.totalBytes > threshold || Boolean(action);
  return {
    totalBytes: after.totalBytes,
    breakdownBytes: after.breakdownBytes,
    complete: after.complete,
    shouldReport,
    action,
    beforeBytes: before.totalBytes,
    reclaimableBytes,
    reclaimedBytes,
    removedFiles,
    runtimePrev,
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 'B';
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024 || next === 'TB') break;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function formatDiskHygiene(report) {
  const breakdown = report.breakdownBytes;
  const lines = [
    `~/.thumbgate disk usage: ${formatBytes(report.totalBytes)} (${report.totalBytes} bytes)`,
    `  runtime: ${formatBytes(breakdown.runtime)} (${breakdown.runtime} bytes)`,
    `  runtime.prev: ${formatBytes(breakdown['runtime.prev'])} (${breakdown['runtime.prev']} bytes)`,
    `  desktop: ${formatBytes(breakdown.desktop)} (${breakdown.desktop} bytes)`,
    `  logs: ${formatBytes(breakdown.logs)} (${breakdown.logs} bytes)`,
    `  other: ${formatBytes(breakdown.other)} (${breakdown.other} bytes)`,
  ];
  if (report.action === 'dry-run') lines.push(`Dry run: ${report.reclaimableBytes} bytes reclaimable; no files removed.`);
  if (report.action === 'clean') lines.push(`Cleanup: reclaimed ${report.reclaimedBytes} bytes.`);
  if (report.runtimePrev && report.runtimePrev.reason) lines.push(`runtime.prev kept: ${report.runtimePrev.reason}.`);
  if (!report.complete) lines.push('Disk usage is incomplete because one or more paths could not be read.');
  return lines.join('\n');
}

module.exports = {
  REPORT_THRESHOLD_BYTES,
  formatDiskHygiene,
  parseVersion,
  runDiskHygiene,
};
