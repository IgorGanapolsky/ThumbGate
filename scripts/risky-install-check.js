'use strict';

/**
 * risky-install-check.js
 *
 * Opt-in, warn-only check on risky package installs in shell commands. Off unless THUMBGATE_RISKY_INSTALLS is
 * 1/true/on/yes. It never blocks. Response to Snyk's Evo Dependency Firewall preview (1 Dec 2026) and the
 * competitor watch of 3 Dec 2026, which asked for a "risky package installs" pack for npm, pip and curl | sh.
 *
 * What it names (one warning per call, the first that matches):
 *   - from-url:        npm/pnpm/yarn/bun/pip/uv/poetry install from a git URL, a web address or a tarball/wheel file
 *   - custom-registry: an npm registry or PyPI index other than the public one, or pip --trusted-host
 *   - install-scripts: --unsafe-perm, ignore-scripts turned off, or pnpm allowing every build script
 *   - system-wide:     sudo npm/pip/gem install, or pip --break-system-packages
 *
 * Already covered elsewhere, so not repeated here: lookalike package names (scripts/slopsquat-guard.js) and
 * download-then-execute chains such as curl | sh (the stateful-helper-script-bypass check in gates-engine).
 */

const GATE = 'risky-install';
const MAX_TEXT = 20000;

const NPM_INSTALL = String.raw`\b(?:(?:npm|pnpm|bun)\s+(?:install|i|add)|yarn\s+(?:global\s+)?add)\b`;
const PY_INSTALL = String.raw`\b(?:pipx?3?\s+install|uv\s+(?:pip\s+install|add)|poetry\s+add)\b`;
const REMOTE_SOURCE = String.raw`(?:\bgit\+|\b(?:github|gitlab|bitbucket):|\bhttps?:\/\/|[\w./-]+\.(?:tgz|tar\.gz|whl)(?![\w.]))`;

// Index and registry flags take a URL that is not a package source; from-url reads the command without them.
const INDEX_OPTION_RE = /(?:--registry|--(?:extra-)?index-url|--find-links|--trusted-host|\s-[if])(?:=|\s+)\S+/gi;

const CHECKS = [
  {
    kind: 'from-url',
    re: new RegExp(String.raw`(?:${NPM_INSTALL}|${PY_INSTALL})[^\n;&|]{0,300}?${REMOTE_SOURCE}`, 'i'),
    strip: INDEX_OPTION_RE,
    message: 'Installs a package from a git URL, web address or archive file, which skips the registry\'s published, versioned copy. Pin a released version, or a full commit SHA you have read.',
  },
  {
    kind: 'custom-registry',
    re: /\b(?:npm|pnpm|yarn|bun|npx)\b[^\n;&|]{0,300}?--registry[=\s]+(?!https:\/\/registry\.npmjs\.org(?:\/|\s|$))\S+|\b(?:npm|pnpm|yarn)\s+config\s+set\s+(?:@[\w.-]+:)?registry\b|\b(?:pip3?|pipx|uv|poetry)\b[^\n;&|]{0,300}?(?:--(?:extra-)?index-url|\s-i)[=\s]+(?!https:\/\/pypi\.org\/simple)https?:\/\/\S+|\bpip3?\b[^\n;&|]{0,300}?--trusted-host\b/i,
    message: 'Points an install at a package index other than the public npm registry or PyPI. A second index can serve a package with the same name as yours (dependency confusion). Confirm you own that index.',
  },
  {
    kind: 'install-scripts',
    re: /--unsafe-perm\b|--ignore-scripts[=\s]+false\b|\b(?:npm|pnpm)\s+config\s+set\s+ignore-scripts\s+false\b|--dangerously-allow-all-builds\b|\bpnpm\s+approve-builds\s+--all\b/i,
    message: 'Turns on package install scripts for every dependency, so any preinstall or postinstall script runs code on this machine. Allow build scripts package by package instead.',
  },
  {
    kind: 'system-wide',
    re: /\bsudo\s+(?:-[\w-]+\s+)*(?:npm|pnpm|yarn|pipx?3?|gem)\s+(?:install|i|add|global)\b|\bpip3?\s+install\b[^\n;&|]{0,300}?--break-system-packages\b/i,
    message: 'Installs packages system-wide, so their install scripts run as root or change the system Python. Use a project-local install, a virtualenv or a user prefix.',
  },
];

function enabled(env) {
  return /^(?:1|true|on|yes)$/i.test(String((env && env.THUMBGATE_RISKY_INSTALLS) || '').trim());
}

function isShellTool(toolName) {
  const parts = String(toolName || '').split('__');
  return /^(?:bash|shell|run_terminal_cmd|terminal|exec|command|run_shell_command)$/i.test(parts[parts.length - 1] || '');
}

function commandText(toolInput) {
  const raw = toolInput && (toolInput.command ?? toolInput.cmd);
  const flat = Array.isArray(raw) ? raw.join(' ') : String(raw || '');
  // Very long commands: read the head and the tail, like the other content checks.
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT / 2)}\n${flat.slice(-MAX_TEXT / 2)}` : flat;
}

/** The first risky-install kind a command matches, or null. */
function riskyInstallKind(command) {
  const text = String(command || '');
  if (!text) return null;
  const hit = CHECKS.find((c) => c.re.test(c.strip ? text.replace(c.strip, ' ') : text));
  return hit ? hit.kind : null;
}

function evaluateRiskyInstall(input = {}, env = process.env) {
  if (!enabled(env)) return null;
  const toolName = input.tool_name || input.toolName || '';
  if (!isShellTool(toolName)) return null;
  const kind = riskyInstallKind(commandText(input.tool_input || input.toolInput || {}));
  if (!kind) return null;
  const check = CHECKS.find((c) => c.kind === kind);
  return {
    decision: 'warn',
    gate: GATE,
    severity: 'medium',
    kind,
    message: `Risky install (${kind}): ${check.message} Warn-only: the install is not blocked. Turn this check off with THUMBGATE_RISKY_INSTALLS=0.`,
  };
}

module.exports = { GATE, CHECKS, evaluateRiskyInstall, riskyInstallKind };
