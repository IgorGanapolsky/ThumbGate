#!/usr/bin/env node
'use strict';

/**
 * mcp-wiring-doctor.js
 *
 * Detects the structural RAG-loop break that unattended agents hit:
 * AGENTS.md mandates recall/capture_feedback, but:
 *  1. `.mcp.json` may not list the thumbgate MCP server
 *  2. The lessons store may be missing (Mac-local only / empty container)
 *  3. Remote hosted capture env may be unset, so cloud runs cannot write
 *
 * High-ROI: make the gap loud at session-start / doctor instead of silent.
 */

const fs = require('fs');
const path = require('path');
const { resolveMcpEntry } = require('./mcp-config');
const {
  isRemoteCaptureConfigured,
  resolveApiKey,
  resolveBaseUrl,
} = require('./remote-feedback-capture');

const PKG_ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = require('../package.json').version;

const LEGACY_MCP_KEYS = new Set(['mcp-memory-gateway', 'rlhf']);

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { __parseError: true };
  }
}

function listMcpServers(config) {
  if (!config || typeof config !== 'object') return [];
  const servers = config.mcpServers || config.servers || {};
  return Object.keys(servers || {});
}

function hasThumbgateServer(config) {
  if (!config || config.__parseError) return false;
  const servers = config.mcpServers || config.servers || {};
  if (servers.thumbgate) return true;
  // Accept explicit package/npx forms under alternate keys only if command mentions thumbgate
  return Object.entries(servers).some(([key, entry]) => {
    if (LEGACY_MCP_KEYS.has(key)) return false;
    // Only the package or a checkout named thumbgate counts: some other server's server-stdio.js is not ThumbGate.
    const blob = JSON.stringify({ command: entry && entry.command, args: entry && entry.args }).toLowerCase();
    return blob.includes('thumbgate');
  });
}

/**
 * Claude Code also loads MCP servers from ~/.claude.json (user scope, or this project's entry there) and Cursor from
 * ~/.cursor/mcp.json. A ThumbGate server wired there is live in this folder even when .mcp.json does not list it,
 * so that case is not an error (2026-11-30: "RAG wiring: ERROR" while recall worked through the user-level server).
 */
function userLevelThumbgate(root, env = process.env) {
  const home = env.HOME || env.USERPROFILE;
  if (!home) return null;
  const claude = readJsonIfExists(path.join(home, '.claude.json'));
  if (claude && !claude.__parseError) {
    if (hasThumbgateServer(claude)) return '~/.claude.json';
    const projects = claude.projects && typeof claude.projects === 'object' ? claude.projects : {};
    if (hasThumbgateServer(projects[root])) return `~/.claude.json (project ${path.basename(root)})`;
  }
  if (hasThumbgateServer(readJsonIfExists(path.join(home, '.cursor', 'mcp.json')))) return '~/.cursor/mcp.json';
  return null;
}

function resolveLessonsStore(projectRoot, env = process.env) {
  const candidates = [
    env.THUMBGATE_FEEDBACK_DIR,
    path.join(projectRoot, '.thumbgate'),
    path.join(projectRoot, '.claude', 'memory', 'feedback'),
    env.HOME ? path.join(env.HOME, '.thumbgate') : null,
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const writable = (() => {
          try {
            fs.accessSync(dir, fs.constants.W_OK);
            return true;
          } catch {
            return false;
          }
        })();
        return { path: dir, present: true, writable };
      }
    } catch {
      /* continue */
    }
  }

  const preferred = candidates[0] || path.join(projectRoot, '.thumbgate');
  let parent = preferred;
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  try {
    fs.accessSync(parent, fs.constants.W_OK);
    return { path: preferred, present: false, writable: true, creatable: true };
  } catch {
    return { path: preferred, present: false, writable: false, creatable: false };
  }
}

function remoteCaptureConfigured(env = process.env) {
  const base = resolveBaseUrl(env);
  const key = resolveApiKey(env);
  return {
    configured: isRemoteCaptureConfigured(env),
    baseUrl: base || null,
    hasKey: Boolean(key),
  };
}

function isContainerLike(env = process.env) {
  if (env.container || env.CONTAINER) return true;
  if (fs.existsSync('/.dockerenv')) return true;
  return false;
}

/**
 * @returns {{
 *   overall: 'ok'|'warning'|'error',
 *   findings: string[],
 *   mcp: object,
 *   lessonsStore: object,
 *   remote: object,
 *   unattendedCaptureReady: boolean,
 * }}
 */
