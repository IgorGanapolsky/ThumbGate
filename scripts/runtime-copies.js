'use strict';

// Field report, 8 Dec 2026 (Claude Enterprise, 35/100): "The CLI on my path reports 1.90.8, a global npm install is at
// 1.90.4, the registry has 1.91.0, and I don't know which copy the running MCP server uses."
// One module that lists every ThumbGate copy a machine can run (the CLI the shell finds, every other CLI on PATH, the
// global npm install, the hook runtime, the version the hooks are pinned to, this process and the MCP server that last
// started), says whether they agree, and names the command that converges them. Used by `doctor`, the MCP
// `feedback_stats` tool and `self-update`. Everything is best effort and never throws.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MCP_VERSION_FILE = 'mcp-server-version.json';
const CONVERGE_COMMAND = 'npx thumbgate@latest self-update';

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

function homeOf(env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

// The package folder that owns a bin entry: follow the symlink, then walk up to the nearest thumbgate package.json.
function versionOfBin(binPath) {
  try {
    // Windows npm shims (thumbgate.cmd) are plain wrappers next to node_modules/thumbgate, not symlinks into it.
    if (/\.(cmd|ps1)$/i.test(binPath)) {
      const sibling = path.join(path.dirname(binPath), 'node_modules', 'thumbgate');
      const pkg = JSON.parse(fs.readFileSync(path.join(sibling, 'package.json'), 'utf8'));
      if (pkg && pkg.name === 'thumbgate') return { version: pkg.version, root: sibling };
    }
    let dir = path.dirname(fs.realpathSync(binPath));
    for (let i = 0; i < 6; i += 1) {
      const file = path.join(dir, 'package.json');
      if (fs.existsSync(file)) {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (pkg && pkg.name === 'thumbgate') return { version: pkg.version, root: dir };
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* an unreadable copy is reported as unknown */ }
  return { version: null, root: null };
}

function binsOnPath(env) {
  const names = process.platform === 'win32' ? ['thumbgate.cmd', 'thumbgate.exe', 'thumbgate'] : ['thumbgate'];
  const seen = new Set();
  const out = [];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const real = fs.realpathSync(file);
        // The shell only runs a regular, executable file; a directory or a file without the execute bit is skipped.
        if (!fs.statSync(real).isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        if (seen.has(real)) continue;
        seen.add(real);
        out.push(file);
      } catch { /* skip */ }
    }
  }
  return out;
}

// `npm root -g` can take seconds, and the MCP server must never wait on it. Doctor and self-update run it and keep the
// answer; the server reads that answer without shelling out.
const GLOBAL_CACHE_FILE = 'runtime-copies-cache.json';
const GLOBAL_CACHE_TTL_MS = 24 * 3600 * 1000;

function readGlobalCache(env, now) {
  try {
    const row = JSON.parse(fs.readFileSync(path.join(homeOf(env), '.thumbgate', GLOBAL_CACHE_FILE), 'utf8'));
    if (row && row.root && now - Number(row.at || 0) < GLOBAL_CACHE_TTL_MS) return row;
  } catch { /* no cache */ }
  return null;
}

function globalNpmVersion(env, run, { cacheOnly = false, now = Date.now() } = {}) {
  try {
    if (cacheOnly) {
      const row = readGlobalCache(env, now);
      return row ? { version: row.version, root: row.root } : null;
    }
    const root = String(run('npm', ['root', '-g'], env) || '').trim();
    if (!root) return null;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'thumbgate', 'package.json'), 'utf8'));
    const found = { version: pkg.version, root: path.join(root, 'thumbgate') };
    try {
      fs.mkdirSync(path.join(homeOf(env), '.thumbgate'), { recursive: true });
      fs.writeFileSync(path.join(homeOf(env), '.thumbgate', GLOBAL_CACHE_FILE), JSON.stringify({ ...found, at: now }));
    } catch { /* the cache is an optimisation */ }
    return found;
  } catch { return null; }
}

function defaultRun(cmd, args, env) {
  return execFileSync(cmd, args, { env, encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32' });
}

/** What the MCP server writes when it starts, so a later `doctor` or agent can say which version is serving. */
function recordMcpServerVersion(version, { env = process.env, pid = process.pid, now = Date.now() } = {}) {
  try {
    const dir = path.join(homeOf(env), '.thumbgate');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, MCP_VERSION_FILE), JSON.stringify({ version, pid, startedAt: new Date(now).toISOString() }));
    return true;
  } catch { return false; }
}

function readMcpServerVersion(env = process.env) {
  try {
    const row = JSON.parse(fs.readFileSync(path.join(homeOf(env), '.thumbgate', MCP_VERSION_FILE), 'utf8'));
    return row && typeof row.version === 'string' ? row : null;
  } catch { return null; }
}

/**
 * Every copy of ThumbGate this machine can run, with its version.
 * @param {{ cacheOnly?: boolean, env?: object, ownVersion?: string, latest?: string|null, run?: Function, runtimeVersion?: string|null, pinnedVersion?: string|null }} [options]
 */
