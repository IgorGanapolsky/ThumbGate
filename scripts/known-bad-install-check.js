'use strict';

/**
 * known-bad-install-check.js
 *
 * Opt-in, warn-only check: an agent's shell command installs a package version that is on YOUR advisory list.
 * Off unless THUMBGATE_ADVISORY_INSTALLS is 1/true/on/yes. It never blocks and never makes a network call: the
 * decision is a lookup in a local file, so it stays deterministic and fast. Fill the file with
 * `thumbgate advisories sync` (reads package-lock.json, asks OSV, the only step that uses the network) or from your
 * own scanner.
 *
 * File: THUMBGATE_ADVISORY_FILE, else <cwd>/.thumbgate/advisories.json
 *   { "packages": [ { "ecosystem": "npm", "name": "left-pad", "versions": ["1.0.0"], "id": "GHSA-xxxx" } ] }
 *   "versions" lists exact affected versions. "allVersions": true flags any install of the package, pinned or not.
 *
 * What it reads: `npm|pnpm|yarn|bun install|add|i name@1.2.3` and `pip install name==1.2.3`. An unpinned install
 * of a package with only listed versions is not flagged (the check cannot know which version would resolve).
 * This is not a vulnerability scanner: keep one in CI.
 */

const fs = require('fs');
const path = require('path');

const GATE = 'known-bad-install';
const MAX_TEXT = 20000;
const NPM_INSTALL = /\b(?:npm|pnpm|bun)\s+(?:install|i|add)\b([^\n;&|]{0,500})|\byarn\s+add\b([^\n;&|]{0,500})/gi;
const PIP_INSTALL = /\b(?:pip3?|python3?\s+-m\s+pip|uv\s+pip)\s+install\b([^\n;&|]{0,500})/gi;

function enabled(env) {
  return /^(?:1|true|on|yes)$/i.test(String((env && env.THUMBGATE_ADVISORY_INSTALLS) || '').trim());
}

function isShellTool(toolName) {
  const parts = String(toolName || '').split('__');
  return /^(?:bash|shell|run_terminal_cmd|run_terminal_command|terminal|exec|command|run_shell_command)$/i.test(parts[parts.length - 1] || '');
}

function commandText(toolInput) {
  const raw = toolInput && (toolInput.command ?? toolInput.cmd);
  const text = Array.isArray(raw) ? raw.join(' ') : String(raw || '');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT / 2)}\n${text.slice(-MAX_TEXT / 2)}` : text;
}

/** Packages an install command names: [{ ecosystem, name, version|null }]. */
function installedPackages(command) {
  const found = [];
  for (const match of command.matchAll(NPM_INSTALL)) {
    for (const token of (match[1] || match[2] || '').split(/\s+/)) {
      if (!token || token.startsWith('-')) continue;
      const at = token.lastIndexOf('@');
      const hasVersion = at > 0;
      const name = (hasVersion ? token.slice(0, at) : token).replace(/^["']|["']$/g, '');
      const version = hasVersion ? token.slice(at + 1).replace(/^["']|["']$/g, '') : null;
      if (/^@?[\w.-]+(?:\/[\w.-]+)?$/.test(name)) found.push({ ecosystem: 'npm', name: name.toLowerCase(), version: /^\d[\w.+-]*$/.test(version || '') ? version : null });
    }
  }
  for (const match of command.matchAll(PIP_INSTALL)) {
    for (const token of (match[1] || '').split(/\s+/)) {
      if (!token || token.startsWith('-')) continue;
      const [name, version] = token.replace(/^["']|["']$/g, '').split('==');
      if (/^[A-Za-z0-9][\w.-]*$/.test(name)) found.push({ ecosystem: 'PyPI', name: name.toLowerCase().replace(/[_.]+/g, '-'), version: version && /^\d[\w.+-]*$/.test(version) ? version : null });
    }
  }
  return found;
}

function advisoryPath(env, cwd) {
  const custom = String((env && env.THUMBGATE_ADVISORY_FILE) || '').trim();
  return custom || path.join(cwd || process.cwd(), '.thumbgate', 'advisories.json');
}

function loadAdvisories(env, cwd) {
  try {
    const doc = JSON.parse(fs.readFileSync(advisoryPath(env, cwd), 'utf8'));
    return Array.isArray(doc.packages) ? doc.packages : [];
  } catch { return []; }
}

function normalizeName(ecosystem, name) {
  const lower = String(name || '').toLowerCase();
  return ecosystem === 'PyPI' ? lower.replace(/[_.]+/g, '-') : lower;
}

/** Warn-only result for an install of a listed package version, else null. */
function evaluateKnownBadInstall(input = {}, { env = process.env, cwd } = {}) {
  // The project being evaluated (MCP and hook payloads carry it), not the server process's directory.
  cwd = cwd || input.cwd || input.workingDirectory || process.cwd();
  if (!enabled(env)) return null;
  const toolName = input.tool_name || input.toolName || '';
  if (!isShellTool(toolName)) return null;
  const command = commandText(input.tool_input || input.toolInput);
  if (!command || !/\b(?:install|add|\bi\b)/i.test(command)) return null;
  const advisories = loadAdvisories(env, cwd);
  if (!advisories.length) return null;
  const installs = installedPackages(command);
  for (const pkg of installs) {
    const hit = advisories.find((a) => normalizeName(a.ecosystem === 'PyPI' ? 'PyPI' : 'npm', a.name) === pkg.name
      && (a.ecosystem === 'PyPI' ? 'PyPI' : 'npm') === pkg.ecosystem
      && (a.allVersions === true || (pkg.version && Array.isArray(a.versions) && a.versions.includes(pkg.version))));
    if (hit) {
      const where = pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name;
      return {
        decision: 'warn',
        gate: GATE,
        severity: 'high',
        message: `Installs ${where}, which is on your advisory list${hit.id ? ` (${String(hit.id).slice(0, 80)})` : ''}. Pick a fixed version or confirm the risk is accepted. Source: ${path.basename(advisoryPath(env, cwd))}, refreshed with "thumbgate advisories sync".`,
      };
    }
  }
  return null;
}

module.exports = { GATE, evaluateKnownBadInstall, installedPackages, loadAdvisories, advisoryPath };