function wiringReport(projectRoot = process.cwd(), env = process.env) {
  const root = path.resolve(projectRoot);
  const findings = [];
  let overall = 'ok';

  const mcpPath = path.join(root, '.mcp.json');
  const claudeSettingsPath = path.join(root, '.claude', 'settings.json');
  const cursorMcpPath = path.join(root, '.cursor', 'mcp.json');

  const mcpConfig = readJsonIfExists(mcpPath);
  const claudeSettings = readJsonIfExists(claudeSettingsPath);
  const cursorMcp = readJsonIfExists(cursorMcpPath);

  const mcpServers = listMcpServers(mcpConfig);
  const hasProjectMcpFile = fs.existsSync(mcpPath);
  const thumbgateInProjectMcp = hasThumbgateServer(mcpConfig);
  const thumbgateInCursor = hasThumbgateServer(cursorMcp);
  const thumbgateInClaudeSettings = hasThumbgateServer(claudeSettings);

  // Detected on its own: a .cursor/mcp.json entry must not hide a valid ~/.claude.json one.
  const userLevel = thumbgateInProjectMcp ? null : userLevelThumbgate(root, env);
  // The Claude Code plugin's manifest starts the MCP server itself, so no .mcp.json entry is needed.
  let pluginMcp = false;
  try { pluginMcp = !thumbgateInProjectMcp && !userLevel && require('./plugin-install').thumbgatePluginState({ projectRoot: root, env }).mcpServer; } catch { pluginMcp = false; }
  if (pluginMcp && !(mcpConfig && mcpConfig.__parseError)) {
    findings.push('MCP server: provided by the ThumbGate Claude Code plugin, so this folder needs no .mcp.json entry.');
  } else if (userLevel && !(mcpConfig && mcpConfig.__parseError)) {
    findings.push(
      `This folder's .mcp.json has no thumbgate server, but ${userLevel} wires it, so recall and capture_feedback work here. ` +
      'Agents that read only project config (cloud runs) need it in .mcp.json: `thumbgate doctor --fix` adds it.'
    );
  } else if (!hasProjectMcpFile) {
    findings.push('Missing project .mcp.json — bootstrap file required by agent-readiness; MCP tools are not project-wired.');
    overall = 'error';
  } else if (mcpConfig && mcpConfig.__parseError) {
    findings.push('.mcp.json is not valid JSON.');
    overall = 'error';
  } else if (!thumbgateInProjectMcp) {
    findings.push(
      `.mcp.json has no thumbgate server (found: ${mcpServers.join(', ') || 'none'}). ` +
      'capture_feedback / recall are uncallable for agents using this project MCP config. ' +
      'Run `thumbgate doctor --fix` to add mcpServers.thumbgate.'
    );
    overall = 'error';
  }

  for (const key of mcpServers) {
    if (LEGACY_MCP_KEYS.has(key)) {
      findings.push(`Detected legacy MCP key "${key}" in .mcp.json — migrate to "thumbgate".`);
      if (overall === 'ok') overall = 'warning';
    }
  }

  if (!pluginMcp && !userLevel && !thumbgateInClaudeSettings && !thumbgateInCursor && !thumbgateInProjectMcp) {
    findings.push('No thumbgate MCP entry in .mcp.json, .claude/settings.json, or .cursor/mcp.json.');
    overall = 'error';
  }

  const lessonsStore = resolveLessonsStore(root, env);
  const remote = remoteCaptureConfigured(env);
  const container = isContainerLike(env);

  if (!lessonsStore.present && !lessonsStore.writable) {
    findings.push(
      'No lessons store found (.thumbgate/ or THUMBGATE_FEEDBACK_DIR). ' +
      'Local capture_feedback cannot persist. Unattended/cloud runs need THUMBGATE_FEEDBACK_DIR ' +
      'or hosted capture via THUMBGATE_API_BASE_URL + THUMBGATE_API_KEY.'
    );
    if (overall === 'ok') overall = 'warning';
    if (container) overall = 'error';
  } else if (!lessonsStore.writable) {
    findings.push(`Lessons store present but not writable: ${lessonsStore.path}`);
    if (overall === 'ok') overall = 'warning';
  }

  if (container && !lessonsStore.writable && !remote.configured) {
    findings.push(
      'Container/unattended runtime: neither local lessons store nor hosted capture env is configured. ' +
      'AGENTS.md RAG loop (recall → act → capture_feedback) is unenforceable in this environment.'
    );
    overall = 'error';
  }

  if (container && remote.configured) {
    findings.push('Hosted capture env is set — unattended runs can POST feedback to the API when local store is missing.');
  }

  const unattendedCaptureReady = Boolean(
    lessonsStore.writable || remote.configured
  );

  if (!unattendedCaptureReady && overall === 'ok') {
    overall = 'warning';
  }

  // A folder with no project MCP file is the normal first visit. When feedback can still be saved, say what to do once.
  if (!pluginMcp && !userLevel && !hasProjectMcpFile && unattendedCaptureReady && lessonsStore.writable) {
    overall = 'warning';
    findings.splice(0, findings.length,
      'Missing project .mcp.json: feedback still saves; to add the MCP tools here run: npx thumbgate init --agent claude-code');
  }

  return {
    overall,
    findings,
    mcp: {
      projectMcpPath: mcpPath,
      projectMcpPresent: hasProjectMcpFile,
      pluginProvided: pluginMcp,
      servers: mcpServers,
      thumbgateInProjectMcp,
      thumbgateInCursor,
      thumbgateInClaudeSettings,
      userLevel,
    },
    lessonsStore,
    remote,
    container,
    unattendedCaptureReady,
    recommendation: unattendedCaptureReady
      ? 'RAG capture path is available (local store and/or hosted API).'
      : 'Wire mcpServers.thumbgate in .mcp.json and set THUMBGATE_FEEDBACK_DIR or THUMBGATE_API_BASE_URL+THUMBGATE_API_KEY for unattended agents.',
  };
}