function collectCopies(options = {}) {
  const env = options.env || process.env;
  const run = options.run || defaultRun;
  const copies = [];
  const ownVersion = options.ownVersion || require('../package.json').version;
  copies.push({ role: 'this process', version: ownVersion, path: path.resolve(__dirname, '..') });

  binsOnPath(env).forEach((bin, i) => {
    const { version, root } = versionOfBin(bin);
    copies.push({ role: i === 0 ? 'cli on PATH' : 'other cli on PATH', version, path: root || bin });
  });

  const global = globalNpmVersion(env, run, { cacheOnly: Boolean(options.cacheOnly) });
  if (global) copies.push({ role: 'global npm install', version: global.version, path: global.root });

  let runtimeVersion = options.runtimeVersion;
  let pinnedVersion = options.pinnedVersion;
  try {
    const update = require('./check-update');
    if (runtimeVersion === undefined) runtimeVersion = update.readRuntimeVersion(path.join(homeOf(env), '.thumbgate', 'runtime'));
    if (pinnedVersion === undefined) pinnedVersion = update.readPinnedHookVersion();
  } catch { /* optional */ }
  if (runtimeVersion) copies.push({ role: 'hook runtime', version: runtimeVersion, path: path.join(homeOf(env), '.thumbgate', 'runtime') });
  // The hooks run the cached runtime first (scripts/published-cli.js) and use the pin only as a fallback, so while a
  // runtime exists the pin is configuration to show, not a copy that runs.
  if (pinnedVersion) copies.push({ role: runtimeVersion ? 'hook fallback pin' : 'hooks pinned to', version: pinnedVersion, path: '~/.claude/settings*.json', informational: Boolean(runtimeVersion) });

  const server = options.mcpServer !== undefined ? options.mcpServer : readMcpServerVersion(env);
  if (server) copies.push({ role: 'mcp server (last started)', version: server.version, path: server.startedAt ? `started ${server.startedAt}` : '' });
  return copies;
}

/**
 * @returns {{ copies: object[], versions: string[], mixed: boolean, newest: string|null, latest: string|null,
 *   behindLatest: boolean, stale: object[], command: string, summary: string }}
 */
function runtimeReport(options = {}) {
  const copies = collectCopies(options);
  const known = copies.filter((c) => parseVersion(c.version) && !c.informational);
  const versions = [...new Set(known.map((c) => c.version))].sort(compareVersions);
  const newest = versions.length ? versions[versions.length - 1] : null;
  const latest = options.latest || null;
  const target = latest && newest && compareVersions(latest, newest) > 0 ? latest : newest;
  const stale = known.filter((c) => target && compareVersions(c.version, target) < 0);
  const mixed = versions.length > 1;
  const behindLatest = Boolean(latest && newest && compareVersions(newest, latest) < 0);
  let summary;
  if (!known.length) summary = 'No ThumbGate copy found.';
  else if (!stale.length) summary = `All ${known.length} ThumbGate copies run ${versions[0]}.`;
  else if (!mixed) summary = `ThumbGate ${versions[0]} is behind the latest ${target}. Run \`${CONVERGE_COMMAND}\`.`;
  else summary = `Mixed ThumbGate versions: ${versions.join(', ')}. ${stale.map((c) => `${c.role} is ${c.version}`).join('; ')}. Run \`${CONVERGE_COMMAND}\`.`;
  let failOpen = { total: 0, days: 7, byGate: {}, byDay: {} };
  try { failOpen = require('./block-log').readFailOpenCounts({ days: 7 }); } catch { /* counts are advisory */ }
  return { copies, versions, mixed, newest, latest, behindLatest, stale, command: CONVERGE_COMMAND, summary, failOpen };
}

function formatRuntimeReport(report) {
  const lines = ['ThumbGate copies on this machine'];
  for (const c of report.copies) lines.push(`  ${c.role.padEnd(26)} ${String(c.version || 'unknown').padEnd(10)} ${c.path || ''}`.trimEnd());
  lines.push(`  ${report.mixed || report.stale.length ? '⚠️' : '✓'} ${report.summary}`);
  const fo = report.failOpen;
  if (fo && fo.total > 0) {
    const gates = Object.entries(fo.byGate).sort((a, b) => b[1] - a[1]).map(([g, n]) => `${g} ${n}`).join(', ');
    lines.push(`  ⚠️ ${fo.total} hook checks ran out of time in the last ${fo.days} days and were allowed without the full check (${gates}). A very large ~/.thumbgate store is the usual cause: run \`npx thumbgate compact\`.`);
  } else lines.push('  ✓ No hook check ran out of time in the last 7 days.');
  return lines.join('\n');
}

module.exports = {
  MCP_VERSION_FILE,
  CONVERGE_COMMAND,
  compareVersions,
  recordMcpServerVersion,
  readMcpServerVersion,
  collectCopies,
  versionOfBin,
  runtimeReport,
  formatRuntimeReport,
};
