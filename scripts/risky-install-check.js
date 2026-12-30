'use strict';

/**
 * risky-install-check.js
 *
 * Opt-in, warn-only check on risky package installs in shell commands. Off unless THUMBGATE_RISKY_INSTALLS is
 * 1/true/on/yes. It never blocks. Response to Snyk's Evo Dependency Firewall preview (1 Dec 2026) and the
 * competitor watch of 3 Dec 2026, which asked for a "risky package installs" pack for npm, pip and curl | sh.
 *
 * What it names (one warning per call, the first that matches):
 *   - from-url:        an install (or npx/dlx/bunx/uvx/pipx run) from a git URL or web address
 *   - custom-registry: an npm registry or PyPI index other than the public one, or pip --trusted-host
 *   - install-scripts: --unsafe-perm, ignore-scripts turned off, or pnpm allowing every build script
 *   - system-wide:     sudo npm/pip/gem install, or pip --break-system-packages
 *
 * Already covered elsewhere, so not repeated here: lookalike package names (scripts/slopsquat-guard.js) and
 * download-then-execute chains such as curl | sh (the stateful-helper-script-bypass check in gates-engine).
 */

const GATE = 'risky-install';
const MAX_TEXT = 20000;

// npm accepts short and misspelled aliases of install (npm i, npm in, npm isntall ...).
const NPM_VERBS = String.raw`(?:install|isntall|i|in|ins|inst|insta|instal|isnt|isnta|isntal|add)`;
const PIP = String.raw`(?:pipx?3?(?:\.\d{1,2})?|python3?(?:\.\d{1,2})?\s+-m\s+pip)`;
// Install verbs, plus runners that fetch and run a package in one step (npx, pnpm dlx, bunx, uvx, pipx run).
const INSTALL_VERB = String.raw`\b(?:(?:npm|pnpm|bun)\s+${NPM_VERBS}|yarn\s+(?:global\s+)?add|${PIP}\s+install|uv\s+(?:pip\s+install|add|tool\s+install)|poetry\s+add|npx|pnpm\s+dlx|bunx|uvx|pipx\s+run)\b`;
const REMOTE_SOURCE = String.raw`(?:\bgit\+|\b(?:github|gitlab|bitbucket):|\bhttps?:\/\/)`;
// Option values that are not package sources: index and registry flags (judged by custom-registry) and proxies.
// Short pip flags are case-sensitive (-I is --ignore-installed, -F is not a pip flag), and -i/-f only count after pip.
const STRIP_RE = /(?:\s--(?:registry|index-url|extra-index-url|default-index|index|find-links|trusted-host|proxy|https-proxy|cert|cache)(?:=|\s+)\S{1,500})|(?:\s--@[\w.-]{1,100}:registry(?:=|\s+)\S{1,500})/gi;
const PIP_SHORT_INDEX_RE = /(\b(?:pip\w{0,6}|uv)\b[^\n;&|]{0,300}?\s)-[if](?:=|\s+)\S{1,500}/g;
const NPM_DEFAULT = String.raw`["']?https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)(?:\/|["']|\s|$)`;
const PYPI_DEFAULT = String.raw`["']?https:\/\/pypi\.org\/simple`;

const CHECKS = [
  {
    kind: 'from-url',
    re: new RegExp(String.raw`${INSTALL_VERB}[^\n;&|]{0,300}?${REMOTE_SOURCE}`, 'i'),
    strip: (text) => text.replace(STRIP_RE, ' ').replace(PIP_SHORT_INDEX_RE, '$1'),
    message: 'Installs or runs a package from a git URL or web address, which skips the registry\'s published, versioned copy. Pin a released version, or a full commit SHA you have read.',
  },
  {
    kind: 'custom-registry',
    re: new RegExp([
      String.raw`\b(?:npm|pnpm|yarn|bun|npx)\b[^\n;&|]{0,300}?\s--(?:@[\w.-]{1,100}:)?registry(?:=|\s+)(?!${NPM_DEFAULT})\S`,
      String.raw`\b(?:npm|pnpm|yarn)\s+config\s+set\s+(?:@[\w.-]{1,100}:)?(?:registry|npmRegistryServer)(?:=|\s+)(?!${NPM_DEFAULT})\S`,
      String.raw`\bnpm_config_(?:@[\w.-]{1,100}:)?registry=(?!${NPM_DEFAULT})\S`,
      String.raw`\bPIP_(?:EXTRA_)?INDEX_URL=(?!${PYPI_DEFAULT})\S|\bUV_(?:EXTRA_|DEFAULT_)?INDEX(?:_URL)?=(?!${PYPI_DEFAULT})\S`,
      String.raw`\b(?:pip\w{0,6}|pipx|uv|poetry|python3?\s+-m\s+pip)\b[^\n;&|]{0,300}?(?:--(?:extra-)?index-url|--default-index|--index|\s-i)(?:=|\s+)(?:[\w-]{1,100}=)?(?!${PYPI_DEFAULT})["']?https?:\/\/`,
      String.raw`\b(?:pip\w{0,6}|pipx|uv|python3?\s+-m\s+pip)\b[^\n;&|]{0,300}?(?:--find-links|\s-f)(?:=|\s+)["']?https?:\/\/`,
      String.raw`\b(?:pip\w{0,6}|pipx|uv|python3?\s+-m\s+pip)\b[^\n;&|]{0,300}?(?:--trusted-host|--allow-insecure-host)\b`,
    ].join('|'), 'i'), // npm reads npm_config_* case-insensitively (NPM_CONFIG_REGISTRY in CI)
    message: 'Points an install at a package index other than the public npm registry or PyPI. A second index can serve a package with the same name as yours (dependency confusion). Confirm you own that index.',
  },
  {
    kind: 'install-scripts',
    re: /--unsafe-perm(?!=false)\b|--ignore-scripts[=\s]+false\b|\b(?:npm|pnpm)\s+config\s+set\s+ignore-scripts\s+false\b|--dangerously-allow-all-builds\b|\bpnpm\s+approve-builds\s+--all\b/i,
    message: 'Turns on package install scripts for every dependency, so any preinstall or postinstall script runs code on this machine. Allow build scripts package by package instead.',
  },
  {
    kind: 'system-wide',
    re: new RegExp(String.raw`\bsudo\b[^\n;&|]{0,160}?(?:\b(?:npm|pnpm|yarn)\s+(?:${NPM_VERBS}|global)\b|(?:^|[\s/])${PIP}\s+install\b|\bgem\s+install\b)|\b${PIP}\s+install\b[^\n;&|]{0,300}?--break-system-packages\b`, 'i'),
    message: 'Installs packages system-wide, so their install scripts run as root or change the system Python. Use a project-local install, a virtualenv or a user prefix.',
  },
];

function enabled(env) {
  return /^(?:1|true|on|yes)$/i.test(String((env && env.THUMBGATE_RISKY_INSTALLS) || '').trim());
}

function isShellTool(toolName) {
  const parts = String(toolName || '').split('__');
  return /^(?:bash|shell|run_terminal_cmd|run_terminal_command|terminal|exec|command|run_shell_command)$/i.test(parts[parts.length - 1] || '');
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
  const hit = CHECKS.find((c) => c.re.test(c.strip ? c.strip(text) : text));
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