function formatReport(report) {
  const lines = [
    `ThumbGate MCP wiring doctor: ${report.overall.toUpperCase()}`,
    `  Project .mcp.json: ${report.mcp.projectMcpPresent ? 'present' : 'MISSING'} (thumbgate: ${report.mcp.thumbgateInProjectMcp ? 'yes' : report.mcp.userLevel ? `no, wired in ${report.mcp.userLevel}` : 'NO'})`,
    `  Lessons store: ${report.lessonsStore.present ? report.lessonsStore.path : 'NONE'} (writable: ${report.lessonsStore.writable})`,
    `  Hosted capture: ${report.remote.configured ? 'configured' : 'not configured'}`,
    `  Unattended capture ready: ${report.unattendedCaptureReady ? 'yes' : 'NO'}`,
    `  Container-like: ${report.container ? 'yes' : 'no'}`,
  ];
  if (report.findings.length) {
    lines.push('  Findings:');
    for (const f of report.findings) lines.push(`    - ${f}`);
  }
  lines.push(`  ${report.recommendation}`);
  return lines.join('\n');
}

function applyFix(projectRoot = process.cwd()) {
  const root = path.resolve(projectRoot);
  const mcpPath = path.join(root, '.mcp.json');
  const desired = {
    mcpServers: {
      thumbgate: resolveMcpEntry({
        pkgRoot: PKG_ROOT,
        pkgVersion: PKG_VERSION,
        scope: 'project',
        targetDir: root,
      }),
    },
  };

  let existing = {};
  if (fs.existsSync(mcpPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch {
      // Never overwrite a file we cannot read: the other servers in it would be lost.
      throw new Error(`${mcpPath} is not valid JSON; fix it by hand, then run again`);
    }
  }

  if (!existing.mcpServers || typeof existing.mcpServers !== 'object') {
    existing.mcpServers = {};
  }
  // Preserve other servers; force thumbgate entry.
  existing.mcpServers.thumbgate = desired.mcpServers.thumbgate;
  for (const legacy of LEGACY_MCP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(existing.mcpServers, legacy)) {
      delete existing.mcpServers[legacy];
    }
  }

  // Keep the file's mode: .mcp.json can hold API keys in env, and a 0600 file must not come back 0644.
  let mode = 0o600;
  try { mode = fs.statSync(mcpPath).mode & 0o777; } catch { /* new file: owner-only */ }
  const tmp = `${mcpPath}.thumbgate-${process.pid}.tmp`;
  // A stale temp file keeps its own (maybe looser) mode on overwrite: remove it, then create it exclusively.
  try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const fd = fs.openSync(tmp, 'wx', mode);
  try { fs.writeFileSync(fd, `${JSON.stringify(existing, null, 2)}\n`, 'utf8'); } finally { fs.closeSync(fd); }
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, mcpPath);
  return { wrote: mcpPath, config: existing };
}

if (path.resolve(process.argv[1] || '') === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const fix = args.includes('--fix');
  const json = args.includes('--json');
  const projectRoot = process.cwd();

  if (fix) {
    const result = applyFix(projectRoot);
    if (json) {
      console.log(JSON.stringify({ fixed: true, ...result }, null, 2));
    } else {
      console.log(`Wrote ${result.wrote}`);
    }
  }

  const report = wiringReport(projectRoot);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  process.exit(report.overall === 'error' ? 2 : report.overall === 'warning' ? 1 : 0);
}

module.exports = {
  userLevelThumbgate,
  wiringReport,
  formatReport,
  applyFix,
  hasThumbgateServer,
  resolveLessonsStore,
  remoteCaptureConfigured,
};
