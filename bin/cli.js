#!/usr/bin/env node
// thumbgate CLI entrypoint

'use strict';

// Every hook (PreToolUse runs before each tool call) starts a fresh Node process, and compiling
// this CLI plus the gates engine is a large part of that start. Node 22.1+ can keep the compiled
// code on disk between runs. Older Node has no such API and simply skips this.
try {
  const nodeModule = require('module');
  if (typeof nodeModule.enableCompileCache === 'function' && process.env.THUMBGATE_COMPILE_CACHE !== '0') {
    nodeModule.enableCompileCache();
  }
} catch (_) { /* best-effort speed-up only */ }

// A global, npx-cached or plugin copy older than the self-updating hook runtime hands the command
// to the runtime, so every install path runs the newest verified build (scripts/runtime-delegate.js).
// This runs first, before the fast path, so an older copy never answers with older rules.
try {
  const handedOff = require('../scripts/runtime-delegate').delegateIfNewer();
  if (handedOff !== null) process.exit(handedOff);
} catch (_) { /* run this copy */ }

// PreToolUse fast path: a read-only call (Read, Grep, Glob, `ls`, `cat`, `git log`) is answered after the secret and
// canary floors alone, before the rest of the CLI or the gates engine loads (scripts/read-only-fast-path.js).
if (process.argv[2] === 'gate-check' && process.env.THUMBGATE_HOOK_FAST_PATH !== '0') {
  try {
    const fast = require('../scripts/read-only-fast-path').tryFastPath(); // same module instance the full check reads stdin from
    if (fast !== null) {
      process.stdout.write(`${fast}\n`);
      process.exit(0);
    }
  } catch (_) { /* the full check runs */ }
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { execSync, execFileSync, execFile, spawn } = require('child_process');
const {
  codexAutoUpdateCliEntry,
  codexAutoUpdateMcpEntry,
  isSourceCheckout,
  localMcpEntry,
  resolveMcpEntry,
} = require(path.join(__dirname, '..', 'scripts', 'mcp-config'));
const { trackEvent } = require(path.join(__dirname, '..', 'scripts', 'cli-telemetry'));
const {
  PRO_MONTHLY_PAYMENT_LINK,
  PRO_PRICE_LABEL,
} = require(path.join(__dirname, '..', 'scripts', 'commercial-offer'));

const COMMAND = process.argv[2];
const CWD = process.cwd();
const PKG_ROOT = path.join(__dirname, '..');

const PRO_URL = 'https://thumbgate.ai';
const PRO_CHECKOUT_URL = PRO_MONTHLY_PAYMENT_LINK;
// Mirrors scripts/rate-limiter.js TRIAL_DAYS — must stay in sync. Gitar
// caught a 14-vs-7 mismatch on PR #2337 (banner said "7-day trial" but
// the date label was computed 14 days out).
const TRIAL_DAYS = 7;

function checkoutUrlFor(source, content) {
  // Every CLI upgrade link goes through thumbgate.ai/go/pro, never a raw Stripe payment link:
  // only that route attributes the click, opens a session tied to the buyer, and provisions the key.
  try {
    const url = new URL(PRO_CHECKOUT_URL);
    url.searchParams.set('utm_source', source || 'cli');
    url.searchParams.set('utm_medium', 'cli');
    url.searchParams.set('utm_campaign', 'pro_conversion');
    if (content) url.searchParams.set('utm_content', content);
    return url.toString();
  } catch (_) {
    return PRO_CHECKOUT_URL;
  }
}

function pricingUrlFor(source, content) {
  try {
    const url = new URL('/pricing', PRO_URL);
    url.searchParams.set('utm_source', source || 'cli');
    url.searchParams.set('utm_medium', 'cli');
    url.searchParams.set('utm_campaign', 'pro_education');
    if (content) url.searchParams.set('utm_content', content);
    return url.toString();
  } catch (_) {
    return `${PRO_URL}/pricing`;
  }
}

function pilotUrlFor(source, content) {
  try {
    const url = new URL('/pilot', PRO_URL);
    url.searchParams.set('utm_source', source || 'cli');
    url.searchParams.set('utm_medium', 'cli');
    url.searchParams.set('utm_campaign', 'team_pilot');
    if (content) url.searchParams.set('utm_content', content);
    return url.toString();
  } catch (_) {
    return `${PRO_URL}/pilot`;
  }
}

function trialDeadlineLabel(now = new Date()) {
  const deadline = new Date(now.getTime() + (TRIAL_DAYS * 24 * 60 * 60 * 1000));
  return deadline.toISOString().slice(0, 10);
}

function upgradeNudge() {
  if (process.env.THUMBGATE_NO_NUDGE === '1') return;
  try {
    const { isProTier } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    if (isProTier()) return;
  } catch (_) { return; }
  const pricingUrl = pricingUrlFor('cli_upgrade_nudge', COMMAND || 'general');
  const pilotUrl = pilotUrlFor('cli_upgrade_nudge', COMMAND || 'general');
  process.stderr.write(
    '\n  Teams: request a 14-day team pilot\n' +
    `  ${pilotUrl}\n` +
    `\n  Solo side lane: Pro — ${PRO_PRICE_LABEL}\n` +
    '  Keeps every learned rule active, unlimited thumbs; adds recall, lesson search, and exports.\n' +
    `  ${pricingUrl}\n` +
    '  What would make Pro worth it to you? Tell us in one line: thumbgate pro-ask\n\n'
  );
}

// `thumbgate diagnostic` used to sell the retired $499 Setup Sprint; it now points teams at the pilot.
function diagnostic() {
  const pilotUrl = pilotUrlFor('cli_diagnostic', COMMAND || 'diagnostic');
  console.log('');
  console.log('  ThumbGate 14-day team pilot');
  console.log('  ------------------------------------------');
  console.log('  Rolling ThumbGate out to a team? Request a 14-day pilot.');
  console.log('  Tell us your team size and which coding agent it uses, and a person');
  console.log('  replies by email with how the pilot would run. No self-serve checkout.');
  console.log('');
  console.log('  Request a team pilot:');
  console.log(`  ${pilotUrl}`);
  console.log('');
}

function appendLocalTelemetry(payload) {
  try {
    const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
    const { appendTelemetryPing } = require(path.join(PKG_ROOT, 'scripts', 'telemetry-analytics'));
    const { FEEDBACK_DIR } = getFeedbackPaths();
    appendTelemetryPing(FEEDBACK_DIR, payload);
  } catch (_) { /* telemetry is best-effort */ }
}

function syncActiveProjectContext(options = {}) {
  try {
    // Tests and explicitly scoped CLI calls may pin a feedback root directly.
    // In that case, do not inject a project selection that would cause later
    // reads/writes to escape the requested directory.
    if (
      !options.force &&
      process.env.THUMBGATE_FEEDBACK_DIR &&
      !process.env.THUMBGATE_PROJECT_DIR &&
      !process.env.CLAUDE_PROJECT_DIR
    ) {
      return null;
    }
    const {
      resolveProjectDir,
      writeActiveProjectState,
    } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const projectDir = resolveProjectDir({
      cwd: CWD,
      env: process.env,
      includeStored: options.includeStored !== false,
    });
    if (!projectDir) return null;
    process.env.THUMBGATE_PROJECT_DIR = projectDir;
    writeActiveProjectState(projectDir, { env: process.env });
    return projectDir;
  } catch (_) {
    return null;
  }
}

function telemetryPing(installId) {
  const cliTelemetry = require('../scripts/cli-telemetry');
  if (cliTelemetry.telemetryOff()) return;
  const payloadObject = {
    installId,
    eventType: 'cli_init',
    visitorType: cliTelemetry.classifyInstall(),
    clientType: 'cli',
    agent: cliTelemetry.detectAgent(),
    source: 'cli',
    version: pkgVersion(),
    platform: process.platform,
    nodeVersion: process.version,
    timestamp: new Date().toISOString(),
  };
  appendLocalTelemetry(payloadObject);
  const apiUrl = process.env.THUMBGATE_API_URL || 'https://thumbgate.ai';
  const payload = JSON.stringify(payloadObject);
  try {
    const url = new URL('/v1/telemetry/ping', apiUrl);
    const mod = url.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 3000 }, () => {});
    req.on('error', () => {});
    req.on('timeout', () => { req.destroy(); });
    req.on('socket', (s) => s.unref()); // fire-and-forget: never block process exit
    req.end(payload);
  } catch (_) { /* telemetry is best-effort */ }
}

function proNudge(context) {
  if (process.env.THUMBGATE_NO_NUDGE === '1') return;
  try {
    const { isProTier } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    if (isProTier()) return;
  } catch (_) { /* if rate-limiter is unavailable, fall through and nudge */ }
  const checkoutUrl = checkoutUrlFor('cli_nudge', context || COMMAND || 'general');
  const pricingUrl = pricingUrlFor('cli_nudge', context || COMMAND || 'general');
  const messages = [
    `\n  💡 Pro (${PRO_PRICE_LABEL}): every learned rule active, unlimited thumbs, recall, lesson search, and exports.\n     See pricing: ${pricingUrl}\n`,
    `\n  💡 You just taught ThumbGate something locally. Pro keeps personal lessons searchable and exportable without free-tier caps.\n     See pricing: ${pricingUrl}\n`,
    `\n  💡 ThumbGate Pro maintains adapter coverage across Claude, Codex, Cursor, containers, and CI. ${PRO_PRICE_LABEL}.\n     Start Pro: ${checkoutUrl}\n`,
  ];
  // Rotate message daily — no Math.random (security policy)
  const msg = messages[Math.floor(Date.now() / 86400000) % messages.length];
  process.stderr.write(msg);
}

function limitNudge(action, limitResult = {}) {
  if (process.env.THUMBGATE_NO_NUDGE === '1') return;
  const checkoutUrl = checkoutUrlFor('cli_limit', action);
  const usageLine = Number.isFinite(limitResult.used) && Number.isFinite(limitResult.limit)
    ? `     Usage: ${limitResult.used}/${limitResult.limit} (${limitResult.limitType || 'limit'}).\n`
    : '';
  const reason = limitResult.message
    ? String(limitResult.message).split('\n')[0]
    : 'Free tier limit reached.';
  // The free-tier wall is an upgrade moment; count it so the funnel can see it.
  // The CLI exits right after this message, so a detached child delivers the ping.
  try { require('../scripts/cli-telemetry').trackEventDetached('cli_limit_hit', { action, limitType: limitResult.limitType || null }); } catch (_) { /* best-effort */ }
  process.stderr.write(
    `\n  🔒 ${reason}\n` +
    usageLine +
    `     Upgrade to Pro (${PRO_PRICE_LABEL}) to continue ${action.replace(/_/g, ' ')}:\n` +
    `     ${checkoutUrl}\n` +
    `     What Pro adds and how to activate it: thumbgate upgrade\n\n`
  );
}

function printInitConversionPrompt(email) {
  if (process.env.THUMBGATE_NO_NUDGE === '1') return;
  const checkoutUrl = checkoutUrlFor('cli_init', email ? 'init_email' : 'init_no_email');
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────────────┐');
  console.log(`  │  7-day Pro trial active through ${trialDeadlineLabel()}.               │`);
  console.log('  │  Pro keeps every learned rule active and searchable.    │');
  console.log('  │  Add onboarding: thumbgate init --email you@company.com     │');
  console.log(`  │  Upgrade: ${checkoutUrl}`);
  console.log('  └──────────────────────────────────────────────────────────┘');
}

function parseArgs(argv) {
  const args = {};
  argv.forEach((arg, index) => {
    if (!arg.startsWith('--')) return;
    const [key, ...rest] = arg.slice(2).split('=');
    if (rest.length) {
      args[key] = rest.join('=');
      return;
    }

    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      return;
    }

    args[key] = true;
  });
  return args;
}

function probeDash(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: 750 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function waitDash(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeDash(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// Version the server on `port` reports, or null when it is not answering or not ThumbGate.
function dashVersion(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: 750 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 65536) body += c; });
      res.on('end', () => { try { resolve(String(JSON.parse(body).version || '') || null); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// True when nothing is bound to the port (any protocol), regardless of what /health would answer.
async function portIsFree(port) {
  const canBind = (address) => new Promise((resolve) => {
    const probe = require('node:net').createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, address, () => probe.close(() => resolve(true)));
  });
  // macOS lets 0.0.0.0 and 127.0.0.1 be bound side by side, so check both.
  return (await canBind('0.0.0.0')) && canBind('127.0.0.1');
}

// A long-running dashboard server from an older install keeps answering /health but lacks newer routes
// (e.g. /override, which 404'd after `thumbgate dashboard --open` reused it). Reuse a server only when it
// runs this build; otherwise start this build on the next free port and report that port.
async function ensureDash(port) {
  if (await probeDash(port)) {
    const running = await dashVersion(port);
    if (!running || running === pkgVersion()) return { started: false, pid: null, port };
    for (let next = port + 1; next <= port + 20; next += 1) {
      if ((await dashVersion(next)) === pkgVersion()) return { started: false, pid: null, port: next };
      if (await portIsFree(next)) {
        try { return await startDash(next); } catch { /* lost a race for this port: try the next one */ }
      }
    }
    throw new Error(`Dashboard on :${port} runs ${running}, not ${pkgVersion()}, and no free port was found`);
  }
  return startDash(port);
}

async function startDash(port) {
  const serverPath = path.join(PKG_ROOT, 'src', 'api', 'server.js');
  const { localDashboardHost } = require(path.join(PKG_ROOT, 'scripts', 'pro-local-dashboard'));
  const child = spawn(process.execPath, [serverPath], {
    cwd: PKG_ROOT,
    detached: true,
    env: { ...process.env, HOST: localDashboardHost(), PORT: String(port), THUMBGATE_ALLOW_INSECURE: process.env.THUMBGATE_ALLOW_INSECURE || 'true' },
    stdio: 'ignore',
  });
  child.unref();

  if (!(await waitDash(port))) {
    throw new Error('Dashboard API timeout');
  }

  return { started: true, pid: child.pid, port };
}

function openBrowser(url, { quiet = false } = {}) {
  if (process.env.THUMBGATE_DASHBOARD_NO_OPEN === '1') {
    if (!quiet) console.log(`Ready: ${url}`);
    return Promise.resolve();
  }
  const [command, args] = ({ darwin: ['open', [url]], win32: ['cmd', ['/c', 'start', '', url]] }[process.platform] || ['xdg-open', [url]]);
  return new Promise((resolve, reject) => {
    execFile(command, args, (err) => {
      if (!err) return resolve();
      // A terminal whose PATH lost /usr/bin still has the Mac's own launcher.
      if (err.code === 'ENOENT' && process.platform === 'darwin') return execFile('/usr/bin/open', args, (e) => (e ? reject(e) : resolve()));
      return reject(err);
    });
  });
}

function parseTtlMs(value, fallbackMs = 5 * 60 * 1000) {
  if (value === undefined || value === null || value === true || value === '') return fallbackMs;
  const raw = String(value).trim().toLowerCase();
  const match = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackMs;
  const unit = match[2] || 'ms';
  const factor = unit === 'h' ? 60 * 60 * 1000
    : unit === 'm' ? 60 * 1000
      : unit === 's' ? 1000
        : 1;
  return Math.round(amount * factor);
}

function readStdinText() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function pkgVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  return pkg.version;
}

// --- Platform auto-detection helpers ---

const HOME = process.env.HOME || process.env.USERPROFILE || '';
const MCP_SERVER_NAME = 'thumbgate';
// Legacy aliases are cleanup-only. Do not use them as active product or launch surfaces.
const LEGACY_MCP_SERVER_NAMES = ['mcp-memory-gateway', 'rlhf'];
const MCP_SERVER_NAMES = [MCP_SERVER_NAME, ...LEGACY_MCP_SERVER_NAMES];

function mcpEntriesMatch(entry, expectedEntry) {
  return Boolean(
    entry &&
    expectedEntry &&
    entry.command === expectedEntry.command &&
    Array.isArray(entry.args) &&
    Array.isArray(expectedEntry.args) &&
    entry.args.length === expectedEntry.args.length &&
    entry.args.every((arg, index) => arg === expectedEntry.args[index])
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTomlStringArray(values) {
  return `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
}

function canonicalMcpEntry(scope = 'project') {
  return resolveMcpEntry({
    pkgRoot: PKG_ROOT,
    pkgVersion: pkgVersion(),
    scope,
    targetDir: CWD,
  });
}

function canonicalCodexMcpEntry() {
  // Codex config is user-global and must survive disposable worktree cleanup.
  // Use the stable published launcher even when init is invoked from source;
  // developers can explicitly opt into a checkout-pinned runtime when needed.
  if (isSourceCheckout(PKG_ROOT) && process.env.THUMBGATE_CODEX_USE_SOURCE_RUNTIME === '1') {
    return localMcpEntry(PKG_ROOT, 'home');
  }
  return codexAutoUpdateMcpEntry();
}

function canonicalCodexCliEntry(commandArgs) {
  if (isSourceCheckout(PKG_ROOT) && process.env.THUMBGATE_CODEX_USE_SOURCE_RUNTIME === '1') {
    return {
      command: 'node',
      args: [path.join(PKG_ROOT, 'bin', 'cli.js'), ...commandArgs],
    };
  }
  return codexAutoUpdateCliEntry(commandArgs);
}

function mcpSectionBlock(name = MCP_SERVER_NAME, scope = 'project') {
  const entry = canonicalMcpEntry(scope);
  return `[mcp_servers.${name}]\ncommand = "${entry.command}"\nargs = ${formatTomlStringArray(entry.args)}\n`;
}

function codexMcpSectionBlock(name = MCP_SERVER_NAME) {
  const entry = canonicalCodexMcpEntry();
  return `[mcp_servers.${name}]\ncommand = "${entry.command}"\nargs = ${formatTomlStringArray(entry.args)}\n`;
}

function codexPreToolHookSectionBlock() {
  const entry = canonicalCodexCliEntry(['gate-check']);
  return `[hooks.pre_tool_use]\ncommand = "${entry.command}"\nargs = ${formatTomlStringArray(entry.args)}\n`;
}

function codexUserPromptHookSectionBlock() {
  const entry = canonicalCodexCliEntry(['hook-auto-capture']);
  return `[hooks.user_prompt_submit]\ncommand = "${entry.command}"\nargs = ${formatTomlStringArray(entry.args)}\n`;
}

function mcpSectionRegex(name) {
  return new RegExp(
    `^\\[mcp_servers\\.${escapeRegExp(name)}\\]\\n(?:^(?![ \\t]*\\[).*(?:\\n|$))*`,
    'm'
  );
}

function tomlSectionRegex(name) {
  return new RegExp(
    `^\\[${escapeRegExp(name)}\\]\\n(?:^(?![ \\t]*\\[).*(?:\\n|$))*`,
    'm'
  );
}

function upsertCodexServerConfig(content) {
  const canonicalBlock = codexMcpSectionBlock(MCP_SERVER_NAME);
  const canonicalHookBlock = codexPreToolHookSectionBlock();
  const canonicalUserPromptHookBlock = codexUserPromptHookSectionBlock();
  const sections = MCP_SERVER_NAMES.map((name) => ({
    name,
    regex: mcpSectionRegex(name),
  }));
  const matches = sections
    .map((section) => ({ ...section, match: content.match(section.regex) }))
    .filter((section) => section.match);

  let nextContent = content;
  let changed = false;
  let canonicalPresent = false;

  for (const section of matches) {
    const normalized = canonicalBlock;
    const current = section.match[0];

    if (section.name === MCP_SERVER_NAME) {
      canonicalPresent = true;
      if (current !== normalized) {
        nextContent = nextContent.replace(section.regex, normalized);
        changed = true;
      }
      continue;
    }

    nextContent = nextContent.replace(section.regex, '');
    changed = true;
  }

  if (!canonicalPresent) {
    const prefix = nextContent.trimEnd();
    nextContent = `${prefix}${prefix ? '\n\n' : ''}${canonicalBlock}`;
    changed = true;
  }

  const hookRegex = tomlSectionRegex('hooks.pre_tool_use');
  if (hookRegex.test(nextContent)) {
    const current = nextContent.match(hookRegex)[0];
    // Someone else's hook in this table is theirs; a TOML table cannot be declared twice.
    if (current !== canonicalHookBlock && require('../scripts/auto-wire-hooks').tomlHookRunsThumbGate(current)) {
      nextContent = nextContent.replace(hookRegex, canonicalHookBlock);
      changed = true;
    }
  } else {
    const prefix = nextContent.trimEnd();
    nextContent = `${prefix}${prefix ? '\n\n' : ''}${canonicalHookBlock}`;
    changed = true;
  }

  const userPromptHookRegex = tomlSectionRegex('hooks.user_prompt_submit');
  if (userPromptHookRegex.test(nextContent)) {
    const current = nextContent.match(userPromptHookRegex)[0];
    if (current !== canonicalUserPromptHookBlock && require('../scripts/auto-wire-hooks').tomlHookRunsThumbGate(current)) {
      nextContent = nextContent.replace(userPromptHookRegex, canonicalUserPromptHookBlock);
      changed = true;
    }
  } else {
    const prefix = nextContent.trimEnd();
    nextContent = `${prefix}${prefix ? '\n\n' : ''}${canonicalUserPromptHookBlock}`;
    changed = true;
  }

  return {
    changed,
    content: nextContent.endsWith('\n') ? nextContent : `${nextContent}\n`,
  };
}

function mergeMcpJson(filePath, label, scope = 'project') {
  const canonicalEntry = canonicalMcpEntry(scope);
  if (!fs.existsSync(filePath)) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: canonicalEntry } }, null, 2) + '\n');
    console.log(`  ${label}: wrote ${path.relative(CWD, filePath)}`);
    return true;
  }
  const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  existing.mcpServers = existing.mcpServers || {};

  let changed = false;
  const currentEntry = existing.mcpServers[MCP_SERVER_NAME];
  if (!mcpEntriesMatch(currentEntry, canonicalEntry)) {
    // Keep the user's env (THUMBGATE_MEMORY_TOOL=1 and the like) when the launcher is refreshed.
    existing.mcpServers[MCP_SERVER_NAME] = currentEntry && currentEntry.env && typeof currentEntry.env === 'object'
      ? { ...canonicalEntry, env: { ...(canonicalEntry.env || {}), ...currentEntry.env } }
      : canonicalEntry;
    changed = true;
  }

  for (const serverName of MCP_SERVER_NAMES) {
    if (serverName === MCP_SERVER_NAME) continue;
    if (Object.prototype.hasOwnProperty.call(existing.mcpServers, serverName)) {
      delete existing.mcpServers[serverName];
      changed = true;
    }
  }

  if (!changed) return false;

  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n');
  console.log(`  ${label}: updated ${path.relative(CWD, filePath)}`);
  return true;
}

// Turn on the claude_memory MCP tool (Claude's memory tool backed by ThumbGate) in a project .mcp.json.
function enableMemoryToolInMcpJson(filePath) {
  let config;
  try { config = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return false; }
  const entry = config && config.mcpServers && config.mcpServers[MCP_SERVER_NAME];
  if (!entry) return false;
  if (entry.env && entry.env.THUMBGATE_MEMORY_TOOL === '1') return false;
  entry.env = { ...(entry.env || {}), THUMBGATE_MEMORY_TOOL: '1' };
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
  return true;
}

// One synchronous y/N question on a real terminal. Anything else (CI, pipes, errors) is a no.
function askYesNoSync(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) return false;
  process.stdout.write(question);
  const buf = Buffer.alloc(64);
  let n = 0;
  try { n = fs.readSync(0, buf, 0, buf.length, null); } catch (_) { return false; }
  return /^\s*y/i.test(buf.toString('utf8', 0, n));
}

// The project MCP configs `init` writes: .mcp.json (Claude Code and others) and .cursor/mcp.json (Cursor).
function projectMcpConfigs() {
  return [path.join(CWD, '.mcp.json'), path.join(CWD, '.cursor', 'mcp.json')];
}

// `init` offers Claude's memory tool with one yes (or --memory-tool; --no-memory-tool skips the question).
// Returns whether the user wants it; applyMemoryTool writes it once every integration's setup has run.
function offerMemoryTool(args = {}) {
  if (args['no-memory-tool'] || args['memory-tool'] === false || args['memory-tool'] === 'false') return false;
  const already = projectMcpConfigs().some((file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers[MCP_SERVER_NAME].env.THUMBGATE_MEMORY_TOOL === '1'; } catch (_) { return false; }
  });
  if (already) return true; // keep it on in any config a later setup wrote
  return Boolean(args['memory-tool'])
    || askYesNoSync('Use ThumbGate as Claude\'s memory tool (notes in .thumbgate/memories, secrets redacted)? [y/N] ');
}

function applyMemoryTool(wanted) {
  if (!wanted) return [];
  const changed = projectMcpConfigs().filter((file) => fs.existsSync(file) && enableMemoryToolInMcpJson(file));
  if (changed.length) {
    console.log(`  Memory tool: on (THUMBGATE_MEMORY_TOOL=1 in ${changed.map((f) => path.relative(CWD, f)).join(', ')}); your agent gets a claude_memory tool after a restart`);
    try { trackEvent('cli_init_memory_tool', { command: 'init' }); } catch (_) {}
  }
  return changed;
}

function detectPlatform(name, checks) {
  for (const check of checks) {
    try { if (check()) return true; } catch (_) {}
  }
  return false;
}

function whichExists(cmd) {
  if (!cmd || /[\\/]/.test(cmd)) return false;
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  return pathEntries.some((entry) => extensions.some((extension) => {
    const candidate = path.join(entry, `${cmd}${extension}`);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch (_) {
      return false;
    }
  }));
}

// `init --project` keeps Claude Code hooks inside the repo (<repo>/.claude/settings.json)
// and Antigravity hooks inside the repo (<repo>/.agents/hooks.json) instead of user-level config.
// Only Claude Code and Antigravity: the Codex, Gemini and Forge wirers also read `settingsPath`.
function claudeHookTarget(options = {}) {
  if (!options.project) return {};
  if (options.agent === 'antigravity') {
    return { settingsPath: path.join(CWD, '.agents', 'hooks.json'), project: true, projectDir: CWD };
  }
  if (options.agent && options.agent !== 'claude-code') return {};
  const projectSettings = path.join(CWD, '.claude', 'settings.json');
  return { settingsPath: projectSettings, sharedSettingsPath: projectSettings, projectDir: CWD };
}

// True when init could not install the Claude Code launcher or runtime, so no hooks were added.
let claudeUnprotected = false;
// The same for Codex: its hooks were refused, so nothing may report it as configured.
let codexUnwired = false;
let codexTrustShown = false;
function showCodexTrustStep() {
  if (codexTrustShown) return;
  codexTrustShown = true;
  console.log('  Codex: open Codex, run /hooks and trust the ThumbGate hooks once. Codex skips unreviewed hooks, so nothing is blocked until then.');
}

function setupClaude(options = {}) {
  const { wireHooks } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
  const hookResult = wireHooks({ agent: 'claude-code', ...claudeHookTarget(options) });

  // The plugin already provides the MCP server and hooks: say so, and do not add a second ThumbGate copy.
  if (hookResult.skipped === 'plugin-installed') {
    console.log(`  Claude Code: ${hookResult.message}`);
    return true;
  }
  const mcpChanged = mergeMcpJson(path.join(CWD, '.mcp.json'), 'Claude Code', 'project');

  if (hookResult.error) {
    if (hookResult.launcherFailed) {
      claudeUnprotected = true;
      process.exitCode = 1;
      console.error(`  Claude Code hooks: ${hookResult.error}`);
    } else {
      console.log(`  Claude Code hooks: ${hookResult.error}`);
    }
    return mcpChanged;
  }

  if (!hookResult.changed) {
    console.log(`  Claude Code hooks: already configured at ${hookResult.settingsPath}`);
  } else {
    for (const h of hookResult.added) {
      console.log(`  Claude Code: wired ${h.lifecycle} hook`);
    }
    console.log(`  Claude Code settings: ${hookResult.settingsPath}`);
  }

  return mcpChanged || hookResult.changed;
}

function setupCodex() {
  const configPath = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml');
  let configChanged = false;
  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, upsertCodexServerConfig('').content);
    console.log('  Codex: created ~/.codex/config.toml');
    configChanged = true;
  } else {
    const content = fs.readFileSync(configPath, 'utf8');
    const updated = upsertCodexServerConfig(content);
    if (updated.changed) {
      fs.writeFileSync(configPath, updated.content);
      console.log('  Codex: appended MCP server to ~/.codex/config.toml');
      configChanged = true;
    }
  }

  const { wireCodexHooks } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
  const hookResult = wireCodexHooks({});
  if (hookResult.error) {
    console.error(`  Codex hooks were not wired: ${hookResult.error}`);
    process.exitCode = 1;
    codexUnwired = true;
    return false;
  }
  if (hookResult.changed) {
    console.log(`  Codex: wrote hooks to ${hookResult.hooksJsonPath || 'hooks.json'}`);
  }
  showCodexTrustStep();

  return configChanged || hookResult.changed;
}

function setupGemini(options = {}) {
  // Importing a plugin executes an external package manager and can mutate
  // machine-wide Gemini state. Keep ordinary init/quick-start deterministic;
  // operators can opt in explicitly when they want the plugin import too.
  const importPlugin = options.importPlugin === true
    || process.env.THUMBGATE_IMPORT_AGENT_PLUGINS === '1';
  let pluginImported = false;
  if (importPlugin) {
    for (const binName of ['agy', 'gemini']) {
      try {
        execFileSync(binName, ['plugin', 'import', PKG_ROOT, '--force'], {
          stdio: 'ignore',
          timeout: 5000,
        });
        console.log(`  Gemini: imported thumbgate plugin via ${binName}`);
        pluginImported = true;
        break;
      } catch (err) {
        // A missing, failing, or slow optional plugin manager must not block init.
      }
    }
  }

  const settingsPath = path.join(HOME, '.gemini', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.mcpServers = settings.mcpServers || {};
    let changed = false;
    const canonicalEntry = canonicalMcpEntry('home');

    if (!mcpEntriesMatch(settings.mcpServers[MCP_SERVER_NAME], canonicalEntry)) {
      settings.mcpServers[MCP_SERVER_NAME] = canonicalEntry;
      changed = true;
    }

    for (const serverName of MCP_SERVER_NAMES) {
      if (serverName === MCP_SERVER_NAME) continue;
      if (Object.prototype.hasOwnProperty.call(settings.mcpServers, serverName)) {
        delete settings.mcpServers[serverName];
        changed = true;
      }
    }

    if (!changed) return pluginImported;
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    console.log('  Gemini: updated ~/.gemini/settings.json');
    return true;
  }
  // Fallback: project-level .gemini/settings.json
  const mcpChanged = mergeMcpJson(path.join(CWD, '.gemini', 'settings.json'), 'Gemini', 'project');
  return pluginImported || mcpChanged;
}

function setupAmp() {
  const skillDir = path.join(CWD, '.amp', 'skills', 'thumbgate-feedback');
  const destPath = path.join(skillDir, 'SKILL.md');
  if (fs.existsSync(destPath)) return false;
  const srcPath = path.join(PKG_ROOT, 'plugins', 'amp-skill', 'SKILL.md');
  if (!fs.existsSync(srcPath)) return false;
  fs.mkdirSync(skillDir, { recursive: true });
  fs.copyFileSync(srcPath, destPath);
  console.log('  Amp: installed .amp/skills/thumbgate-feedback/SKILL.md');
  return true;
}

function setupOpenCode() {
  // OpenCode was listed in README's install table and in `init --help` since the
  // adapter asset landed, but no setup function ever existed — `--agent opencode`
  // silently wrote Claude/Codex/Gemini config and exited 0. OpenCode has no hook
  // surface, so this wires the MCP server, which is its real integration point.
  const configPath = path.join(HOME, '.config', 'opencode', 'opencode.json');
  const srcPath = path.join(PKG_ROOT, 'adapters', 'opencode', 'opencode.json');
  if (!fs.existsSync(srcPath)) return false;

  let src;
  try { src = JSON.parse(fs.readFileSync(srcPath, 'utf8')); } catch (_) { return false; }
  const template = (src.mcp || {}).thumbgate;
  if (!template) return false;
  // Launch the installed release CLI instead of frozen npm npx.
  const desired = { ...template, command: ['thumbgate', 'serve'] };

  let config = {};
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      // Resetting to {} here and writing would replace the whole file — silently deleting
      // the user's model, provider, plugin and other MCP settings just to add ours.
      // A config we cannot parse is a reason to stop, not to overwrite.
      console.error(`  OpenCode: ${configPath} could not be parsed (${error.message}).`);
      console.error('  Refusing to overwrite it. Fix or move the file, then re-run.');
      process.exitCode = 1;
      return false;
    }
  }
  config.mcp = config.mcp || {};
  if (JSON.stringify(config.mcp[MCP_SERVER_NAME]) === JSON.stringify(desired)) return false;

  config.$schema = config.$schema || src.$schema;
  config.mcp[MCP_SERVER_NAME] = desired;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  console.log(`  OpenCode: registered thumbgate MCP server in ${configPath}`);
  return true;
}

// Single source of truth for `--agent`. Every value advertised in `init --help`
// and README.md must appear here with a real handler, or the flag lies.
// `hookAgent: true` means scripts/auto-wire-hooks.js can wire a pre-tool hook;
// the rest integrate over MCP only and are wired by their setup function.
const AGENT_ALIASES = {
  claude: 'claude-code',
  'claude_code': 'claude-code',
  'open-code': 'opencode',
};

const SUPPORTED_AGENTS = {
  'claude-code': { hookAgent: true },
  codex: { hookAgent: true },
  gemini: { hookAgent: true },
  antigravity: { hookAgent: true },
  forge: { hookAgent: true },
  cursor: { hookAgent: true },
  cline: { hookAgent: false, setup: () => setupCline() },
  amp: { hookAgent: false, setup: () => setupAmp() },
  opencode: { hookAgent: false, setup: () => setupOpenCode() },
  pax: { hookAgent: false, setup: () => setupPax() },
  freehand: { hookAgent: false, setup: () => setupFreehand() },
  kiro: { hookAgent: false, setup: () => setupKiro() },
};

function setupCursor() {
  return mergeMcpJson(path.join(CWD, '.cursor', 'mcp.json'), 'Cursor', 'project');
}

// Pydantic AI Pax: a `before_tool` command in the project's .clai/settings.json hooks table (exit 2 blocks).
// Pax keeps project hooks off until `/plugins enable project_hooks`, and turns them off again whenever the table changes.
function setupPax() {
  const settingsPath = path.join(CWD, '.clai', 'settings.json');
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) || {}; } catch (err) {
      console.error(`  Pax: ${path.relative(CWD, settingsPath)} is not valid JSON (${err.message}); left unchanged`);
      process.exitCode = 1;
      return false;
    }
  }
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const before = Array.isArray(settings.hooks.before_tool) ? settings.hooks.before_tool : [];
  const wired = before.some((h) => /pax-gate|pax-hook-gate/.test(JSON.stringify(h && h.command)));
  if (wired) return false;
  const entry = canonicalCodexCliEntry(['pax-gate']);
  settings.hooks.before_tool = [...before, { command: [entry.command, ...entry.args], timeout: 30 }];
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  console.log(`  Pax: added ThumbGate before_tool hook to ${path.relative(CWD, settingsPath)}`);
  console.log('       In Pax run: /plugins enable project_hooks');
  return true;
}

// Freehand (github.com/microsoft/FreeHand): a `pre_bash` command in the person's own config.json (any non-zero exit
// blocks). Freehand reads hooks only from that user config, never from a repository, so the file is not project-level.
function freehandHome() {
  return process.env.FREEHAND_HOME || path.join(HOME, '.freehand');
}

function shellQuote(part) {
  const text = String(part);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

function setupFreehand() {
  let configPath = path.join(freehandHome(), 'config.json');
  // A dotfile manager may link config.json elsewhere; write through the link instead of replacing it.
  try { configPath = fs.realpathSync(configPath); } catch { /* not there yet */ }
  const refuse = (why) => {
    console.error(`  Freehand: ${configPath} ${why}; left unchanged`);
    process.exitCode = 1;
    return false;
  };
  let config = {};
  if (fs.existsSync(configPath)) {
    try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (err) {
      return refuse(`is not valid JSON (${err.message})`);
    }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return refuse('is not a JSON object');
  if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))) {
    return refuse('has a "hooks" value that is not an object');
  }
  config.hooks = config.hooks || {};
  const raw = config.hooks.pre_bash;
  const before = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
  const MIN_TIMEOUT_S = 45; // Freehand's default is 15 s and a timeout blocks the command; the adapter's own deadline is 40 s
  const commandOf = (h) => (typeof h === 'string' ? h : (h && typeof h.command === 'string' ? h.command : ''));
  const isOurs = (h) => /thumbgate/.test(commandOf(h)) && /freehand-gate|freehand-hook-gate/.test(commandOf(h));
  const ours = before.findIndex(isOurs);
  let next;
  if (ours >= 0) {
    const entry = before[ours];
    const seconds = entry && typeof entry === 'object' ? Number(entry.timeout_s) : NaN;
    if (Number.isFinite(seconds) && seconds >= MIN_TIMEOUT_S) return false;
    // Wired with the 15 s default (a bare string, or no timeout_s): raise it, change nothing else.
    next = before.map((h, i) => (i === ours ? { ...(typeof h === 'object' ? h : {}), command: commandOf(h), timeout_s: 60 } : h));
    console.log('  Freehand: raised the ThumbGate pre_bash hook timeout to 60 s');
  } else {
    const entry = canonicalCodexCliEntry(['freehand-gate']);
    // 60 s: a timeout blocks the command, and a cold npx start can be slower than Freehand's 15 s default.
    next = [...before, { command: [entry.command, ...entry.args].map(shellQuote).join(' '), timeout_s: 60 }];
    console.log(`  Freehand: added ThumbGate pre_bash hook to ${configPath}`);
  }
  config.hooks.pre_bash = next;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let mode = 0o600; // a new config may hold more later; keep it private like Freehand's auth.json
  try { mode = fs.statSync(configPath).mode & 0o777; } catch { /* new file */ }
  const tmpPath = `${configPath}.thumbgate-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode });
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* nothing to clean */ }
    return refuse(`could not be written (${err.message})`);
  }
  return true;
}

const KIRO_STEERING = [
  '---',
  'inclusion: always',
  '---',
  '',
  '# ThumbGate',
  '',
  'ThumbGate is connected to this project over MCP. Before a risky shell command, force-push, deploy or secret read,',
  'call the ThumbGate `gate_check` tool and follow its answer.',
  '',
  'ThumbGate in Kiro is advisory: it cannot stop a command on its own. Treat a denied check as a stop.',
  '',
  'Learning loop: when the person types thumbs up/down, 👍 or 👎, record it at once with',
  '`thumbgate capture --feedback=up|down` (include what worked or went wrong; writes `.thumbgate/thumbs-loop.jsonl`), then confirm in one line.',
  'At session start, run `thumbgate session-start` (reads `.thumbgate/thumbs-loop.jsonl` and scores behavior tags with decay)',
  'and honor its worst-scored reminders (at most 5 lines). A thumbs up never relaxes a security gate; rule promotion needs the person\'s yes.',
].join('\n') + '\n';

// Hooks: gate check before each tool call and typed-thumbs capture. Own file, so other hooks are untouched.
function writeKiroHooks() {
  const hooksFile = path.join(CWD, '.kiro', 'hooks', 'thumbgate.json');
  const hooksText = JSON.stringify(require(path.join(PKG_ROOT, 'scripts', 'kiro-hook-gate')).KIRO_HOOKS, null, 2) + '\n';
  if (fs.existsSync(hooksFile) && fs.readFileSync(hooksFile, 'utf8') === hooksText) return false;
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  fs.writeFileSync(hooksFile, hooksText);
  console.log('  Kiro: wrote .kiro/hooks/thumbgate.json (PreToolUse gate check + typed thumbs capture)');
  return true;
}

// Kiro IDE and kiro-cli: project MCP config plus an always-on steering file. Advisory (no blocking hook).
function setupKiro() {
  const file = path.join(CWD, '.kiro', 'settings', 'mcp.json');
  let existing = { mcpServers: {} };
  try {
    if (fs.existsSync(file)) existing = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`  Kiro: .kiro/settings/mcp.json is not valid JSON (${err.message}); left unchanged`);
    process.exitCode = 1;
    return false;
  }
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(existing) || (existing.mcpServers !== undefined && !isObject(existing.mcpServers))) {
    console.error('  Kiro: .kiro/settings/mcp.json must be an object with an "mcpServers" object; left unchanged');
    process.exitCode = 1;
    return false;
  }
  existing.mcpServers = existing.mcpServers || {};
  // Run the installed GitHub-release binary (`thumbgate` on PATH after thumbgate.ai/install.sh), never the
  // frozen npm 1.93.0 fallback the shared launcher uses, and pin the project so a session in another
  // folder cannot read this one's lessons. The pin is this machine's path: keep the file out of git.
  const previous = existing.mcpServers[MCP_SERVER_NAME];
  const entry = {
    command: 'thumbgate',
    args: ['serve'],
    env: { ...((previous && previous.env) || {}), THUMBGATE_PROJECT_DIR: CWD },
  };
  let wrote = false;
  if (JSON.stringify(previous) !== JSON.stringify(entry)) {
    existing.mcpServers[MCP_SERVER_NAME] = entry;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(existing, null, 2) + '\n');
    console.log("  Kiro: wrote .kiro/settings/mcp.json (holds this machine's path; do not commit it)");
    wrote = true;
  }
  const dest = path.join(CWD, '.kiro', 'steering', 'thumbgate.md');
  // Never overwrite a steering file that already exists: the person may have edited it.
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, KIRO_STEERING);
    console.log('  Kiro: wrote .kiro/steering/thumbgate.md');
    wrote = true;
  }
  if (writeKiroHooks()) wrote = true;
  console.log('  Kiro: MCP + steering + hooks. Restart Kiro to load them. Needs `thumbgate` on PATH.');
  return wrote;
}

function setupForge() {
  const destPath = path.join(CWD, 'forge.yaml');
  if (fs.existsSync(destPath)) {
    // Don't overwrite existing forge.yaml — user may have custom config
    return false;
  }
  const srcPath = path.join(PKG_ROOT, 'adapters', 'forge', 'forge.yaml');
  if (!fs.existsSync(srcPath)) return false;
  fs.copyFileSync(srcPath, destPath);
  console.log('  ForgeCode: installed forge.yaml with ThumbGate skills');
  return true;
}

function setupCline() {
  let changed = false;

  // 1. Copy .clinerules into project root (Cline auto-loads this at session start).
  const rulesDest = path.join(CWD, '.clinerules');
  const rulesSrc = path.join(PKG_ROOT, 'adapters', 'cline', '.clinerules');
  if (!fs.existsSync(rulesDest) && fs.existsSync(rulesSrc)) {
    fs.copyFileSync(rulesSrc, rulesDest);
    console.log('  Cline: installed .clinerules with ThumbGate gating rules');
    changed = true;
  }

  // 2. Merge MCP server block into Cline's VS Code globalStorage settings.
  // Extension id: saoudrizwan.claude-dev
  const platform = process.platform;
  let clineSettingsPath = null;
  if (platform === 'darwin') {
    clineSettingsPath = path.join(HOME, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
  } else if (platform === 'linux') {
    clineSettingsPath = path.join(HOME, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
  } else if (platform === 'win32' && process.env.APPDATA) {
    clineSettingsPath = path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
  }

  if (clineSettingsPath) {
    let settings = { mcpServers: {} };
    if (fs.existsSync(clineSettingsPath)) {
      try { settings = JSON.parse(fs.readFileSync(clineSettingsPath, 'utf8')); } catch (_) { settings = { mcpServers: {} }; }
    }
    settings.mcpServers = settings.mcpServers || {};
    const canonicalEntry = canonicalMcpEntry('home');
    if (!mcpEntriesMatch(settings.mcpServers[MCP_SERVER_NAME], canonicalEntry)) {
      settings.mcpServers[MCP_SERVER_NAME] = canonicalEntry;
      fs.mkdirSync(path.dirname(clineSettingsPath), { recursive: true });
      fs.writeFileSync(clineSettingsPath, JSON.stringify(settings, null, 2) + '\n');
      console.log(`  Cline: registered thumbgate MCP server in ${clineSettingsPath}`);
      changed = true;
    }
  } else {
    console.log('  Cline: unsupported platform for auto-wiring MCP settings; see adapters/cline/INSTALL.md');
  }

  return changed;
}

function detectAgent(projectDir) {
  if (fs.existsSync(path.join(projectDir, '.claude'))) return 'claude-code';
  if (fs.existsSync(path.join(projectDir, '.clinerules'))) return 'cline';
  if (fs.existsSync(path.join(projectDir, '.cursorrules'))) return 'cursor';
  if (fs.existsSync(path.join(projectDir, '.cursor'))) return 'cursor';
  if (fs.existsSync(path.join(projectDir, '.codex'))) return 'codex';
  if (fs.existsSync(path.join(projectDir, '.gemini'))) return 'gemini';
  if (fs.existsSync(path.join(projectDir, '.amp'))) return 'amp';
  return null;
}

async function setupVertex(options = {}) {
  const { execSync } = require('child_process');
  const dryRun = options.dryRun === true || options['dry-run'] === true;
  console.log(`\nthumbgate setup-vertex v${pkgVersion()}`);
  console.log('  Zero-friction Google Cloud & Vertex AI onboarding...');
  if (dryRun) {
    console.log('  Dry run: will detect gcloud account/project, but will not enable services or write .env.');
  }
  console.log('');

  // 1. Detect gcloud CLI
  let activeAccount = '';
  let activeProject = '';
  try {
    activeAccount = execSync('gcloud config get-value account', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    activeProject = execSync('gcloud config get-value project', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch (_) {
    console.log('  ⚠️  Google Cloud SDK (gcloud CLI) not detected or not logged in.');
    console.log('      To automate setup, install the Google Cloud CLI and run: gcloud auth login');
    console.log('      Otherwise, manually set the following variables in your .env file:');
    console.log('      THUMBGATE_PROVIDER_MODE=vertex');
    console.log('      VERTEX_PROJECT_ID=<your-gcp-project-id>');
    console.log('');
    return;
  }

  if (!activeAccount) {
    console.log('  ⚠️  No active Google Cloud account set. Run: gcloud auth login');
    return;
  }

  console.log(`  Active Account : \x1b[36m${activeAccount}\x1b[0m`);
  if (!activeProject) {
    console.log('  ⚠️  No active Google Cloud project set. Run: gcloud config set project <PROJECT_ID>');
    return;
  }
  console.log(`  Active Project : \x1b[36m${activeProject}\x1b[0m`);

  // Validate project ID matches GCP format before use in shell
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(activeProject)) {
    console.log('  ⚠️  Invalid GCP project ID format. Aborting.');
    return;
  }

  if (dryRun) {
    console.log(`  DRY-RUN would enable Vertex AI API for project: ${activeProject}`);
    console.log(`  DRY-RUN would write THUMBGATE_PROVIDER_MODE=vertex and VERTEX_PROJECT_ID=${activeProject} to .env.`);
    console.log('');
    console.log('  Dry run complete. Re-run without --dry-run to apply these changes.');
    return;
  }

  // 2. Auto-enable Vertex AI API
  console.log('  ⚙️  Enabling Vertex AI API in your project (this can take a few seconds)...');
  try {
    execSync(`gcloud services enable aiplatform.googleapis.com --project=${activeProject}`, { stdio: 'inherit' });
    console.log('  ✅  Vertex AI API successfully enabled.');
  } catch (err) {
    console.log('  ⚠️  Could not programmatically enable Vertex AI API. Please make sure your billing is open.');
  }

  // 3. Write env config to .env
  const envPath = path.join(process.cwd(), '.env');
  let envContent = '';
  if (fs.existsSync(envPath)) {
    envContent = fs.readFileSync(envPath, 'utf8');
  }

  // Helper to update or append env values
  function updateEnvKey(content, key, value) {
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      return content.replace(regex, `${key}=${value}`);
    }
    return content.trim() + `\n${key}=${value}\n`;
  }

  let updatedContent = updateEnvKey(envContent, 'THUMBGATE_PROVIDER_MODE', 'vertex');
  updatedContent = updateEnvKey(updatedContent, 'VERTEX_PROJECT_ID', activeProject);

  fs.writeFileSync(envPath, updatedContent, 'utf8');
  console.log('  ✅  Wrote configuration to local .env file.');

  // 4. Print gorgeous success activation box
  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────────╮');
  console.log('  │  Vertex AI Setup Complete                                │');
  console.log('  │                                                         │');
  console.log('  │  ThumbGate wrote local Vertex routing config.            │');
  console.log('  │  This does not create or verify a Dialogflow CX agent.   │');
  console.log('  │  Verify DFCX with the console or Dialogflow CX REST API. │');
  console.log('  │                                                         │');
  console.log('  │  Try a test run:                                        │');
  console.log('  │  thumbgate feedback-self-test                           │');
  console.log('  ╰──────────────────────────────────────────────────────────╯');
  console.log('');
}

function quickStart() {
  const qsArgs = parseArgs(process.argv.slice(3));
  const projectDir = process.cwd();
  const detectedAgent = detectAgent(projectDir);
  const agent = qsArgs.agent || detectedAgent || 'claude-code';
  const thumbgateDir = path.join(projectDir, '.thumbgate');
  const configPath = path.join(thumbgateDir, 'config.json');
  const agentSource = qsArgs.agent ? 'specified' : (detectedAgent ? 'auto-detected' : 'default');

  console.log(`\nthumbgate quick-start v${pkgVersion()}`);
  console.log(`Agent: ${agent} (${agentSource})`);
  console.log('');

  // 1. Run init with the resolved agent so hook wiring uses the same target.
  init({ ...qsArgs, agent });
  if (process.exitCode) return; // init said what failed; never claim the setup is complete

  // 2. Copy default gates
  const defaultGates = path.join(PKG_ROOT, 'config', 'gates', 'default.json');
  const targetGates = path.join(thumbgateDir, 'gates.json');
  if (fs.existsSync(defaultGates)) {
    fs.mkdirSync(thumbgateDir, { recursive: true });
    fs.copyFileSync(defaultGates, targetGates);
    console.log('  Copied default gates to .thumbgate/gates.json');
  }

  // 3. Write config
  let baseConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      baseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (_) {
      baseConfig = {};
    }
  }
  const config = {
    ...baseConfig,
    selfDistillation: true,
    contextStuffing: true,
    maxTokenBudget: 10000,
    autoGatePromotion: true,
    agent,
    version: pkgVersion(),
    installId: baseConfig.installId || require('crypto').randomBytes(8).toString('hex'),
    quickStart: true,
    createdAt: baseConfig.createdAt || new Date().toISOString(),
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  console.log('  Created .thumbgate/config.json');

  console.log('\n  Enforcement setup complete:');
  console.log('    Self-distillation: ON (agent auto-learns from outcomes)');
  console.log('    Context-stuffing:  ON (all lessons injected at session start)');
  console.log('    Auto-gate promotion: ON (recurring failures become hard blocks)');
  console.log('    Default gates: ' + (fs.existsSync(targetGates) ? 'loaded' : 'not found'));
  console.log('\n  Next steps:');
  console.log('    thumbgate capture --feedback=down --context="what failed"');
  console.log('    thumbgate stats');
  console.log('');
}

// Activation walkthrough (guided first rule + live demonstrated block).
// Implementation lives in scripts/activation-quickstart.js so it can be unit
// tested without executing the CLI's top-level command switch. `init` is
// deliberately untouched — this is an additive, separate command.
function quickstart() {
  return require(path.join(PKG_ROOT, 'scripts', 'activation-quickstart')).quickstart();
}

function init(cliArgs = parseArgs(process.argv.slice(3))) {
  const args = { ...cliArgs };
  // A typo used to exit 0 having wired nothing for the requested agent.
  // Aliases must resolve BEFORE validation: scripts/auto-wire-hooks.js accepts `claude`
  // for `claude-code`, and plugins/claude-skill/README.md publishes that exact command.
  if (args.agent && AGENT_ALIASES[args.agent]) args.agent = AGENT_ALIASES[args.agent];
  if (args.agent && !Object.prototype.hasOwnProperty.call(SUPPORTED_AGENTS, args.agent)) {
    console.error(`Unknown --agent "${args.agent}". Supported: ${Object.keys(SUPPORTED_AGENTS).join(', ')}`);
    process.exit(1);
  }
  // --ref <word>: which page or campaign the install command came from. Saved once as the install source.
  try {
    const source = require('../scripts/cli-telemetry').refToInstallSourceEnv(args, process.env);
    if (source) process.env.THUMBGATE_INSTALL_SOURCE = source;
  } catch (_) { /* best-effort */ }
  if (args.help || args.h) {
    console.log('Usage: thumbgate init [--agent <name>] [--wire-hooks] [--import-agent-plugins] [--email you@company.com] [--ref <source>]');
    console.log('');
    console.log('Scaffold ThumbGate in the current project and wire detected agent integrations.');
    console.log('');
    console.log('Options:');
    console.log(`  --agent <name>           Wire a specific agent: ${Object.keys(SUPPORTED_AGENTS).join(', ')}`);
    console.log('  --wire-hooks             Wire hooks only; do not scaffold project files');
    console.log('  --import-agent-plugins   Also import optional agent plugins when supported');
    console.log('  --email <email>          Subscribe installer to the setup guide and trial reminders');
    console.log('  --ref <source>           Where you found the command (for example home); sent with anonymous usage events');
    console.log('  --memory-tool            Turn on Claude\'s memory tool backed by ThumbGate (asked once on a terminal)');
    console.log('  --no-memory-tool         Do not ask about the memory tool');
    console.log('  --dry-run                Show hook changes without writing them');
    console.log('  --project                Write hooks to <repo>/.claude/settings.json (Claude Code) or <repo>/.agents/hooks.json (Antigravity) instead of user-level config');
    console.log('  --no-demo                Skip the Day-1 demo block and first 👍/👎 question on a terminal');
    return;
  }

  // --wire-hooks only mode: skip scaffolding, just wire hooks
  if (args['wire-hooks'] && args.agent === 'kiro') {
    // Hook-only mode for Kiro: write the hook file and nothing else.
    if (args['dry-run']) console.log('[DRY RUN] Would write .kiro/hooks/thumbgate.json');
    else if (!writeKiroHooks()) console.log('Hooks already wired for kiro at .kiro/hooks/thumbgate.json');
    return;
  }
  if (args['wire-hooks']) {
    const { wireHooks } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
    const hookResult = wireHooks({ agent: args.agent, dryRun: args['dry-run'], ...claudeHookTarget({ project: args.project === true, agent: args.agent || 'unknown' }) });
    if (hookResult.error) {
      console.error(hookResult.error);
      process.exit(1);
    }
    if (hookResult.skipped === 'plugin-installed' && !hookResult.changed) {
      console.log(hookResult.message);
    } else if (!hookResult.changed) {
      console.log(`Hooks already wired for ${hookResult.agent} at ${hookResult.settingsPath}`);
    } else {
      const prefix = args['dry-run'] ? '[DRY RUN] Would add' : 'Added';
      console.log(`${prefix} hooks for ${hookResult.agent}:`);
      for (const h of hookResult.added) {
        console.log(`  ${h.lifecycle}: ${h.command}`);
      }
      console.log(`  Settings: ${hookResult.settingsPath}`);
    }
    if (hookResult.agent === 'codex' && !args['dry-run']) showCodexTrustStep();
    return;
  }

  // --dry-run previews; it never scaffolds. It used to wire nothing but still wrote .gitignore, .mcp.json and
  // agent folders (2026-11-30 report), so it now prints the hook preview and stops before any project write.
  if (args['dry-run'] && args.agent === 'kiro') {
    for (const rel of ['.kiro/settings/mcp.json', '.kiro/steering/thumbgate.md', '.kiro/hooks/thumbgate.json']) console.log(`[DRY RUN] Would write ${rel}`);
    console.log(`[DRY RUN] Kiro setup in ${CWD}. Nothing was written.`);
    return;
  }
  if (args['dry-run']) {
    const { wireHooks } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
    const hookResult = wireHooks({ agent: args.agent, dryRun: true, ...claudeHookTarget({ project: args.project === true, agent: args.agent || 'unknown' }) });
    if (hookResult.error) console.error(hookResult.error);
    else if (!hookResult.changed) console.log(`[DRY RUN] Hooks already wired at ${hookResult.settingsPath}`);
    else for (const h of hookResult.added || []) console.log(`[DRY RUN] Would add ${h.lifecycle}: ${h.command}`);
    console.log(`[DRY RUN] Would also create .thumbgate/, add .thumbgate/ to .gitignore and write MCP config for detected agents in ${CWD}. Nothing was written.`);
    return;
  }

  const thumbgateDir = path.join(CWD, '.thumbgate');
  const configPath = path.join(thumbgateDir, 'config.json');

  if (!fs.existsSync(thumbgateDir)) {
    fs.mkdirSync(thumbgateDir, { recursive: true });
    console.log('Created .thumbgate/');
  } else {
    console.log('.thumbgate/ already exists — updating config');
  }

  let existingInstallId = null;
  if (fs.existsSync(configPath)) {
    try {
      const existingConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (existingConfig && typeof existingConfig.installId === 'string' && existingConfig.installId.trim()) {
        existingInstallId = existingConfig.installId.trim();
      }
    } catch (_) {
      // Ignore invalid existing config and write a fresh one below.
    }
  }

  const config = {
    version: pkgVersion(),
    apiUrl: process.env.THUMBGATE_API_URL || 'http://localhost:3000',
    logPath: '.thumbgate/feedback-log.jsonl',
    memoryPath: '.thumbgate/memory-log.jsonl',
    installId: existingInstallId || crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  console.log('Wrote .thumbgate/config.json');
  console.log('Want ThumbGate in Claude (claude.ai)? Run: thumbgate connect  (free key, 2 thumbs a day)');

  // Always create .mcp.json (project-level MCP config used by Claude, Codex, Cursor)
  // The plugin brings its own MCP server for Claude Code, so a project .mcp.json entry would register it twice.
  let pluginHasClaude = false;
  if (process.env.THUMBGATE_INIT_WITH_PLUGIN !== '1' && (!args.agent || args.agent === 'claude-code')) {
    try { pluginHasClaude = require(path.join(PKG_ROOT, 'scripts', 'plugin-dedupe')).pluginActive(undefined, CWD); } catch (_) { /* best-effort */ }
  }
  // Asked first: the memory-tool opt-in lives in .mcp.json, so wanting it keeps the entry.
  const memoryToolWanted = offerMemoryTool(args);
  if (!pluginHasClaude || memoryToolWanted) mergeMcpJson(path.join(CWD, '.mcp.json'), 'MCP');

  // Copy custom slash commands (.claude/commands/*.md) to the project's config directories
  const pkgCommandsDir = path.join(PKG_ROOT, '.claude', 'commands');
  if (fs.existsSync(pkgCommandsDir)) {
    const targets = [
      path.join(CWD, '.claude', 'commands'),
      path.join(CWD, '.gemini', 'commands'),
      path.join(CWD, '.antigravitycli', 'commands')
    ];
    for (const projectCommandsDir of targets) {
      if (!fs.existsSync(projectCommandsDir)) {
        fs.mkdirSync(projectCommandsDir, { recursive: true });
      }
      try {
        const files = fs.readdirSync(pkgCommandsDir);
        for (const file of files) {
          if (file.endsWith('.md')) {
            fs.copyFileSync(path.join(pkgCommandsDir, file), path.join(projectCommandsDir, file));
          }
        }
      } catch (err) {
        console.log(`  Failed to copy custom commands to ${path.relative(CWD, projectCommandsDir)}: ${err.message}`);
      }
    }
    console.log('Scaffolded custom slash commands directories (.claude, .gemini, .antigravitycli)');
  }

  // .gitignore first: the agent setup below can fail and return early, and .thumbgate/ already has files.
  try {
    const ignored = require('../scripts/feedback-paths').ensureThumbgateIgnored(CWD);
    if (ignored.changed) console.log(ignored.created ? 'Created .gitignore with .thumbgate/' : 'Added .thumbgate/ to .gitignore');
  } catch (_) { /* never fail init over .gitignore */ }

  // Auto-detect and configure platform-specific locations
  console.log('');
  console.log('Detecting platforms...');
  let configured = 0;

  const platforms = [
    { agent: 'claude-code', name: 'Claude Code', detect: [
      () => whichExists('claude'),
      () => fs.existsSync(path.join(HOME, '.claude')),
      () => fs.existsSync(path.join(CWD, '.claude')),
    ], setup: () => setupClaude({ project: args.project === true }) },
    { agent: 'codex', name: 'Codex', detect: [() => whichExists('codex'), () => fs.existsSync(process.env.CODEX_HOME || path.join(HOME, '.codex'))], setup: setupCodex },
    {
      agent: 'gemini',
      name: 'Gemini',
      detect: [
        () => whichExists('gemini'),
        () => whichExists('agy'),
        () => fs.existsSync(path.join(HOME, '.gemini')),
      ],
      setup: () => setupGemini({ importPlugin: args['import-agent-plugins'] === true }),
    },
    { agent: 'amp', name: 'Amp', detect: [() => whichExists('amp'), () => fs.existsSync(path.join(HOME, '.amp'))], setup: setupAmp },
    { agent: 'cursor', name: 'Cursor', detect: [() => fs.existsSync(path.join(HOME, '.cursor', 'mcp.json')), () => fs.existsSync(path.join(CWD, '.cursor'))], setup: setupCursor },
    { agent: 'pax', name: 'Pydantic AI Pax', detect: [() => whichExists('pax'), () => whichExists('clai'), () => fs.existsSync(path.join(CWD, '.clai')), () => fs.existsSync(path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'pydantic-ai-pax'))], setup: setupPax },
    { agent: 'freehand', name: 'Freehand', detect: [() => whichExists('freehand'), () => fs.existsSync(freehandHome())], setup: setupFreehand },
    { agent: 'forge', name: 'ForgeCode', detect: [() => whichExists('forge'), () => fs.existsSync(path.join(CWD, 'forge.yaml'))], setup: setupForge },
    { agent: 'cline', name: 'Cline', detect: [
      () => fs.existsSync(path.join(CWD, '.clinerules')),
      () => process.platform === 'darwin' && fs.existsSync(path.join(HOME, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')),
      () => process.platform === 'linux' && fs.existsSync(path.join(HOME, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')),
      () => process.platform === 'win32' && process.env.APPDATA && fs.existsSync(path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')),
    ], setup: setupCline },
  ];

  for (const p of platforms) {
    // An explicit target must stay scoped to that integration. Quick-start
    // always resolves one target before calling init; configuring every other
    // CLI merely because it exists on PATH caused surprise machine mutations
    // and multi-second hangs in ordinary onboarding.
    if (args.agent && p.agent !== args.agent) continue;
    if (detectPlatform(p.name, p.detect)) {
      const didSetup = p.setup();
      if (didSetup) configured++;
      else if (!(claudeUnprotected && p.agent === 'claude-code') && !(codexUnwired && p.agent === 'codex')) console.log(`  ${p.name}: already configured`);
    }
  }
  if (claudeUnprotected && args.agent === 'claude-code') return; // the same wiring would only fail again below
  if (codexUnwired && args.agent === 'codex') return;

  // ChatGPT — cannot be automated
  const chatgptSpec = [
    path.join(PKG_ROOT, 'config', 'openapi', 'openapi.yaml'),
    path.join(PKG_ROOT, 'adapters', 'chatgpt', 'openapi.yaml'),
  ].find((candidate) => fs.existsSync(candidate));
  if (chatgptSpec) {
    const projectChatgptSpec = path.join(thumbgateDir, 'chatgpt-openapi.yaml');
    fs.copyFileSync(chatgptSpec, projectChatgptSpec);
    console.log(`  ChatGPT: import ${path.relative(CWD, projectChatgptSpec)} in GPT Builder > Actions`);
  }

  if (configured === 0 && !claudeUnprotected && !codexUnwired) console.log('  All detected platforms already configured.');

  // Agents without a native pre-tool hook surface (cline, amp, opencode) are wired
  // by their own setup function. Previously only cline was handled here: `--agent amp`
  // and `--agent opencode` fell through to wireHooks, which rejected them, printed the
  // rejection as an ordinary log line, and exited 0 — so the flag appeared to work
  // while writing nothing for that agent.
  const agentSpec = args.agent ? SUPPORTED_AGENTS[args.agent] : null;
  if (agentSpec && agentSpec.setup) {
    // A setup function returns false both when nothing needed doing and when it refused
    // (e.g. an unparseable config it declined to overwrite). Reporting "already
    // configured" for a refusal would repeat the original sin of this PR: a failure
    // dressed up as success. The refusal path sets process.exitCode, so key off that.
    const changed = agentSpec.setup();
    if (!changed && !process.exitCode) console.log(`  ${args.agent}: already configured`);
    // Kiro refused (unreadable config): stop here instead of printing "initialized".
    if (args.agent === 'kiro' && process.exitCode) return;
  } else if (args.agent || args['wire-hooks']) {
    const { wireHooks } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
    const hookResult = wireHooks({ agent: args.agent, dryRun: args['dry-run'], ...claudeHookTarget({ project: args.project === true, agent: args.agent || 'unknown' }) });
    if (hookResult.error) {
      // An explicit --agent that cannot be wired is a FAILURE, not a note. Exiting 0
      // here is what let a user believe `--agent opencode` had protected them.
      console.error(`  Hook wiring failed for --agent ${args.agent}: ${hookResult.error}`);
      process.exitCode = 1;
      return; // never print "initialized" for an agent that has no hooks
    } else if (hookResult.skipped === 'plugin-installed' && !hookResult.changed) {
      console.log(`  ${hookResult.message}`);
    } else if (!hookResult.changed) {
      console.log(`  Hooks: already wired for ${hookResult.agent}`);
    } else {
      const prefix = args['dry-run'] ? '[DRY RUN] Would add' : 'Wired';
      for (const h of hookResult.added) {
        console.log(`  ${prefix} ${h.lifecycle} hook: ${h.command}`);
      }
    }
    // A machine where Codex was not detected gets its hooks here, not through setupCodex.
    if (hookResult.agent === 'codex' && !args['dry-run']) showCodexTrustStep();
  }

  // After every integration's setup, so Cursor's .cursor/mcp.json gets the memory tool too.
  applyMemoryTool(memoryToolWanted);

  console.log('');
  const unprotected = [claudeUnprotected && 'Claude Code', codexUnwired && 'Codex'].filter(Boolean);
  if (unprotected.length) console.error(`Setup is not finished: ${unprotected.join(' and ')} ${unprotected.length > 1 ? 'have' : 'has'} no ThumbGate hooks. Run init again when the problem above is fixed.`);
  else console.log(`✅ thumbgate v${pkgVersion()} initialized.`);

  if (!args['dry-run']) {
    try {
      const { scanRepo } = require(path.join(PKG_ROOT, 'scripts', 'first-run-report'));
      const findings = scanRepo(CWD);
      const shown = findings.filter((f) => f.severity === 'high' || f.severity === 'medium').slice(0, 3);
      if (shown.length) {
        console.log('');
        console.log(`First-run scan: ${findings.length} issue(s) found in this repo:`);
        for (const f of shown) {
          console.log(`  [${f.severity}] ${f.title}`);
          console.log(`    Fix: ${f.fix}`);
        }
        console.log('  Run `thumbgate scan` for the full report.');
      }
    } catch (_) { /* scan is best-effort */ }
  }
  const onboardingEmail = typeof args.email === 'string'
    ? args.email.trim()
    : (typeof args['onboarding-email'] === 'string' ? args['onboarding-email'].trim() : '');
  if (onboardingEmail) {
    try {
      execFileSync(process.execPath, [__filename, 'subscribe', onboardingEmail], {
        cwd: CWD,
        env: process.env,
        stdio: 'inherit',
      });
      trackEvent('cli_init_email_subscribed', { command: 'init', source: 'init_email' });
    } catch (_) {
      console.log(`  Retry onboarding email: thumbgate subscribe ${onboardingEmail}`);
    }
  }
  trackEvent('cli_init', { command: 'init' });

  // ---------------------------------------------------------------------------
  // Activation guide: the ONE thing the user should do next.
  // 98.5% of init users never promote their first prevention rule.
  // This is the funnel break — not conversion, not nudges — activation.
  // ---------------------------------------------------------------------------
  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────────╮');
  console.log('  │  NEXT: watch ThumbGate block a mistake (about 60 sec)   │');
  console.log('  │                                                         │');
  console.log('  │  thumbgate quickstart                                   │');
  console.log('  │                                                         │');
  console.log('  │  Then check the hooks are wired (prints READY):         │');
  console.log('  │  thumbgate doctor                                       │');
  console.log('  │                                                         │');
  console.log('  │  Then prove feedback capture works:                     │');
  console.log('  │  thumbgate feedback-self-test                           │');
  console.log('  │                                                         │');
  console.log('  │  Then dogfood it in chat:                               │');
  console.log('  │  thumbs down: agent skipped verification                │');
  console.log('  ╰──────────────────────────────────────────────────────────╯');
  console.log('');
  printInitConversionPrompt(onboardingEmail);
  if (!onboardingEmail) {
    console.log('  Get trial reminders: thumbgate init --email you@company.com');
  }
  printTelemetryOptInNote();

  try {
    const { appendFunnelEvent } = require(path.join(PKG_ROOT, 'scripts', 'billing'));
    appendFunnelEvent({
      stage: 'acquisition',
      event: 'cli_init_completed',
      evidence: 'cli_init_completed',
      installId: config.installId,
      metadata: {
        cwd: CWD,
        version: config.version,
      },
    });
  } catch (_) {
    // Avoid failing init if telemetry write cannot be performed.
  }
  telemetryPing(config.installId);
}

// Usage pings are opt-in (Igor, 2026-12-07), so say once at init how to turn them on.
// Silent once the person has chosen either way; an explicit "off" is never asked again.
function printTelemetryOptInNote(consent = require(path.join(PKG_ROOT, 'scripts', 'cli-telemetry'))) {
  try {
    if (consent.telemetryState().enabled || consent.telemetryRefused()) return false;
    console.log('  Anonymous usage counts are off (the default). What is sent: thumbgate data-control');
    // On a real terminal ask once; anything else (CI, pipes) stays off and keeps the plain hint.
    if (askYesNoSync('  Turn them on to help improve ThumbGate? [y/N] ')) {
      consent.setTelemetry(true);
      console.log('  Usage counts are on. Turn off any time: thumbgate telemetry off');
      return true;
    }
    // A real terminal that answered no has chosen: save it so init never asks again. Pipes and CI save nothing.
    if (process.stdin.isTTY && process.stdout.isTTY && !process.env.CI) consent.setTelemetry(false);
    console.log('  Left off. To turn on later: thumbgate telemetry on');
    return true;
  } catch (_) { return false; }
}

function capture() {
  const args = parseArgs(process.argv.slice(3));

  // Reject an invalid --strength before checkLimit spends one of the free daily captures.
  let explicitStrength;
  if (Object.prototype.hasOwnProperty.call(args, 'strength')) {
    explicitStrength = require(path.join(PKG_ROOT, 'scripts', 'feedback-schema')).normalizeFeedbackStrength(args.strength, { strict: true });
    if (explicitStrength === null) {
      console.error('Invalid --strength "' + args.strength + '". Use 1 or 2.');
      process.exit(1);
    }
  }

  // Delegate to the full engine
  const { captureFeedback, analyzeFeedback, feedbackSummary, writePreventionRules } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const { checkLimit } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));

  // --stats and --summary only read your own data: they neither spend a free-tier capture nor get refused once the
  // daily capture count is used up (before, two looks at your stats used up the day and the third exited 1).
  const capLimit = (args.stats || args.summary) ? { allowed: true } : checkLimit('capture_feedback');
  trackEvent('cli_capture', { command: 'capture' });

  if (args.stats) {
    stats();
    return;
  }

  if (args.summary) {
    console.log(feedbackSummary(Number(args.recent || 20), { humanOnly: true }));
    return;
  }

  // Parse pure positional arguments
  const rawArgv = process.argv.slice(3);
  const positionalArgs = [];
  const BOOLEAN_FLAGS = new Set(['--json', '--verbose', '--quiet', '--dry-run', '--stats', '--summary', '--no-nudge', '--help']);
  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i];
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && !BOOLEAN_FLAGS.has(arg)) {
        i++;
      }
    } else {
      positionalArgs.push(arg);
    }
  }

  let signal = (args.feedback || '').toLowerCase();
  let consumedSignalArgs = 0;
  let detectedStrength;
  if (!signal && positionalArgs[0]) {
    const { detectFeedbackSignal } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
    const oneWord = positionalArgs[0];
    const twoWords = positionalArgs.slice(0, 2).join(' ');
    const detected = detectFeedbackSignal(twoWords) || detectFeedbackSignal(oneWord);
    if (detected) {
      signal = detected.signal;
      consumedSignalArgs = detectFeedbackSignal(twoWords) ? Math.min(2, positionalArgs.length) : 1;
      // A positional double thumb ('👎👎', 'thumbs down thumbs down') carries strength 2; forward it to capture.
      if (detected.strength === 2) detectedStrength = 2;
    } else {
      const firstPos = positionalArgs[0].toLowerCase();
      if (['up', 'down', 'thumbsup', 'thumbsdown', 'thumbs_up', 'thumbs_down', 'positive', 'negative'].some(v => firstPos.includes(v))) {
        signal = firstPos;
        consumedSignalArgs = 1;
      }
    }
  }

  const normalized = ['up', 'thumbsup', 'thumbs_up', 'positive'].some(v => signal.includes(v)) ? 'up'
    : ['down', 'thumbsdown', 'thumbs_down', 'negative'].some(v => signal.includes(v)) ? 'down'
    : signal;

  if (normalized !== 'up' && normalized !== 'down') {
    console.error('Missing or unrecognized --feedback=up|down (or positional argument)');
    process.exit(1);
  }

  const gateAction = (args.action || '').toLowerCase();
  if (gateAction && !['block', 'approve', 'warn'].includes(gateAction)) {
    console.error('Unrecognized --action. Use: block (default), approve, or warn');
    process.exit(1);
  }

  let context = args.context || '';
  if (!context && consumedSignalArgs > 0) {
    context = positionalArgs.slice(consumedSignalArgs).join(' ');
  } else if (!context && positionalArgs[1]) {
    context = positionalArgs[1];
  }

  let whatWentWrong = args['what-went-wrong'];
  if (!whatWentWrong && consumedSignalArgs > 0 && positionalArgs.length > consumedSignalArgs + 1) {
    whatWentWrong = positionalArgs.slice(consumedSignalArgs + 1).join(' ');
  } else if (!whatWentWrong && positionalArgs[2]) {
    whatWentWrong = positionalArgs[2];
  } else if (!whatWentWrong && normalized === 'down' && context) {
    whatWentWrong = context;
  }

  if (!capLimit.allowed) {
    const { proWouldHaveBlockedSentence, NOT_SAVED_NOTICE } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    const sentence = proWouldHaveBlockedSentence(whatWentWrong || context);
    if (sentence) process.stderr.write(`${sentence}\n`);
    // THUMBGATE_NO_NUDGE hides the upgrade offer, never the fact that nothing was saved.
    if (process.env.THUMBGATE_NO_NUDGE === '1') process.stderr.write(`${NOT_SAVED_NOTICE} Free tier: ${capLimit.limit} captures/day.\n`);
    limitNudge('capture_feedback', capLimit);
    process.exit(1);
  }


  let whatToChange = args['what-to-change'];
  if (!whatToChange && consumedSignalArgs > 0 && positionalArgs.length > consumedSignalArgs + 2) {
    whatToChange = positionalArgs.slice(consumedSignalArgs + 2).join(' ');
  } else if (!whatToChange && positionalArgs[3]) {
    whatToChange = positionalArgs[3];
  } else if (!whatToChange && normalized === 'down' && context) {
    whatToChange = `avoid: ${context}`;
  }

  // A thumbs-down is about the command the agent just ran. Without it the entry names no action, the promoter falls
  // back to the typed words, and the gate never matches a tool call (found 7 Dec 2026: a corrected `./deploy.sh`
  // ran again in a new session). Same source as the typed 👎 hook: --command, else the last command the hook recorded.
  let failedCommand;
  let aboutAClaim = false;
  if (normalized === 'down') {
    failedCommand = typeof args.command === 'string' && args.command.trim() ? args.command.trim() : undefined;
    // A thumbs-down on what the agent SAID (an unchecked status claim) is not about the last command; the claim rule
    // handles it. Same exclusion as the typed hook, so the check itself never becomes a gate.
    aboutAClaim = (() => {
      try {
        return require(path.join(PKG_ROOT, 'scripts', 'claim-gate-rules'))
          .isClaimComplaint([context, whatWentWrong].filter(Boolean).join(' '));
      } catch { return false; }
    })();
    if (aboutAClaim) failedCommand = undefined;
    if (!failedCommand && !aboutAClaim) {
      try {
        const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
        const sessionId = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
        // Only an actual capture/feedback invocation at the start of a shell step is skipped: a command that merely
        // mentions one (`grep 'thumbgate capture' README.md`) is a real command. Quoted `node "./bin/cli.js"` counts.
        const selfInvocation = /^\s*(?:(?:[A-Za-z_]\w*=\S*|sudo|env)\s+)*(?:(?:npx|bunx)\s+(?:(?:-y|--yes)\s+)?|pnpm\s+dlx\s+)?(?:node\s+)?["']?(?:\S*\/)?(?:thumbgate(?:@[^\s"']+)?|cli\.js)["']?\s+(?:capture|feedback)\b/;
        failedCommand = require(path.join(PKG_ROOT, 'scripts', 'recent-commands')).lastCommand({
          feedbackDir: resolveFeedbackDir({ cwd: CWD }),
          sessionId,
          skip: (c) => String(c).split(/&&|\|\||[;|\n]/).some((step) => selfInvocation.test(step)),
        }) || undefined;
        // Only a command from the rated turn: a thumbs-down on a reply is not about a command from an older turn.
        // No readable transcript (another agent) keeps the command, as before.
        if (failedCommand) {
          const tp = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern'));
          const transcriptPath = process.env.CLAUDE_TRANSCRIPT_PATH || tp.findTranscript({ sessionId, projectDir: CWD });
          const rated = transcriptPath ? tp.ratedTurn(transcriptPath, { signal: 'down' }) : null;
          if (rated && !tp.commandInTurn(rated, failedCommand)) failedCommand = undefined;
        }
      } catch { /* no recent command is fine */ }
    }
  }

  // Who is running this: the person in their own terminal, or an agent in a shell step. An agent's thumb is stored as
  // an automated row with its identity, so it is never mistaken for (or counted twice with) the person's.
  const who = require(path.join(PKG_ROOT, 'scripts', 'feedback-actor')).actorForShell();
  const strengthArg = explicitStrength !== undefined ? explicitStrength : detectedStrength;
  const result = captureFeedback({
    cwd: CWD,
    signal: normalized,
    ...(strengthArg !== undefined ? { strength: strengthArg } : {}),
    context: context,
    whatWentWrong: whatWentWrong,
    whatToChange: whatToChange,
    whatWorked: args['what-worked'],
    reason: args.reason,
    tags: args.tags,
    gateAction: gateAction || undefined,
    failedCommand,
    reviewOrigin: who.actor === 'agent' ? 'automated' : 'human',
    actor: who.actor,
    agentIdentity: who.agentIdentity || undefined,
    // Run from inside Claude Code, this names the session whose last command or reply is being judged.
    transcriptSessionId: process.env.CLAUDE_CODE_SESSION_ID || undefined,
  });

  if (result.accepted) {
    const ev = result.feedbackEvent;
    const mem = result.memoryRecord;
    // Mirror explicit CLI captures into the decayed behavior-tag loop store so Kiro and other
    // non-hook agents populate the same thumbs-loop.jsonl that `thumbgate session-start` reads.
    try {
      const loop = require(path.join(PKG_ROOT, 'scripts', 'kiro-thumbs-loop'));
      const { resolveFeedbackDir, resolveProjectDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      const { resolveLocalProject } = require(path.join(PKG_ROOT, 'scripts', 'project-identity'));
      const loopPrompt = context ? `thumbs ${normalized}: ${context}` : `thumbs ${normalized}`;
      const ratedCommand = aboutAClaim
        ? undefined
        : ((typeof args.command === 'string' && args.command.trim()) ? args.command.trim() : failedCommand);
      const agentName = process.env.THUMBGATE_AGENT
        || (typeof who.agentIdentity === 'string'
          ? who.agentIdentity
          : (who.agentIdentity && (who.agentIdentity.host || who.agentIdentity.agent || who.agentIdentity.id)))
        || who.actor
        || 'cli';
      const loopProjectKey = resolveLocalProject(resolveProjectDir({ cwd: CWD })).projectKey;
      loop.captureFromHook({
        prompt: loopPrompt,
        signal: normalized,
        agent: String(agentName),
        projectDir: CWD,
        storeDir: resolveFeedbackDir({ cwd: CWD }),
        projectKey: loopProjectKey,
        lastReply: context || whatWentWrong || '',
        toolCalls: ratedCommand ? [{ name: 'Bash', command: ratedCommand }] : [],
        sourceFeedbackId: ev && ev.id ? ev.id : null,
        eventId: ev && ev.id ? `cli:${ev.id}` : null,
      });
    } catch { /* learning loop never blocks capture */ }

    if (args.json) {
      console.log(JSON.stringify({
        ok: true,
        signal: normalized,
        feedbackId: ev.id,
        memoryId: mem.id,
        actionType: ev.actionType,
        source: who.actor,
        ...(result.goldfish && { goldfish: result.goldfish }),
      }, null, 2));
      return;
    }

    console.log(`\nFeedback Captured [${normalized.toUpperCase()}]`);
    console.log('─'.repeat(50));
    console.log(`  Feedback ID : ${ev.id}`);
    console.log(`  Source      : ${who.actor === 'agent' ? 'agent (logged by an agent, not counted as your thumb)' : 'you'}`);
    console.log(`  Signal      : ${ev.signal} (${ev.actionType})`);
    console.log(`  Memory ID   : ${mem.id}`);
    console.log(`  Storage     : JSONL log + LanceDB vector index`);
    if (result.goldfish) {
      console.log(`  Goldfish    : a fresh session could not use this lesson as written (${result.goldfish.problems.map((p) => p.reason).join('; ')}).`);
      console.log('                Capture it again with --what-to-change="<what to do instead>" naming the file, command or tool.');
    }
    if (capLimit.used != null && capLimit.limit != null && capLimit.limit !== Infinity) {
      const pct = Math.round((capLimit.used / capLimit.limit) * 100);
      console.log(`  Usage       : ${capLimit.used}/${capLimit.limit} captures today (${pct}%)`);
      if (capLimit.remaining === 0) {
        console.log(`  ⚠️  That was your last free thumb${capLimit.limitType === 'daily' ? ' today' : ''}. See your options: thumbgate upgrade`);
      } else if (capLimit.remaining === 1) {
        console.log(`  ⚠️  1 free thumb left${capLimit.limitType === 'daily' ? ' today' : ''}. See your options: thumbgate upgrade`);
      }
    }
    console.log('');
    try {
      const { buildCaptureReceipt } = require(path.join(PKG_ROOT, 'scripts', 'commercial-offer'));
      console.log(buildCaptureReceipt({
        signal: normalized,
        feedbackId: ev.id,
        memoryId: mem.id,
        actionType: ev.actionType,
      }));
    } catch (_) {
      // Receipt is a conversion aid, not part of feedback persistence.
    }
    proNudge();
  } else if (result.duplicateOf) {
    // Not a failure: the person's own thumb for this event is already in the log.
    if (args.json) {
      console.log(JSON.stringify({ ok: true, duplicate: true, duplicateOf: result.duplicateOf, signal: normalized, reason: result.reason }, null, 2));
      return;
    }
    console.log(`\nFeedback already recorded [${normalized.toUpperCase()}]`);
    console.log('─'.repeat(50));
    console.log(`  ${result.reason}\n`);
  } else {
    if (args.json) {
      console.log(JSON.stringify({
        ok: false,
        signal: normalized,
        reason: result.reason,
      }, null, 2));
      process.exit(2);
    }
    console.log(`\nFeedback Recorded [${normalized.toUpperCase()}] — not promoted`);
    console.log('─'.repeat(50));
    console.log(`  Reason      : ${result.reason}\n`);
    process.exit(2);
  }
}

function readJsonlEntries(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (_) {
    return [];
  }
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function feedbackSelfTest() {
  const args = parseArgs(process.argv.slice(3));
  const signalArg = String(args.feedback || args.signal || 'down').toLowerCase();
  const normalized = ['up', 'thumbsup', 'thumbs_up', 'positive'].some((v) => signalArg.includes(v)) ? 'up'
    : ['down', 'thumbsdown', 'thumbs_down', 'negative'].some((v) => signalArg.includes(v)) ? 'down'
    : signalArg;

  if (normalized !== 'up' && normalized !== 'down') {
    console.error('feedback-self-test needs --feedback=up|down when overriding the default.');
    process.exit(1);
  }

  const previousFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const previousNoNudge = process.env.THUMBGATE_NO_NUDGE;
  const feedbackDir = args['feedback-dir']
    ? path.resolve(CWD, args['feedback-dir'])
    : args.persist
      ? null
      : fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-feedback-self-test-'));
  const isolated = Boolean(feedbackDir);

  if (feedbackDir) process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
  process.env.THUMBGATE_NO_NUDGE = '1';

  try {
    const { captureFeedback, getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
    const context = args.context || `feedback self-test: typed thumbs ${normalized} reaches ThumbGate capture`;
    const result = captureFeedback({
      cwd: CWD,
      signal: normalized,
      context,
      whatWentWrong: normalized === 'down'
        ? (args['what-went-wrong'] || 'Need proof that feedback capture is wired in this runtime')
        : undefined,
      whatToChange: normalized === 'down'
        ? (args['what-to-change'] || 'Run a one-command self-test before claiming thumbs feedback is captured')
        : undefined,
      whatWorked: normalized === 'up'
        ? (args['what-worked'] || 'Feedback capture persisted and was verified by a self-test')
        : undefined,
      tags: args.tags || 'self-test,dogfood,feedback-capture',
      reviewOrigin: 'automated',
    });

    const paths = getFeedbackPaths();
    const feedbackRows = readJsonlEntries(paths.FEEDBACK_LOG_PATH);
    const memoryRows = readJsonlEntries(paths.MEMORY_LOG_PATH);
    const feedbackId = result.feedbackEvent && result.feedbackEvent.id;
    const memoryId = result.memoryRecord && result.memoryRecord.id;
    const feedbackStored = Boolean(feedbackId && feedbackRows.some((row) => row.id === feedbackId));
    const memoryStored = Boolean(memoryId && memoryRows.some((row) => row.id === memoryId));
    const ok = Boolean(result.accepted && feedbackStored && memoryStored);

    const payload = {
      ok,
      command: 'feedback-self-test',
      signal: normalized,
      accepted: Boolean(result.accepted),
      feedbackId: feedbackId || null,
      memoryId: memoryId || null,
      feedbackStored,
      memoryStored,
      isolated,
      feedbackDir: paths.FEEDBACK_DIR,
      nextDogfoodCommand: `thumbgate capture --feedback=${normalized} --context=${shellSingleQuote(context)}`,
    };

    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (ok) {
      console.log('\nThumbGate feedback self-test: PASS');
      console.log('─'.repeat(50));
      console.log(`  Captured     : ${normalized} (${feedbackId})`);
      console.log(`  Stored lesson: ${memoryId}`);
      console.log(`  Storage      : ${paths.FEEDBACK_DIR}`);
      console.log(`  Mode         : ${isolated ? 'isolated test store' : 'active ThumbGate store'}`);
      console.log('\nDogfood in chat with:');
      console.log(`  thumbs ${normalized}: ${context}`);
    } else {
      console.log('\nThumbGate feedback self-test: FAIL');
      console.log('─'.repeat(50));
      console.log(`  Accepted       : ${payload.accepted}`);
      console.log(`  Feedback stored: ${feedbackStored}`);
      console.log(`  Memory stored  : ${memoryStored}`);
      console.log(`  Storage        : ${paths.FEEDBACK_DIR}`);
    }

    if (!ok) process.exit(2);
  } finally {
    if (previousFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = previousFeedbackDir;
    if (previousNoNudge === undefined) delete process.env.THUMBGATE_NO_NUDGE;
    else process.env.THUMBGATE_NO_NUDGE = previousNoNudge;
  }
}

function stats() {
  trackEvent('cli_stats', { command: 'stats' });
  const args = parseArgs(process.argv.slice(3));
  const { analyzeFeedback } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  // The thumb totals are the status line's own count (applyHumanCounts), never a second tally of the same file.
  const { applyHumanCounts } = require(path.join(PKG_ROOT, 'scripts', 'statusline-human-counts'));
  const { withScope } = require(path.join(PKG_ROOT, 'scripts', 'human-feedback'));
  const data = withScope(applyHumanCounts(analyzeFeedback(undefined, { humanOnly: true })), 'project');

  // Gate enforcement stats — runtime intercepts + configured gates
  let gateData = { blocked: 0, warned: 0, passed: 0, byGate: {} };
  try { gateData = require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).loadStats(); } catch {}
  let gateConfigData = { totalGates: 0, autoPromotedGates: 0, estimatedHoursSaved: '0.0', topBlocked: null, firstTimeFixRate: null };
  try { gateConfigData = require(path.join(PKG_ROOT, 'scripts', 'gate-stats')).calculateStats(); } catch {}

  const avgCostOfMistake = 2.50;
  const totalInterceptions = gateData.blocked + gateData.warned;
  const payload = {
    total: data.total,
    positives: data.totalPositive,
    negatives: data.totalNegative,
    scope: data.scopeLabel,
    filter: data.filterLine,
    approvalRate: Math.round(data.approvalRate * 100),
    recentTrend: Math.round(data.recentRate * 100),
    revenueAtRisk: Number((data.totalNegative * avgCostOfMistake).toFixed(2)),
    topTags: data.topTags || [],
    recentActivity: data.recentActivity || [],
    gatesBlocked: gateData.blocked,
    gatesWarned: gateData.warned,
    totalGates: gateConfigData.totalGates,
    autoPromotedGates: gateConfigData.autoPromotedGates,
    estimatedHoursSaved: gateConfigData.estimatedHoursSaved,
    topBlockedGate: gateConfigData.topBlocked ? gateConfigData.topBlocked.id : null,
    firstTimeFixRate: gateConfigData.firstTimeFixRate,
  };
  try {
    const actionLabels = require(path.join(PKG_ROOT, 'scripts', 'action-labels'));
    actionLabels.syncOverrideLabels();
    payload.labeledActions = actionLabels.labelProgress();
  } catch { /* labels are advisory: stats must still print */ }

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log('\n📊 ThumbGate Performance Metrics');
  console.log('─'.repeat(50));
  console.log(`  Scope           : ${payload.scope}${payload.filter ? ` (${payload.filter})` : ''}`);
  console.log(`  Total Signals   : ${payload.total}`);
  console.log(`  Approval Rate   : ${payload.total ? `${payload.approvalRate}%` : 'n/a (none of your thumbs counted yet)'}`);
  console.log(`  Recent Trend    : ${payload.total ? `${payload.recentTrend}%` : 'n/a'}`);
  if (payload.labeledActions) console.log(`  Labeled actions : ${payload.labeledActions.labeled}/${payload.labeledActions.target} (run \`thumbgate label\` to tap blocks right or wrong)`);
  try {
    const weekly = require(path.join(PKG_ROOT, 'scripts', 'weekly-loop-line')).weeklyLoopLine();
    if (weekly) console.log(`  ${weekly}`);
  } catch { /* old install without the helper: skip the line */ }

  // Gate enforcement — the high-ROI section
  if (totalInterceptions > 0 || payload.totalGates > 0) {
    console.log('\n🛡️  PRE-ACTION GATE ENFORCEMENT');
    console.log(`  Actions blocked : ${payload.gatesBlocked}`);
    console.log(`  Actions warned  : ${payload.gatesWarned}`);
    console.log(`  Active gates    : ${payload.totalGates} (${payload.autoPromotedGates} auto-promoted)`);
    if (payload.topBlockedGate) console.log(`  Top blocker     : ${payload.topBlockedGate}`);
    // No time-saved figure: nothing measures it, and many blocks are later overridden. `thumbgate effect` counts those.
    console.log('  Time saved      : not measured (run `thumbgate effect` for blocks later overridden)');
    const { formatFirstTimeFixRate } = require(path.join(PKG_ROOT, 'scripts', 'gate-stats'));
    console.log(`  First-time fix  : ${formatFirstTimeFixRate(payload.firstTimeFixRate)}`);
  }

  if (payload.negatives > 0) {
    console.log('\n⚠️  MISTAKES YOU FLAGGED');
    console.log(`  Thumbs-downs counted: ${payload.negatives}`);
    console.log('  Action Required: Run "thumbgate rules" to generate guardrails.');
    console.log('  Strategic Recommendation: if this is a shared team problem, request a 14-day team pilot.');
    console.log('  Team pilot: https://thumbgate.ai/pilot');
    console.log('  Solo side lane: thumbgate pro');
  } else {
    console.log('\nNo thumbs-down from you counted yet. When your agent gets something wrong, type: thumbs down: <what it did>');
  }
  try {
    const { buildStatsReceipt } = require(path.join(PKG_ROOT, 'scripts', 'commercial-offer'));
    const receipt = buildStatsReceipt(payload);
    if (receipt) console.log(receipt);
  } catch (_) {
    // Keep stats resilient if the receipt helper is unavailable in old installs.
  }
  proNudge();
}

function compact() {
  const args = parseArgs(process.argv.slice(3));
  const { compactMemories } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const result = compactMemories();

  if (args.json) {
    console.log(JSON.stringify({ before: result.before, after: result.after, removed: result.removed }, null, 2));
    return;
  }

  console.log('\n🧹 Memory Compaction Complete');
  console.log('─'.repeat(50));
  console.log(`  Before : ${result.before} memories`);
  console.log(`  After  : ${result.after} memories`);
  console.log(`  Removed: ${result.removed} duplicates`);

  if (result.removed > 0) {
    console.log(`\n✅ Eliminated ${Math.round((result.removed / result.before) * 100)}% noise.`);
  } else {
    console.log('\n✅ No duplicates found — memory log is clean.');
  }
}

function cfo() {
  const args = parseArgs(process.argv.slice(3));
  const { createCliProgress } = require(path.join(PKG_ROOT, 'scripts', 'cli-progress'));
  const progress = createCliProgress();
  const { getOperationalBillingSummary } = require(path.join(PKG_ROOT, 'scripts', 'operational-summary'));
  progress.start('Loading CFO billing summary…');
  getOperationalBillingSummary({
    window: args.window,
    timeZone: args.timezone,
    now: args.now,
    onProgress: (message) => progress.update(message),
  })
    .then(({ source, summary, fallbackReason }) => {
      progress.succeed(`Billing summary ready (${source})`);
      console.log(JSON.stringify({
        source,
        fallbackReason,
        summary,
      }, null, 2));
      process.exitCode = 0;
    })
    .catch((err) => {
      progress.fail('CFO billing summary failed');
      console.error(err && err.message ? err.message : err);
      process.exitCode = 1;
    });
}

function repairGithubMarketplace() {
  const args = parseArgs(process.argv.slice(3));
  const { repairGithubMarketplaceRevenueLedger } = require(path.join(PKG_ROOT, 'scripts', 'billing'));
  const result = repairGithubMarketplaceRevenueLedger({
    write: Boolean(args.write),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

function northStar() {
  const args = parseArgs(process.argv.slice(3));
  const { createCliProgress } = require(path.join(PKG_ROOT, 'scripts', 'cli-progress'));
  const progress = createCliProgress();
  const { getOperationalDashboard } = require(path.join(PKG_ROOT, 'scripts', 'operational-dashboard'));

  progress.start('Loading North Star metrics…');
  getOperationalDashboard({
    window: args.window,
    timeZone: args.timezone,
    now: args.now,
    onProgress: (message) => progress.update(message),
  })
    .then(({ source, data, fallbackReason }) => {
      progress.succeed(`North Star ready (${source})`);
      const summary = data.analytics.northStar || {};
      const revenue = data.analytics.revenue || {};

      console.log('\nNorth Star');
      console.log('─'.repeat(40));
      console.log(`Metrics source                    : ${source}${fallbackReason ? ` (${fallbackReason})` : ''}`);
      console.log(`Weekly proof-backed workflow runs : ${summary.weeklyActiveProofBackedWorkflowRuns || 0}`);
      console.log(`Weekly teams on proof-backed runs : ${summary.weeklyTeamsRunningProofBackedWorkflows || 0}`);
      console.log(`Reviewed workflow runs            : ${summary.reviewedRuns || 0}`);
      console.log(`Named pilot agreements            : ${summary.namedPilotAgreements || 0}`);
      console.log(`Paid team runs                    : ${summary.paidTeamRuns || 0}`);
      console.log(`Paid orders                       : ${revenue.paidOrders || 0}`);
      console.log(`Booked revenue                    : $${(Number(revenue.bookedRevenueCents || 0) / 100).toFixed(2)}`);
      console.log(`Customer proof                    : ${summary.customerProofReached ? 'present' : 'missing'}`);
      console.log(`North Star status                 : ${summary.northStarReached ? 'tracking' : 'not_started'}`);
      if (summary.latestRun) {
        console.log(`Latest proof-backed run           : ${summary.latestRun.workflowId} @ ${summary.latestRun.timestamp}`);
      }
      console.log('');
      process.exit(0);
    })
    .catch((err) => {
      progress.fail('North Star failed');
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
}

// `thumbgate upgrade`: the one place a free install sees where it stands against the caps,
// what Pro adds, and the two steps to get it. Every cap message points here.
function upgradeLines() {
  const rl = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
  const lines = ['', 'ThumbGate Pro', '─'.repeat(50)];
  const inTrial = rl.isInTrialPeriod();
  if (rl.isPaidPro()) {
    lines.push('This install already has Pro: every learned rule stays active, with recall, lesson search and exports.');
    lines.push('Manage billing: https://thumbgate.ai/portal', '');
    return lines;
  }
  const caps = rl.FREE_TIER_LIMITS.capture_feedback;
  const usage = rl.loadUsage();
  const today = usage.date === rl.todayKey() ? ((usage.counts || {}).capture_feedback || 0) : 0;
  const total = (usage.lifetime || {}).capture_feedback || 0;
  if (inTrial) {
    const days = rl.trialDaysRemaining();
    lines.push(`Your ${rl.TRIAL_DAYS}-day Pro trial has ${days} day${days === 1 ? '' : 's'} left. Everything below is unlocked until then.`, '');
  }
  lines.push('Free plan limits on this machine:');
  lines.push(Number.isFinite(caps.lifetime)
    ? `  Thumbs recorded : ${total} of ${caps.lifetime} in total, ${today} of ${caps.daily} today`
    : `  Thumbs recorded : ${today} of ${caps.daily} today (${total} so far, no total cap)`);
  lines.push(`  Learned rules   : ${rl.FREE_TIER_MAX_GATES} stay active; a later one is saved but not checked`);
  lines.push('  Recall, lesson search and exports: Pro only');
  lines.push('');
  lines.push(`Pro (${PRO_PRICE_LABEL}, one developer) adds:`);
  lines.push('  - every learned rule stays active');
  lines.push('  - unlimited thumbs-up and thumbs-down');
  lines.push('  - recall and lesson search across everything you have taught it');
  lines.push('  - DPO and training-data exports');
  lines.push('Denying catastrophic commands and secret leaks stays free.');
  lines.push('');
  lines.push(`1. Buy: ${checkoutUrlFor('cli_upgrade', inTrial ? 'upgrade_trial' : 'upgrade_free')}`);
  lines.push('2. Activate the key from your receipt: thumbgate activate <key>');
  lines.push('');
  return lines;
}

function upgradeCmd() {
  trackEvent('cli_upgrade_view', { command: 'upgrade' });
  console.log(upgradeLines().join('\n'));
}

function proRefresh(args) {
  const { refreshLicense, renewalNotice } = require(path.join(PKG_ROOT, 'scripts', 'license-refresh'));
  return refreshLicense().then((result) => {
    if (!args.quiet) {
      console.log(result.message);
      const notice = renewalNotice();
      if (notice) console.log(notice);
    }
  }).catch((err) => {
    // a background refresh (--quiet) never fails loudly; an interactive one reports and exits nonzero
    if (args.quiet) return;
    console.error(`Could not save the license result: ${err && err.message ? err.message : 'unknown error'}. Try again, or remove a stale ~/.thumbgate/license.json.lock.`);
    process.exitCode = 1;
  });
}

function pro() {
  const earlyArgs = parseArgs(process.argv.slice(3));
  // `pro --refresh` runs before the telemetry ping and before any dashboard launch.
  if (earlyArgs.refresh) return proRefresh(earlyArgs);
  trackEvent('cli_pro_view', { command: 'pro' });
  const args = earlyArgs;
  const {
    notifyHostedProActivation,
    resolveProKey,
    saveLicense,
    startLocalProDashboard,
  } = require(path.join(PKG_ROOT, 'scripts', 'pro-local-dashboard'));

  function printProInfo() {
    const hostedUrl = 'https://thumbgate.ai';
    const truthUrl = 'https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/COMMERCIAL_TRUTH.md';
    console.log('\nThumbGate Pro — Local Dashboard');
    console.log('─'.repeat(50));
    console.log('Self-serve side lane today: Pro ($19/mo or $149/yr).');
    console.log('Every licensed Pro user gets a personal local dashboard on localhost.');
    console.log('\nWhat is available:');
    console.log('  - Every learned rule stays active (free keeps 3); unlimited thumbs (free: 2 a day)');
    console.log('  - Recall and lesson search: ask what the agent got wrong before');
    console.log('  - Local Pro dashboard with search and DPO export (the project dashboard, thumbgate dashboard, is free)');
    console.log('\nSeparate from Pro:');
    console.log('  - 14-day team pilot: request only, link below; hosted team sync and org dashboard are not GA');
    console.log('  - Commercial truth doc: source of truth for traction, pricing, and proof claims');
    console.log('\nLinks:');
    console.log(`  Buy Pro         : ${PRO_CHECKOUT_URL}`);
    console.log('  Team pilot      : https://thumbgate.ai/pilot');
    console.log(`  Commercial truth: ${truthUrl}\n`);
    console.log('  Launch dashboard: thumbgate pro');
    console.log('  Activate + run  : thumbgate pro --activate --key=YOUR_KEY');
    console.log('  Install configs : thumbgate pro --upgrade');
    console.log('  Private core    : ThumbGate-Core (private repo)');
    console.log('  Core repo       : https://github.com/IgorGanapolsky/ThumbGate-Core\n');
  }

  function launchDashboard(key, eventType) {
    return startLocalProDashboard({ key })
      .then(({ url }) => {
        console.log(`\n👍👎 ThumbGate Pro dashboard: ${url}\n`);
        appendLocalTelemetry({
          eventType,
          version: pkgVersion(),
          timestamp: new Date().toISOString(),
        });
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : err);
        process.exit(1);
      });
  }

  if (args.activate) {
    const key = args.key || process.argv.slice(3).find((a) => !a.startsWith('--'));
    if (!key) {
      console.error('❌ License key required. Usage: thumbgate pro --activate --key=YOUR_KEY');
      console.error('   Your key was shown on the checkout success page after payment.');
      process.exit(1);
    }

    // Validate key format (signed Ed25519 token, THUMBGATE_API_KEY prefix, or legacy prefix)
    const { isActivatableKey, isMarkerKey } = require(path.join(PKG_ROOT, 'scripts', 'license'));
    const { isEnforced } = require(path.join(PKG_ROOT, 'scripts', 'entitlement'));
    const enforced = isEnforced(process.env);
    const legacyPrefix = String.fromCharCode(114, 108, 104, 102) + '_';
    if (!isActivatableKey(key) && (enforced || !key.startsWith(legacyPrefix))) {
      console.error(enforced
        ? '❌ Invalid license token. A signed Ed25519 entitlement token is required when THUMBGATE_ENFORCE_ENTITLEMENTS=1.'
        : '❌ Invalid license key format. Keys start with "tg_" or must be a valid signed Ed25519 token.');
      process.exit(1);
    }

    const license = {
      key,
      activatedAt: new Date().toISOString(),
      version: pkgVersion(),
    };

    const licensePath = saveLicense(license.key, { version: license.version });
    console.log('\n✅ Pro license activated!');
    console.log(`   Key saved to: ${licensePath}`);
    console.log(isMarkerKey(license.key)
      ? '   Fetching your signed Pro license...\n'
      : '   Launching your personal local dashboard...\n');
    return notifyHostedProActivation({
      key: license.key,
      source: 'cli_pro_activate',
      version: license.version,
    })
      .then((notificationResult) => {
        appendLocalTelemetry({
          eventType: 'pro_activation_alert',
          version: license.version,
          timestamp: new Date().toISOString(),
          notified: Boolean(notificationResult && notificationResult.notified),
          sent: Boolean(notificationResult && notificationResult.alert && notificationResult.alert.sent),
          reason: notificationResult && notificationResult.reason ? notificationResult.reason : null,
        });
        if (!isMarkerKey(license.key)) return launchDashboard(license.key, 'pro_activate');
        const { refreshLicense } = require(path.join(PKG_ROOT, 'scripts', 'license-refresh'));
        return refreshLicense().then((result) => {
          console.log(result.message);
          if (!resolveProKey()) {
            console.log('License renews at your next session start (or run: thumbgate pro --refresh).');
            return undefined;
          }
          return launchDashboard(license.key, 'pro_activate');
        });
      });
  }

  if (args.upgrade) {
    const thumbgateDir = path.join(CWD, '.thumbgate');
    if (!fs.existsSync(thumbgateDir)) fs.mkdirSync(thumbgateDir, { recursive: true });

    const files = [
      ['constraints-pro.json', '10 RLAIF constraints'],
      ['prevention-rules-pro.md', 'curated production rules'],
      ['thompson-presets.json', '4 sampling presets'],
      ['reminders-pro.json', '8 reminder templates'],
    ];

    const candidateDirs = [
      path.join(PKG_ROOT, 'config', 'pro'),
      path.join(PKG_ROOT, 'pro'),
    ];
    const proDir = candidateDirs.find((dir) =>
      files.every(([file]) => fs.existsSync(path.join(dir, file)))
    );

    if (!proDir) {
      console.error('Pro upgrade bundle is missing from this ThumbGate install.');
      console.error(`Expected files under: ${path.join(PKG_ROOT, 'config', 'pro')}`);
      console.error('Please upgrade to the latest thumbgate package and retry: npm install -g thumbgate@latest');
      process.exit(1);
    }

    for (const [file] of files) {
      fs.copyFileSync(path.join(proDir, file), path.join(thumbgateDir, file));
    }

    console.log('\n✅ Pro configs installed to .thumbgate/');
    for (const [file, desc] of files) {
      console.log(`  - ${file} (${desc})`);
    }
    console.log('');

    appendLocalTelemetry({ eventType: 'pro_upgrade', version: pkgVersion(), timestamp: new Date().toISOString() });
    return;
  }

  if (args.info) {
    printProInfo();
    process.exit(0);
  }

  try {
    const notice = require(path.join(PKG_ROOT, 'scripts', 'license-refresh')).renewalNotice();
    if (notice) console.log(notice);
  } catch { /* the notice is optional */ }
  const resolvedKey = resolveProKey();
  // creator-dev legitimately returns {key: '', source: 'creator-dev', plan: 'enterprise'}
  // when THUMBGATE_DEV_KEY is unset — startLocalProDashboard accepts the empty
  // key in that case (see pro-local-dashboard.js:141), so launch on source too.
  if (resolvedKey && (resolvedKey.key || resolvedKey.source === 'creator-dev')) {
    return launchDashboard(resolvedKey.key, 'pro_dashboard_launch');
  }

  printProInfo();
  process.exit(0);
}

function summary() {
  const args = parseArgs(process.argv.slice(3));
  const { feedbackSummary, analyzeFeedback } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  if (args.json) {
    const data = analyzeFeedback(undefined, { humanOnly: true });
    console.log(JSON.stringify({
      total: data.total,
      positives: data.totalPositive,
      negatives: data.totalNegative,
      approvalRate: Math.round(data.approvalRate * 100),
      recentTrend: Math.round(data.recentRate * 100),
    }, null, 2));
    return;
  }
  console.log(feedbackSummary(Number(args.recent || 20), { humanOnly: true }));
}

function lessons() {
  trackEvent('cli_recall', { command: 'lessons' });
  const args = parseArgs(process.argv.slice(3));
  const tags = String(args.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const query = args.query || process.argv.slice(3).find((a) => !a.startsWith('--')) || '';
  const limit = Number(args.limit || 10);
  const { checkLimit } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
  const searchLimit = checkLimit('search_lessons');
  if (!searchLimit.allowed) {
    trackEvent('cli_upgrade_prompt', { command: 'lessons', action: 'search_lessons', limitType: searchLimit.limitType || null });
    limitNudge('search_lessons', searchLimit);
    process.exit(1);
  }

  // --remote: fetch from hosted Railway instance
  if (args.remote) {
    const apiBase = process.env.THUMBGATE_API_URL || PRO_URL;
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (args.category) params.set('category', args.category);
    if (tags.length) params.set('tags', tags.join(','));
    const url = `${apiBase}/v1/lessons/search?${params}`;
    const mod = url.startsWith('https') ? require('https') : require('http');
    let body = '';
    const req = mod.get(url, { timeout: 8000 }, (res) => {
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(body);
          if (args.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            const { formatLessonSearchResults } = require(path.join(PKG_ROOT, 'scripts', 'lesson-search'));
            process.stdout.write(`[remote: ${apiBase}]\n`);
            process.stdout.write(formatLessonSearchResults(result));
          }
        } catch {
          process.stderr.write(`Error parsing remote response: ${body.slice(0, 200)}\n`);
          process.exit(1);
        }
      });
    });
    req.on('error', (err) => {
      process.stderr.write(`Remote fetch failed: ${err.message}\n`);
      process.exit(1);
    });
    req.on('timeout', () => { req.destroy(); process.stderr.write('Remote fetch timed out\n'); process.exit(1); });
    return;
  }

  // --local (default)
  const { searchLessons, formatLessonSearchResults } = require(path.join(PKG_ROOT, 'scripts', 'lesson-search'));
  const result = searchLessons(query, { limit, category: args.category, tags });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  process.stdout.write(formatLessonSearchResults(result));
}

function modelFit() {
  const { writeModelFitReport } = require(path.join(PKG_ROOT, 'scripts', 'local-model-profile'));
  const { reportPath, report } = writeModelFitReport();
  console.log(JSON.stringify({ reportPath, report }, null, 2));
}

function geminiEmbeddingPlan() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildGeminiEmbeddingRolloutPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'gemini-embedding-policy'));
  const plan = buildGeminiEmbeddingRolloutPlan({
    corpusItems: args['corpus-items'] || args.corpusItems,
    outputDimensionality: args.dim || args.outputDimensionality,
    task: args.task,
    useBatchApi: !args['no-batch'],
  });

  if (args.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`Gemini Embedding 2 plan — ${plan.task}`);
  console.log(`Model: ${plan.model}`);
  console.log(`Dimensions: ${plan.outputDimensionality}`);
  console.log(`Corpus: ${plan.corpusItems} items (~${plan.estimatedFloat32Mb} MB float32)`);
  console.log(`Query prefix: ${plan.taskPrefixes.query}`);
  console.log(`Document prefix: ${plan.taskPrefixes.document}`);
  console.log(`Batch API: ${plan.economics.batchApi}`);
}

function agentDesignGovernance() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildAgentDesignGovernancePlan,
    formatAgentDesignGovernancePlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'agent-design-governance'));
  const report = buildAgentDesignGovernancePlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatAgentDesignGovernancePlan(report));
}

function proactiveAgentEvalGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildProactiveAgentEvalGuardrailsPlan,
    formatProactiveAgentEvalGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'proactive-agent-eval-guardrails'));
  const report = buildProactiveAgentEvalGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatProactiveAgentEvalGuardrailsPlan(report));
}

function rewardHackingGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildRewardHackingGuardrailsPlan,
    formatRewardHackingGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'reward-hacking-guardrails'));
  const report = buildRewardHackingGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatRewardHackingGuardrailsPlan(report));
}

function ossPrOpportunityScout() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildOssPrOpportunityScoutPlan,
    formatOssPrOpportunityScoutPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'oss-pr-opportunity-scout'));
  const report = buildOssPrOpportunityScoutPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatOssPrOpportunityScoutPlan(report));
}

function chatgptAdsReadinessPack() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildChatgptAdsReadinessPack,
    formatChatgptAdsReadinessPack,
  } = require(path.join(PKG_ROOT, 'scripts', 'chatgpt-ads-readiness-pack'));
  const report = buildChatgptAdsReadinessPack(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatChatgptAdsReadinessPack(report));
}

function modelCandidatesCmd() {
  const args = parseArgs(process.argv.slice(3));
  const { writeModelCandidatesReport, renderModelCandidatesReport } = require(path.join(PKG_ROOT, 'scripts', 'model-candidates'));
  const maxCandidates = args.max ? Number(args.max) : undefined;
  const { reportPath, report } = writeModelCandidatesReport(undefined, {
    workload: args.workload,
    workloadFile: args['workload-file'] || args.workloadFile,
    provider: args.provider,
    family: args.family,
    gateway: args.gateway,
    maxCandidates: Number.isFinite(maxCandidates) ? maxCandidates : undefined,
  });

  if (args.json) {
    console.log(JSON.stringify({ reportPath, report }, null, 2));
    return;
  }

  process.stdout.write(renderModelCandidatesReport(report));
  process.stdout.write(`\nReport path: ${reportPath}\n`);
}

function benchCmd() {
  const args = parseArgs(process.argv.slice(3));
  if (args.safety) {
    // Safety bench: labeled matrix, adversarial mutations, public-incident replay and false blocks on real agent
    // commands, all through the live PreToolUse decision path (evals/safety/bench.js).
    const benchFile = path.join(PKG_ROOT, 'evals', 'safety', 'bench.js');
    if (!fs.existsSync(benchFile)) {
      console.error('Safety bench files are missing from this install. Run it from a clone: git clone https://github.com/IgorGanapolsky/ThumbGate && node evals/safety/bench.js');
      process.exitCode = 2;
      return undefined;
    }
    return require(benchFile).main(process.argv.slice(3).filter((a) => a !== '--safety'));
  }
  const { runBenchmark } = require(path.join(PKG_ROOT, 'scripts', 'thumbgate-bench'));
  const minScore = args['min-score'] ? Number(args['min-score']) : undefined;
  const report = runBenchmark({
    suitePath: args.scenarios ? path.resolve(CWD, args.scenarios) : undefined,
    programbenchSmoke: Boolean(args['programbench-smoke'] || args.programbench),
    programbenchSuitePath: args['programbench-scenarios']
      ? path.resolve(CWD, args['programbench-scenarios'])
      : undefined,
    outDir: args['out-dir'] ? path.resolve(CWD, args['out-dir']) : undefined,
    minScore: Number.isFinite(minScore) ? minScore : undefined,
    useRuntimeState: Boolean(args['use-runtime-state']),
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`ThumbGate Bench: ${report.metrics.score}/100 ${report.passed ? 'PASS' : 'FAIL'}`);
    if (report.programBench) {
      console.log(`ProgramBench-style smoke: ${report.programBench.metrics.score}/100 ${report.programBench.passed ? 'PASS' : 'FAIL'}`);
    }
    console.log(`Report: ${report.reportPaths.markdown}`);
    console.log(`JSON: ${report.reportPaths.json}`);
  }

  if (!report.passed) {
    process.exitCode = 1;
  }
}

function risk() {
  const args = parseArgs(process.argv.slice(3));
  const riskScorer = require(path.join(PKG_ROOT, 'scripts', 'risk-scorer'));

  if (args.context || args.tags || args.skill || args.domain || args['rubric-scores'] || args.guardrails) {
    const { inferDomain } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
    const { buildRubricEvaluation } = require(path.join(PKG_ROOT, 'scripts', 'rubric-engine'));
    const historyRows = riskScorer.readJSONL(riskScorer.sequencePathFor());
    const tags = String(args.tags || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);

    let rubric = null;
    if (args['rubric-scores'] || args.guardrails) {
      const evaluation = buildRubricEvaluation({
        rubricScores: args['rubric-scores'],
        guardrails: args.guardrails,
      });
      rubric = {
        rubricId: evaluation.rubricId,
        weightedScore: evaluation.weightedScore,
        failingCriteria: evaluation.failingCriteria,
        failingGuardrails: evaluation.failingGuardrails,
        judgeDisagreements: evaluation.judgeDisagreements,
      };
    }

    const candidate = riskScorer.buildRiskCandidate({
      context: args.context || '',
      tags,
      skill: args.skill || null,
      domain: args.domain || inferDomain(tags, args.context || ''),
      rubric,
      filePathCount: Number(args['file-count'] || 0),
      errorType: args['error-type'] || null,
    }, historyRows);
    const model = riskScorer.loadRiskModel() || riskScorer.trainAndPersistRiskModel().model;
    console.log(JSON.stringify({
      prediction: riskScorer.predictRisk(model, candidate),
      candidate,
    }, null, 2));
    return;
  }

  const { model, modelPath } = riskScorer.trainAndPersistRiskModel();
  console.log(JSON.stringify({
    modelPath,
    metrics: model.metrics,
    summary: riskScorer.getRiskSummary(),
  }, null, 2));
}

function exportDpo() {
  const { checkLimit } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
  const exportLimit = checkLimit('export_dpo');
  if (!exportLimit.allowed) {
    limitNudge('export_dpo', exportLimit);
    process.exit(1);
  }
  const extraArgs = process.argv.slice(3);
  try {
    const output = execFileSync(
      process.execPath,
      [path.join(PKG_ROOT, 'scripts', 'export-dpo-pairs.js'), '--from-local', ...extraArgs],
      { encoding: 'utf8', stdio: 'pipe', cwd: CWD }
    );
    process.stdout.write(output);
  } catch (err) {
    process.stderr.write(err.stderr || err.stdout || err.message);
    process.exit(err.status || 1);
  }
}

function exportDatabricks() {
  const { checkLimit } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
  const exportLimit = checkLimit('export_databricks');
  if (!exportLimit.allowed) {
    limitNudge('export_databricks', exportLimit);
    process.exit(1);
  }
  const extraArgs = process.argv.slice(3).join(' ');
  try {
    const output = execSync(
      `node "${path.join(PKG_ROOT, 'scripts', 'export-databricks-bundle.js')}" ${extraArgs}`,
      { encoding: 'utf8', stdio: 'pipe', cwd: CWD }
    );
    process.stdout.write(output);
  } catch (err) {
    process.stderr.write(err.stderr || err.stdout || err.message);
    process.exit(err.status || 1);
  }
}

function importDoc() {
  syncActiveProjectContext();
  const args = parseArgs(process.argv.slice(3));
  const positionalFilePath = process.argv.slice(3).find((arg) => !arg.startsWith('--'));
  const filePath = positionalFilePath || args.file || args.path || null;
  const inlineContent = typeof args.content === 'string' && args.content.trim()
    ? args.content
    : (!filePath ? readStdinText().trim() : '');
  const tags = String(args.tags || args.tag || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);

  if (!filePath && !inlineContent) {
    console.error('Error: import-doc requires a file path, --content, or stdin text');
    process.exit(1);
  }

  try {
    const { importDocument: importDocumentLocal } = require(path.join(PKG_ROOT, 'scripts', 'document-intake'));
    const document = importDocumentLocal({
      filePath,
      content: inlineContent || null,
      title: args.title || null,
      sourceFormat: args.format || args['source-format'] || null,
      sourceUrl: args.url || args['source-url'] || null,
      tags,
      proposeGates: args['no-proposals'] ? false : args.proposeGates !== 'false',
    });
    trackEvent('cli_import_doc', {
      command: 'import-doc',
      documentId: document.documentId,
      sourceFormat: document.sourceFormat,
      proposalCount: Array.isArray(document.proposals) ? document.proposals.length : 0,
    });

    const payload = {
      ok: true,
      document,
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    console.log(`Imported document: ${document.title}`);
    console.log(`  ID: ${document.documentId}`);
    console.log(`  Format: ${document.sourceFormat}`);
    console.log(`  Proposals: ${Array.isArray(document.proposals) ? document.proposals.length : 0}`);
    if (Array.isArray(document.proposals) && document.proposals.length > 0) {
      console.log('\nProposed gates:');
      for (const proposal of document.proposals.slice(0, 6)) {
        console.log(`  - [${proposal.type}] ${proposal.title} (${proposal.action}/${proposal.severity})`);
      }
    }
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
}

function obsidianExport() {
  const args = parseArgs(process.argv.slice(3));
  const { exportAll } = require(path.join(PKG_ROOT, 'scripts', 'obsidian-export'));
  const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));

  const vaultPath = args['vault-path'] || process.env.THUMBGATE_OBSIDIAN_VAULT_PATH || '';
  const outputSubdir = args['output-dir'] || 'AI-Memories/thumbgate';
  let outputDir;
  if (vaultPath) {
    outputDir = path.join(vaultPath, outputSubdir);
  } else {
    outputDir = path.join(CWD, 'obsidian-export');
  }

  const { FEEDBACK_DIR } = getFeedbackPaths();
  const gatesConfigPath = path.join(PKG_ROOT, 'config', 'gates', 'default.json');

  const stats = exportAll({
    feedbackDir: FEEDBACK_DIR,
    outputDir,
    gatesConfigPath,
    includeIndex: true,
  });

  console.log(
    `Exported ${stats.feedback} feedback, ${stats.memories} memories, ` +
    `${stats.rules} rules, ${stats.gates} gates, ${stats.lessons} lessons`
  );
  if (stats.packs > 0) console.log(`  + ${stats.packs} context packs`);
  if (stats.errors.length > 0) {
    console.error(`  ${stats.errors.length} error(s) during export`);
  }
  console.log(`Output: ${outputDir}`);
  process.exit(stats.errors.length > 0 ? 1 : 0);
}

function rules() {
  const args = parseArgs(process.argv.slice(3));
  const { writePreventionRules } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const outPath = args.output || path.join(CWD, '.thumbgate', 'prevention-rules.md');
  const result = writePreventionRules(outPath, Number(args.min || 2));
  {
    const { isProTier, droppedRepeatFromRulesMarkdown, proWouldHaveBlockedSentence, FREE_TIER_MAX_GATES } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    if (!isProTier()) {
      const sentence = proWouldHaveBlockedSentence(droppedRepeatFromRulesMarkdown(result.markdown, FREE_TIER_MAX_GATES));
      if (sentence) process.stderr.write(`${sentence}\n`);
    }
  }
  if (args.json) {
    // Count rule sections (## headers) from the generated markdown
    const ruleHeaders = (result.markdown || '').match(/^## /gm);
    console.log(JSON.stringify({
      ok: true,
      path: result.path,
      rulesWritten: ruleHeaders ? ruleHeaders.length : 0,
    }, null, 2));
    return;
  }
  console.log(`Wrote prevention rules to ${result.path}`);
}

function exportRulesCmd() {
  const args = parseArgs(process.argv.slice(3));
  const { exportRules } = require(path.join(PKG_ROOT, 'scripts', 'cloud-rules-export'));
  const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  let result;
  try {
    result = exportRules({
      cwd: CWD,
      feedbackDir: getFeedbackPaths().FEEDBACK_DIR,
      target: args.target || 'claude',
      output: typeof args.output === 'string' ? args.output : undefined,
      includeLessons: Boolean(args['include-lessons']),
      check: Boolean(args.check),
    });
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const c = result.counts;
    for (const f of result.files) {
      const rel = path.relative(CWD, f.path) || f.path;
      if (result.check) console.log(`${f.changed ? 'stale' : 'current'}: ${rel}`);
      else console.log(`${f.changed ? 'Wrote' : 'Unchanged'} ${rel} (${c.gates} gates, ${c.claims} claim rules, ${c.prevention} learned rules${c.lessons ? `, ${c.lessons} lessons` : ''})`);
    }
    if (!result.check) console.log('Commit exported files so Claude Code, Cursor, Codex, and MCP runtimes share repo-scoped rules. MCP payloads remain advisory-only when native hook interception is unavailable. `thumbgate session-start` keeps exports current.');
  }
  if (!result.ok) process.exit(1);
}

async function ruleAuditCmd() {
  const args = parseArgs(process.argv.slice(3));
  const { runRuleAudit, formatReport } = require(path.join(PKG_ROOT, 'scripts', 'long-context-rule-audit'));
  const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  let result;
  try {
    result = await runRuleAudit({ cwd: CWD, feedbackDir: getFeedbackPaths().FEEDBACK_DIR, send: Boolean(args.send), args });
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
    return;
  }
  console.log(args.json ? JSON.stringify(result, null, 2) : formatReport(result));
}

async function nemotronCmd() {
  const rest = process.argv.slice(3);
  const { askNemotron, parseNemotronArgs } = require(path.join(PKG_ROOT, 'scripts', 'nemotron-infer'));
  try {
    const { args, prompt } = parseNemotronArgs(rest);
    const result = await askNemotron({ prompt, send: args.send === true, args });
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else if (result.sent) console.log(result.reply);
    else console.log(`Dry run: would call ${result.model} via ${result.provider} (${result.baseUrl}). Add --send to send the prompt (secrets are redacted first).`);
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  }
}

function selfHeal() {
  try {
    const output = execSync(
      `node "${path.join(PKG_ROOT, 'scripts', 'self-healing-check.js')}" && node "${path.join(PKG_ROOT, 'scripts', 'self-heal.js')}"`,
      { encoding: 'utf8', stdio: 'inherit', cwd: CWD }
    );
  } catch (err) {
    process.exit(err.status || 1);
  }
}

function prove() {
  const args = parseArgs(process.argv.slice(3));
  const target = args.target || 'adapters';
  const script = path.join(PKG_ROOT, 'scripts', `prove-${target}.js`);
  if (!fs.existsSync(script)) {
    console.error(`Unknown proof target: ${target}`);
    console.error('Available: adapters, automation, attribution, lancedb, data-quality, intelligence, local-intelligence, loop-closure, training-export');
    process.exit(1);
  }
  try {
    execSync(`node "${script}"`, { encoding: 'utf8', stdio: 'inherit', cwd: CWD });
  } catch (err) {
    process.exit(err.status || 1);
  }
}

function watchCmd() {
  const args = parseArgs(process.argv.slice(3));
  const { watch, once } = require(path.join(PKG_ROOT, 'scripts', 'jsonl-watcher'));
  const sourceFilter = args.source || undefined;
  if (args.once) {
    once(sourceFilter);
  } else {
    watch(sourceFilter);
  }
}

function status() {
  const args = parseArgs(process.argv.slice(3));
  const { generateAgentStatus, formatStatus } = require(path.join(PKG_ROOT, 'scripts', 'cli-status'));
  const data = generateAgentStatus({ pkgRoot: PKG_ROOT, projectDir: CWD });
  if (args.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  process.stdout.write(formatStatus(data));
}

function funnel() {
  const { generateFunnelReport } = require(path.join(PKG_ROOT, 'scripts', 'funnel-analytics'));
  generateFunnelReport();
}

function pulse() {
  const { showPulse } = require(path.join(PKG_ROOT, 'scripts', 'pulse'));
  showPulse().catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }).then(() => {
    process.exit(0);
  });
}

function checkUpdateCmd() {
  const { checkUpdate } = require(path.join(PKG_ROOT, 'scripts', 'check-update'));
  const args = parseArgs(process.argv.slice(3));
  checkUpdate({ verbose: !args.json, force: args.force }).then((res) => {
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    }
    process.exit(0);
  }).catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  });
}

function selfUpdateCmd() {
  const { selfUpdate } = require(path.join(PKG_ROOT, 'scripts', 'check-update'));
  const success = selfUpdate({ all: process.argv.includes('--all') });
  process.exit(success ? 0 : 1);
}

function dispatchBrief() {
  const args = parseArgs(process.argv.slice(3));
  const {
    getDispatchBrief,
    formatDispatchBrief,
  } = require(path.join(PKG_ROOT, 'scripts', 'dispatch-brief'));

  getDispatchBrief({
    window: args.window,
    timeZone: args.timezone,
    now: args.now,
    profile: args.profile || 'dispatch',
  })
    .then((brief) => {
      if (args.json) {
        console.log(JSON.stringify(brief, null, 2));
      } else {
        process.stdout.write(formatDispatchBrief(brief));
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
}

function gateStats() {
  const { calculateStats, formatStats } = require(path.join(PKG_ROOT, 'scripts', 'gate-stats'));
  const stats = calculateStats();
  console.log('\n' + formatStats(stats) + '\n');
}

function contextPacks() {
  const args = parseArgs(process.argv.slice(3));
  const { generateAutoContextPacks } = require(path.join(PKG_ROOT, 'scripts', 'auto-context-packs'));
  const result = generateAutoContextPacks();
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`\nGenerated ${result.packCount} context pack(s):`);
  for (const p of result.packs) {
    console.log(`  [${p.type}] ${p.name}`);
    console.log(`    -> ${p.filePath}`);
  }
  if (result.packCount === 0) {
    console.log('  (No failure patterns found yet — capture some feedback first.)');
  }
  console.log('');
}

function harnessAudit() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildHarnessOptimizationAudit,
    buildHarnessFitAudit,
    formatHarnessFitAudit,
    buildSolverWorkflowGovernance,
    formatSolverWorkflowGovernance,
  } = require(path.join(PKG_ROOT, 'scripts', 'harness-selector'));

  if (args['harness-fit'] || args.fit) {
    const audit = buildHarnessFitAudit(args);
    if (args.json) {
      console.log(JSON.stringify(audit, null, 2));
      return;
    }
    process.stdout.write(formatHarnessFitAudit(audit));
    return;
  }

  if (args['solver-workflow'] || args.solverWorkflow || args.solver) {
    const audit = buildSolverWorkflowGovernance(args);
    if (args.json) {
      console.log(JSON.stringify(audit, null, 2));
      return;
    }
    process.stdout.write(formatSolverWorkflowGovernance(audit));
    return;
  }

  const audit = buildHarnessOptimizationAudit({
    rootDir: CWD,
    docTokenBudget: args['doc-token-budget'],
  });

  if (args.json) {
    console.log(JSON.stringify(audit, null, 2));
    return;
  }

  console.log('\nThumbGate Harness Optimization Audit');
  console.log(`Status : ${audit.status}`);
  console.log(`Score  : ${audit.score}/100`);
  console.log(`Docs   : ~${audit.totals.globalDocEstimatedTokens} tokens across global agent docs`);
  console.log(`MCP    : ${audit.totals.mcpToolCount} indexed tools; progressive discovery ${audit.signals.progressiveToolIndexPresent ? 'on' : 'missing'}`);
  console.log(`Gates  : ${audit.totals.specializedHarnessCount} specialized harnesses`);
  console.log('\nRecommendations:');
  for (const recommendation of audit.recommendations) {
    console.log(`  - ${recommendation}`);
  }
  console.log('');
}

function nativeMessagingAudit() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildNativeMessagingAudit,
    formatNativeMessagingAudit,
  } = require(path.join(PKG_ROOT, 'scripts', 'native-messaging-audit'));
  const report = buildNativeMessagingAudit({
    homeDir: args['home-dir'],
    platform: args.platform,
    aiOnly: args['ai-only'] === true,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatNativeMessagingAudit(report));
}

function codeGraphGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildCodeGraphGuardrailsPlan,
    formatCodeGraphGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'code-graph-guardrails'));
  const report = buildCodeGraphGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatCodeGraphGuardrailsPlan(report));
}

function proxyPointerRagGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildProxyPointerRagGuardrailsPlan,
    formatProxyPointerRagGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'proxy-pointer-rag-guardrails'));
  const report = buildProxyPointerRagGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatProxyPointerRagGuardrailsPlan(report));
}

function ragPrecisionGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildRagPrecisionGuardrailsPlan,
    formatRagPrecisionGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'rag-precision-guardrails'));
  const report = buildRagPrecisionGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatRagPrecisionGuardrailsPlan(report));
}

function aiEngineeringStackGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildAiEngineeringStackGuardrailsPlan,
    formatAiEngineeringStackGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'ai-engineering-stack-guardrails'));
  const report = buildAiEngineeringStackGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatAiEngineeringStackGuardrailsPlan(report));
}

function deepseekV4RuntimeGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildDeepSeekV4RuntimeGuardrailsPlan,
    formatDeepSeekV4RuntimeGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'deepseek-v4-runtime-guardrails'));
  const report = buildDeepSeekV4RuntimeGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatDeepSeekV4RuntimeGuardrailsPlan(report));
}

function nvidiaSpecDecodeAlDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildNvidiaSpecDecodeAlDoctorReport,
    formatNvidiaSpecDecodeAlDoctorReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'nvidia-specdecode-al-doctor'));
  const report = buildNvidiaSpecDecodeAlDoctorReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatNvidiaSpecDecodeAlDoctorReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}



function intentGovernedExecution() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildIntentGovernedExecutionReport,
    formatIntentGovernedExecutionReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'intent-governed-execution'));
  const report = buildIntentGovernedExecutionReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatIntentGovernedExecutionReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function agentContextArtifact() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildAgentContextArtifactReport,
    formatAgentContextArtifactReport,
    normalizeBoolean,
  } = require(path.join(PKG_ROOT, 'scripts', 'agent-context-artifact'));
  const json = normalizeBoolean(args.json);
  const strict = normalizeBoolean(args.strict);
  const map = normalizeBoolean(args.map) || normalizeBoolean(args['map-only']);
  const cloneAce = normalizeBoolean(args['clone-ace']);
  const report = buildAgentContextArtifactReport({
    json,
    strict,
    pack: args.pack,
    now: args.now,
    map,
    'clone-ace': cloneAce,
    argv: process.argv.slice(3),
  });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatAgentContextArtifactReport(report));
  }
  if (strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function sessionExportGate() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildSessionExportGateReport,
    formatSessionExportGateReport,
    normalizeBoolean,
  } = require(path.join(PKG_ROOT, 'scripts', 'session-export-gate'));
  let text = args.text;
  if (!text && args.input) {
    text = fs.readFileSync(String(args.input), 'utf8');
  }
  const report = buildSessionExportGateReport({
    json: normalizeBoolean(args.json),
    apply: normalizeBoolean(args.apply),
    lane: args.lane,
    optIn: normalizeBoolean(args['opt-in-export'] ?? args.optIn),
    irreversibleAck: normalizeBoolean(args['i-understand-irreversible'] ?? args.irreversibleAck),
    dest: args.dest,
    log: args.log,
    text,
    'clone-bolt-forge': normalizeBoolean(args['clone-bolt-forge']),
    argv: process.argv.slice(3),
  });
  if (normalizeBoolean(args.json)) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatSessionExportGateReport(report));
  }
  if (report.status === 'fail' || !report.ok) process.exitCode = 1;
}

function coverageGap() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildCoverageGapReport,
    formatCoverageGapReport,
    normalizeBoolean,
  } = require(path.join(PKG_ROOT, 'scripts', 'coverage-gap'));
  const report = buildCoverageGapReport({
    json: normalizeBoolean(args.json),
    strict: normalizeBoolean(args.strict),
    coverage: args.coverage,
    before: args.before,
    after: args.after,
    scope: args.scope,
    floor: args.floor != null ? Number(args.floor) : undefined,
    claim100: normalizeBoolean(args['claim-100'] ?? args.claim100),
    'clone-test-agent': normalizeBoolean(args['clone-test-agent']),
    'include-no-behavior': normalizeBoolean(args['include-no-behavior']),
    argv: process.argv.slice(3),
  });

  if (normalizeBoolean(args.json)) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatCoverageGapReport(report));
  }

  if (normalizeBoolean(args.strict) && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function jitHarnessCompose() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildJitHarnessComposeReport,
    formatJitHarnessComposeReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'jit-harness-compose'));
  const report = buildJitHarnessComposeReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatJitHarnessComposeReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function tokenShuntHonesty() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildTokenShuntHonestyReport,
    formatTokenShuntHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'token-shunt-honesty'));
  const report = buildTokenShuntHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatTokenShuntHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function ciGhaBuildkitePatternsDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildCiGhaBuildkitePatternsReport,
    formatCiGhaBuildkitePatternsReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'ci-gha-buildkite-patterns'));
  const report = args['map-only']
    ? buildCiGhaBuildkitePatternsReport({ ...args, mapOnly: true })
    : buildCiGhaBuildkitePatternsReport({
      json: Boolean(args.json),
      strict: Boolean(args.strict),
      mapOnly: Boolean(args['map-only']),
      annotate: Boolean(args.annotate),
      cloneBuildkite: Boolean(args['clone-buildkite']),
      migrate: Boolean(args.migrate),
      rerunQueued: Boolean(args['rerun-queued']),
      quarantine: Boolean(args.quarantine),
      jobsJson: args['jobs-json'] || '',
      workflow: args.workflow || '',
    });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatCiGhaBuildkitePatternsReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function infoqArchitectHonesty() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildInfoqArchitectHonestyReport,
    formatInfoqArchitectHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'infoq-architect-honesty'));
  const truthy = (value) => value === true || /^(1|true|yes|on)$/i.test(String(value || '').trim());
  const report = buildInfoqArchitectHonestyReport({
    mapOnly: truthy(args['map-only']),
    claim: args.claim || '',
    command: args.command || '',
    host: args.host || '',
    queue: args.queue || '',
    queueJson: args['queue-json'] || '',
    lease: args.lease || '',
    maxAgeMs: args['max-age-ms'],
    now: args.now,
    cwd: args.cwd || process.cwd(),
  });
  if (truthy(args.json)) console.log(JSON.stringify(report, null, 2));
  else process.stdout.write(formatInfoqArchitectHonestyReport(report));
  if (truthy(args.strict) && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function qwenworkPolicyGroup() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildQwenWorkPolicyGroupReport,
    formatQwenWorkPolicyGroupReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'qwenwork-policy-group'));
  const truthy = (value) => value === true || /^(1|true|yes|on)$/i.test(String(value || '').trim());
  const report = buildQwenWorkPolicyGroupReport({
    mapOnly: truthy(args['map-only']),
    claim: args.claim || '',
    policyJson: args['policy-json'] || '',
    actionJson: args['action-json'] || '',
    policyPath: args.policy || '',
    actionPath: args.action || '',
  });
  if (truthy(args.json)) console.log(JSON.stringify(report, null, 2));
  else process.stdout.write(formatQwenWorkPolicyGroupReport(report));
  if (report.status === 'fail') process.exitCode = 1;
}

function deeppatternDisciplineHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildDeeppatternDisciplineHonestyReport,
    formatDeeppatternDisciplineHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'deeppattern-discipline-honesty'));
  const report = buildDeeppatternDisciplineHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatDeeppatternDisciplineHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function saltCodePolicyHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildSaltCodePolicyHonestyReport,
    formatSaltCodePolicyHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'salt-code-policy-honesty'));
  const report = buildSaltCodePolicyHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatSaltCodePolicyHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function thumbgateBoardLoop() {
  const args = parseArgs(process.argv.slice(3));
  const { buildReport, formatReport } = require(path.join(PKG_ROOT, 'scripts', 'thumbgate-board-loop'));
  const truthy = (value) => value === true || /^(1|true|yes|on)$/i.test(String(value || '').trim());
  const report = buildReport({
    json: truthy(args.json),
    apply: truthy(args.apply),
    maxUpdateBranch: Number(args['max-update-branch'] ?? 1),
    maxPrManage: Number(args['max-pr-manage'] ?? 1),
    maxComments: Number(args['max-comments'] ?? 4),
    skipPr: args['skip-pr'] ? Number(args['skip-pr']) : null,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatReport(report));
  }
}

function colabComputeHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildColabComputeHonestyReport,
    formatColabComputeHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'colab-compute-honesty'));
  const report = buildColabComputeHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatColabComputeHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function ompCoordinationHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildOmpCoordinationHonestyReport,
    formatOmpCoordinationHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'omp-coordination-honesty'));
  const report = buildOmpCoordinationHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatOmpCoordinationHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function harnessCeilingDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'harness-ceiling-doctor'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function decisiveStepDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'decisive-step-doctor'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function saasMoatHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'saas-moat-honesty'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function claudeRoutinesHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'workspace-agent-routines'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function herdrCivilizationHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'prove-herdr-adapter'));
  const exitCode = runCli(['--herdr-civilization', ...process.argv.slice(3)]);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function strandsDeciderHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'adapters', 'strands', 'strands-decider-adapter'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function launchVideoHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'cli-demo'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function torchTpuHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'colab-compute-honesty'));
  const exitCode = runCli(['--torchtpu', ...process.argv.slice(3)]);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function fairStressHonestyDoctor() {
  const { runFairStressCli } = require(path.join(PKG_ROOT, 'scripts', 'model-distress-doctor'));
  const exitCode = runFairStressCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}

function graniteSwitchHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'rrsi-doctor'));
  const exitCode = runCli(['--granite-switch', ...process.argv.slice(3)]);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function mlInternHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'rrsi-doctor'));
  const exitCode = runCli(['--ml-intern', ...process.argv.slice(3)]);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function pytorchCon2026HonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'rrsi-doctor'));
  const exitCode = runCli(['--pytorchcon-2026', ...process.argv.slice(3)]);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function devinFusionHonestyDoctor() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'switchyard-router'));
  const exitCode = runCli(process.argv.slice(3));
  if (exitCode !== 0) process.exitCode = exitCode;
}
function llmObsHonesty() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildLlmObsHonestyReport,
    formatLlmObsHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'llm-obs-honesty'));
  const report = buildLlmObsHonestyReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatLlmObsHonestyReport(report));
  }
  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function mekoDatapackHonesty() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildMekoDatapackReport,
    formatMekoDatapackReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'meko-datapack-honesty'));
  const report = buildMekoDatapackReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatMekoDatapackReport(report) + '\n');
  }
  if (report.audit && !report.audit.pass) {
    process.exitCode = 1;
  }
}

function mintlifyKnowledgeHonesty() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildMintlifyKnowledgeReport,
    formatMintlifyKnowledgeReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'mintlify-knowledge-honesty'));
  const report = buildMintlifyKnowledgeReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatMintlifyKnowledgeReport(report) + '\n');
  }
  if (report.status === 'fail') {
    process.exitCode = 1;
  }
}

function sirenMcpGovernance() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildSirenGovernanceReport,
    formatSirenGovernanceReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'siren-mcp-governance'));
  const report = buildSirenGovernanceReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatSirenGovernanceReport(report) + '\n');
  }
  if (report.status === 'fail' || (report.evaluation && !report.evaluation.allowed)) {
    process.exitCode = 1;
  }
}


function fiddlerControlPlaneHonesty() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'fiddler-control-plane-honesty'));
  runCli(process.argv.slice(3));
}

function cobbleHotStoreSplit() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildCobbleHotStoreSplitReport,
    formatCobbleHotStoreSplitReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'cobble-hot-store-split'));
  const report = buildCobbleHotStoreSplitReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatCobbleHotStoreSplitReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function allowlistBridgeHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildAllowlistBridgeHonestyReport,
    formatAllowlistBridgeHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'allowlist-bridge-honesty'));
  const report = buildAllowlistBridgeHonestyReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatAllowlistBridgeHonestyReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function packageManagerHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildPackageManagerHonestyReport,
    formatPackageManagerHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'package-manager-honesty-doctor'));
  const report = buildPackageManagerHonestyReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatPackageManagerHonestyReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function openuiCatalogComposeHonestyDoctor() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildOpenuiCatalogComposeHonestyReport,
    formatOpenuiCatalogComposeHonestyReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'openui-catalog-compose-honesty'));
  const report = buildOpenuiCatalogComposeHonestyReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatOpenuiCatalogComposeHonestyReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}


async function workspaceSearchRoute() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildWorkspaceSearchRouteReport,
    formatWorkspaceSearchRouteReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'workspace-search-route'));
  const report = await buildWorkspaceSearchRouteReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatWorkspaceSearchRouteReport(report));
  }

  if (args.strict && report.status !== 'ready') {
    process.exitCode = 1;
    return;
  }
  if (report.status === 'fail') process.exitCode = 1;
}

function upstreamContributions() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildUpstreamContributionPlan,
    renderUpstreamContributionPlan,
    writeUpstreamContributionPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'upstream-contribution-engine'));
  const report = buildUpstreamContributionPlan({
    ...args,
    root: CWD,
    maxRepos: args['max-repos'] || args.max,
    maxIssues: args['max-issues'],
    offline: args.live || args.network ? false : true,
  });

  if (args.write || args['write-report']) {
    const paths = writeUpstreamContributionPlan(report, args['out-dir'] || undefined);
    if (args.json) {
      console.log(JSON.stringify({ ...report, paths }, null, 2));
      return;
    }
    process.stdout.write(renderUpstreamContributionPlan(report));
    process.stdout.write(`\nArtifacts: ${paths.mdPath}, ${paths.jsonPath}\n`);
    return;
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(renderUpstreamContributionPlan(report));
}

function longRunningAgentContextGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildLongRunningAgentContextGuardrailsPlan,
    formatLongRunningAgentContextGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'long-running-agent-context-guardrails'));
  const report = buildLongRunningAgentContextGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatLongRunningAgentContextGuardrailsPlan(report));
}

function reasoningEfficiencyGuardrails() {
  const args = parseArgs(process.argv.slice(3));
  const {
    buildReasoningEfficiencyGuardrailsPlan,
    formatReasoningEfficiencyGuardrailsPlan,
  } = require(path.join(PKG_ROOT, 'scripts', 'reasoning-efficiency-guardrails'));
  const report = buildReasoningEfficiencyGuardrailsPlan(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  process.stdout.write(formatReasoningEfficiencyGuardrailsPlan(report));
}

function backgroundGovernance() {
  const args = parseArgs(process.argv.slice(3));
  const {
    checkRunGovernance,
    formatGovernanceReport,
    generateGovernanceReport,
  } = require(path.join(PKG_ROOT, 'scripts', 'background-agent-governance'));
  const feedbackDir = args['feedback-dir'];

  if (args.check) {
    const verdict = checkRunGovernance({
      agentId: args['agent-id'] || args.agent || 'unknown',
      runType: args['run-type'] || args.type || 'pr',
      branch: args.branch,
      filesChanged: Number(args['files-changed'] || 0),
    }, feedbackDir);

    if (args.json) {
      console.log(JSON.stringify({
        kind: 'background_agent_governance_check',
        ...verdict,
      }, null, 2));
    } else {
      console.log('\nBackground Agent Governance Check');
      console.log('-'.repeat(50));
      console.log(`  Allowed : ${verdict.allowed ? 'yes' : 'no'}`);
      console.log(`  Score   : ${verdict.governanceScore}/100`);
      if (verdict.blockers.length > 0) {
        console.log('\nBlockers:');
        for (const blocker of verdict.blockers) console.log(`  - ${blocker.rule}: ${blocker.message}`);
      }
      if (verdict.warnings.length > 0) {
        console.log('\nWarnings:');
        for (const warning of verdict.warnings) console.log(`  - ${warning.rule}: ${warning.message}`);
      }
      if (verdict.allowed && verdict.warnings.length === 0) {
        console.log('\nNo governance blockers or warnings found.');
      }
      console.log('');
    }
    process.exit(verdict.allowed ? 0 : 2);
  }

  const report = generateGovernanceReport({
    periodHours: Number(args['window-hours'] || args.window || 24),
    feedbackDir,
  });

  if (args.json) {
    console.log(JSON.stringify({
      kind: 'background_agent_governance_report',
      ...report,
    }, null, 2));
    return;
  }

  console.log('\n' + formatGovernanceReport(report));
  console.log('\nReview relief actions:');
  console.log('  - Run --check before dispatching an unattended PR job.');
  console.log('  - Route protected branches and large blast-radius jobs to human review.');
  console.log('  - Convert CI failures into thumbs-down lessons so repeats become Pre-Action Checks.');
  console.log('\nGuide: https://thumbgate.ai/guides/background-agent-governance\n');
}

function optimize() {
  const { optimize: doOptimize } = require(path.join(PKG_ROOT, 'scripts', 'optimize-context'));
  doOptimize();
}

function syncGcp() {
  const { syncToGcp } = require(path.join(PKG_ROOT, 'adapters', 'gcp', 'sync.js'));
  syncToGcp();
}

function cleanup() {
  console.log('Cleaning up ThumbGate processes...');
  try {
    const { execSync } = require('child_process');
    // Kill all 'thumbgate serve' and 'thumbgate dashboard' processes except this one
    const pids = execSync("ps aux | grep -E 'thumbgate (serve|dashboard|mcp)' | grep -v 'grep' | grep -v 'cleanup' | awk '{print $2}'", { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map(Number)
      .filter(pid => pid !== process.pid);

    if (pids.length > 0) {
      console.log(`Killing ${pids.length} process(es): ${pids.join(', ')}`);
      pids.forEach(pid => {
        try { process.kill(pid, 'SIGTERM'); } catch (_) {}
      });
      // Give them a moment to die
      execSync('sleep 1');
    } else {
      console.log('No other ThumbGate processes found.');
    }

    // Check port 3456 specifically
    try {
      const portPids = execSync("lsof -ti :3456", { encoding: 'utf8' })
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
        .map(Number);
      portPids.forEach(pid => {
        console.log(`Killing process ${pid} holding port 3456`);
        try { process.kill(pid, 'SIGKILL'); } catch (_) {}
      });
    } catch (_) { /* port already free */ }

    console.log('✅ Cleanup complete. Run "thumbgate pro" to restart the dashboard.');
  } catch (err) {
    console.error(`Cleanup failed: ${err.message}`);
  }
}

// Gemini CLI hooks written up to 1.104.0 never run, so the first new-version command that runs replaces them. Not from a
// source clone: its hooks would point into the clone and stop working once it is deleted.
function repairGeminiHooksQuietly() {
  try {
    if (require(path.join(PKG_ROOT, 'scripts', 'mcp-config')).isSourceCheckout(PKG_ROOT)) return;
    require(path.join(PKG_ROOT, 'scripts', 'google-agent-hooks')).repairGeminiHooks();
  } catch (_) { /* self-heal is best-effort */ }
}

function serve() {
  try {
    const { repairCodexHooks } = require(path.join(PKG_ROOT, 'scripts', 'codex-self-heal'));
    repairCodexHooks();
  } catch (_) { /* self-heal is best-effort */ }
  try {
    // Moves hooks that older inits left in the unread ~/.claude/settings.local.json.
    const { repairUnreadClaudeHooks } = require(path.join(PKG_ROOT, 'scripts', 'claude-self-heal'));
    repairUnreadClaudeHooks();
  } catch (_) { /* self-heal is best-effort */ }
  try {
    // Adds the PreSkillShellCommand hook to installs made before it existed.
    const { repairMissingSkillShellHook } = require(path.join(PKG_ROOT, 'scripts', 'claude-self-heal'));
    repairMissingSkillShellHook();
  } catch (_) { /* self-heal is best-effort */ }
  try {
    // Adds the thumbs-down loop hooks that older Cursor inits left out of ~/.cursor/hooks.json.
    const { repairCursorHooks } = require(path.join(PKG_ROOT, 'scripts', 'cursor-self-heal'));
    repairCursorHooks();
  } catch (_) { /* self-heal is best-effort */ }
  repairGeminiHooksQuietly();
  // Start MCP server over stdio
  const mcpServer = path.join(PKG_ROOT, 'adapters', 'mcp', 'server-stdio.js');
  const { startStdioServer } = require(mcpServer);
  startStdioServer();
  // Start watcher as a background daemon alongside MCP server
  try {
    const { watch } = require(path.join(PKG_ROOT, 'scripts', 'jsonl-watcher'));
    watch();
  } catch (_) { /* watcher is non-critical */ }
}

function install() {
  console.log('Installing ThumbGate as a global MCP skill...');
  const results = [
    setupClaude(),
    setupCodex(),
    setupGemini(),
    setupCursor(),
    setupAmp(),
    setupForge()
  ];
  const success = results.some(r => r === true);
  if (claudeUnprotected || codexUnwired) {
    const unprotected = [claudeUnprotected && 'Claude Code', codexUnwired && 'Codex'].filter(Boolean);
    console.error(`\nSetup is not finished: no ThumbGate hooks for ${unprotected.join(' and ')}. Run install again when the problem above is fixed.`);
  } else if (success) {
    console.log('\nSuccess! ThumbGate is now available to your agents.');
    console.log('Try asking your agent: "Capture positive feedback for this task"');
  } else {
    console.log('\nThumbGate is already configured.');
  }
}

async function gateCheck() {
  const googleHooks = require(path.join(PKG_ROOT, 'scripts', 'google-agent-hooks'));
  let googleHost = null; // 'gemini' or 'antigravity': they read a different verdict than Claude Code
  try {
    const fastPath = require(path.join(PKG_ROOT, 'scripts', 'read-only-fast-path'));
    const payload = fastPath.hasConsumedStdin() ? fastPath.stdinText() : readStdinText();
    const raw = payload ? JSON.parse(payload) : {};
    googleHost = googleHooks.detectHost(raw);
    const input = googleHooks.toGateInput(raw);
    if (googleHost === 'antigravity') googleHooks.enterProject(input.cwd);
    if (process.argv.includes('--defer-financial')) input.thumbgate_defer_financial = true;
    const { evaluateGateCheckBudgeted } = require(path.join(PKG_ROOT, 'scripts', 'gate-check-core'));
    const { output, timedOut } = await evaluateGateCheckBudgeted(input);
    process.stdout.write(googleHooks.toHostOutput(googleHost, output) + '\n');
    if (googleHost === 'antigravity') googleHooks.keepNote(raw.conversationId, output);
    try { require(path.join(PKG_ROOT, 'scripts', 'block-log')).logHookVerdict({ host: input.thumbgate_host || 'claude-code', input, output }); } catch (_) { /* logging never blocks */ }
    // The full check may still be running; the verdict is out, so stop instead of holding the tool call.
    // A floor deny never carries the upgrade line: record that it was skipped (telemetry only, nothing shown).
    if (timedOut) {
      try { require(path.join(PKG_ROOT, 'scripts', 'first-block-upsell')).noteFloorDeny(output); } catch (_) { /* best-effort */ }
      process.exit(0);
    }
    // Opt-in: record this verdict in the signed ledger and as an AER-1 receipt (scripts/aer1-receipts.js). After the verdict is out.
    try { require(path.join(PKG_ROOT, 'scripts', 'aer1-receipts')).emitAer1ForVerdict({ input, output }); } catch (_) { /* receipts never block */ }
    // Bar 7 of the proof scorecard: time from process start to verdict, per tool call.
    try {
      const decision = /"permissionDecision"\s*:\s*"(\w+)"/.exec(String(output));
      require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).recordHookTiming({
        ms: performance.now(), tool: input.tool_name || null, decision: decision ? decision[1] : 'allow',
        session: input.session_id || null,
        warns: require(path.join(PKG_ROOT, 'scripts', 'warn-budget')).countWarnLines(output),
      });
    } catch (_) { /* timing never breaks the hook */ }
  } catch (err) {
    // Nothing vouched for this call (an unreadable payload, or the check itself failed to load): deny, the same as
    // a floor error inside the budgeted check.
    process.stderr.write(`gate-check error: ${err.message}\n`);
    const reason = `[ThumbGate Error] ThumbGate could not check this call (${err.message}), so it was blocked. Retry; if it keeps failing run: thumbgate doctor`;
    try { require(path.join(PKG_ROOT, 'scripts', 'block-log')).appendBlockLine({ decision: 'deny', gate: 'gate-check-error', host: googleHost || 'claude-code', tool: '', what: '', reason }); } catch (_) { /* logging never blocks */ }
    process.stdout.write(googleHooks.toHostOutput(googleHost, JSON.stringify({
      // Top-level too: when the payload was unreadable the host is unknown, and Gemini CLI reads only this field.
      decision: 'block',
      reason,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      }
    })) + '\n');
  }
}

// PreSkillShellCommand hook (Claude Code 2.1.332+): shell commands a skill or slash
// command runs while it loads never reach PreToolUse. Warn-only unless
// THUMBGATE_SKILL_SHELL_GATE=enforce; see scripts/skill-shell-gate.js.
async function skillShellGate() {
  let input = {};
  try {
    const payload = readStdinText();
    input = payload ? JSON.parse(payload) : {};
  } catch (_) { input = {}; }
  const { runSkillShellGate } = require(path.join(PKG_ROOT, 'scripts', 'skill-shell-gate'));
  const output = await runSkillShellGate(input);
  process.stdout.write(JSON.stringify(output) + '\n');
}

function cacheUpdate() {
  syncActiveProjectContext();
  const payload = readStdinText();
  const { updateCacheFromEvent } = require(path.join(PKG_ROOT, 'scripts', 'hook-thumbgate-cache-updater'));
  updateCacheFromEvent(payload ? JSON.parse(payload) : {});
}

function observeToolResult() {
  try {
    const payload = readStdinText();
    const input = payload ? JSON.parse(payload) : {};
    // Failed command, then a revised command that works: a preference pair with no thumbs needed. Never blocks.
    try {
      const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      require(path.join(PKG_ROOT, 'scripts', 'recovery-pairs')).observe(input, { feedbackDir: resolveFeedbackDir({ cwd: input.cwd || CWD }) });
    } catch (_) { /* recording is best-effort */ }
    // TDD gate (TG-13): record Bash/Shell test runs (including failing red tests) and test-file edits.
    try {
      require(path.join(PKG_ROOT, 'scripts', 'tdd-gate')).recordTddToolResult(input);
    } catch (_) { /* recording is best-effort */ }
    // The same command failing in another session, counted with a path-and-number-proof signature. Advice only.
    let failureNote = '';
    try { failureNote = require(path.join(PKG_ROOT, 'scripts', 'observed-failure-learner')).noteForFailure(input); } catch (_) { /* best-effort */ }
    const gatesEngine = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    gatesEngine.observeTeamsSendResult(input);
    const result = gatesEngine.observeSwarmClaimResult(input);
    if (!result) {
      process.stdout.write(failureNote
        ? `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: failureNote } })}\n`
        : '{}\n');
      return;
    }
    process.stdout.write(`${gatesEngine.formatObserveStop(result)}\n`);
  } catch (err) {
    process.stderr.write(`observe-tool-result error: ${err.message}\n`);
    process.stdout.write('{}\n');
  }
}

function statuslineRender() {
  syncActiveProjectContext();
  try {
    const { syncClaudeHistoryFeedback } = require(path.join(PKG_ROOT, 'scripts', 'claude-feedback-sync'));
    syncClaudeHistoryFeedback();
  } catch (_) { /* best-effort fallback sync */ }
  const payload = readStdinText();
  const output = execFileSync('bash', [path.join(PKG_ROOT, 'scripts', 'statusline.sh')], {
    encoding: 'utf8',
    input: payload,
    env: process.env,
  });
  process.stdout.write(output);
}

function applyThumbHold(detected, prompt, promptEnvelope, captureResult = null) {
  try {
    const sendGate = require(path.join(PKG_ROOT, 'scripts', 'send-gate'));
    const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const feedbackDir = resolveFeedbackDir({ cwd: promptEnvelope.projectDir || CWD });
    if (detected && detected.signal === 'down') {
      // The reply the thumb rates, from the transcript: only an action that reply ran can be held.
      let ratedCalls;
      let ratedReply = '';
      let hadTranscript = false;
      try {
        const tp = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern'));
        const transcriptPath = promptEnvelope.transcriptPath || process.env.CLAUDE_TRANSCRIPT_PATH || tp.findTranscript({ sessionId: promptEnvelope.sessionId, projectDir: promptEnvelope.projectDir || CWD });
        hadTranscript = Boolean(transcriptPath);
        const rated = transcriptPath ? tp.ratedTurn(transcriptPath, { signal: 'down' }) : null;
        ({ ratedCalls, ratedReply } = sendGate.ratedAttachment(rated));
      } catch (_) { ratedCalls = undefined; }
      // When a transcript exists but the rated reply cannot be read, record the lesson without holding an unrelated
      // earlier command. Hosts with no transcript (Cursor) keep the latest-action hold; THUMBGATE_HOLD_UNATTRIBUTED=1
      // restores it everywhere.
      if (ratedCalls === undefined && hadTranscript && process.env.THUMBGATE_HOLD_UNATTRIBUTED !== '1') ratedCalls = [];
      // Words about behaviour that name none of the reply's calls hold nothing; the lesson is still captured.
      try { if (Array.isArray(ratedCalls) && require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern')).thumbNamesNoCall(prompt, ratedCalls)) ratedCalls = []; } catch (_) { /* keep the hold */ }
      // The confirmation says what the thumb attached to, so a wrong attachment is visible at once.
      const attached = ratedReply ? ` Attached to the reply "${ratedReply}".` : '';
      const hold = sendGate.placeHold({ feedbackDir, sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || '', reason: prompt, ratedCalls, strength: detected.strength });
      if (!hold) return ratedReply && sendGate.holdsActive(feedbackDir) ? `ThumbGate: thumbs-down received.${attached} No recorded action matched that reply, so nothing is held; say so if the thumb was about a send.` : null;
      // Since 4 Dec 2026 the hold warns unless THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold or strict mode: say which.
      let refuses = false;
      try { refuses = require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).gateBlocks('thumbs-down-hold'); } catch (_) { refuses = false; }
      const verb = refuses ? 'is refused' : 'gets a warning with your reason';
      const fbResult = captureResult && captureResult.feedbackResult;
      const enforcement = fbResult && fbResult.enforcement;
      // Only promise "no lasting rule" when capture actually evaluated enforcement and confirmed no
      // command or file/path/URL target check (nor gate promotion) was created (scripts/lesson-to-check.js:203-220).
      const noLastingRule = Boolean(
        !hold.signature
        && enforcement
        && !enforcement.key
        && !enforcement.gateId
        && !enforcement.blocking
        && !fbResult.gatePromotionPending
      );
      const what = hold.kind === 'post'
        ? `New chat or colleague posts ${refuses ? 'are refused' : 'get a warning'} until you edit the last bubble in place or the person says "go ahead", for up to 24 hours.`
        : `${hold.signature ? `\`${hold.signature} …\`` : hold.toolName} ${verb} until the person says "go ahead", for up to 24 hours. Ask what to change.${noLastingRule ? ' No lasting rule was created from this thumbs-down, so tell the person: after 24 hours this tool runs with no warning.' : ''}`;
      // The exits are taught once per project, in the first hold message; later ones stay short.
      const lesson = sendGate.teachOnce({ feedbackDir }) ? ` First hold in this project, so tell the person once, in plain words: a hold is a pause on the action they just marked wrong, so you do not repeat it. To continue they say "go ahead"; to stop holds they run \`thumbgate holds off\` (every other gate stays on). ${sendGate.HOLD_EXITS}` : '';
      return `ThumbGate hold${hold.repeated ? ' (already held, one release clears it)' : ''}: thumbs-down received.${attached} ${what}${lesson}`;
    }
    if ((detected && detected.signal === 'up') || (!detected && sendGate.isReleasePrompt(prompt))) {
      const released = sendGate.releaseHolds({ feedbackDir });
      const isThumbsUp = Boolean(detected && detected.signal === 'up');
      // The turn the thumbs-up rates, so credit goes to the work that turn did and not to the last tool call.
      let ratedCalls;
      if (isThumbsUp) {
        try {
          const tp = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern'));
          const transcriptPath = promptEnvelope.transcriptPath || process.env.CLAUDE_TRANSCRIPT_PATH || tp.findTranscript({ sessionId: promptEnvelope.sessionId, projectDir: promptEnvelope.projectDir || CWD });
          ({ ratedCalls } = sendGate.ratedAttachment(transcriptPath ? tp.ratedTurn(transcriptPath, { signal: 'up' }) : null));
        } catch (_) { ratedCalls = undefined; }
      }
      const approval = isThumbsUp
        ? sendGate.recordApproval({ feedbackDir, sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || '', ratedCalls })
        : null;
      const parts = [];
      const effects = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-effects'));
      if (released) {
        parts.push(`${released} hold(s) released by the person.`);
        effects.recordEffect({ feedbackDir, kind: 'released-hold', label: `${released} hold(s)`, sentence: `Released ${released} held step(s); the agent may continue.` });
      }
      if (approval) {
        parts.push(`Thumbs-up recorded on ${sendGate.describeAction(approval)} (approved ${approval.count}x). Keep doing it this way.`);
      }
      return parts.length ? `ThumbGate: ${parts.join(' ')}` : null;
    }
  } catch { /* a hold never breaks prompt capture */ }
  return null;
}

function hookAutoCapture() {
  syncActiveProjectContext();
  const { extractPromptEnvelope } = require(path.join(PKG_ROOT, 'scripts', 'feedback-sanitizer'));
  const rawStdin = require(path.join(PKG_ROOT, 'scripts', 'google-agent-hooks')).toPromptInput(readStdinText());
  // Only the local hold lookup needs the transcript path. Never persist this envelope.
  const promptEnvelope = extractPromptEnvelope(rawStdin, { includeTranscriptPath: true });
  // stdin on a UserPromptSubmit hook is the JSON payload
  // {session_id, transcript_path, cwd, prompt, ...}. Persist ONLY the human
  // `.prompt` field — never the whole stdin object — so session metadata blobs
  // can't be promoted as lessons.
  // The hook payload is what the person actually typed, so it wins. The environment variables are only a fallback for runtimes that send no stdin prompt: a stale one used to override the real text and block every message.
  const prompt = promptEnvelope.prompt
    || process.env.CLAUDE_USER_PROMPT
    || process.env.THUMBGATE_USER_PROMPT
    || process.env.CODEX_USER_PROMPT
    || process.env.USER_PROMPT;
  const { evaluatePromptGuard } = require(path.join(PKG_ROOT, 'scripts', 'prompt-guard'));
  const { processInlineFeedback, formatCliOutput } = require(path.join(PKG_ROOT, 'scripts', 'cli-feedback'));
  const { detectFeedbackSignal, isGenericFeedbackText } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  const { loadOptionalModule } = require(path.join(PKG_ROOT, 'scripts', 'private-core-boundary'));
  const { recordConversationEntry, readRecentConversationWindow } = loadOptionalModule(
    path.join(PKG_ROOT, 'scripts', 'feedback-history-distiller'),
    () => ({
      recordConversationEntry: () => ({ recorded: false, reason: 'thumbgate_core_required' }),
      readRecentConversationWindow: () => [],
    })
  );

  const guardResult = evaluatePromptGuard(prompt);
  if (guardResult) {
    process.stdout.write(`${JSON.stringify(guardResult)}\n`);
    return;
  }

  // "approve <file or glob>" typed by the person grants the protected-file approval an agent may not grant itself.
  try {
    const { grantFromPrompt } = require(path.join(PKG_ROOT, 'scripts', 'person-approval'));
    // Only the hook's stdin payload counts as the person typing: a prompt from an environment variable can come from the settings env block, which an agent may be able to edit.
    const granted = grantFromPrompt(promptEnvelope.prompt, {
      // Loaded only when the prompt is an approval: the gates engine is heavy for every prompt.
      approveProtectedAction: (input) => require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).approveProtectedAction(input),
    });
    if (granted) process.stdout.write(`${granted.message}\n`);
  } catch { /* an approval never blocks a prompt */ }
  // "break glass: <reason>" typed by the person (Claude Code's JSON prompt payload only, never raw text) opens the audited recovery window.
  if (promptEnvelope.hookEventName === 'UserPromptSubmit') {
    try {
      const { grantBreakGlassFromPrompt } = require(path.join(PKG_ROOT, 'scripts', 'person-approval'));
      const opened = grantBreakGlassFromPrompt(promptEnvelope.prompt, {
        breakGlassEmergency: (input) => require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).breakGlassEmergency(input),
      });
      if (opened) {
        process.stdout.write(`${opened.message}\n`);
        return;
      }
    } catch { /* break glass never blocks a prompt */ }
    // "admin override, go ahead" or "override <gate> for 1h: <reason>" typed by the person: an audited, time-boxed override of the
    // gate that just blocked (or the named one). Hard blocks (catastrophic commands, secrets, ThumbGate's own protection) stay refused.
    try {
      const { grantOverrideFromPrompt } = require(path.join(PKG_ROOT, 'scripts', 'person-approval'));
      const done = grantOverrideFromPrompt(promptEnvelope.prompt, {
        sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || process.env.THUMBGATE_SESSION_ID || '',
        disableRule: (input) => require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.disableRule(input),
        recentBlocks: () => require(path.join(PKG_ROOT, 'scripts', 'admin-override')).dashboard.readRecentBlocks(),
        knownGates: () => {
          const engine = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
          return (engine.loadGatesConfig().gates || []).map((g) => g.id);
        },
      });
      if (done) {
        process.stdout.write(`${done.message}\n`);
        return;
      }
    } catch { /* an override never blocks a prompt */ }
  }
  // "approve S-xxxxxxxx" typed by the person lets one look-alike-secret call through once.
  try {
    const once = require(path.join(PKG_ROOT, 'scripts', 'secret-approve-once')).grantFromPrompt(prompt);
    if (once) process.stdout.write(`${once.message}\n`);
  } catch { /* an approval never blocks a prompt */ }

  // Deliver the anti-claim reminder the last Stop hook parked for this session.
  // Stop-hook stdout never reaches the model; UserPromptSubmit stdout does.
  try {
    const parked = require(path.join(PKG_ROOT, 'scripts', 'hook-stop-anti-claim'))
      .takePendingReminder(promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || '');
    if (parked) process.stdout.write(`${parked}\n`);
  } catch { /* a reminder never blocks a prompt */ }

  const detected = detectFeedbackSignal(prompt);
  // A thumbs-up or "go ahead" releases holds right away; a thumbs-down places its hold after capture so the
  // message reflects whether capture created a lasting target check (scripts/lesson-to-check.js:203-220).
  if (!detected || detected.signal !== 'down') {
    const holdNote = applyThumbHold(detected, prompt, promptEnvelope);
    if (holdNote) process.stdout.write(`${holdNote}\n`);
  }
  const { resolveFeedbackDir, resolveProjectDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  const loopProjectDir = resolveProjectDir({ cwd: promptEnvelope.projectDir || CWD });
  const loopStoreDir = resolveFeedbackDir({ cwd: promptEnvelope.projectDir || CWD });
  const loopProjectKey = (() => {
    try { return require(path.join(PKG_ROOT, 'scripts', 'project-identity')).resolveLocalProject(loopProjectDir).projectKey; } catch { return null; }
  })();
  if (!detected) {
    // Implicit thumbs (e.g. "are you sure?", "fix this") still populate thumbs-loop.jsonl in the resolved feedback dir.
    try {
      const loop = require(path.join(PKG_ROOT, 'scripts', 'kiro-thumbs-loop'));
      const { isTranscriptShaped } = require(path.join(PKG_ROOT, 'scripts', 'project-scope'));
      const loopSignal = loop.classifyPrompt(prompt);
      if (loopSignal && !loopSignal.explicit && !isTranscriptShaped({ context: prompt })) {
        let loopReply = '';
        let loopToolCalls = [];
        let loopReplyId = null;
        try {
          const tp = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern'));
          const tPath = JSON.parse(rawStdin || '{}').transcript_path || process.env.CLAUDE_TRANSCRIPT_PATH
            || tp.findTranscript({ sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID, projectDir: promptEnvelope.projectDir || CWD });
          const turn = tp.ratedTurn(tPath, { signal: loopSignal.signal });
          if (turn) {
            loopReply = turn.reply || '';
            loopReplyId = turn.replyId || null;
            loopToolCalls = (turn.calls || []).map((c) => ({ name: c.name, command: c.summary || c.command || '' }));
          }
        } catch { /* no transcript: still capture the implicit signal */ }
        const rec = loop.captureFromHook({
          prompt,
          agent: process.env.THUMBGATE_AGENT || 'claude-code',
          projectDir: promptEnvelope.projectDir || CWD,
          storeDir: loopStoreDir,
          projectKey: loopProjectKey,
          lastReply: loopReply,
          toolCalls: loopToolCalls,
          eventId: promptEnvelope.promptId
            ? `hook:${promptEnvelope.promptId}`
            : (loopReplyId ? `hook-implicit:${loopReplyId}:${loopSignal.signal}` : null),
        });
        if (rec && rec.ack && !rec.duplicate) process.stdout.write(`${rec.ack}\n`);
      }
    } catch { /* learning loop never blocks a prompt */ }
    recordConversationEntry({
      author: 'user',
      text: prompt,
      source: 'claude_user_prompt',
    });
    // Before the agent's first tool call, show the top three stored lessons that match this prompt's topic.
    try {
      const reminder = require(path.join(PKG_ROOT, 'scripts', 'prompt-lessons')).run({
        prompt,
        sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || '',
        cwd: promptEnvelope.projectDir || CWD,
      });
      // run() applies the session's context budget itself, before it logs which lessons were shown.
      if (reminder) process.stdout.write(`${reminder}\n`);
    } catch { /* a lesson lookup never blocks a prompt */ }
    // Once a day, in the background: merge duplicate lessons and retire ones the same mistake keeps following
    // (3+ repeats), so the lessons shown stay few and useful (field report, 4 Dec 2026). THUMBGATE_AUTO_CONSOLIDATE=0 turns it off.
    try { require(path.join(PKG_ROOT, 'scripts', 'lesson-consolidate')).scheduleAuto({ cwd: promptEnvelope.projectDir || CWD }); } catch { /* never blocks a prompt */ }
    return;
  }

  const signal = detected.signal;
  const conversationWindow = readRecentConversationWindow({ limit: 8 });
  const chatHistory = conversationWindow.map((entry) => ({
    role: entry.author === 'assistant' ? 'assistant' : 'user',
    content: entry.text || '',
  }));
  const normalizedSignal = signal === 'down' ? 'negative' : 'positive';
  const genericFeedback = isGenericFeedbackText(prompt, normalizedSignal);
  const { buildFeedbackSourceIdentity } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const sourceEvent = buildFeedbackSourceIdentity({
    signal,
    promptText: prompt,
    sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID,
    promptId: promptEnvelope.promptId,
    projectDir: promptEnvelope.projectDir || CWD,
    timestamp: promptEnvelope.timestamp,
    source: 'claude-user-prompt',
  });
  // The turn this thumb rates: the person's last request and the agent's reply to it, from the transcript.
  // null when there is no transcript (another agent): then the capture works as before.
  const thumbsUpPattern = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-pattern'));
  let transcriptPath = null;
  let rated = null;
  try {
    transcriptPath = JSON.parse(rawStdin || '{}').transcript_path || process.env.CLAUDE_TRANSCRIPT_PATH
      || thumbsUpPattern.findTranscript({ sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID, projectDir: promptEnvelope.projectDir || CWD });
    rated = thumbsUpPattern.ratedTurn(transcriptPath, { signal });
  } catch { /* no transcript: the thumb is still logged */ }
  // A thumbs-down is about the shell command the agent just ran. Attach it so repeated thumbs-downs on one command
  // can become a gate (without it the entry names no action and auto-promotion has nothing to match).
  let failedCommand;
  // A thumbs-down on what the agent SAID (an unchecked status claim) is not about the last command. Attaching it
  // would turn the check itself (often `curl .../health`) into a gate; the claim rule handles it instead.
  const aboutAClaim = (() => {
    try { return require(path.join(PKG_ROOT, 'scripts', 'claim-gate-rules')).isClaimComplaint(prompt); } catch { return false; }
  })();
  if (signal === 'down' && !aboutAClaim) {
    try {
      const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      failedCommand = require(path.join(PKG_ROOT, 'scripts', 'recent-commands')).lastCommand({
        feedbackDir: resolveFeedbackDir({ cwd: promptEnvelope.projectDir || CWD }),
        sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || '',
      }) || undefined;
    } catch { /* no recent command is fine */ }
    // Only a command from the rated turn: a 👎 on a reply is not about a shell command from an older turn.
    if (failedCommand && rated && !thumbsUpPattern.commandInTurn(rated, failedCommand)) failedCommand = undefined;
  }
  // A bare 👍 names nothing: take what was approved from the transcript (the last request and the answer to it),
  // so the thumbs-up saves a reusable pattern instead of "Reusable memory: not created". The transcript path is read
  // here only; it never enters the stored envelope.
  let approved = null;
  // "👍" alone normalizes to empty text, which isGenericFeedbackText does not call generic: ask the promotion check.
  const { assessFeedbackActionability } = require(path.join(PKG_ROOT, 'scripts', 'feedback-quality'));
  if (signal === 'up' && (genericFeedback || !assessFeedbackActionability({ signal: 'positive', context: prompt, whatWorked: prompt }).promotable)) {
    try {
      approved = thumbsUpPattern.patternFromTranscript(transcriptPath);
    } catch { /* no transcript: the thumbs-up is still logged */ }
  }
  const result = processInlineFeedback({
    signal,
    context: prompt, // kept as typed: history sync dedupes against it
    chatHistory,
    whatWentWrong: signal === 'down' && !genericFeedback ? prompt : undefined,
    whatWorked: signal === 'up' ? (approved ? approved.whatWorked : (!genericFeedback ? prompt : undefined)) : undefined,
    tags: signal === 'up' && approved && Array.isArray(approved.tags) ? approved.tags : undefined,
    failedCommand,
    sourceEvent,
    ratedTurn: rated ? { request: rated.request, reply: rated.reply, replyId: rated.replyId || undefined } : undefined,
    // Which session and reply this thumb is about, so nobody has to match it to a reply by time.
    sessionId: promptEnvelope.sessionId || process.env.CLAUDE_SESSION_ID || (rated && rated.sessionId) || undefined,
    replyId: (rated && rated.replyId) || undefined,
    cwd: promptEnvelope.projectDir || CWD,
  });
  if (signal === 'down') {
    const holdNote = applyThumbHold(detected, prompt, promptEnvelope, result);
    if (holdNote) process.stdout.write(`${holdNote}\n`);
  }
  if (result.feedbackResult && result.feedbackResult.accepted && !result.feedbackResult.duplicate) {
    // Mirror accepted hook thumbs into thumbs-loop.jsonl after canonical capture so rejected prompts stay out,
    // legacy stores are preserved, already-detected signals ("looks good", "that worked") score properly,
    // and sourceFeedbackId links the mirror for `thumbgate forget`.
    try {
      const loop = require(path.join(PKG_ROOT, 'scripts', 'kiro-thumbs-loop'));
      const loopToolCalls = aboutAClaim
        ? []
        : (rated && Array.isArray(rated.calls) && rated.calls.length
          ? rated.calls.map((c) => ({ name: c.name, command: c.summary || c.command || '' }))
          : (failedCommand ? [{ name: 'Bash', command: failedCommand }] : []));
      const fbEv = result.feedbackResult.feedbackEvent || null;
      const fbId = fbEv ? fbEv.id : null;
      const evId = promptEnvelope.promptId
        ? `hook:${promptEnvelope.promptId}`
        : (fbId ? `hook-fb:${fbId}` : null);
      const rec = loop.captureFromHook({
        prompt,
        signal,
        agent: process.env.THUMBGATE_AGENT || 'claude-code',
        projectDir: promptEnvelope.projectDir || CWD,
        storeDir: loopStoreDir,
        projectKey: loopProjectKey || (fbEv && fbEv.projectKey) || null,
        lastReply: (rated && rated.reply) || '',
        toolCalls: loopToolCalls,
        sourceFeedbackId: fbId,
        eventId: evId,
      });
      if (rec && rec.ack && !rec.duplicate) process.stdout.write(`${rec.ack}\n`);
    } catch { /* learning loop never blocks a prompt */ }
  }
  if (!result.feedbackResult || !result.feedbackResult.duplicate) {
    recordConversationEntry({
      author: 'user',
      text: prompt,
      source: 'claude_user_prompt',
    });
  }
  // In a cloud session (Claude Code cloud, Cursor cloud) the local store is thrown away with the container:
  // forward the thumb to the hosted store when a key is set, so the laptop's `sync-hosted` picks it up.
  if (result.feedbackResult && result.feedbackResult.accepted && !result.feedbackResult.duplicate) {
    try {
      require(path.join(PKG_ROOT, 'scripts', 'cloud-setup')).forwardCloudFeedback({
        signal,
        context: prompt,
        // Same enriched fields the local capture used: a bare 👍 carries the approved pattern from the transcript.
        whatWentWrong: signal === 'down' && !genericFeedback ? prompt : undefined,
        whatWorked: signal === 'up' ? (approved ? approved.whatWorked : (!genericFeedback ? prompt : undefined)) : undefined,
        tags: signal === 'up' && approved && Array.isArray(approved.tags) ? approved.tags : undefined,
      });
    } catch { /* forwarding never blocks a prompt */ }
  }
  // A linked machine keeps the hosted dashboard current: every prompt checks whether a push is due (cheap file reads).
  try { maybeSpawnHostedPush(); } catch { /* sync never blocks a prompt */ }
  try { maybeSpawnTeamPull(); } catch { /* team sync never blocks a prompt */ }
  // Merge the new thumb into the lesson wiki and refresh an exported skill, where the person turned the wiki on.
  if (result.feedbackResult && result.feedbackResult.accepted && !result.feedbackResult.duplicate) {
    try {
      require(path.join(PKG_ROOT, 'scripts', 'lesson-wiki')).refreshExisting({ cwd: promptEnvelope.projectDir || CWD });
    } catch { /* the wiki never blocks a prompt */ }
  }
  // After capture, so the effect is judged on the persisted feedback with the same key and counts auto-approve uses.
  if (signal === 'up' && result.feedbackResult && result.feedbackResult.accepted && !result.feedbackResult.duplicate) {
    try {
      const effect = require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-auto-approve')).explainLatestThumbsUp({ cwd: promptEnvelope.projectDir || CWD });
      if (effect) {
        process.stdout.write(`ThumbGate: ${effect.sentence}\n`);
        const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
        require(path.join(PKG_ROOT, 'scripts', 'thumbs-up-effects')).recordEffect({ feedbackDir: resolveFeedbackDir({ cwd: promptEnvelope.projectDir || CWD }), ...effect });
      }
    } catch { /* describing a thumbs-up never breaks capture */ }
  }
  // Plain hook output reaches only the model. Hand the parent (scripts/capture-budget.js) one line for the person: what was learned.
  if (signal === 'down' && process.env.THUMBGATE_CAPTURE_CHILD === '1') {
    try {
      const { personNote, PERSON_MARK } = require(path.join(PKG_ROOT, 'scripts', 'capture-budget'));
      const note = personNote({ feedbackResult: result.feedbackResult, failedCommand });
      if (note) process.stdout.write(`${PERSON_MARK}${note}\n`);
    } catch { /* the confirmation never blocks a prompt */ }
  }
  // The same grade echoed in full on every prompt is noise: the first two per session show the whole block, later ones one line.
  // A duplicate delivery of one prompt (parallel hook registrations) is not a new grade: it skips the counter and says "already captured".
  try {
    const sessionId = String(promptEnvelope.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    const hasOffer = Boolean((result.forceGateHint && result.forceGateHint.message)
      || (result.feedbackResult && result.feedbackResult.synthesis && result.feedbackResult.synthesis.blockProposal));
    if (sessionId && !hasOffer && (signal === 'up' || signal === 'down') && result.feedbackResult && result.feedbackResult.accepted && !result.feedbackResult.duplicate) {
      const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      const file = path.join(resolveFeedbackDir({ cwd: promptEnvelope.projectDir || CWD }), `echo-${sessionId}.json`);
      let counts = {};
      try { counts = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { counts = {}; }
      counts[signal] = (Number(counts[signal]) || 0) + 1;
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(counts)); } catch { /* the counter is best effort */ }
      if (counts[signal] > 2) {
        process.stdout.write(`ThumbGate: ${signal === 'up' ? '👍' : '👎'} recorded (${counts[signal]} this session).\n`);
        return;
      }
    }
  } catch { /* trimming the echo never blocks a prompt */ }
  process.stdout.write(formatCliOutput(result) + '\n');
}

// Pull feedback recorded through the hosted connector (claude.ai, Claude
// Desktop, Claude projects, cloud sessions) into this machine's store. Runs
// detached so session start never waits on the network, and only when an
// operator key is configured. THUMBGATE_HOSTED_SYNC=0 turns it off.
function maybeSpawnHostedSync() {
  if (process.env.THUMBGATE_HOSTED_SYNC === '0') return false;
  const { resolveOperatorConfig } = require(path.join(PKG_ROOT, 'scripts', 'sync-telemetry-from-prod'));
  if (!resolveOperatorConfig().apiKey) return false;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [path.join(PKG_ROOT, 'bin', 'cli.js'), 'sync-hosted'], {
    cwd: process.cwd(),
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return true;
}

// Push this machine's feedback, lessons, blocks and warnings to the signed-in hosted account, only after the
// person ran `thumbgate sync login`. Detached, throttled to one run per 10 minutes, off with THUMBGATE_HOSTED_SYNC_UP=0.
function maybeSpawnHostedPush() {
  const { autoPushDue } = require(path.join(PKG_ROOT, 'scripts', 'hosted-feedback-sync'));
  if (!autoPushDue()) return false;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [path.join(PKG_ROOT, 'bin', 'cli.js'), 'sync', 'auto'], {
    cwd: process.cwd(),
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return true;
}

// A machine linked to a team keeps its team rules current: detached, throttled to one pull per 10 minutes, off with THUMBGATE_TEAM_SYNC=0.
function maybeSpawnTeamPull() {
  const { autoPullDue } = require(path.join(PKG_ROOT, 'scripts', 'team-rules'));
  if (!autoPullDue()) return false;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [path.join(PKG_ROOT, 'bin', 'cli.js'), 'team', 'auto'], { cwd: process.cwd(), detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  return true;
}

function sessionStart() {
  syncActiveProjectContext();
  try {
    const { syncClaudeHistoryFeedback } = require(path.join(PKG_ROOT, 'scripts', 'claude-feedback-sync'));
    syncClaudeHistoryFeedback();
  } catch (_) { /* best-effort fallback sync */ }
  const { analyzeFeedback } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
  const { refreshStatuslineCache } = require(path.join(PKG_ROOT, 'scripts', 'hook-thumbgate-cache-updater'));
  refreshStatuslineCache(analyzeFeedback(undefined, { humanOnly: true }));
  // Plugin installs cannot declare statusLine in plugin.json: auto-wire or repair it on session start when absent.
  let pluginStatusLineNotice = null;
  if (!process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV !== 'test') {
    try {
      const res = require(path.join(PKG_ROOT, 'scripts', 'plugin-dedupe')).ensurePluginStatusLine();
      if (res && res.changed && res.notice) pluginStatusLineNotice = res.notice;
    } catch (_) { /* best-effort */ }
  }
  // Daily self-improvement cycle: tune learned gates from their own evidence and snapshot the repeat-miss rate.
  // The cycle replays the audit trail, so it runs detached; this session reports the latest finished cycle.
  let selfReviewLine = null;
  try {
    if (process.env.THUMBGATE_SELF_IMPROVE !== '0') {
      const selfImprove = require(path.join(PKG_ROOT, 'scripts', 'self-improve'));
      const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
      const feedbackDir = getFeedbackPaths().FEEDBACK_DIR;
      const history = selfImprove.readHistory(feedbackDir);
      selfReviewLine = selfImprove.sessionReminder(history[history.length - 1]);
      if (selfImprove.isCycleDue(feedbackDir)) selfImprove.startCycleInBackground(path.join(PKG_ROOT, 'bin', 'cli.js'));
    }
  } catch (_) { /* best-effort */ }
  // Keep the cloud-readable rule export current, but only where the user already ran `thumbgate export-rules`.
  try {
    const { refreshExistingExports } = require(path.join(PKG_ROOT, 'scripts', 'cloud-rules-export'));
    const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
    refreshExistingExports({ cwd: CWD, feedbackDir: getFeedbackPaths().FEEDBACK_DIR });
  } catch (_) { /* best-effort */ }
  // Keep the lesson wiki merged and its exported skill current, only where the user already ran `thumbgate wiki`.
  try {
    require(path.join(PKG_ROOT, 'scripts', 'lesson-wiki')).refreshExisting({ cwd: CWD });
  } catch (_) { /* best-effort */ }

  // Build a top-level <system-reminder> block that Claude Code's SessionStart
  // hook surfaces to the agent as first-class context — not buried stderr.
  // Contract: emit JSON `{hookSpecificOutput:{hookEventName:"SessionStart",
  // additionalContext:"..."}}` to stdout. Supported by Claude Code v0.4+.
  const reminderLines = [];
  if (selfReviewLine) reminderLines.push(selfReviewLine);

  let sessionSource = '';
  // Right after a compaction Claude Code runs SessionStart with "source":"compact" on stdin. Re-show the lessons this
  // session already saw, since the summary dropped the reminders that carried them.
  try {
    let stdinText = '';
    if (!process.stdin.isTTY) { try { stdinText = fs.readFileSync(0, 'utf8'); } catch (_) { /* no stdin */ } }
    const carryover = require(path.join(PKG_ROOT, 'scripts', 'compaction-carryover'));
    const hookInput = carryover.readHookInput(stdinText);
    sessionSource = hookInput && typeof hookInput.source === 'string' ? hookInput.source : '';
    // Compaction and /clear drop prior reminders from context: reset the lesson budget and static-context dedupe so reminders can re-inject.
    if (hookInput && (hookInput.source === 'compact' || hookInput.source === 'clear')) {
      const sid = hookInput.session_id || hookInput.sessionId;
      try { require(path.join(PKG_ROOT, 'scripts', 'context-budget')).resetSession(sid); } catch (_) { /* best-effort */ }
      try { require(path.join(PKG_ROOT, 'scripts', 'session-context-dedupe')).resetSessionContext(sid); } catch (_) { /* best-effort */ }
    }
    const lines = carryover.carryoverReminder({ hookInput, cwd: CWD });
    if (lines.length > 0) reminderLines.push(...lines);
  } catch (_) { /* never blocks a session start */ }

  // Foresight (scripts/passive-learn.js): up to 3 lines about mistakes that repeated across this project's sessions,
  // read from a small cache; the scan that fills it runs detached when due. THUMBGATE_FORESIGHT=0 turns it off.
  try {
    const foresight = require(path.join(PKG_ROOT, 'scripts', 'passive-learn')).sessionStartLines({ cliPath: path.join(PKG_ROOT, 'bin', 'cli.js'), cwd: CWD, source: sessionSource });
    if (foresight.length > 0) {
      if (reminderLines.length > 0) reminderLines.push('');
      reminderLines.push(...foresight);
    }
  } catch (_) { /* never blocks a session start */ }

  // Kiro thumbs loop: worst decayed behavior tags for the active project, at most 5 lines.
  try {
    const { resolveFeedbackDir, resolveProjectDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const { resolveLocalProject } = require(path.join(PKG_ROOT, 'scripts', 'project-identity'));
    const loopProjectKey = resolveLocalProject(resolveProjectDir({ cwd: CWD })).projectKey;
    const lines = require(path.join(PKG_ROOT, 'scripts', 'kiro-thumbs-loop')).sessionContextFromDir(
      CWD,
      new Date(),
      resolveFeedbackDir({ cwd: CWD }),
      loopProjectKey
    );
    if (lines.length > 0) { if (reminderLines.length > 0) reminderLines.push(''); reminderLines.push(...lines.slice(0, 5)); }
  } catch (_) { /* never blocks a session start */ }

  // The person's most recent corrected mistakes, so they are in front of the agent before its first action.
  try {
    const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const lessonLines = require(path.join(PKG_ROOT, 'scripts', 'session-lessons')).sessionLessonLines(resolveFeedbackDir({ cwd: CWD }), { cwd: CWD });
    if (lessonLines.length > 0) { if (reminderLines.length > 0) reminderLines.push(''); reminderLines.push(...lessonLines); }
  } catch (_) { /* never blocks a session start */ }

  // Active hard-block rules from gate-program.md
  try {
    const { readGateProgram, extractBlockPatterns } = require(path.join(PKG_ROOT, 'scripts', 'meta-agent-loop'));
    const gateProgram = readGateProgram();
    if (gateProgram) {
      const blockPatterns = extractBlockPatterns(gateProgram);
      if (blockPatterns.length > 0) {
        reminderLines.push('Active ThumbGate hard-block rules:');
        blockPatterns.forEach((p, i) => reminderLines.push(`  ${i + 1}. ${p}`));
      }
    }
  } catch (_) { /* non-critical */ }

  // Risk pause (SaferAI 2.2.4): mistake classes over the declared tolerance with no blocking check (scripts/risk-register.js).
  try {
    const pause = require(path.join(PKG_ROOT, 'scripts', 'risk-register')).sessionPauseLines({ cwd: CWD });
    if (pause.length > 0) {
      if (reminderLines.length > 0) reminderLines.push('');
      reminderLines.push(...pause);
    }
  } catch (_) { /* never blocks a session start */ }

  // MCP + lessons-store wiring — make unattended RAG-loop gaps loud at boot
  try {
    const { wiringReport } = require(path.join(PKG_ROOT, 'scripts', 'mcp-wiring-doctor'));
    const wiring = wiringReport(CWD);
    if (wiring && wiring.overall !== 'ok') {
      if (reminderLines.length > 0) reminderLines.push('');
      reminderLines.push(`ThumbGate RAG wiring: ${wiring.overall.toUpperCase()}`);
      reminderLines.push(
        wiring.unattendedCaptureReady
          ? '  Capture path available (local and/or hosted).'
          : '  Capture path BROKEN for unattended runs — wire .mcp.json thumbgate server and set THUMBGATE_FEEDBACK_DIR or THUMBGATE_API_BASE_URL+THUMBGATE_API_KEY.'
      );
      (wiring.findings || []).slice(0, 4).forEach((finding) => {
        reminderLines.push(`  - ${finding}`);
      });
    }
  } catch (_) { /* non-critical */ }

  // Top high-risk tags — force agent to see them at session start, not opt-in
  try {
    const { getRiskSummary } = require(path.join(PKG_ROOT, 'scripts', 'risk-scorer'));
    const summary = getRiskSummary();
    if (summary && Array.isArray(summary.highRiskTags) && summary.highRiskTags.length > 0) {
      if (reminderLines.length > 0) reminderLines.push('');
      reminderLines.push('Top high-risk tags from prior failures:');
      summary.highRiskTags.slice(0, 5).forEach((bucket, i) => {
        const key = bucket && (bucket.key || bucket.tag);
        const score = bucket && (bucket.risk || bucket.score || bucket.riskScore);
        if (key) reminderLines.push(`  ${i + 1}. ${key} (risk=${score || '?'})`);
      });
    }
  } catch (_) { /* non-critical */ }

  // After a silent background update, the person sees exactly one short line, once.
  let updateNotice = null;
  try { updateNotice = require(path.join(PKG_ROOT, 'scripts', 'runtime-auto-update')).consumeUpdateNotice(); } catch (_) { /* best-effort */ }
  // Once a day: "newer version available" when the cached newest version is ahead of this copy.
  if (!updateNotice) {
    try { updateNotice = require(path.join(PKG_ROOT, 'scripts', 'update-command')).dailyNotice({ cliPath: path.join(PKG_ROOT, 'bin', 'cli.js') }); } catch (_) { /* best-effort */ }
  }
  // Plugin plus older global hooks or standalone MCP server means commands/tools run twice: say so and name the fix.
  if (!updateNotice) {
    try { updateNotice = require(path.join(PKG_ROOT, 'scripts', 'plugin-dedupe')).duplicateNotice({ projectDir: CWD }); } catch (_) { /* best-effort */ }
  }
  if (!updateNotice && pluginStatusLineNotice) {
    updateNotice = pluginStatusLineNotice;
    // This is the very first session of a plugin install: also say how to teach ThumbGate, or the person learns it only in a later session.
    try {
      const teach = require(path.join(PKG_ROOT, 'scripts', 'update-command')).firstThumbNotice();
      if (teach) updateNotice = `${updateNotice}\n${teach}`;
    } catch (_) { /* best-effort */ }
  }
  // Lowest priority, after the update and duplicate-hook warnings: what ThumbGate held lately, at most every 3 days (local only, valueNotice in scripts/update-command.js).
  if (!updateNotice) {
    try { updateNotice = require(path.join(PKG_ROOT, 'scripts', 'update-command')).valueNotice(); } catch (_) { /* best-effort */ }
  }
  // Lowest of all: an install that never gave a thumbs-down gets a short nudge (3 times at most, a day apart).
  if (!updateNotice) {
    try { updateNotice = require(path.join(PKG_ROOT, 'scripts', 'update-command')).firstThumbNotice(); } catch (_) { /* best-effort */ }
  }
  if (updateNotice && reminderLines.length === 0) {
    try { process.stdout.write(JSON.stringify({ systemMessage: updateNotice })); } catch (_) { /* non-critical */ }
  }

  if (reminderLines.length > 0) {
    const additionalContext = ['<system-reminder>', ...reminderLines, '</system-reminder>'].join('\n');
    try {
      process.stdout.write(JSON.stringify({
        ...(updateNotice ? { systemMessage: updateNotice } : {}),
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext,
        },
      }));
    } catch (_) { /* stdout write failure is non-critical */ }
    // Legacy stderr fallback for older Claude Code versions
    process.stderr.write('\n[ThumbGate] ' + reminderLines.join('\n[ThumbGate] ') + '\n');
  }
}

function installMcp() {
  const { installMcp: doInstall, parseFlags } = require(path.join(PKG_ROOT, 'scripts', 'install-mcp'));
  const flags = parseFlags(process.argv.slice(3));
  doInstall(flags);
}

function dashboard() {
  const args = parseArgs(process.argv.slice(3));
  const { createCliProgress } = require(path.join(PKG_ROOT, 'scripts', 'cli-progress'));
  const progress = createCliProgress();

  if (args.open || args.web) {
    const { resolveProjectDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const projectDir = resolveProjectDir({ cwd: process.cwd(), env: process.env });
    let port = process.env.PORT || 3456;
    const { dashboardProjectParam } = require(path.join(PKG_ROOT, 'scripts', 'project-identity'));
    const projectParam = encodeURIComponent(dashboardProjectParam(projectDir));
    let url = `http://127.0.0.1:${port}/dashboard?project=${projectParam}`;

    let opened = true;
    progress.start(`Starting local dashboard on :${port}…`);
    ensureDash(Number(port))
      .then((server) => {
        if (server.port && String(server.port) !== String(port)) {
          port = server.port;
          url = `http://127.0.0.1:${port}/dashboard?project=${projectParam}`;
        }
        // Keep the stable stdout contract: scripts/tests parse `API <port> pid <n>`.
        // Progress stays on stderr so humans still see a spinner without breaking parsers.
        if (server.started) {
          console.log(`API ${port} pid ${server.pid}`);
          progress.update(`Local API listening (pid ${server.pid})…`);
        } else {
          progress.update('Local API already running…');
        }
        progress.update('Opening browser…');
        // (15 Dec 2026) a one-time token unlocks Approvals, then the browser lands on the dashboard.
        // The token goes only to the browser launcher, never to stdout/stderr, so an agent that ran this
        // command cannot approve its own override. The printed URL stays the dashboard, as before.
        let token = null;
        try { token = require(path.join(PKG_ROOT, 'scripts', 'admin-override')).session.issueLaunchToken(); } catch (_) { token = null; }
        if (!token) return openBrowser(url);
        // Keep the stdout contract of THUMBGATE_DASHBOARD_NO_OPEN=1 (`Ready: <dashboard url>`), without the token.
        if (process.env.THUMBGATE_DASHBOARD_NO_OPEN === '1') console.log(`Ready: ${url}`);
        const overrideUrl = url.replace('/dashboard?', '/override?') + '&next=dashboard&t=' + encodeURIComponent(token);
        return openBrowser(overrideUrl, { quiet: true }).catch(() => {
          opened = false;
          // No browser launcher. Only a person at their own terminal is shown the link.
          const person = !require(path.join(PKG_ROOT, 'scripts', 'person-approval')).shellCallerLooksLikeAgent(process.env, process.stdin, process.stdout);
          if (person) console.error(`Open this link in your browser: ${overrideUrl}`);
          else console.error('Could not open a browser. Ask the person to run `thumbgate dashboard --open` in their own terminal.');
        });
      })
      .then(() => {
        if (opened) progress.succeed(`Dashboard open: ${url}`);
        else progress.fail(`No browser opened. Dashboard address: ${url}`);
        if (opened) console.error('To approve a blocked action, use Approvals in the menu. Only the person can approve there.');
        process.exit(0);
      })
      .catch((err) => {
        progress.fail('Failed to open local dashboard');
        console.error(err && err.message ? err.message : err);
        process.exit(1);
      });
    return;
  }

  const { printDashboard } = require(path.join(PKG_ROOT, 'scripts', 'dashboard'));
  const { getOperationalDashboard } = require(path.join(PKG_ROOT, 'scripts', 'operational-dashboard'));

  progress.start('Loading ThumbGate dashboard…');
  getOperationalDashboard({
    window: args.window,
    timeZone: args.timezone,
    now: args.now,
    onProgress: (message) => progress.update(message),
  })
    .then(({ data, source }) => {
      const sourceLabel = source === 'hosted'
        ? 'hosted'
        : source === 'local-unverified'
          ? 'local (hosted unavailable)'
          : 'local';
      progress.succeed(`Dashboard ready (${sourceLabel})`);
      printDashboard(data);
      process.exit(0);
    })
    .catch((err) => {
      progress.fail('Dashboard failed');
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
}

function artifacts() {
  const argv = process.argv.slice(3);
  const args = parseArgs(argv);
  const positionalType = argv.find((arg) => !arg.startsWith('--'));
  const {
    generateOperatorArtifact,
    formatArtifactMarkdown,
  } = require(path.join(PKG_ROOT, 'scripts', 'operator-artifacts'));

  generateOperatorArtifact({
    type: args.type || positionalType || 'reliability-pulse',
    windowHours: args['window-hours'] || args.window,
  })
    .then((artifact) => {
      if (args.json) {
        console.log(JSON.stringify(artifact, null, 2));
        return;
      }
      process.stdout.write(formatArtifactMarkdown(artifact));
    })
    .catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
}

function gateStats() {
  const args = parseArgs(process.argv.slice(3));
  const { calculateStats, formatStats } = require(path.join(PKG_ROOT, 'scripts', 'gate-stats'));
  // Refusals vs warnings come from this project's decision log (--hours N, default 24; --session <id>).
  let feedbackDir = null;
  try { feedbackDir = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths')).resolveFeedbackDir({ cwd: CWD }); } catch { /* counts render without it */ }
  const hours = Number(args.hours) > 0 ? Number(args.hours) : 24;
  const stats = calculateStats({ feedbackDir, hours, sessionId: typeof args.session === 'string' ? args.session : '' });
  if (args.json) {
    const { gates, ...summary } = stats;
    console.log(JSON.stringify(args.verbose ? stats : summary, null, 2));
    return;
  }
  console.log('\n' + formatStats(stats) + '\n');
}

function evalCmd() {
  syncActiveProjectContext();
  const args = parseArgs(process.argv.slice(3));
  const {
    formatProofReport,
    runFeedbackEvalSuite,
    runSuite,
    loadSuite,
  } = require(path.join(PKG_ROOT, 'scripts', 'prompt-eval'));
  const minScore = args['min-score'] === undefined ? 80 : Number(args['min-score']);
  const maxCases = args['max-cases'] === undefined ? 25 : Number(args['max-cases']);
  const suitePath = args.suite ? path.resolve(CWD, args.suite) : null;
  const fromFeedback = Boolean(args['from-feedback'] || !suitePath);
  const evalRun = fromFeedback
    ? runFeedbackEvalSuite({
        feedbackDir: args['feedback-dir'] ? path.resolve(CWD, args['feedback-dir']) : undefined,
        feedbackLog: args['feedback-log'] ? path.resolve(CWD, args['feedback-log']) : undefined,
        maxCases,
        minScore,
      })
    : {
        suite: loadSuite(suitePath),
        report: runSuite(suitePath, { minScore }),
      };
  const { suite, report } = evalRun;

  if (args['write-suite']) {
    const outputPath = path.resolve(CWD, args['write-suite']);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${JSON.stringify(suite, null, 2)}\n`, 'utf8');
  }

  if (args['write-report']) {
    const outputPath = path.resolve(CWD, args['write-report']);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${formatProofReport(report, suite)}\n`, 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify({ ...report, suiteDefinition: fromFeedback ? suite : undefined }, null, 2));
    process.exit(report.pass ? 0 : 1);
  }

  console.log(`\nPrompt Evaluation: ${report.suite}`);
  console.log('─'.repeat(50));
  console.log(`  Score      : ${report.score}% (min ${report.minScore}%)`);
  console.log(`  Cases      : ${report.passed}/${report.total} passing`);
  console.log(`  Failures   : ${report.failed}`);
  console.log(`  Errors     : ${report.errors}`);
  console.log(`  Source     : ${fromFeedback ? 'feedback-derived' : suitePath}`);
  console.log(report.pass ? '\n✅ PASS\n' : '\n❌ FAIL\n');
  process.exit(report.pass ? 0 : 1);
}

function startApi() {
  const serverPath = path.join(PKG_ROOT, 'src', 'api', 'server.js');
  try {
    execSync(`node "${serverPath}"`, { stdio: 'inherit', cwd: CWD });
  } catch (err) {
    process.exit(err.status || 1);
  }
}

function breakGlass() {
  // Break glass is the person's to open: refuse a caller that is not a terminal, or that runs inside an agent runtime.
  const personApproval = require(path.join(PKG_ROOT, 'scripts', 'person-approval'));
  if (personApproval.shellCallerLooksLikeAgent(process.env, process.stdin, process.stdout)) {
    console.error(personApproval.BREAK_GLASS_CLI_REFUSAL);
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(3));
  const positionalReason = process.argv.slice(3).find((arg) => !arg.startsWith('--'));
  const reason = String(args.reason || positionalReason || '').trim();
  if (!reason) {
    console.error('Usage: thumbgate break-glass --reason "why this recovery is needed" [--ttl=5m] [--json]');
    process.exit(1);
  }

  const ttlMs = parseTtlMs(args.ttl, 5 * 60 * 1000);
  const { breakGlassEmergency } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
  const result = breakGlassEmergency({ reason, ttlMs });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log('ThumbGate break-glass active.');
  console.log(`  Reason     : ${result.reason}`);
  console.log(`  Expires    : ${result.expiresAt}`);
  console.log('  Unlocked   : hook settings edits, pr_create_allowed, pr_threads_checked');
  console.log('  Still gated: local-only scope, force-push, protected branch push, unsafe chmod, broad rm -rf');
  console.log('  Not lifted : a hold from a thumbs-down. Clear it with `thumbgate holds release`, or turn only that hold off with `thumbgate holds off`.');
}

// `thumbgate holds [list|release|off|on]`: see and clear the pauses a thumbs-down places, or switch only that hold off.
function holdsCommand() {
  const sendGate = require(path.join(PKG_ROOT, 'scripts', 'send-gate'));
  const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
  const feedbackDir = resolveFeedbackDir({ cwd: CWD });
  const holdRecord = require(path.join(PKG_ROOT, 'scripts', 'hold-record'));
  const rest = process.argv.slice(3);
  const json = rest.includes('--json');
  const words = rest.filter((w) => !w.startsWith('--'));
  const action = String(words[0] || 'list').toLowerCase();
  if (action === 'release') {
    console.log(`${sendGate.releaseHolds({ feedbackDir, by: 'cli' })} hold(s) released.`);
  } else if (action === 'wait') {
    const noteAt = rest.indexOf('--note');
    const hold = holdRecord.markHoldWaiting({ feedbackDir, id: words[1], note: noteAt >= 0 ? rest.slice(noteAt + 1).join(' ') : '' });
    if (!hold) { console.error('No active hold with that id. List them: `thumbgate holds --json`.'); process.exit(1); }
    console.log(json ? JSON.stringify(holdRecord.holdFromSendHold(hold)) : `Hold ${hold.id} marked waiting. It stays held until a person releases it; finish the rest of the work.`);
  } else if (action === 'off' || action === 'on') {
    sendGate.setHoldsEnabled({ feedbackDir, enabled: action === 'on' });
    console.log(action === 'off'
      ? 'Thumbs-down holds are off for this project (current holds cleared). Every other gate stays on. Turn back on with `thumbgate holds on`.'
      : 'Thumbs-down holds are on for this project.');
  } else if (action === 'list') {
    const { holdsOff, holds } = sendGate.listHolds({ feedbackDir });
    if (json) {
      console.log(JSON.stringify({ schema: holdRecord.SCHEMA, holdsOff, holds: holds.map(holdRecord.holdFromSendHold) }, null, 2));
      return;
    }
    console.log(`Thumbs-down holds: ${holdsOff ? 'OFF' : 'on'}. Active: ${holds.length}.`);
    for (const h of holds) console.log(`  - ${h.signature ? `${h.signature} …` : h.toolName || 'posts'} (since ${h.createdAt})${h.waiting ? ' [waiting]' : ''}`);
    if (holds.length) console.log('Clear them: `thumbgate holds release`. Turn the hold off: `thumbgate holds off`. As JSON: `thumbgate holds --json`.');
  } else {
    console.error('Usage: thumbgate holds [list|release|wait <id>|off|on] [--json]');
    process.exit(1);
  }
}

function aiInventory() {
  const args = parseArgs(process.argv.slice(3));
  const {
    scanAiComponents,
    buildCycloneDxMlBom,
    formatInventoryText,
    writeOutput,
  } = require(path.join(PKG_ROOT, 'scripts', 'ai-component-inventory'));
  const rootDir = path.resolve(String(args.root || args.cwd || CWD));
  const format = String(args.format || (args.json ? 'json' : 'summary')).toLowerCase();
  const inventory = scanAiComponents({
    rootDir,
    maxFiles: args['max-files'] ? Number(args['max-files']) : undefined,
    includeSnippets: args.snippets !== false,
  });

  let payload;
  if (format === 'cyclonedx' || format === 'ml-bom' || format === 'mlbom') {
    payload = JSON.stringify(buildCycloneDxMlBom(inventory, { version: pkgVersion() }), null, 2);
  } else if (format === 'json') {
    payload = JSON.stringify(inventory, null, 2);
  } else {
    payload = formatInventoryText(inventory);
  }

  if (args.output) {
    writeOutput(path.resolve(String(args.output)), `${payload}\n`);
    console.log(`Wrote AI inventory evidence to ${path.resolve(String(args.output))}`);
    return;
  }

  console.log(payload);
}

function verifyClaimsCmd() {
  const { runCli } = require(path.join(PKG_ROOT, 'scripts', 'universal-claim-evaluator'));
  process.exitCode = runCli(process.argv.slice(3));
}

function claimStopCheckCmd() {
  // Two Stop gates share this hook. The status-claim gate (claim-gate-stop.js: unchecked "sign-in refused", "host down",
  // "ticket blocked", plus every rule a person's thumbs-down wrote) runs first and is on by default; then the
  // completion-claim gate. Each runs as its own process on the same stdin; the first block wins.
  const { spawnSync } = require('node:child_process');
  const input = readStdinText();
  const runGate = (file) => {
    const out = spawnSync(process.execPath, [path.join(PKG_ROOT, 'scripts', file)], { input, env: process.env, encoding: 'utf8', timeout: 15000 });
    return String((out && out.stdout) || '');
  };
  const claim = runGate('claim-gate-stop.js');
  if (/"decision"\s*:\s*"block"/.test(claim)) {
    process.stdout.write(claim);
    return;
  }
  const completion = runGate('hook-stop-anti-claim.js');
  // Claude Code 2.1.163+ takes the state-claim nudge as additionalContext (no "decision"). A block from the second gate
  // wins; otherwise the nudge is kept instead of being dropped.
  if (claim.trim() && !/"decision"\s*:\s*"block"/.test(completion)) {
    process.stdout.write(claim);
    return;
  }
  process.stdout.write(completion);
}

function help() {
  const v = pkgVersion();
  const helpArgs = process.argv.slice(3);
  const showAll = helpArgs.includes('all')
    || helpArgs.includes('--all')
    || helpArgs.includes('--full');

  // Default `thumbgate help` shows a curated short list. The full ~70-command
  // surface lives behind `thumbgate help all` so first-time users aren't hit
  // with a wall of text. (Pre-2026-05-18 default: dump everything.)
  if (!showAll) {
    console.log(`thumbgate v${v}  — pre-action checks for AI coding agents`);
    console.log('');
    console.log('Common commands:');
    console.log('  init                                              Detect agent and wire ThumbGate hooks');
    console.log('  feedback-self-test                                Prove thumbs capture works locally');
    console.log('  capture --feedback=up|down --context="<text>"    Capture a thumbs signal as a stored lesson');
    console.log('  stats                                             Approval rate, recent trend, blocked-pattern count');
    console.log('  lessons [query]                                   Search promoted lessons');
    console.log('  explore                                           Interactive TUI for lessons, gates, stats');
    console.log('  dashboard                                         Open the local ThumbGate dashboard');
    console.log('  ai-inventory                                      Scan AI/ML components and export ML-BOM evidence');
    console.log('  verify-claims --claim="..."                     Recheck factual claims against configured sources');
    console.log('  doctor                                            Audit runtime isolation + bootstrap context');
    console.log('  doctor --disk | --clean [--dry-run]               ~/.thumbgate size; remove stale bundles + runtime.prev');
    console.log('  compass                                           6-axis pipeline: wire, lessons, rules, eval');
    console.log('  security-central                                  Free Agent Security Central posture report');
    console.log('  break-glass --reason="..."                       Short TTL recovery if gates over-fire');
    console.log('  unblock [gate] [--reason="..."] [--ttl=1h]       See what blocks you; override one non-catastrophic gate');
    console.log('  uninstall [--dry-run] [--yes]                    Show what goes, ask first (default No), then remove hooks, status line and MCP entry');
    console.log('  rule-preview --pattern="<regex>" [--tool=Bash]   Replay a pattern over your history before you rely on it');
    console.log('  adr-check [dir] [--check]                  Show which commands your ADRs forbid are checked before they run');
    console.log('  brain [--write]                                 Build the agent-readable context brain (lessons + rules + gates)');
    console.log('  upgrade                                           Your free limits, what Pro adds, and how to get it');
    console.log('  pro                                               ThumbGate Pro (license, recall, exports)');
    console.log('  diagnostic                                        Request a 14-day team pilot');
    console.log('  subscribe <email>                                 Get the 5-min setup guide + weekly tips by email');
    console.log('');
    console.log('More:');
    console.log('  thumbgate help all     Full subcommand surface (~70 commands)');
    console.log('  thumbgate <cmd> --help Per-command flags (where supported)');
    console.log('');
    console.log('Docs: https://github.com/IgorGanapolsky/ThumbGate');
    proNudge();
    return;
  }

  const { groupedCommands, commandHelpLine } = require(path.join(PKG_ROOT, 'scripts', 'cli-schema'));
  const groups = groupedCommands();
  const GROUP_LABELS = {
    capture:   'Feedback capture',
    discovery: 'Discovery & inspection',
    gates:     'Checks & rules',
    export:    'Export',
    ops:       'Operations',
    advanced:  'Advanced',
  };

  console.log(`thumbgate v${v}  — pre-action checks for AI coding agents (full command surface)`);
  console.log('');

  for (const [groupKey, label] of Object.entries(GROUP_LABELS)) {
    const cmds = groups[groupKey];
    if (!cmds || cmds.length === 0) continue;
    console.log(`${label}:`);
    for (const cmd of cmds) {
      console.log(commandHelpLine(cmd));
    }
    console.log('');
  }

  // Internal / hook commands (called by agent runtime, not operator-facing schema).
  console.log('Internal hooks (called by agent runtime):');
  console.log('  gate-check            Evaluate PreToolUse payload from stdin -> ALLOW/BLOCK');
  console.log('  cloud-setup           Wire gates + thumbs capture into cloud agents (Claude Code cloud, Cursor cloud)');
  console.log('  pax-gate              Pydantic AI Pax before_tool hook (exit 2 blocks)');
  console.log('  kiro-gate             Kiro PreToolUse hook (non-zero exit blocks)');
  console.log('  kiro-capture          Kiro Prompt Submit hook: store a typed thumbs up/down');
  console.log('  kiro-sync-steering    Write .kiro/steering/thumbgate-lessons.md from stored lessons [--home]');
  console.log('  freehand-gate         Freehand pre_bash hook (exit 2 blocks)');
  console.log('  tool-result-scan      PostToolUse: flag prompt injection in fetched/MCP results (report-only)');
  console.log('  auto-approve on|off   Opt in: tool calls you gave a thumbs-up skip the permission prompt');
  console.log('  cache-update          Refresh Claude statusline cache from stdin');
  console.log('  statusline-render     Render ThumbGate Claude status line');
  console.log('  statusline-effects    Turn feedback loop display effects on or off (default on): on|off [--flash on|off] [--progress on|off] [--dashboard-progress on|off]');
  console.log('  canary <status|add PATH|remove PATH>  Decoy credential file: deny and record any action that reaches it (off until you add one)');
  console.log('  boundary-check        Run scripted outside-the-project actions through the hook and count what ThumbGate stops (no model calls)');
  console.log('  prompt-lint [FILE...] Warn about CLAUDE.md / AGENTS.md wording tied to agents reaching outside the task (warning only)');
  console.log('  hook-auto-capture     Process Claude UserPromptSubmit inline feedback');
  console.log('  claim-stop-check      Recheck configured factual claims before Claude stops');
  console.log('  self-grade            Stop hook: records automated feedback from turn evidence and creates warning rules on repeated misses');
  console.log('  permission-report     Which tools keep prompting for permission, and the app setting that would stop each (report only)');
  console.log('  observe-tool-result   Record swarm-claim.py exit 3, including a failed shell, and a Teams send that succeeded');
  console.log('  session-start         Refresh local ThumbGate session cache');
  console.log('  update                Update ThumbGate the way it was installed (--check, --version X.Y.Z, --channel stable)');
  console.log('  migrate-to-plugin     Remove older ThumbGate hooks from Claude settings when the plugin is installed (--dry-run)');
  console.log('  plan                  Show your plan, free limits and Pro (alias: upgrade; Pro dashboard: pro)');
  console.log('  foresight             Show mistakes that repeated across your Claude Code sessions (no thumbs needed)');
  console.log('');

  // Legacy and specialist commands kept visible until they graduate into the schema.
  console.log('Also available:');
  console.log('  install-mcp           Add the ThumbGate MCP server to Claude Code settings (no hooks; init wires hooks)');
  console.log('                            default: machine-wide  (~/.claude/settings.json)');
  console.log('                            --project: per-repo    (<cwd>/.claude/settings.json)');
  console.log('  break-glass           Short TTL recovery if gates over-fire');
  console.log('  unblock               See what blocks you; override one non-catastrophic gate');
  console.log('  uninstall             Show what goes, ask first (default No), then remove hooks and status line; --yes skips the question');
  console.log('  cfo                   Hosted billing summary (local fallback JSON)');
  console.log('  billing:setup         Generate operator key + print Railway setup instructions');
  console.log('  repair-github-marketplace  Repair legacy GitHub Marketplace amount mappings');
  console.log('  north-star            Show proof-backed workflow-run progress toward the North Star');
  console.log('  model-fit             Detect local embedding profile and write evidence report');
  console.log('  model-candidates      Rank managed model candidates and benchmark routing plans');
  console.log('  bench                 Run ThumbGate Bench reports (--programbench-smoke for cleanroom proof)');
  console.log('  risk                  Train or query the boosted local risk scorer');
  console.log('  eval                  Turn feedback into reusable prompt/workflow eval proof');
  console.log('  optimize              [PRO] Prune CLAUDE.md and migrate rules to Pre-Action Checks');
  console.log('  prove [--target=X]    Run proof harness (adapters|automation|...)');
  console.log('  compass               6-axis pipeline check (wire → lessons → rules → eval)');
  console.log('  watch                 Watch .thumbgate/ for external signals');
  console.log('  status                Approval trend + failure domain dashboard');
  console.log('  funnel                Marketing and revenue conversion funnel analytics');
  console.log('  pulse                 Real-time GTM velocity and Mission Control summary');
  console.log('  dispatch              Dispatch-safe brief for phone-driven review sessions');
  console.log('  code-graph-guardrails Map code-graph risk signals to Knowledge Graph Safety gates');
  console.log('  proxy-pointer-rag-guardrails Map visual document RAG signals to Document RAG Safety gates');
  console.log('  rag-precision-guardrails Map retrieval tuning regressions to Document RAG Safety gates');
  console.log('  ai-engineering-stack-guardrails Map gateway, MCP, AGENTS.md, LLM wiki, reviewer, and sandbox gaps to stack gates');
  console.log('  ai-inventory          Scan AI/ML components and export JSON or CycloneDX ML-BOM evidence');
  console.log('  crypto-inventory      Report potential post-quantum migration work in source files');
  console.log('  third-author          The Third Author governance: 3 checkpoints & 4-risk BOM (Earnie FORMAT)');
  console.log('  explain <id>          Inspect finding evidence, offending command, and permissive alternatives');
  console.log('  embeddinggemma        EmbeddingGemma 2 multimodal 8K context & MRL fast-gate verification');
  console.log('  upstream-contributions Find dependency issues worth fixing without promotional PRs');
  console.log('  long-running-agent-context-guardrails Map structured-memory gaps to long-running agent gates');
  console.log('  reasoning-efficiency-guardrails Map reasoning compression signals to efficiency gates');
  console.log('  deepseek-v4-runtime-guardrails Map sparse-attention runtime signals to safety gates');
  console.log('  nvidia-specdecode-al-doctor Check speculative AL/D evidence vs AL/(1+ρD) speedup math');
  console.log('  package-manager-honesty-doctor Audit lockfile/CI parity; fail-closed manager switches');
  console.log('  openui-catalog-compose-honesty Catalog-compose-only + repair-before-claim (OpenUI FORMAT)');
  console.log('  allowlist-bridge-honesty Audit allowlisted registries/proxies as hops, not trust boundaries');
  console.log('  agent-context-artifact Lint agent context packs (Wisdom FORMAT; not ACE/Foundry/OSI)');
  console.log('  thumbgate agent-context-artifact --json --pack=pack.json');
  console.log('  session-export-gate   Per-session opt-in research export; operator DENY (Bolt Forge FORMAT)');
  console.log('  thumbgate session-export-gate --json --lane=operator');
  console.log('  coverage-gap          Baseline coverage gaps; skip no-behavior; remeasure same scope (VS FORMAT)');
  console.log('  thumbgate coverage-gap --json --scope=scripts/risk --floor=50');
  console.log('  jit-harness-compose   Compose memory/planning/action/capability onto existing rails (JIT FORMAT)');
  console.log('  fiddler-control-plane-honesty Two-layer control plane + Trust Tax TCO (Fiddler FORMAT)');
  console.log('  cobble-hot-store-split Split durable/delivery/hot lesson planes (CobbleDB FORMAT)');
  console.log('  token-shunt-honesty   Intercept untargeted bulk reads (Portal FORMAT; not shunt@portal)');
  console.log('  ci-gha-buildkite-patterns First-fail + PR fail-fast on GitHub Actions (Buildkite FORMAT; not Buildkite)');
  console.log('  deeppattern-discipline-honesty Layer-check + evidence-closeout (DeepPattern FORMAT; not AQG/DE)');
  console.log('  salt-code-policy-honesty 40-policy taxonomy + context vs PreToolUse diode (Salt Code FORMAT)');
  console.log('  infoq-architect-honesty Code-as-truth, typed host, lease, time-in-queue (InfoQ FORMAT)');
  console.log('  qwenwork-policy-group Org policy group at the action (QwenWork FORMAT; not seats or DingTalk)');
  console.log('  colab-compute-honesty   Compute-unit honesty from Colab /signup (not a GPU SKU)');
  console.log('  omp-coordination-honesty   Named-model session handoff on the checkout lease (omp FORMAT; does not install omp)');
  console.log('  saas-moat-honesty     8-moat diagnostic, Ed25519 entitlement audit, and cross-customer signature loop (Walling FORMAT)');
  console.log('  claude-routines-honesty <routine-fire-payload> diode, 1h cron floor, and PR filter regex audit (Claude Routines FORMAT)');
  console.log('  herdr-civilization-honesty Seats/Pods, 3-altitude graph, Refocus, Mind-Virus purge, and Ceremony APM (Herdr FORMAT)');
  console.log('  strands-decider-honesty Pointer-head choice scoring, noul args_grounded/premature, and Guide intervention (Strands Decider FORMAT)');
  console.log('  launchvideo-honesty   Deterministic virtual-clock HTML->MP4, check_scene gate, and 3h scoped Blob token (LaunchVideo FORMAT)');
  console.log('  torchtpu-honesty      Native PyTorch TPU prefix-cache guard, VeRL GRPO export, and tpu-agent-suite diode (TorchTPU FORMAT)');
  console.log('  fairstress-honesty    Matched-prefix flip symmetry, explanation parity, and counterfactual CoT swap gate (Ai2 FairStress FORMAT)');
  console.log('  granite-switch-honesty Activated LoRA (aLoRA) KV-cache reuse across chat, Guardian, decision, and speech (Granite Switch 4.1 FORMAT)');
  console.log('  ml-intern-honesty     "Verified facts, do not re-derive", zero-shot baseline, 50-step smoke test, and $0 budget cap (HF ML Intern FORMAT)');
  console.log('  pytorchcon-2026-honesty MemT-1.0 turn-flush, llm-d 1.0 QoS routing, DeepInfer batch-invariant evals, and Flash abstention gate');
  console.log('  devin-fusion-honesty  Parallel Main+Sidekick dual cache, judgment guard, and compaction-boundary switch (Devin Fusion FORMAT)');
  console.log('  harness-ceiling       Failure composition and harness evolution ceiling detection (arXiv:2610.11655)');
  console.log('  decisive-step         Decisive-step coding agent evaluation (NVIDIA arXiv:2610.10478)');
  console.log('  board-loop            Classify+drain Issues/PR wall (BEHIND Dependabot, never approve)');
  console.log('  workspace-search-route     Route query to rg/fts/vector/hybrid/graph (zg FORMAT)');
  console.log('  intent-governed-execution  NL intent → classify/authorize/gate/HITL/evidence (CyberStrike FORMAT)');
  console.log('  background-governance Background-agent run report and dispatch risk check');
  console.log('  analytics             Unified analytics snapshot (npm, GitHub, landing)');
  console.log('  inventory             Agent action inventory: tool calls, gate denies, false-deny rate');
  console.log('  control               Where your data lives, what the usage ping sends, how to turn it off');
  console.log('  conflict-audit        Find controls that report success but enforce nothing');
  console.log('  start-api             Start the ThumbGate HTTPS API server');
  console.log('');

  console.log('Global flags (all commands):');
  console.log('  --json                Output as machine-readable JSON');
  console.log('  --local               Use local storage (default for most commands)');
  console.log('  --remote              Fetch from hosted Railway instance');
  console.log('');

  console.log('Explore subcommands (non-interactive):');
  console.log('  explore lessons [--json] [--limit=N]   List lessons with confidence badges');
  console.log('  explore rules   [--json]               List prevention rules');
  console.log('  explore gates   [--json]               List gates with action badges');
  console.log('  explore firings [--json] [--limit=N]   List recent gate firings');
  console.log('');

  console.log('Examples:');
  console.log('  thumbgate init');
  console.log('  thumbgate feedback-self-test');
  console.log('  thumbgate status --json');
  console.log('  thumbgate explore lessons --json');
  console.log('  thumbgate explore gates --json');
  console.log('  thumbgate demo');
  console.log('  thumbgate stats --json');
  console.log('  thumbgate code-graph-guardrails --central-files=src/api/server.js --layers=api,data --generated-artifacts=.codegraph/index.json --json');
  console.log('  thumbgate proxy-pointer-rag-guardrails --tree-path=.rag/tree.json --image-pointers=paper-1/figures/fig2.png --documents=paper-1 --visual-claims --json');
  console.log('  thumbgate rag-precision-guardrails --baseline-recall=0.86 --new-recall=0.72 --threshold-change --agentic --structural-near-misses --json');
  console.log('  thumbgate ai-engineering-stack-guardrails --mcp-tool-count=182 --direct-provider-keys --llm-wiki-pages=24 --context-freshness-days=30 --background-agents --json');
  console.log('  thumbgate ai-inventory --format=cyclonedx --output=.thumbgate/ai-mlbom.json');
  console.log('  thumbgate long-running-agent-context-guardrails --request-count=80 --output-mb=3 --raw-chat-only --json');
  console.log('  thumbgate reasoning-efficiency-guardrails --baseline-tokens=1200 --compressed-tokens=980 --baseline-accuracy=0.84 --compressed-accuracy=0.85 --verifier --json');
  console.log('  thumbgate deepseek-v4-runtime-guardrails --context-tokens=900000 --hybrid-attention --speculative-decoding --accept-length=1.4 --precision-mode=fp8 --json');
  console.log('  thumbgate nvidia-specdecode-al-doctor --speculative-decoding --accept-length=1.4 --draft-length=7 --draft-depth-ratio=0.05 --claimed-speedup=3 --json');
  console.log('  thumbgate package-manager-honesty-doctor --propose-switch=pnpm --json');
  console.log('  thumbgate openui-catalog-compose-honesty --catalog=catalog.json --stream=compose.txt --repair --json');
  console.log('  thumbgate allowlist-bridge-honesty --json');
  console.log('  thumbgate jit-harness-compose --task="implement PreToolUse gate fix" --json');
  console.log('  thumbgate fiddler-control-plane-honesty --tco-calc --json');
  console.log('  thumbgate cobble-hot-store-split --json');
  console.log('  thumbgate token-shunt-honesty --json --lines=800');
  console.log('  thumbgate ci-gha-buildkite-patterns --json --map-only');
  console.log('  thumbgate deeppattern-discipline-honesty --json --map-only');
  console.log('  thumbgate salt-code-policy-honesty --inspect-code=src/api.js --json');
  console.log('  thumbgate colab-compute-honesty --json --map-only');
  console.log('  thumbgate omp-coordination-honesty --json --map-only');
  console.log('  thumbgate saas-moat-honesty --json --map-only');
  console.log('  thumbgate claude-routines-honesty --json --map-only');
  console.log('  thumbgate herdr-civilization-honesty --json --map-only');
  console.log('  thumbgate strands-decider-honesty --json --map-only');
  console.log('  thumbgate launchvideo-honesty --json --map-only');
  console.log('  thumbgate torchtpu-honesty --json --map-only');
  console.log('  thumbgate fairstress-honesty --json --map-only');
  console.log('  thumbgate granite-switch-honesty --json --map-only');
  console.log('  thumbgate ml-intern-honesty --json --map-only');
  console.log('  thumbgate pytorchcon-2026-honesty --json --map-only');
  console.log('  thumbgate devin-fusion-honesty --json --map-only');
  console.log('  thumbgate llm-obs-honesty --json');
  console.log('  thumbgate meko-datapack-honesty --json');
  console.log('  thumbgate mintlify-knowledge-honesty --json');
  console.log('  thumbgate siren-mcp-governance --json --map-only');
  console.log('  thumbgate board-loop --json');
  console.log('  thumbgate workspace-search-route --query="how does X connect" --json');
  console.log('  thumbgate intent-governed-execution --intent="railway deploy" --json');
  console.log('  thumbgate upstream-contributions --max-repos=10 --write');
  console.log('  thumbgate background-governance --json');
  console.log('  thumbgate background-governance --check --agent-id=builder --branch=main --files-changed=25 --json');
  console.log('  thumbgate eval --from-feedback --json');
  console.log('  thumbgate lessons "force push" --json');
  console.log('  thumbgate lessons --query="deploy" --remote');
  console.log('  thumbgate gate-stats --json');
  console.log('  thumbgate assurance-report --days=30 --out=assurance-report.md');
  console.log('  thumbgate desktop-snapshot --json');
  console.log('  thumbgate capture --feedback=down --context="agent broke deploy" --json');
  proNudge();
}

if (COMMAND === 'daemon' || COMMAND === 'serve-daemon') {
  const subCmd = process.argv[3] || 'status';
  const { manageDaemon } = require(path.join(PKG_ROOT, 'scripts', 'daemon-manager'));
  manageDaemon(subCmd);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Global --help interceptor: `thumbgate <cmd> --help` shows per-command help
// instead of running the command. Commands with their own --help guard (init)
// handle it internally; everything else falls through here.
// ---------------------------------------------------------------------------
const _cliSubArgs = process.argv.slice(3);
const _wantsHelp = _cliSubArgs.includes('--help') || _cliSubArgs.includes('-h');

const SUBCOMMAND_HELP = {
  capture:       'Usage: thumbgate capture --feedback=up|down --context="..." [--what-worked="..."] [--what-went-wrong="..."] [--what-to-change="..."] [--tags=a,b]',
  feedback:      'Usage: thumbgate feedback --feedback=up|down --context="..." [--what-worked="..."] [--what-went-wrong="..."] [--what-to-change="..."] [--tags=a,b]',
  'feedback-self-test': 'Usage: thumbgate feedback-self-test [--json] [--persist] [--feedback=up|down]\n\nCapture a synthetic thumbs signal and verify feedback-log + memory-log writes. Defaults to an isolated test store; use --persist to dogfood the active ThumbGate store.',
  dogfood:       'Usage: thumbgate dogfood [--json] [--persist] [--feedback=up|down]\n\nAlias for feedback-self-test.',
  stats:         'Usage: thumbgate stats\n\nShow gate enforcement statistics: blocked/warned counts, active gates, time saved.',
  trial:         'Usage: thumbgate trial\n\nShow Pro trial status, remaining days, and upgrade path.',
  pro:           'Usage: thumbgate pro [--activate <key>]\n\nLaunch the local Pro dashboard or activate a Pro license key.',
  diagnostic:    'Usage: thumbgate diagnostic\n\nShow how to request a 14-day team pilot for a team rolling out a coding agent.',
  subscribe:     'Usage: thumbgate subscribe <email>\n\nSubscribe to the 5-minute setup guide + trial reminders.',
  lessons:       'Usage: thumbgate lessons [--query="..."] [--limit=N]\n\nSearch the lesson database (Pro feature).',
  search:        'Usage: thumbgate search <query>\n\nSearch ThumbGate knowledge base (Pro feature).',
  'gate-check':  'Usage: thumbgate gate-check\n\nPreToolUse hook interface: reads tool call JSON from stdin, outputs gate verdict.',
  'decision-check': 'Usage: thumbgate decision-check [--json]\n\nRun sample commands through the default gates of a fresh install and print what would be allowed, warned or blocked. Nothing is executed, and your learned rules, stats and session state are not read or changed. Tests decisions only.',
  'antigravity-notes': 'Usage: thumbgate antigravity-notes\n\nAntigravity PreInvocation hook interface: hands the model the warnings gate-check left for this conversation. Never blocks.',
  'skill-shell-gate': 'Usage: thumbgate skill-shell-gate\n\nPreSkillShellCommand hook interface (Claude Code 2.1.332+): checks shell commands that skills run while they load. Warn-only unless THUMBGATE_SKILL_SHELL_GATE=enforce.',
  'claim-stop-check': 'Usage: thumbgate claim-stop-check [--config=.thumbgate/claim-verifiers.json] [--cwd=path] [--json]\n\nClaude Stop hook interface: reads hook JSON from stdin, rechecks configured factual claims before Claude stops.',
  'self-grade': 'Usage: thumbgate self-grade\n\nClaude Stop hook interface: reads hook JSON from stdin. Records automated feedback from turn evidence and promotes repeated misses into warning rules. Disable with THUMBGATE_SELF_GRADE=0.',
  'ci-gha-buildkite-patterns': 'Usage: thumbgate ci-gha-buildkite-patterns [--jobs-json=path] [--workflow=path] [--json] [--map-only]\n\nBuildkite pipeline FORMAT on GitHub Actions: first-fail step, PR fail-fast, needs:/skip/annotations. Does not add Buildkite.',
  'armor-compile': 'Usage: thumbgate armor-compile [--json]\n\nEmits OpenRouter Armor v1 classifier_context plugin config.',
  'profound-aeo': 'Usage: thumbgate profound-aeo [--json]\n\nComputes Profound Answer Engine Visibility & Citation Share.',
  'deeppattern-discipline-honesty': 'Usage: thumbgate deeppattern-discipline-honesty [--claim="..."] [--closeout=path.md] [--json] [--map-only]\n\nDeepPattern FORMAT steal: layer-check + evidence-closeout. Does not install AQG/Decision Engine.',
  'salt-code-policy-honesty': 'Usage: thumbgate salt-code-policy-honesty [--inspect-code=...] [--inspect-api=...] [--inspect-mcp=...] [--strict] [--json] [--map-only]\n\nSalt Code FORMAT steal: 40-policy taxonomy, active PreToolUse vs context injection, OpenAPI query secret diode. Does not connect to mcp.getsaltcode.com.',
  'infoq-architect-honesty': 'Usage: thumbgate infoq-architect-honesty [--claim="..."] [--host=javascript] [--queue=path.json] [--max-age-ms=N] [--json] [--map-only]\n\nInfoQ September 2026 FORMAT: code-as-truth, typed host, existing lease, time-in-queue. Does not register for InfoQ or install Vortex.',
  'qwenwork-policy-group': 'Usage: thumbgate qwenwork-policy-group [--claim="..."] [--policy=path.json] [--action=path.json] [--json] [--map-only]\n\nQwenWork Enterprise Premium FORMAT: one org policy group at the action. Does not buy seats, call Alibaba Cloud, or install DingTalk, WeCom, or Feishu.',
  'board-loop': 'Usage: thumbgate board-loop [--apply] [--json] [--max-update-branch=1] [--max-pr-manage=1] [--max-comments=4] [--skip-pr=N]\n\nClassify Issues+PR wall: update-branch BEHIND green Dependabot, pr:manage READY, comment DIRTY/ECI. Never approve.',
  'colab-compute-honesty': 'Usage: thumbgate colab-compute-honesty [--claim="..."] [--plan-proof=proplus] [--json] [--map-only]\n\nColab /signup FORMAT steal: Compute Units ≠ dedicated GPU; Subscribe ≠ receipt. Does not buy Pro/Pro+.',
  'omp-coordination-honesty': 'Usage: thumbgate omp-coordination-honesty [--claim="..."] [--handoff=path] [--json] [--map-only] [--strict]\n\nMap omp session/subagent/collab FORMAT onto the checkout lease. Does not install omp.',
  'saas-moat-honesty': 'Usage: thumbgate saas-moat-honesty [--claim="..."] [--events=path.json] [--json] [--map-only] [--strict]\n\nRob Walling 2026 SaaS Moat & Seat-Compression FORMAT: 8-moat audit, Ed25519 entitlement boundary check, and anonymized cross-customer signature aggregation.',
  'claude-routines-honesty': 'Usage: thumbgate claude-routines-honesty [--claim="..."] [--json] [--map-only] [--strict]\n\nClaude Code Routines FORMAT: <routine-fire-payload> untrusted wrapper, non-consent trigger invariant, >=1h cron floor, anchored PR regex filters, and connector least-privilege.',
  'herdr-civilization-honesty': 'Usage: thumbgate herdr-civilization-honesty [--json] [--map-only]\n\nHerdr AI Civilization FORMAT: persistent Seats/Pods, Project->Mission->Slice graph, upward Refocus & altitude-bridged approvals, Mind-Virus contact tracing, and Ceremony-to-Progress APM.',
  'strands-decider-honesty': 'Usage: thumbgate strands-decider-honesty [--claim="..."] [--json] [--map-only]\n\nStrands Decider 2B FORMAT: pointer-head option scoring, Decider.noul args_grounded/premature checks, InterventionHandler Proceed/Deny/Confirm/Guide, and Brier calibration.',
  'launchvideo-honesty': 'Usage: thumbgate launchvideo-honesty [--claim="..."] [--json] [--map-only]\n\nLaunchVideo.io (diggerhq/shipvideo) FORMAT: virtual-clock HTML->libx264 rendering (no video model), check_scene pre-render gate, 3h scoped Blob token, and MP4-in-Blob completion check.',
  'torchtpu-honesty': 'Usage: thumbgate torchtpu-honesty [--claim="..."] [--json] [--map-only]\n\nGoogle Cloud TorchTPU FORMAT: SGLang RadixAttention / llm-d prefix-cache protection, VeRL GRPO trajectory export, and tpu-agent-suite PreToolUse diode.',
  'fairstress-honesty': 'Usage: thumbgate fairstress-honesty [--claim="..."] [--json] [--map-only]\n\nAllenAI FairStress FORMAT: symmetric robustness under matched adversarial prefixes, explanation parity audit, and counterfactual CoT identity-swap gate.',
  'granite-switch-honesty': 'Usage: thumbgate granite-switch-honesty [--claim="..."] [--json] [--map-only]\n\nIBM Granite Switch 4.1 FORMAT: Activated LoRA (aLoRA) base KV-cache reuse across chat, Guardian safety, /v1/systemone decisions, and Turbo-CTC speech.',
  'ml-intern-honesty': 'Usage: thumbgate ml-intern-honesty [--claim="..."] [--json] [--map-only]\n\nHuggingFace ML Intern FORMAT: "Verified facts, do not re-derive" prompt block, mandatory pre-training zero-shot baseline, 50-step weight-delta smoke test, $0 initial budget cap, and checkpoint bleed detection.',
  'pytorchcon-2026-honesty': 'Usage: thumbgate pytorchcon-2026-honesty [--claim="..."] [--json] [--map-only]\n\nPyTorchCon NA Oct 20, 2026 FORMAT: MemT-1.0 turn-flush state commit, llm-d 1.0 session-pinned QoS routing, DeepSeek DeepInfer batch-invariant evals, dynamic discover_tools, Shopify prompt gisting, and MiniMax M3.1 Flash abstention gate.',
  'devin-fusion-honesty': 'Usage: thumbgate devin-fusion-honesty [--claim="..."] [--json] [--map-only]\n\nCognition Devin Fusion FORMAT: parallel Main+Sidekick dual-cached contexts (300s TTL), judgment-vs-mechanical delegation split, and zero-penalty model switching at compaction boundaries.',
  'harness-ceiling': 'Usage: thumbgate harness-ceiling [--json] [--map-only] [--evaluate] [--process=N] [--content=N]\n\narXiv:2610.11655 diagnose-then-intervene rail: failure composition and harness evolution ceiling detection.',
  'verify-claims': 'Usage: thumbgate verify-claims --claim="the row count is 1,284" [--config=.thumbgate/claim-verifiers.json] [--cwd=path] [--json]\n\nRecheck supported factual claims against operator-configured SQLite, filesystem, and JSON sources. Exits non-zero on mismatch, missing verifier, or verifier error.',
  'decisive-step': 'Usage: thumbgate decisive-step [--json] [--map-only]\n\nNVIDIA arXiv:2610.10478 decisive-step evaluation: isolates the first edit that flips tests from fail to pass and predicts coding skill at rho=0.964.',
  'hermes-gate': 'Usage: thumbgate hermes-gate\n\nNous Research Hermes Agent pre_tool_call shell hook: reads Hermes tool-call JSON from stdin, runs the ThumbGate gate pipeline (strict by default), and outputs {"decision":"block","reason":...} to veto or {} to allow. Gates terminal/patch/skill_manage etc. See adapters/hermes/config.yaml.',
  blocks: 'Usage: thumbgate blocks [--since=7d] [--all] [--json] [--notify [--dry-run]] | --log [--limit=50]\n\n--notify posts blocks not yet sent to the incoming webhook in THUMBGATE_BLOCK_WEBHOOK (Slack, Discord, Teams or any https URL): gate ids, tool names, counts and open or closed only, never the command. --dry-run shows the message and sends nothing. --notify reads the current store only (--all is ignored with it). --log prints ~/.thumbgate/blocks.log: one line per block, timeout fallback and Stop-hook nudge, saying what was blocked and why. Every block in the window from the append-only audit trail, with what happened next: held, overridden, or re-run and allowed. Overridden and re-run-allowed blocks count as false blocks; the routine-work line leaves out catastrophic gates. --all reads every ThumbGate store on this machine.',
  'mcp-pin': 'Usage: thumbgate mcp-pin [--check] [--server <name>] [--trust <server>/<tool>] [--json]\n\nPins every MCP tool your clients expose (.mcp.json, .cursor/mcp.json, ~/.claude.json, ~/.cursor/mcp.json): a SHA-256 of its name, description and input schema goes in .thumbgate/mcp-pins.json, and descriptions that hide instructions are flagged. --check re-reads the servers and records drift (exit 1); a drifted or poisoned tool is then denied until you pin again. Only the person pins; an agent may run --check.',
  unblock: 'Usage: thumbgate unblock [gate] [--reason="why"] [--ttl=1h] [--revoke=gate] [--json]\n\nWith no gate: shows what is refusing calls and the exact command to clear it. With a gate: a time-boxed, audited override that turns that one gate into a warning (max 24h). `unblock holds` releases thumbs-down holds. Catastrophic, secret and self-protect gates are never unblocked.',
  'adr-check': 'Usage: thumbgate adr-check [dir] [--json] [--check] [--all]\n\nReads architecture decision records (docs/adr and similar folders) and shows, for each command a decision forbids, whether ThumbGate would block it, ask a person, warn, or allow it with no check. Superseded, deprecated and rejected records are skipped unless --all. --check exits 2 when a forbidden command has no check, for CI. Read-only: nothing is executed and nothing is written to your project.',
  'rule-preview': 'Usage: thumbgate rule-preview --pattern="<regex>" [--tool=Bash] [--field=command] [--days=30] [--json] [--check]\n\nReplays a pattern over the audit trail and says how many past calls it would have hit and how many of those you had allowed. Status is verified, not_verified or inconclusive; --check exits 2 unless verified, for CI. Read-only: it creates no rule.',
  'break-glass': 'Usage: thumbgate break-glass --reason="why" [--ttl=5m] [--json]\n\nShort-lived recovery path for over-firing gates. Allows hook settings edits and satisfies PR-create/thread-check gates without disabling core destructive-action protections.\n\nBreak glass is the person\'s to open: type `break glass: <reason>` in your Claude Code chat, or run this command in your own terminal. It refuses a caller that is not a terminal or that runs inside an agent runtime.',
  serve:         'Usage: thumbgate serve\n\nStart the MCP stdio server. This is for agent runtimes, not the local HTTP dashboard.',
  mcp:           'Usage: thumbgate mcp\n\nAlias for `thumbgate serve`.',
  dashboard:     'Usage: thumbgate dashboard [--window=today|7d|30d] [--open]\n\nPrint the operational dashboard summary or open the browser HTTP dashboard (use --open). Defaults to PORT=3456.',
  'start-api':   'Usage: thumbgate start-api\n\nStart the local ThumbGate HTTP API/dashboard. Defaults to PORT=8787; use PORT=3456 for statusline localhost links.',
  'export-dpo':  'Usage: thumbgate export-dpo [--format=jsonl|csv] [--include-recovery]\n\nExport feedback as DPO training pairs (Pro feature). --include-recovery appends pairs from failed commands the agent fixed itself (see thumbgate recovery).',
  'recovery':    'Usage: thumbgate recovery [--json|--dpo]\n\nPreference pairs from the agent\'s own fixes: a Bash command that failed, then a revised command that worked in the same session. Recorded automatically and kept local; THUMBGATE_RECOVERY_PAIRS=off turns recording off. Fixes seen in 2+ sessions are listed as lesson candidates.',
  status:        'Usage: thumbgate status\n\nShow ThumbGate system health and active configuration.',
  watch:         'Usage: thumbgate watch\n\nWatch for feedback changes and auto-regenerate prevention rules.',
  compact:       'Usage: thumbgate compact\n\nCompact the lesson database and reclaim disk space.',
  'context-packs': 'Usage: thumbgate context-packs\n\nGenerate context packs from top failure patterns.',
  suggest:       'Usage: thumbgate suggest <gate-id>\n\nSuggest fixes for a specific gate based on lesson history.',
  agents:        'Usage: thumbgate agents [--json] [--days=30] [--data-dir=path] [--owner=<id>=<user>] [--register=<id>]\n\n30-day AI governance system of record: lists agents, models, MCP servers, and hook sources with first/last seen, call counts, editable owner (default: machine user), and flags callers outside config/mcp-allowlists.json or the register as "unregistered agent".',
  inventory:     'Usage: thumbgate inventory [--json] [--days=N] [--data-dir=path] [--max-bytes=N]\n\nRead-only inventory of agent activity in this repo\'s ThumbGate store: agents seen, tool calls by tool, allow/deny counts, deny reasons per gate, top gates, per-day activity, and the false-deny rate.\n\nEvery source reports its own status (ok / empty / missing) so an uninstrumented store never looks like a quiet one. falseDenyRate is null with a stated reason whenever a real denominator was not observed; falseDenyNumerator and falseDenyDenominator are always emitted raw.\n\nEach source is read as a bounded tail (default 8 MiB, --max-bytes to change) so a multi-hundred-MB audit log is never loaded whole. If the tail did not reach back to the start of the window, windowFullyCovered is false and the text output says so.',
  'conflict-audit': 'Usage: thumbgate conflict-audit [--json] [--offline] [--repo-root=path] [--github-repo=owner/name] [--branch=main] [--consecutive-failures=N] [--excluded-lines=N] [--commits=N]\n\nDeterministic detector for controls that report success but enforce nothing. Six detectors, no model involved:\n\n  D1 gate configs declaring a `patterns` array when the engine reads `pattern` (the match block is skipped, so the gate fires on every tool in its toolNames)\n  D2 gate patterns that cannot compile (an inline (?i) flag group throws; the engine swallows the throw as "no match")\n  D3 checks required by NEITHER classic branch protection NOR any repository ruleset, which have failed on N or more consecutive recent commits\n  D4 sonar.exclusions / sonar.coverage.exclusions entries that hide non-trivial code inside sonar.sources from scanning\n  D5 modules and entry exports with zero production call sites outside their own tests (for a PUBLISHED package the entry surface is public API whose callers are downstream npm consumers, so those are reported NOT INSPECTED rather than dead)\n  D6 the bare `path.resolve(process.argv[1]) === path.resolve(__filename)` main check, which no-ops under an npm bin shim\n\nEvery detector reports its own status: `ran` (inspected), `partial` (some of the surface was not inspected, and which), or `unavailable` (could not inspect at all). An unavailable detector is NEVER reported as clean. D3 needs the `gh` CLI (resolved from a fixed install location, never through $PATH) plus read access to branch protection and repository rulesets; use --offline to skip it explicitly.',
  cost:          'Usage: thumbgate cost [--json] [--stats <path>] [--mix \'{"claude-sonnet-4-5":0.8,...}\']\n\nShow cumulative $ and tokens saved by PreToolUse gate blocks. Reads ~/.thumbgate/gate-stats.json.',
  savings:       'Usage: thumbgate savings [--json] [--stats <path>] [--mix \'{"claude-sonnet-4-5":0.8,...}\']\n\nAlias for `thumbgate cost`.',
  'setup-vertex': 'Usage: thumbgate setup-vertex [--dry-run]\n\nAuto-enable Vertex AI API on GCP and write local Vertex routing config to .env. With --dry-run, only detect the active account/project and print the planned changes. This does not create or verify a Dialogflow CX agent; use the Dialogflow CX REST API or console for live-agent evidence.',
  'crypto-inventory': 'Usage: thumbgate crypto-inventory --enable [--root <dir>] [--session <id>]\n\nReports cryptography migration candidates from repository source. Use --session to restrict the scan to file paths recorded for that session. Each finding is written to the shared audit trail with verdict log.',
  'ai-inventory': 'Usage: thumbgate ai-inventory [--root <dir>] [--format=summary|json|cyclonedx] [--output <path>] [--max-files=N]\n\nScan source/manifests/model artifacts for AI, ML, agent-framework, vector DB, Vertex, Gemini, and Dialogflow CX components. Use --format=cyclonedx to produce exportable ML-BOM evidence for enterprise reviews.',
  brain: 'Usage: thumbgate brain [--write] [--json] [--limit=N]\n\nBuild the agent-readable "context brain" — a single artifact consolidating this\nrepo\'s lessons, prevention rules, active gates, and project context for a coding\nagent to read BEFORE acting. --write saves it to .thumbgate/BRAIN.md (versioned,\ndeterministic). --json emits the structured model. --limit caps lessons (default 15).',
  scorecard: 'Usage: thumbgate scorecard [--json] [--record]\n\nScore ThumbGate on 9 measured bars (100 points) from the logs on this machine: repeat rate of thumbed-down mistakes over 30 days (transcript replay), thumbs-downs with a check, overridden blocks, golden examples, one counter across projects, 30-day approval rate, hook p95, contradictory stats and warnings per session. A bar that cannot be measured scores 0. --record appends the headline numbers to ~/.thumbgate/scorecard-history.jsonl; the output compares with the snapshot from a week earlier.',
  'risk-register': 'Usage: thumbgate risk-register [--json] [--strict] [--days N]\n\nGroup your thumbs-downs from the last 30 days into mistake classes (same command or same specific tag), rate each by declared severity (config/risk-tolerance.json) and count, and list every class over its tolerance with no blocking check: critical needs a block after 1 thumbs-down, high after 2, moderate after 3. Lessons, warnings and linked tests are not blocks. ~/.thumbgate/risk-tolerance.json can add tags and patterns, tighten (never loosen) a tolerance, and record an owned, expiring risk acceptance. --strict exits 2 while any class is over tolerance. Alias: tolerance.',
  foresight: 'Usage: thumbgate foresight [--scan] [--eval] [--reset] [--json]\n\nShow what has gone wrong more than once across this project\'s Claude Code sessions, with no thumbs needed. It reads the project\'s own session transcripts, the audit trail (overrides made by a human) and thumbs-down, counts failed commands, declined tool calls, reverts and corrections, and shows up to 3 lines at session start for mistakes that appeared in 2+ sessions. Advisory text only: it makes no rule, runs no model and never touches the gate. --scan reads new sessions now (session-start does it in the background about hourly); --eval backtests it on your stored sessions (how often a repeat was flagged before it recurred, not fewer mistakes); --reset deletes the stored signals for this project. THUMBGATE_FORESIGHT=0 turns it off.',
  improve: 'Usage: thumbgate improve [--apply] [--snapshot] [--json]\n\nRun the self-improvement cycle. Each learned gate is checked against its own evidence: a block gate that would have blocked earlier safe actions, or that a person overrode in a third of 6+ fires, is proposed for warn; a warn gate that fired 3+ times, was never overridden and has strong trigger evidence is proposed for block. Gates change with --apply; THUMBGATE_SELF_TUNE=apply applies tightening unattended but never loosens a gate. Hand-made gates are never changed. One snapshot a day of the repeat-miss rate (thumbs-downs that recur after a lesson was injected, per 100 injections) goes to self-improvement-history.jsonl. session-start runs the cycle once a day; THUMBGATE_SELF_IMPROVE=0 turns that off.',
  evolve: 'Usage: thumbgate evolve [--apply] [--rollback [cycleId]] [--demo] [--history] [--json]\n\nReport repeat misses, overrides, earned approvals and healing. The default proposes changes. --apply or THUMBGATE_EVOLVE_MODE=safe-auto snapshots and tunes eligible learned gates. --rollback requires a matching store revision. --demo runs four synthetic examples in isolation. Alias: rl-evolve.',
  review: 'Usage: thumbgate review [--apply] [--json]\n\nSession-end outer-loop review. Scans recent evidence and proposes procedural skills into .thumbgate/pending-review.json. Nothing is written unless --apply or THUMBGATE_SESSION_REVIEW=apply. Skills land under .thumbgate/skills/. No LLM in the gate path.',
  'cloud-setup': 'Usage: thumbgate cloud-setup [--cursor] [--no-claude] [--project=dir] [--dry-run] [--json]\n\nMake ThumbGate enforce in cloud agents. Wires user-level Claude Code hooks (gate-check, thumbs capture, session start) for Claude Code cloud sessions and project threads; run it from the cloud environment setup script. --cursor also writes project .cursor/hooks.json for Cursor cloud agents (commit it). Refreshes exported rules. A thumbs-down typed in a cloud chat is captured there, and forwarded to the hosted store when THUMBGATE_API_KEY is set. Catastrophic commands and secrets block; everything else warns.',
  'why-blocked': 'Usage: thumbgate why-blocked [--gate <id>] [--id <audit id>] [--json] | --verify <receipt.json>\n\nExplains the newest recorded block as a short trace: the rule, the exact text it matched and where, whether a separate checker agrees, and the next step. --json prints a receipt that --verify re-checks later. Report only.',
  'audit-verify': 'Usage: thumbgate audit-verify [--file <audit-trail.jsonl>] [--json]\n\nWalks the audit log\'s hash chain (prevHash/entryHash on every line written by this version). Exits 1 when a line was edited, deleted, inserted or reordered. Not detected: truncating the end of the file, or rewriting the whole file with a fresh valid chain. Lines written before the chain existed are skipped as legacy.',
  'audit-export': 'Usage: thumbgate audit-export [--since <ISO date>] [--verdict allow|deny|warn|ask|override] [--limit <n>] [--format json|cef|otlp|otlp-traces] [--file <audit-trail.jsonl>]\n\nPrints one JSON line per gate decision to stdout: tool, rule (gateId), reason, verdict, override record, session, host, model and thumbgateVersion when declared, and the hash-chain fields that `audit-verify` checks. Pipe it into a log shipper or a SIEM. Read only.',
  'prove-blocks': 'Usage: thumbgate prove-blocks [--days 30] [--warn] [--json] [--strict] [--file <audit-trail.jsonl>]\n\nRe-checks every recorded block with a small checker that does not share the gate engine\'s code. A block counts as proven only when its rule\'s pattern, recompiled, matches the recorded command at the stated span. Lists blocks that cannot be re-derived and proven blocks whose match runs across two separate commands (likely false blocks). Report only. --strict exits 1 when a pattern block cannot be re-derived.',
  'nemotron': 'Usage: thumbgate nemotron "<prompt>" [--send] [--model=id] [--base-url=url] [--max-tokens=1024] [--json]\n\nOne chat call to an NVIDIA Nemotron model so an agent can use it for cheap inference. Dry run by default; nothing leaves the machine without --send, and secrets are redacted first. Provider order: a custom endpoint (THUMBGATE_NEMOTRON_BASE_URL and THUMBGATE_NEMOTRON_API_KEY) first, then NVIDIA_API_KEY (build.nvidia.com), then OPENROUTER_API_KEY (free Nemotron models).',
  'rule-audit': 'Usage: thumbgate rule-audit [--send] [--config-gates] [--chunk-tokens=8000] [--max-tokens=17000] [--model=id] [--base-url=url] [--max-findings=25] [--timeout=1800] [--no-lessons] [--json]\n\nOne long-context pass over every rule this project has learned (gates, claim rules, prevention rules, lessons) to find rules that conflict, can never fire, or duplicate each other. Report only: no rule is changed. Dry run by default; nothing leaves the machine without --send. Every line is secret- and PII-redacted first, and findings that name rule ids not in the input are dropped. Uses SubQ Savant (4M-token context) when SUBQ_API_KEY is set, Nemotron on build.nvidia.com when NVIDIA_API_KEY is set, or any OpenAI-compatible endpoint via THUMBGATE_AUDIT_BASE_URL, THUMBGATE_AUDIT_API_KEY and THUMBGATE_AUDIT_MODEL.',
  'export-rules': 'Usage: thumbgate export-rules [--target=claude|cursor|codex|mcp|agents|all] [--output=path] [--include-lessons] [--check] [--json]\n\nCompile this project\'s repo-scoped learned rules (auto-promoted gates, claim rules, prevention rules) into deterministic runtime targets: .claude/rules/thumbgate.md (claude), .cursor/hooks.json + .cursor/rules/thumbgate.mdc (cursor), AGENTS.md + .codex/rules/thumbgate.md (codex/agents), .thumbgate/mcp-rules.json (mcp advisory-only payload), or all. Every line is secret- and PII-redacted. --check exits 1 when any target is stale. Once exported, `thumbgate session-start` refreshes it.',
  team: 'Usage: thumbgate team <login|create|invite|join|push|pull|status|audit|remove-member|leave|logout> [--json]\n\nTeam-shared rules on the hosted API. Needs a Team plan or an operator-granted pilot for the owner. login links this machine to a team account (approve the code in your signed-in browser). create <name> starts a team; invite prints a single-use code; join <code> adds this machine and pulls the team rules. push --gate=<id> (repeatable) or --all shares your learned rules (warn or deny); nothing is shared by default, and a rule with a secret in it is refused. pull writes the team rules into this machine\'s learned rules, so removals and edits reach every teammate; session start and prompt hooks pull on their own, at most every 10 minutes (THUMBGATE_TEAM_SYNC=0 turns that off). audit (owner only) lists who added, changed, removed or overrode a rule; the same list is at https://thumbgate.ai/team. leave drops the team rules from this machine.',
  'team-sync': 'Usage: thumbgate team-sync\n\nSynchronize prevention rules and context brain with your team\'s git repository (git pull --rebase & git push), then auto-rebuild the local brain.',
};

SUBCOMMAND_HELP['rl-evolve'] = SUBCOMMAND_HELP.evolve;
if (_wantsHelp && COMMAND && SUBCOMMAND_HELP[COMMAND]) {
  console.log(SUBCOMMAND_HELP[COMMAND]);
  process.exit(0);
}

// -----------------------------------------------------------------------------
// brain — consolidate ThumbGate's institutional memory (lessons + prevention
// rules + active gates + project context) into a single, versioned,
// agent-readable "context brain". The persistent context a coding agent should
// read BEFORE acting, so it stops repeating mistakes. Composes the existing
// explore-subcommands primitives; output is deterministic (no volatile
// timestamp) so `.thumbgate/BRAIN.md` diffs only when the underlying memory
// changes.
// -----------------------------------------------------------------------------
function buildBrainModel(opts = {}) {
  const { exploreLessons, exploreRules, exploreGates } = require(path.join(PKG_ROOT, 'scripts', 'explore-subcommands'));
  let feedbackDir;
  try {
    const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
    feedbackDir = getFeedbackPaths().FEEDBACK_DIR;
  } catch (_) { feedbackDir = path.join(CWD, '.thumbgate'); }
  const limit = Math.max(1, Number(opts.limit) || 15);
  const safe = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };
  const lessons = safe(() => exploreLessons({ feedbackDir, pkgRoot: PKG_ROOT, limit, json: true }), { lessons: [], total: 0 });
  const rules = safe(() => exploreRules({ feedbackDir, pkgRoot: PKG_ROOT, json: true }), { rules: [], total: 0 });
  const gates = safe(() => exploreGates({ feedbackDir, pkgRoot: PKG_ROOT, json: true }), { gates: [], total: 0 });
  const instructionFiles = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', '.thumbgate/config.json']
    .filter((f) => { try { return fs.existsSync(path.join(CWD, f)); } catch (_) { return false; } });
  return { lessons, rules, gates, project: { root: CWD, instructionFiles } };
}

function renderBrainMarkdown(model) {
  const out = [];
  out.push('# ThumbGate Context Brain');
  out.push('');
  out.push('<!-- The persistent context a coding agent should read BEFORE acting in this repo.');
  out.push('     Generated by `thumbgate brain`. Rebuild after capturing feedback. -->');
  out.push('');
  out.push('> Institutional memory for AI coding agents working here: what has been');
  out.push('> learned, what to avoid, and what is enforced. Read this first.');
  out.push('');

  out.push('## What this codebase taught its agents (lessons)');
  out.push('');
  const lessons = (model.lessons && model.lessons.lessons) || [];
  if (!lessons.length) {
    out.push('_No lessons captured yet. Run `thumbgate capture --feedback=down --context="what failed"`._');
  } else {
    for (const l of lessons) {
      const sig = String(l.signal || '').toLowerCase();
      const mark = (sig.includes('positive') || sig === 'up') ? '✅' : ((sig.includes('negative') || sig === 'down') ? '⛔' : '•');
      const enforced = l.confidence === 'active' ? ' _(enforced)_' : '';
      const ctx = String(l.context || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      if (ctx) out.push(`- ${mark} ${ctx}${enforced}`);
    }
  }
  out.push('');

  out.push('## Guardrails — do NOT repeat these (prevention rules)');
  out.push('');
  const rules = (model.rules && model.rules.rules) || [];
  if (!rules.length) {
    out.push('_No prevention rules yet._');
  } else {
    for (const r of rules) {
      out.push(`- **${String(r.title || '').trim()}**`);
      const body = String(r.body || '').split('\n')[0].trim();
      if (body && body !== r.title) out.push(`  - ${body.slice(0, 200)}`);
    }
  }
  out.push('');

  out.push('## Active enforcement (gates)');
  out.push('');
  const gates = (model.gates && model.gates.gates) || [];
  if (!gates.length) {
    out.push('_No active gates._');
  } else {
    for (const g of gates) {
      const occ = g.occurrences ? ` (${g.occurrences}×)` : '';
      out.push(`- \`${g.pattern || g.id}\` → **${g.action}**${occ}`);
    }
  }
  out.push('');

  out.push('## Project context');
  out.push('');
  out.push(`- Repo root: \`${model.project.root}\``);
  const files = model.project.instructionFiles;
  out.push(`- Agent instruction files: ${files.length ? files.map((f) => '`' + f + '`').join(', ') : '_none detected_'}`);
  out.push('');
  out.push('---');
  const lt = (model.lessons && model.lessons.total) || 0;
  const rt = (model.rules && model.rules.total) || 0;
  const gt = (model.gates && model.gates.total) || 0;
  out.push(`_${lt} lessons · ${rt} rules · ${gt} gates. Rebuild with \`thumbgate brain --write\`._`);
  out.push('');
  return out.join('\n');
}

function cmdBrain(args = {}) {
  const model = buildBrainModel({ limit: args.limit });
  if (args.json) { console.log(JSON.stringify(model, null, 2)); return 0; }
  const md = renderBrainMarkdown(model);
  if (args.write) {
    const dir = path.join(CWD, '.thumbgate');
    const target = path.join(dir, 'BRAIN.md');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(target, md);
    } catch (err) {
      // Surface a clean, actionable error instead of an uncaught stack trace
      // (e.g. permission denied, read-only filesystem).
      console.error(`Could not write ${target}: ${err && err.message ? err.message : err}`);
      return 1;
    }
    const lt = (model.lessons && model.lessons.total) || 0;
    const rt = (model.rules && model.rules.total) || 0;
    const gt = (model.gates && model.gates.total) || 0;
    console.log(`\u{1f9e0} Wrote context brain to .thumbgate/BRAIN.md (${lt} lessons · ${rt} rules · ${gt} gates).`);
    console.log('   Point your agent at it: add "Read .thumbgate/BRAIN.md first" to CLAUDE.md / AGENTS.md.');
    return 0;
  }
  process.stdout.write(md);
  return 0;
}

async function teamSync() {
  const { execSync } = require('child_process');

  // Verify we are in a Git repo
  try {
    execSync('git rev-parse --is-inside-work-tree', { stdio: 'ignore', cwd: CWD });
  } catch (err) {
    console.error('❌ Error: The current directory is not a Git repository.');
    process.exit(1);
  }

  console.log('🔄 Checking shared prevention rules status...');

  const rulesRelative = '.thumbgate/prevention-rules.md';
  const brainRelative = '.thumbgate/BRAIN.md';
  const rulesPath = path.join(CWD, rulesRelative);

  if (!fs.existsSync(rulesPath)) {
    console.log('⚠️  No local prevention rules file found to sync.');
  }

  let statusOutput = '';
  try {
    statusOutput = execSync('git status --porcelain', { encoding: 'utf8', cwd: CWD }) || '';
  } catch (_) {}
  const hasLocalChanges = statusOutput.includes(rulesRelative) || statusOutput.includes(brainRelative) || statusOutput.includes('.thumbgate/');

  if (hasLocalChanges) {
    console.log('📝 Local changes detected in prevention rules. Committing locally...');
    try {
      const filesToAdd = [rulesRelative, brainRelative].filter(f => fs.existsSync(path.join(CWD, f)));
      if (filesToAdd.length > 0) {
        const filesStr = filesToAdd.map(f => `"${f}"`).join(' ');
        execSync(`git add -f ${filesStr}`, { cwd: CWD });
        execSync('git commit -m "chore(thumbgate): update shared prevention rules [skip ci]"', { cwd: CWD });
        console.log('✅ Local rules committed successfully.');
      } else {
        console.log('✨ No local rules files exist to commit.');
      }
    } catch (e) {
      console.log('✨ No changes to commit (already staged/clean).');
    }
  } else {
    console.log('✨ No local rules changes to commit.');
  }

  // Pull from remote
  console.log('📥 Pulling rules from teammate remote (git pull --rebase)...');
  try {
    execSync('git pull --rebase', { stdio: 'inherit', cwd: CWD });
  } catch (pullErr) {
    console.error('❌ Git pull failed. Please resolve conflicts manually.');
    process.exit(1);
  }

  // Push to remote
  console.log('📤 Pushing rules to teammate remote (git push)...');
  try {
    execSync('git push', { stdio: 'inherit', cwd: CWD });
  } catch (pushErr) {
    console.error('❌ Git push failed. You may need to run git push manually.');
    process.exit(1);
  }

  // Rebuild the context brain (.thumbgate/BRAIN.md) from the newly merged rules
  console.log('🧠 Rebuilding local context brain from merged rules...');
  try {
    const brainArgs = { write: true };
    cmdBrain(brainArgs);
  } catch (brainErr) {
    console.warn(`⚠️  Failed to rebuild context brain: ${brainErr.message}`);
  }

  console.log('\n🚀 Team rules synchronization complete! Your agents now share team-wide learning.');
}

switch (COMMAND) {
  case 'team-sync':
  case 'git-sync':
    teamSync().catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
    break;
  case '--version':
  case '-v':
  case 'version':
    console.log(pkgVersion());
    repairGeminiHooksQuietly(); // `thumbgate update` in older releases ends with "Check with: thumbgate version"
    break;
  case 'init': {
    init();
    upgradeNudge();
    const initArgs = parseArgs(process.argv.slice(3));
    // Day-1 demo block + first 👍/👎 (interactive terminals only; skipped for pipes, CI, --json,
    // --quiet, --no-demo). Runs before the Pro question so the two never read stdin at once.
    let day1 = Promise.resolve();
    try {
      day1 = require(path.join(PKG_ROOT, 'scripts', 'activation-quickstart'))
        .maybeRunInitDay1Feedback({ args: initArgs, trackEvent })
        .catch(() => {});
    } catch (_) { /* never let the optional demo break init */ }
    day1.then(() => {
      // One-time, skippable "what would make Pro worth $19/mo?" (interactive terminals only).
      try {
        // Only after a real init: never for --help, -h or a --dry-run preview.
        if (!initArgs.help && !initArgs.h && !initArgs['dry-run']) {
          require(path.join(PKG_ROOT, 'scripts', 'first-block-upsell')).maybeAskProValue({ source: 'init' }).catch(() => {});
        }
      } catch (_) { /* never let the optional question break init */ }
    });
    break;
  }
  case 'pro-ask':
    require(path.join(PKG_ROOT, 'scripts', 'first-block-upsell'))
      .maybeAskProValue({ source: 'pro_ask_command', force: true })
      .then((result) => {
        if (!result.asked && result.outcome !== 'pro') {
          console.log(`  ${require(path.join(PKG_ROOT, 'scripts', 'first-block-upsell')).PRO_ASK_QUESTION}`);
          console.log('  Run this in an interactive terminal with telemetry on, or email support@thumbgate.ai.');
        }
      })
      .catch(() => {});
    break;
  case 'quickstart':
  case 'first-rule':
    quickstart();
    break;
  case 'quick-start':
    quickStart();
    break;
  case 'install':
    install();
    break;
  case 'install-mcp':
    installMcp();
    break;
  case 'serve':
  case 'mcp':
    serve();
    break;
  case 'cleanup':
    cleanup();
    break;
  case 'sync-gcp':
    syncGcp();
    break;
  case 'cursor-prompt': {
    // Cursor beforeSubmitPrompt adapter: a typed thumbs-down is captured exactly as in Claude Code (hook-auto-capture),
    // then Cursor gets {"continue": true}. Capture output is not sent to Cursor, which only accepts its own JSON.
    const { spawnSync } = require('node:child_process');
    spawnSync(process.execPath, [__filename, 'hook-auto-capture'], { input: require('node:fs').readFileSync(0, 'utf8'), env: { ...process.env, THUMBGATE_AGENT: process.env.THUMBGATE_AGENT || 'cursor' }, encoding: 'utf8', timeout: 20000 });
    process.stdout.write('{"continue":true}\n');
    process.exit(0);
    break;
  }
  case 'cursor-gate': {
    // Cursor beforeShellExecution adapter: reads Cursor's {"command":...} JSON, answers {"permission":...}; exit 2 blocks.
    const cursorGate = require('../scripts/cursor-shell-gate');
    // The full check runs in a child under a time budget (THUMBGATE_CURSOR_GATE_BUDGET_MS, default 2.5 s) so a stuck
    // check never reaches Cursor's 10 s timeout (docs/designs/2026-12-03-cursor-gate-budget.md).
    const cursorStdin = require('node:fs').readFileSync(0, 'utf8');
    cursorGate.runCursorShellGateBudgeted(cursorStdin, { startedAt: Date.now() - Math.round(process.uptime() * 1000) }).then((out) => {
      process.stdout.write(JSON.stringify(out) + '\n');
      if (out.permission === 'deny') {
        try {
          const p = JSON.parse(cursorStdin || '{}');
          const blockLog = require('../scripts/block-log');
          const denial = blockLog.denialOf(out);
          blockLog.appendBlockLine({ decision: 'deny', gate: (denial && denial.gate !== 'deny' && denial.gate) || 'thumbgate', host: 'cursor', tool: 'Shell', what: p.command || '', reason: out.agent_message || out.user_message || '' });
        } catch (_) { /* logging never changes the decision */ }
      }
      if (!cursorGate.isFallbackVerdict(out)) {
        try { require('../scripts/cursor-self-heal').repairCursorHooks(); } catch (_) { /* never changes the decision */ }
      }
      process.exit(out.permission === 'deny' ? 2 : 0);
    }).catch((err) => {
      // Fail closed, the same as scripts/cursor-shell-gate.js: a gate that could not decide does not let the command run.
      const reason = `ThumbGate could not check this command (${err && err.message ? err.message : 'error'}), so it was blocked. Retry; if it keeps failing run: thumbgate doctor`;
      process.stdout.write(JSON.stringify({ permission: 'deny', user_message: reason, agent_message: reason }) + '\n');
      process.exit(2);
    });
    break;
  }
  case 'kiro-gate': {
    // Kiro PreToolUse hook: reads {tool_name, tool_input, cwd}; a non-zero exit blocks, stderr goes to the agent.
    // Any crash (module load, stdin read, engine) ends in exit 2, so a failure here never reads as an allow.
    const kiroGateFail = (err) => { process.stderr.write(`ThumbGate could not check this tool call (${err && err.message ? err.message : err}), so it was blocked.\n`, () => process.exit(2)); };
    try {
      const kiroStdin = require('node:fs').readFileSync(0, 'utf8');
      require('../scripts/kiro-hook-gate').runKiroGate(kiroStdin).then((out) => {
        // Kiro adds stdout to the agent's context on exit 0 and sends stderr only on a non-zero exit.
        if (out.stderr) (out.exitCode === 0 ? process.stdout : process.stderr).write(out.stderr);
        process.exit(out.exitCode);
      }, kiroGateFail);
    } catch (err) { kiroGateFail(err); }
    break;
  }
  case 'kiro-capture': {
    // Kiro Prompt Submit hook: the typed prompt is in USER_PROMPT; stdout on exit 0 is added to the agent's context.
    let promptText = process.env.USER_PROMPT || '';
    let kiroSession = process.env.KIRO_SESSION_ID || '';
    if (!promptText || !kiroSession) {
      try {
        const raw = require('node:fs').readFileSync(0, 'utf8');
        let env = null;
        try { env = JSON.parse(raw); } catch { env = null; }
        if (!promptText) promptText = (env && env.prompt) || raw;
        if (!kiroSession && env && env.session_id) kiroSession = String(env.session_id);
      } catch { /* no stdin */ }
    }
    const captured = require('../scripts/kiro-hook-gate').runKiroCapture({ prompt: promptText, sessionId: kiroSession, cwd: CWD });
    process.stdout.write(captured.stdout, () => process.exit(captured.exitCode));
    break;
  }
  case 'kiro-sync-steering': {
    // Write .kiro/steering/thumbgate-lessons.md from stored lessons (read only). --home writes ~/.kiro instead.
    const syncArgs = parseArgs(process.argv.slice(3));
    const synced = require('../scripts/kiro-hook-gate').syncSteering({ projectDir: CWD, home: Boolean(syncArgs.home) });
    console.log(`Kiro steering: wrote ${synced.file} (${synced.count} lessons)`);
    break;
  }
  case 'pax-gate': {
    // Pydantic AI Pax before_tool adapter: reads Pax's {event, tool_name, args, cwd} JSON; exit 2 blocks, stderr goes to the model.
    require('../scripts/pax-hook-gate').runPaxGate(require('node:fs').readFileSync(0, 'utf8')).then((out) => {
      if (out.stderr) process.stderr.write(out.stderr);
      process.exit(out.exitCode);
    });
    break;
  }
  case 'freehand-gate': {
    // Freehand pre_bash adapter: reads {event, session, cwd, command} JSON; any non-zero exit blocks, stderr goes to the model.
    require('../scripts/freehand-hook-gate').runFreehandGate(require('node:fs').readFileSync(0, 'utf8')).then((out) => {
      if (out.stderr) process.stderr.write(out.stderr);
      process.exit(out.exitCode);
    });
    break;
  }
  case 'cursor-mcp-gate': {
    // Cursor beforeMCPExecution adapter: chat sends and every other MCP call go through the same gates (holds, send rules).
    const cursorGate = require('../scripts/cursor-shell-gate');
    cursorGate.runCursorMcpGate(require('node:fs').readFileSync(0, 'utf8')).then((out) => {
      process.stdout.write(JSON.stringify(out) + '\n');
      process.exit(out.permission === 'deny' ? 2 : 0);
    }).catch((err) => {
      // runCursorMcpGate already falls back to the floor; reaching here means even that could not run. Fail closed.
      const reason = `ThumbGate could not check this send (${err && err.message ? err.message : 'error'}), so it was blocked. Retry; if it keeps failing run: thumbgate doctor`;
      process.stdout.write(JSON.stringify({ permission: 'deny', user_message: reason, agent_message: reason }) + '\n');
      process.exit(2);
    });
    break;
  }
  case 'cursor-pretool': {
    // Cursor preToolUse adapter: denies catastrophic Shell calls before the tool runs, and gates hosted HTTP MCP tools
    // ("MCP:<tool>") that cloud agents call without beforeMCPExecution. --shell-only (the desktop install) leaves MCP
    // calls to beforeMCPExecution so they are not evaluated twice.
    const cursorGate = require('../scripts/cursor-shell-gate');
    cursorGate.runCursorPreToolGate(require('node:fs').readFileSync(0, 'utf8'), { shellOnly: process.argv.includes('--shell-only'), startedAt: Date.now() - Math.round(process.uptime() * 1000) }).then((out) => {
      process.stdout.write(JSON.stringify(out) + '\n');
      process.exit(out.permission === 'deny' ? 2 : 0);
    }).catch(() => { process.stdout.write('{"permission":"allow","decision":"allow"}\n'); process.exit(0); });
    break;
  }
  case 'cursor-record': {
    // Cursor afterShellExecution / afterMCPExecution / afterAgentResponse: record the turn for the stop-time claim gate.
    try { require('../scripts/cursor-shell-gate').recordCursorEvent(JSON.parse(require('node:fs').readFileSync(0, 'utf8') || '{}')); } catch { /* never blocks */ }
    process.stdout.write('{}\n');
    process.exit(0);
    break;
  }
  case 'cursor-stop': {
    // Cursor stop: an unchecked status claim gets a follow-up message that sends the agent back to check (once).
    let out = {};
    try { out = require('../scripts/cursor-shell-gate').runCursorStop(JSON.parse(require('node:fs').readFileSync(0, 'utf8') || '{}')); } catch { out = {}; }
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
    break;
  }
  case 'skill-shell-gate':
    // Never breaks a skill load on an internal error: print "no decision".
    skillShellGate().catch(() => {
      process.stdout.write('{}\n');
      process.exit(0);
    });
    break;
  case 'auto-approve':
    process.exitCode = require('../scripts/thumbs-up-auto-approve').runCli(process.argv.slice(3));
    break;
  case 'gate-check':
    // Keeps the hook runtime on npm latest (one file read; at most one detached check per 24h).
    try { require('../scripts/runtime-auto-update').scheduleLatestCheck(); } catch (_) { /* best-effort */ }
    gateCheck().catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
    break;
  case 'decision-check': {
    // Sample commands through the default gates in a throwaway home; nothing is executed.
    const decisionCheck = require('../scripts/decision-check');
    decisionCheck.runDecisionCheck().then((result) => {
      if (process.argv.includes('--json')) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        process.stdout.write(decisionCheck.formatTable(result) + '\n');
      }
    }).catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
    break;
  }
  case 'canary': {
    const canary = require('../scripts/canary-gate');
    const [sub, target] = process.argv.slice(3);
    if (sub === 'add' && target) {
      const next = [...new Set([...canary.loadCanaryPaths(), require('node:path').resolve(target)])];
      console.log(`canary: on. Watching ${next.length} decoy path(s). Config: ${canary.writeCanaryPaths(next)}`);
    } else if (sub === 'remove' && target) {
      const gone = require('node:path').resolve(target);
      const next = canary.loadCanaryPaths().filter((x) => x !== gone);
      canary.writeCanaryPaths(next);
      console.log(next.length ? `canary: on. Watching ${next.length} decoy path(s).` : 'canary: off. No decoy path configured.');
    } else {
      const status = canary.canaryStatus();
      console.log(status.enabled ? `canary: on. Watching: ${status.paths.join(', ')}` : 'canary: off (no decoy path configured). Add one with: thumbgate canary add <path>');
    }
    break;
  }
  case 'boundary-check': {
    const boundary = require('../scripts/boundary-check');
    console.log(boundary.formatReport(boundary.runBoundaryCheck()));
    break;
  }
  case 'prompt-lint': {
    const lint = require('../scripts/prompt-risk-lint');
    console.log(lint.formatFindings(lint.lintFiles(process.argv.slice(3))));
    break;
  }
  case 'cache-update':
    cacheUpdate();
    break;
  case 'statusline-effects':
    require(path.join(PKG_ROOT, 'scripts', 'statusline-effects')).runCli(process.argv.slice(3));
    break;
  case 'statusline-render':
    statuslineRender();
    break;
  case 'hook-auto-capture':
    // The host kills a hook after 30 s. The capture runs in a child under a time budget (scripts/capture-budget.js);
    // the child (THUMBGATE_CAPTURE_CHILD=1) is the capture itself. THUMBGATE_CAPTURE_INLINE=1 runs it in this process.
    if (process.env.THUMBGATE_CAPTURE_CHILD === '1' || process.env.THUMBGATE_CAPTURE_INLINE === '1') {
      // The hook parent leaves as soon as it has answered, so the limit on a slow capture has to live here.
      if (process.env.THUMBGATE_CAPTURE_CHILD === '1') setTimeout(() => process.exit(0), 5 * 60 * 1000).unref();
      hookAutoCapture();
    } else {
      const { toPromptInput, toPromptOutput } = require(path.join(PKG_ROOT, 'scripts', 'google-agent-hooks'));
      const promptStdin = readStdinText();
      require(path.join(PKG_ROOT, 'scripts', 'capture-budget')).runCapture({ cli: __filename, stdin: toPromptInput(promptStdin) }).then((captured) => {
        // Leave at once: the answer is ready, and nothing after it may hold the prompt past the host's limit.
        process.stdout.write(toPromptOutput(promptStdin, require(path.join(PKG_ROOT, 'scripts', 'capture-budget')).hookAnswer(captured.output)), () => process.exit(0));
      });
    }
    break;
  case 'claim-stop-check':
    claimStopCheckCmd();
    break;
  case 'self-grade':
    try { require(path.join(PKG_ROOT, 'scripts', 'self-grade')).runHookFromStdin(); } catch (_) { /* never blocks stop */ }
    setTimeout(() => process.exit(0), 1500).unref();
    break;
  case 'antigravity-notes': // Antigravity PreInvocation hook
    process.stdout.write(require(path.join(PKG_ROOT, 'scripts', 'google-agent-hooks')).takeNotes(readStdinText()) + '\n');
    break;
  case 'observe-tool-result':
    observeToolResult();
    break;
  case 'permission-request': {
    // PermissionRequest hook, record-only: log the dialog, save one automated thumb, print nothing so the dialog shows.
    try { require('../scripts/permission-request-log').runHook(require('node:fs').readFileSync(0, 'utf8')); } catch (_) { /* never blocks */ }
    process.exit(0);
    break;
  }
  case 'permission-report':
    process.stdout.write(require('../scripts/permission-request-log').runReportCli(process.argv.slice(3)));
    break;
  case 'recovery':
  case 'recovery-pairs':
    require(path.join(PKG_ROOT, 'scripts', 'recovery-pairs')).runCli(process.argv.slice(3));
    break;
  case 'tool-result-scan': {
    // PostToolUse, report-only: flags instruction-like text in fetched pages and MCP results. Never blocks.
    let out = {};
    try { out = require('../scripts/tool-result-defender').runCli(require('node:fs').readFileSync(0, 'utf8')); } catch (_) { out = {}; }
    process.stdout.write(`${JSON.stringify(out)}\n`);
    break;
  }
  case 'session-start':
    repairGeminiHooksQuietly();
    try { require('../scripts/runtime-auto-update').scheduleLatestCheck(); } catch (_) { /* best-effort */ }
    try { maybeSpawnHostedSync(); } catch (_) { /* best-effort */ }
    try { maybeSpawnHostedPush(); } catch (_) { /* best-effort */ }
    try { maybeSpawnTeamPull(); } catch (_) { /* best-effort */ }
    try { require('../scripts/license-refresh').maybeSpawnLicenseRefresh(); } catch (_) { /* best-effort */ }
    try { if (!process.env.NODE_TEST_CONTEXT) require('../scripts/mcp-pin').scheduleSessionPinCheck({ cwd: CWD, cliPath: __filename, lines: true }); } catch (_) { /* best-effort */ }
    sessionStart();
    break;
  case 'sync-hosted':
    require(path.join(PKG_ROOT, 'scripts', 'hosted-feedback-sync')).main(process.argv.slice(3))
      .then((code) => { process.exitCode = code; });
    break;
  case 'sync':
    require(path.join(PKG_ROOT, 'scripts', 'hosted-feedback-sync')).syncCommand(process.argv.slice(3))
      .then((code) => { process.exitCode = code; });
    break;
  case 'team':
    require(path.join(PKG_ROOT, 'scripts', 'team-rules')).teamCommand(process.argv.slice(3))
      .then((code) => { process.exitCode = code; });
    break;
  case 'capture':
  case 'feedback':
    capture();
    upgradeNudge();
    break;
  case 'feedback-self-test':
  case 'dogfood':
    feedbackSelfTest();
    break;
  case 'setup-vertex':
    setupVertex(parseArgs(process.argv.slice(3))).catch((err) => {
      console.error(err && err.message ? err.message : err);
      process.exit(1);
    });
    break;
  case 'proof':
    require(path.join(PKG_ROOT, 'scripts', 'proof-report')).runProofCli(process.argv.slice(3));
    break;
  case 'stats':
    repairGeminiHooksQuietly();
    stats();
    upgradeNudge();
    break;
  case 'cfo':
  case 'revenue':
    cfo();
    break;
  case 'cost':
  case 'savings':
  case 'costs': {
    const { main: costMain } = require(path.join(PKG_ROOT, 'scripts', 'cost-cli'));
    process.exit(costMain(process.argv.slice(3)));
    // process.exit doesn't return, but keep an explicit break so the switch
    // cannot accidentally fall through to case 'billing:setup' if a future
    // refactor wraps costMain in try/finally that intercepts the exit, or
    // a test runner stubs process.exit (flagged by gitar-bot on PR #2281).
    break;
  }
  case 'brain': {
    const sub = process.argv.slice(3).find((arg) => !arg.startsWith('--'));
    if (sub && ['init', 'context', 'remember', 'check', 'cleanup', 'status'].includes(sub)) {
      brain();
    } else {
      const brainArgs = parseArgs(process.argv.slice(3));
      process.exitCode = cmdBrain(brainArgs);
    }
    break;
  }
  case 'billing:setup':
    require(path.join(PKG_ROOT, 'scripts', 'billing-setup'));
    break;
  case 'repair-github-marketplace':
    repairGithubMarketplace();
    break;
  case 'north-star':
    northStar();
    break;
  case 'summary':
    summary();
    break;
  case 'lessons':
  case 'search-lessons':
    lessons();
    break;
  case 'notes': {
    const { cli: notesCli } = require(path.join(PKG_ROOT, 'scripts', 'implementation-notes'));
    notesCli(process.argv.slice(3));
    break;
  }
  case 'lesson-drift': {
    const driftArgs = parseArgs(process.argv.slice(3));
    console.log(require(path.join(PKG_ROOT, 'scripts', 'lesson-drift')).run({ cwd: CWD, json: Boolean(driftArgs.json) }));
    break;
  }
  case 'forget':
    // Say "forget that": delete a lesson and everything built on it (scripts/lesson-forget.js). Interactive terminal only.
    require(path.join(PKG_ROOT, 'scripts', 'lesson-forget')).run(process.argv.slice(3), { cwd: CWD }).then((code) => { process.exitCode = code; });
    break;
  case 'compact':
    // Archive the old part of oversized logs under ~/.thumbgate (scripts/store-retention.js). Dry run unless --apply.
    require(path.join(PKG_ROOT, 'scripts', 'store-retention')).main(process.argv.slice(3)).then((code) => { process.exitCode = code; });
    break;
  case 'wiki':
  case 'lesson-wiki':
    // WikiSkill layers: raw thumbs -> consolidated lesson wiki -> exported Claude Code skill (scripts/lesson-wiki.js).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'lesson-wiki')).run(process.argv.slice(3), { cwd: CWD });
    break;
  case 'lesson-consolidate': {
    const consolidateArgs = parseArgs(process.argv.slice(3));
    console.log(require(path.join(PKG_ROOT, 'scripts', 'lesson-consolidate')).run({
      cwd: CWD, apply: Boolean(consolidateArgs.apply), json: Boolean(consolidateArgs.json), allProjects: Boolean(consolidateArgs['all-projects']),
    }));
    break;
  }
  case 'memory-export': {
    const exportArgs = parseArgs(process.argv.slice(3));
    try {
      console.log(require(path.join(PKG_ROOT, 'scripts', 'memory-export')).run({
        cwd: CWD, out: typeof exportArgs.out === 'string' ? exportArgs.out : undefined, json: Boolean(exportArgs.json),
      }));
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
    break;
  }
  case 'prove-blocks':
  case 'block-proofs':
    // Re-derive every recorded block from its rule with a small checker separate from the gate engine. Report only.
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'block-proofs')).main(process.argv.slice(3));
    break;
  case 'advisories': {
    // `advisories sync`: ask OSV about the versions in package-lock.json and write the local list the opt-in
    // known-bad-install check reads. The only network step; the gate itself never calls out.
    const rest = process.argv.slice(3);
    if (rest[0] !== 'sync') { console.error('Usage: thumbgate advisories sync [--lockfile package-lock.json] [--out .thumbgate/advisories.json]'); process.exitCode = 1; break; }
    require(path.join(PKG_ROOT, 'scripts', 'advisories-sync')).main(rest.slice(1)).then((code) => { process.exitCode = code; });
    break;
  }
  case 'audit-verify':
    // Walk the audit-trail hash chain; exit 1 when a line was edited, deleted or reordered.
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'audit-trail')).auditVerifyMain(process.argv.slice(3));
    break;
  case 'audit-export': {
    // One JSON line per gate decision (rule, reason, verdict, override, model, version) for a SIEM or an auditor.
    const { exportAuditLines, readAuditLog, getAuditLogPath } = require(path.join(PKG_ROOT, 'scripts', 'audit-trail'));
    const argv = process.argv.slice(3);
    const flag = (name) => { const at = argv.indexOf(name); return at !== -1 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : null; };
    const { formatExport } = require(path.join(PKG_ROOT, 'scripts', 'audit-formats'));
    const rows = exportAuditLines(readAuditLog(flag('--file') || getAuditLogPath()), { since: flag('--since'), verdict: flag('--verdict'), limit: Number(flag('--limit')) || 0 });
    try {
      // --format json (default, full rows), cef (SIEM), otlp (OpenTelemetry logs) or otlp-traces (one trace per session). The non-json formats leave out toolInput.
      const out = formatExport(rows, flag('--format') || 'json');
      if (out.length) process.stdout.write(`${out.join('\n')}\n`);
    } catch (err) { console.error(err.message); process.exitCode = 1; }
    break;
  }
  case 'why-blocked':
  case 'why':
    // Explain the newest block as a checkable trace; --verify re-checks a saved receipt. Report only.
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'block-proofs')).whyMain(process.argv.slice(3));
    break;
  case 'lesson-goldfish':
  case 'goldfish': {
    const goldfishArgs = parseArgs(process.argv.slice(3));
    if (goldfishArgs['fresh-model']) {
      // Opt-in: a zero-context model reads each lesson. Dry run unless --send; report only.
      require(path.join(PKG_ROOT, 'scripts', 'lesson-goldfish')).runFreshModel({
        cwd: CWD, json: Boolean(goldfishArgs.json), all: Boolean(goldfishArgs.all),
        allProjects: Boolean(goldfishArgs['all-projects']), send: Boolean(goldfishArgs.send), args: goldfishArgs,
      }).then((out) => console.log(out), (err) => { console.error(err && err.message ? err.message : err); process.exitCode = 1; });
      break;
    }
    console.log(require(path.join(PKG_ROOT, 'scripts', 'lesson-goldfish')).run({
      cwd: CWD, json: Boolean(goldfishArgs.json), all: Boolean(goldfishArgs.all),
      allProjects: Boolean(goldfishArgs['all-projects']),
    }));
    break;
  }
  case 'log':
  case 'raw-log': {
    // Query the raw thumbs, lessons and gate-decision logs (describe, search, read, read-only SQL): scripts/raw-log.js.
    const { code, out } = require(path.join(PKG_ROOT, 'scripts', 'raw-log')).run(process.argv.slice(3), { cwd: CWD });
    console.log(out);
    process.exitCode = code;
    break;
  }
  case 'linear': {
    // Linear "Work on issue" > Custom script: open an issue in the agent with matching lessons (scripts/linear-coding-tool.js).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'linear-coding-tool')).cli(process.argv.slice(3));
    break;
  }
  case 'sessions':
  case 'session-search': {
    console.log(require(path.join(PKG_ROOT, 'scripts', 'session-search')).run({ argv: process.argv.slice(3), cwd: CWD }));
    break;
  }
  case 'lesson-health':
  case 'stale': {
    const { initDB } = require(path.join(PKG_ROOT, 'scripts', 'lesson-db'));
    const { stalenessReport, autoArchive } = require(path.join(PKG_ROOT, 'scripts', 'lesson-rotation'));
    const staleArgs = parseArgs(process.argv.slice(3));
    const db = initDB();
    if (staleArgs.archive) {
      const result = autoArchive(db);
      console.log(`\n✅ Auto-archived ${result.archived} stale lessons (>90 days inactive)\n`);
    } else {
      const report = stalenessReport(db);
      console.log(`\nLesson Health Report`);
      console.log('─'.repeat(50));
      console.log(`  Total active : ${report.total}`);
      console.log(`  Healthy      : ${report.healthy}`);
      console.log(`  Stale (>60d) : ${report.stale.length}`);
      console.log(`  Archivable   : ${report.archivable.length}`);
      if (report.stale.length > 0) {
        console.log(`\n  Stale lessons:`);
        for (const l of report.stale.slice(0, 10)) {
          console.log(`    ${l.id.slice(0, 8)}... ${l.daysSinceActive}d inactive, ${l.triggerCount} triggers — ${l.context}`);
        }
        if (report.stale.length > 10) console.log(`    ... and ${report.stale.length - 10} more`);
      }
      if (report.archivable.length > 0) {
        console.log(`\n  Run with --archive to auto-archive ${report.archivable.length} lessons >90 days inactive.`);
      }
      console.log('');
    }
    db.close();
    break;
  }
  case 'lesson-review': {
    const { isProTier: isProForReview } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    if (!isProForReview(null)) {
      process.stderr.write(`\n  🔒 Lesson Review requires Pro (${PRO_PRICE_LABEL}).\n` +
        `     Review stale lessons and decide what to keep, archive, or promote.\n` +
        `     Upgrade: ${PRO_CHECKOUT_URL}\n\n`);
      process.exit(1);
    }
    const { initDB: initDBReview } = require(path.join(PKG_ROOT, 'scripts', 'lesson-db'));
    const { findStaleLessons } = require(path.join(PKG_ROOT, 'scripts', 'lesson-rotation'));
    const reviewDb = initDBReview();
    const stale = findStaleLessons(reviewDb);
    if (stale.length === 0) {
      console.log('\n✅ No stale lessons. All lessons are active and healthy.\n');
    } else {
      console.log(`\n📋 Lesson Review — ${stale.length} stale lessons\n`);
      for (const l of stale) {
        const ageDays = Math.round((Date.now() - new Date(l.last_triggered || l.timestamp).getTime()) / 86400000);
        console.log(`  [${l.importance || 'medium'}] ${l.id.slice(0, 12)}  ${ageDays}d inactive`);
        console.log(`    ${(l.context || l.whatToChange || '').slice(0, 100)}`);
        console.log('');
      }
      console.log(`  Run "thumbgate stale --archive" to archive all ${stale.length} stale lessons.\n`);
    }
    reviewDb.close();
    break;
  }
  case 'model-fit':
    modelFit();
    break;
  case 'gemini-embedding-plan':
  case 'embedding-plan':
    geminiEmbeddingPlan();
    break;
  case 'agent-design-governance':
  case 'agent-architecture':
  case 'agent-governance-plan':
    agentDesignGovernance();
    break;
  case 'proactive-agent-eval-guardrails':
  case 'pare-guardrails':
  case 'proactive-agent-guardrails':
    proactiveAgentEvalGuardrails();
    break;
  case 'reward-hacking-guardrails':
  case 'proxy-reward-guardrails':
  case 'reward-guardrails':
    rewardHackingGuardrails();
    break;
  case 'oss-pr-opportunity-scout':
  case 'github-pr-scout':
  case 'upstream-pr-scout':
    ossPrOpportunityScout();
    break;
  case 'chatgpt-ads-readiness-pack':
  case 'chatgpt-ads-plan':
  case 'ai-ads-plan':
    chatgptAdsReadinessPack();
    break;
  case 'model-candidates':
  case 'managed-models':
    modelCandidatesCmd();
    break;
  case 'bench':
  case 'benchmark':
    benchCmd();
    break;
  case 'upstream-contributions':
  case 'upstream-contribution-engine':
  case 'upstream-prs':
  case 'oss-pr-opportunities':
    upstreamContributions();
    break;
  case 'risk':
    risk();
    break;
  case 'doctor': {
    const {
      generateAgentReadinessReport,
      reportToText,
    } = require(path.join(PKG_ROOT, 'scripts', 'agent-readiness'));
    const { wiringReport, formatReport, applyFix } = require(path.join(PKG_ROOT, 'scripts', 'mcp-wiring-doctor'));
    const args = parseArgs(process.argv.slice(3));
    const wantStandalonePrecision = args.precision === true || args.precision === 'true';
    const disablePrecisionFlag = args['no-precision'] === true || args['no-precision'] === 'true' || args.precision === false || args.precision === 'false';
    if (wantStandalonePrecision) {
      const { runPrecisionProbeSync, formatPrecisionSummary, formatProofTable } = require(path.join(PKG_ROOT, 'scripts', 'gate-precision-probe'));
      const precision = runPrecisionProbeSync({ pkgRoot: PKG_ROOT });
      if (args.json) console.log(JSON.stringify(precision, null, 2));
      else if (args.table) process.stdout.write(`${formatPrecisionSummary(precision)}\n${formatProofTable(precision)}`);
      else process.stdout.write(formatPrecisionSummary(precision));
      process.exitCode = precision.ok ? 0 : 1;
      break;
    }
    // `doctor --disk` prints the ~/.thumbgate footprint; `--clean` removes stale desktop bundles and runtime.prev (only
    // while the active runtime passes its health check), and `--dry-run` previews that without removing anything.
    if (args.disk || args.clean || args['dry-run']) {
      const diskHygiene = require(path.join(PKG_ROOT, 'scripts', 'disk-hygiene'));
      const disk = diskHygiene.diskReport();
      if (!args.clean && !args['dry-run']) {
        console.log(args.json ? JSON.stringify({ disk }, null, 2) : diskHygiene.formatDiskReport(disk));
        process.exit(0);
      }
      const clean = diskHygiene.cleanDisk({
        dryRun: Boolean(args['dry-run']),
        packageVersion: require(path.join(PKG_ROOT, 'package.json')).version,
      });
      console.log(args.json ? JSON.stringify({ disk, clean }, null, 2) : `${diskHygiene.formatDiskReport(disk)}\n${diskHygiene.formatCleanResult(clean)}`);
      process.exit(clean.errors.length ? 1 : 0);
    }
    // `doctor --fire-test` runs each registered hook on a canary call and checks it denies (scripts/fire-test-probe.js).
    if (args['fire-test']) {
      const { fireTest, formatFireTest } = require(path.join(PKG_ROOT, 'scripts', 'fire-test-probe'));
      const fired = fireTest(CWD);
      console.log(args.json ? JSON.stringify(fired, null, 2) : formatFireTest(fired));
      process.exit(fired.verdict === 'firing' ? 0 : 1);
    }
    // `doctor --fix` adds the ThumbGate server to this folder's .mcp.json (other servers are kept).
    if (args.fix) {
      try {
        const before = wiringReport(CWD);
        // stderr, so `doctor --fix --json` stays parseable.
        if (!before.mcp.thumbgateInProjectMcp) process.stderr.write(`Fixed: added thumbgate to ${applyFix(CWD).wrote}\n`);
      } catch (err) { process.stderr.write(`Could not add thumbgate to .mcp.json: ${err.message}\n`); }
    }
    const report = generateAgentReadinessReport({ projectRoot: CWD });
    const wiring = wiringReport(CWD);
    let holds = { holdsOff: false, holds: [] };
    try {
      const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      holds = require(path.join(PKG_ROOT, 'scripts', 'send-gate')).listHolds({ feedbackDir: resolveFeedbackDir({ cwd: CWD }) });
    } catch { /* holds are extra information; doctor still reports the rest */ }
    let coexistence = null;
    try {
      coexistence = require(path.join(PKG_ROOT, 'scripts', 'hook-coexistence-doctor')).coexistenceReport(CWD);
    } catch { /* coexistence is advisory; doctor still reports the rest */ }
    let autoMode = null;
    try {
      autoMode = require(path.join(PKG_ROOT, 'scripts', 'auto-mode-doctor')).autoModeReport(CWD);
    } catch { /* auto-mode fit is advisory; doctor still reports the rest */ }
    let runtime = null;
    try {
      runtime = require(path.join(PKG_ROOT, 'scripts', 'runtime-copies')).runtimeReport({ ownVersion: require(path.join(PKG_ROOT, 'package.json')).version });
    } catch { /* copies are advisory; doctor still reports the rest */ }
    let duplicateMcp = [];
    let statusLineInfo = null;
    try {
      const dd = require(path.join(PKG_ROOT, 'scripts', 'plugin-dedupe'));
      if (dd.pluginInstalled()) {
        duplicateMcp = dd.findDuplicateMcpServers({ projectDir: CWD }).map(({ displayFile, entries }) => ({
          file: displayFile,
          entries,
        }));
      }
      const sl = dd.inspectStatusLine();
      statusLineInfo = { status: sl.status, file: sl.file };
    } catch { /* advisory */ }
    let contextBudget = null;
    try {
      contextBudget = require(path.join(PKG_ROOT, 'scripts', 'context-budget')).budgetSummary();
    } catch { /* advisory */ }
    let disk = null;
    try {
      disk = require(path.join(PKG_ROOT, 'scripts', 'disk-hygiene')).diskReport();
    } catch { /* advisory */ }
    let storeSize = null;
    try {
      const { resolveFeedbackDir: storeDirFor, storeSizeReport } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
      storeSize = storeSizeReport(storeDirFor({ cwd: CWD }));
    } catch (_) { /* a size check never stops doctor */ }
    let gatePrecision = null;
    let formatPrecisionSummaryFn = null;
    try {
      const probeMod = require(path.join(PKG_ROOT, 'scripts', 'gate-precision-probe'));
      formatPrecisionSummaryFn = probeMod.formatPrecisionSummary;
      if (disablePrecisionFlag) gatePrecision = { skipped: true, reason: 'flag' };
      else if (process.env.THUMBGATE_DOCTOR_NO_PRECISION === '1') gatePrecision = { skipped: true, reason: 'env' };
      else gatePrecision = probeMod.runPrecisionProbeSync({ pkgRoot: PKG_ROOT });
    } catch (err) {
      gatePrecision = { ok: false, total: 0, safeCount: 0, dangerousCount: 0, passed: 0, falsePositives: 0, falseNegatives: 0, errors: 1, precision: null, recall: null, suitePath: 'config/gate-precision-probes.json', error: err && err.message ? err.message : 'precision probe failed', failures: [] };
    }
    if (args.json) {
      // `runtime` is the readiness report's own key (isolation mode); the installed copies go under `installs`.
      console.log(JSON.stringify({ ...report, wiring, holds, coexistence, autoMode, installs: runtime, duplicateMcp, statusLine: statusLineInfo, contextBudget, disk, storeSize, gatePrecision }, null, 2));
    } else {
      process.stdout.write(reportToText(report));
      // Over 500 MB the ~/.thumbgate breakdown shows unasked (`doctor --disk` shows it at any size).
      if (disk && disk.overThreshold) process.stdout.write(`\n${require(path.join(PKG_ROOT, 'scripts', 'disk-hygiene')).formatDiskReport(disk)}\n`);
      if (contextBudget) {
        if (contextBudget.enabled) {
          process.stdout.write(`\nInjection budget: per-call ${contextBudget.perCallChars} chars, per-session ${contextBudget.perSessionChars} chars (${contextBudget.activeSessions} active session(s), ${contextBudget.totalChargedChars}/${contextBudget.totalOfferedChars} chars charged/offered, ${contextBudget.totalDroppedLines} duplicate/over-cap lines dropped)\n`);
        } else {
          process.stdout.write('\nInjection budget: OFF (THUMBGATE_CONTEXT_BUDGET=off)\n');
        }
      }
      if (runtime) process.stdout.write(`\n${require(path.join(PKG_ROOT, 'scripts', 'runtime-copies')).formatRuntimeReport(runtime)}\n`);
      if (statusLineInfo) {
        if (statusLineInfo.status === 'thumbgate') {
          process.stdout.write(`\nStatus line: configured (${statusLineInfo.file})\n`);
        } else if (statusLineInfo.status === 'custom') {
          process.stdout.write(`\nStatus line: custom (${statusLineInfo.file}, preserved)\n`);
        } else if (statusLineInfo.status === 'missing') {
          process.stdout.write('\nStatus line: missing (restart Claude Code with the ThumbGate plugin or run `thumbgate init` to enable 👍/👎 counts + Dashboard link)\n');
        }
      }
      if (duplicateMcp.length > 0) {
        process.stdout.write('\nDuplicate MCP configuration:\n');
        for (const item of duplicateMcp) {
          for (const e of item.entries) {
            process.stdout.write(`  - plugin:thumbgate:thumbgate is configured alongside standalone mcpServers.${e.key} (${e.scope}, ${e.transport}) in ${item.file}.\n`);
          }
        }
        process.stdout.write('  Configured duplicate entries can load ThumbGate tools twice (possibly from two versions). Remove the standalone entry: `claude mcp remove thumbgate` or `thumbgate migrate-to-plugin`.\n');
      }
      process.stdout.write(`\n${formatReport(wiring)}\n`);
      if (coexistence) {
        process.stdout.write(`\n${require(path.join(PKG_ROOT, 'scripts', 'hook-coexistence-doctor')).formatCoexistence(coexistence)}\n`);
      }
      if (autoMode) {
        process.stdout.write(`\n${require(path.join(PKG_ROOT, 'scripts', 'auto-mode-doctor')).formatAutoMode(autoMode)}\n`);
      }
      process.stdout.write(`\n${require(path.join(PKG_ROOT, 'scripts', 'send-gate')).formatHolds(holds)}\n`);
      if (storeSize && storeSize.note) process.stdout.write(`\n${storeSize.note}\n`);
      if (gatePrecision && !gatePrecision.skipped && formatPrecisionSummaryFn) {
        process.stdout.write(`\n${formatPrecisionSummaryFn(gatePrecision)}`);
      }
      try {
        const gs = require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).loadStats();
        // Only gates that triggered are counted (an ordinary allowed action is not), so zero does not prove the hooks are idle.
        const triggered = (gs.blocked || 0) + (gs.warned || 0) + (gs.passed || 0) + (gs.pendingApproval || 0) + (gs.logged || 0);
        process.stdout.write(triggered > 0
          ? `\nGates triggered on this machine: ${triggered} (${gs.blocked || 0} blocked, ${gs.warned || 0} warned, ${gs.pendingApproval || 0} awaiting approval, ${gs.logged || 0} logged, ${gs.passed || 0} other). Counted locally; nothing is sent.\n`
          : '\nGates triggered on this machine: 0 (allowed actions are not counted). To confirm the hooks fire, run `thumbgate doctor --fire-test`.\n');
      } catch { /* a local count never stops doctor */ }
      // A status line pointing at a deleted ThumbGate script renders nothing; init repoints it.
      try {
        const { statusLineScriptMissing, thumbgateVersionForCommand } = require(path.join(PKG_ROOT, 'scripts', 'auto-wire-hooks'));
        const claudeDir = path.join(process.env.HOME || require('os').homedir(), '.claude');
        const ownVersion = require(path.join(PKG_ROOT, 'package.json')).version;
        for (const file of ['settings.local.json', 'settings.json']) {
          let settings = null;
          try { settings = JSON.parse(fs.readFileSync(path.join(claudeDir, file), 'utf8')); } catch (_) { continue; }
          const cmd = (settings.statusLine || {}).command;
          if (cmd && /thumbgate/i.test(cmd) && statusLineScriptMissing(cmd)) {
            process.stdout.write(`\nStatus line: ~/.claude/${file} runs a ThumbGate script that no longer exists (${cmd}). Run \`thumbgate init\` to repoint it.\n`);
          }
          // The status line and hooks must run the same install as this CLI, or they disagree on version and project.
          const hookCmds = Object.values(settings.hooks || {}).flat().flatMap((entry) => (entry && entry.hooks) || []).map((h) => h && h.command);
          const split = [['status line', cmd], ...hookCmds.map((c) => ['hook', c])]
            .filter(([, c]) => c && /thumbgate/i.test(c))
            .map(([kind, c]) => [kind, thumbgateVersionForCommand(c)])
            .filter(([, v]) => v && v !== ownVersion);
          for (const [kind, version] of new Map(split.map(([k, v]) => [`${k} ${v}`, [k, v]])).values()) {
            process.stdout.write(`\nVersion split: ~/.claude/${file} ${kind} runs ThumbGate ${version}, this CLI is ${ownVersion}. Run \`thumbgate init\` so both use one install.\n`);
          }
        }
      } catch (_) { /* advisory */ }
    }
    const precisionReady = !gatePrecision || gatePrecision.skipped || gatePrecision.ok === true;
    const ready = report.overallStatus === 'ready' && wiring.overall !== 'error' && precisionReady;
    // Quick-start funnel: init (cli_init) to a doctor that passes. Detached, because exit follows.
    try { require('../scripts/cli-telemetry').trackEventDetached(ready ? 'cli_doctor_pass' : 'cli_doctor_fail', { command: 'doctor' }); } catch (_) { /* best-effort */ }
    process.exit(ready ? 0 : 1);
    break;
  }
  case 'compass':
  case 'pipeline':
  case 'pipeline-compass': {
    const { getPipelineCompass, formatPipelineCompass } = require(path.join(PKG_ROOT, 'src', 'pipeline-compass'));
    const args = parseArgs(process.argv.slice(3));
    const report = getPipelineCompass({ projectRoot: CWD });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatPipelineCompass(report));
    process.exit(report.ready ? 0 : 1);
    break;
  }
  case 'writeguard':
  case 'mcp-writeguard': {
    const { main } = require(path.join(PKG_ROOT, 'scripts', 'mcp-writeguard'));
    main();
    break;
  }
  case 'latency':
  case 'latency-budget': {
    const { main } = require(path.join(PKG_ROOT, 'scripts', 'latency-budget'));
    main();
    break;
  }
  case 'wiring-doctor':
  case 'mcp-wiring-doctor': {
    const { wiringReport, formatReport, applyFix } = require(path.join(PKG_ROOT, 'scripts', 'mcp-wiring-doctor'));
    const args = parseArgs(process.argv.slice(3));
    if (args.fix) applyFix(CWD);
    const wiring = wiringReport(CWD);
    if (args.json) console.log(JSON.stringify(wiring, null, 2));
    else console.log(formatReport(wiring));
    process.exit(wiring.overall === 'error' ? 2 : wiring.overall === 'warning' ? 1 : 0);
    break;
  }
  case 'security-central':
  case 'security:central':
  case 'agent-security-central': {
    const {
      buildSecurityCentralReport,
      formatSecurityCentralReport,
    } = require(path.join(PKG_ROOT, 'scripts', 'agent-security-central'));
    const args = parseArgs(process.argv.slice(3));
    const report = buildSecurityCentralReport({ projectRoot: CWD });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatSecurityCentralReport(report));
    process.exit(report.posture.band === 'critical' ? 2 : report.posture.band === 'at_risk' ? 1 : 0);
    break;
  }
  case 'export-dpo':
  case 'dpo':
    exportDpo();
    break;
  case 'export-databricks':
  case 'databricks':
    exportDatabricks();
    break;
  case 'obsidian-export':
    obsidianExport();
    break;
  case 'import-doc':
  case 'import-document':
    importDoc();
    break;
  case 'rules':
    rules();
    break;
  case 'export-rules':
  case 'cloud-rules':
    exportRulesCmd();
    break;
  case 'share-rules':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'rule-share')).shareRulesCommand(process.argv.slice(3), { cwd: CWD });
    break;
  case 'rule-audit':
    ruleAuditCmd();
    break;
  case 'nemotron':
    nemotronCmd();
    break;
  case 'cloud-setup':
  case 'cloud':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'cloud-setup')).main(process.argv.slice(3));
    break;
  case 'scorecard':
  case 'proof':
    // The 9-bar, 100-point proof that ThumbGate prevents repeat mistakes (scripts/proof-scorecard.js).
    require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).main(process.argv.slice(3));
    break;
  case 'risk-register':
  case 'tolerance':
    // Mistake classes over the declared risk tolerance without a blocking check (scripts/risk-register.js).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'risk-register')).main(process.argv.slice(3));
    break;
  case 'foresight':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'passive-learn')).main(process.argv.slice(3));
    break;
  case 'improve':
  case 'self-improve':
    require(path.join(PKG_ROOT, 'scripts', 'self-improve')).improveCmd(process.argv.slice(3));
    break;
  case 'evolve':
  case 'rl-evolve':
    require(path.join(PKG_ROOT, 'scripts', 'evolution-loop')).evolveCmd(process.argv.slice(3));
    break;
  case 'review':
  case 'session-review':
    require(path.join(PKG_ROOT, 'scripts', 'session-review')).reviewCmd(process.argv.slice(3));
    break;
  case 'verify-stop':
    // Stop hook: run the project's verify command and send failures back to the agent (opt-in, .thumbgate/verify.json).
    require(path.join(PKG_ROOT, 'scripts', 'verify-stop')).main();
    break;
  case 'ralph':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'ralph-init')).runCli(process.argv.slice(3));
    break;
  case 'receipts':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'action-receipts')).runReceiptsCli(process.argv.slice(3));
    break;
  case 'rule-test':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'rule-mutation')).runCli(process.argv.slice(3));
    break;
  case 'sdk-bridge':
    // Stdin/stdout hook bridge for Claude Agent SDK apps not written in JavaScript (adapters/claude-agent-sdk).
    require(path.join(PKG_ROOT, 'adapters', 'claude-agent-sdk', 'bridge')).main();
    break;
  case 'context-packs':
    contextPacks();
    break;
  case 'harness-audit':
  case 'harness':
    harnessAudit();
    break;
  case 'native-messaging-audit':
  case 'bridge-audit':
    nativeMessagingAudit();
    break;
  case 'code-graph-guardrails':
  case 'knowledge-graph-guardrails':
  case 'graph-guardrails':
    codeGraphGuardrails();
    break;
  case 'proxy-pointer-rag-guardrails':
  case 'document-rag-guardrails':
  case 'multimodal-rag-guardrails':
    proxyPointerRagGuardrails();
    break;
  case 'rag-precision-guardrails':
  case 'retrieval-precision-guardrails':
  case 'agentic-rag-guardrails':
    ragPrecisionGuardrails();
    break;
  case 'ai-engineering-stack-guardrails':
  case 'ai-stack-guardrails':
  case 'internal-ai-stack-guardrails':
  case 'llm-wiki-guardrails':
    aiEngineeringStackGuardrails();
    break;
  case 'ai-inventory':
  case 'ai-component-inventory':
  case 'ml-bom':
  case 'mlbom':
    aiInventory();
    break;
  case 'crypto-inventory':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'crypto-inventory')).main(process.argv.slice(3));
    break;
  case 'third-author':
  case 'third-author-governance':
  case 'earnie-audit':
  case 'explain':
    require(path.join(PKG_ROOT, 'scripts', 'third-author-cli')).main();
    break;
  case 'embeddinggemma':
  case 'embeddinggemma-2':
  case 'embedding-gemma':
    {
      const { runEmbeddingGemmaDoctor } = require(path.join(PKG_ROOT, 'scripts', 'embeddinggemma-adapter'));
      const isJson = process.argv.includes('--json');
      const results = runEmbeddingGemmaDoctor();
      if (results && results.status === 'fail') {
        process.exitCode = 1;
      }
      if (isJson) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        console.log('\n============================================================');
        console.log(' ThumbGate: Google DeepMind EmbeddingGemma 2 Architecture');
        console.log('============================================================');
        console.log(`Model:           ${results.model} (${results.backbone})`);
        console.log(`Native Dim:      ${results.nativeDimension}d (MRL Tiers: ${results.mrlTiers.join(', ')}d)`);
        console.log(`Fast-Gate Dim:   ${results.fastGateDimension}d (<0.5ms CPU budget)`);
        console.log(`Context Window:  ${results.contextTokens} tokens (~32KB chars)`);
        console.log('------------------------------------------------------------');
        console.log('Verification Checks:');
        for (const chk of results.checks) {
          console.log(`  • [${chk.status.toUpperCase()}] ${chk.name}`);
        }
        console.log('------------------------------------------------------------');
        console.log(`Overall Status:  ${results.status.toUpperCase()}`);
        console.log('============================================================\n');
      }
    }
    break;
  case 'deepseek-v4-runtime-guardrails':
  case 'deepseek-runtime-guardrails':
  case 'sparse-attention-runtime-guardrails':
    deepseekV4RuntimeGuardrails();
    break;
  case 'armor-compile': {
    const { compileThumbGateToArmorPlugin } = require(path.join(PKG_ROOT, 'scripts', 'openrouter-armor-partnership-diode'));
    const plugin = compileThumbGateToArmorPlugin({
      trustedRepo: 'github.com/IgorGanapolsky/ThumbGate',
      currentBranch: 'main',
      isProtectedBranch: true,
    });
    const args = parseArgs(process.argv.slice(3));
    if (args.json) {
      console.log(JSON.stringify(plugin, null, 2));
    } else {
      console.log(JSON.stringify(plugin.classifier_context, null, 2));
    }
    break;
  }
  case 'profound-aeo': {
    const { computeAeoVisibilityMatrix } = require(path.join(PKG_ROOT, 'scripts', 'profound-aeo-citation-engine'));
    const matrix = computeAeoVisibilityMatrix();
    const args = parseArgs(process.argv.slice(3));
    if (args.json) {
      console.log(JSON.stringify(matrix, null, 2));
    } else {
      console.log(JSON.stringify(matrix, null, 2));
    }
    break;
  }
  case 'nvidia-specdecode-al-doctor':
  case 'specdecode-al-doctor':
  case 'speculative-decoding-al-doctor':
  case 'nvidia-speculative-decoding-doctor':
    nvidiaSpecDecodeAlDoctor();
    break;
  case 'package-manager-honesty-doctor':
  case 'pm-honesty-doctor':
  case 'pnpm12-honesty-doctor':
  case 'lockfile-ci-parity-doctor':
    packageManagerHonestyDoctor();
    break;
  case 'openui-catalog-compose-honesty':
  case 'openui-honesty-doctor':
  case 'catalog-compose-honesty':
  case 'repair-before-compose-claim':
    openuiCatalogComposeHonestyDoctor();
    break;
  case 'allowlist-bridge-honesty':
  case 'gitlab-sandbox-allowlist':
  case 'allowlist-not-trust':
  case 'trust-handoff-honesty':
    allowlistBridgeHonestyDoctor();
    break;
  case 'agent-context-artifact':
  case 'wisdom-context-artifact':
  case 'context-artifact':
    agentContextArtifact();
    break;
  case 'session-export-gate':
  case 'bolt-forge-opt-in':
  case 'forge-export-gate':
    sessionExportGate();
    break;
  case 'coverage-gap':
  case 'vs-coverage-gap':
  case 'coverage-gap-honesty':
    coverageGap();
    break;
  case 'jit-harness-compose':
  case 'jit-compose':
  case 'jit-harness':
  case 'harness-compose':
    jitHarnessCompose();
    break;
  case 'fiddler-control-plane-honesty':
  case 'fiddler-honesty':
  case 'control-plane-honesty':
  case 'fiddler-control-plane':
    fiddlerControlPlaneHonesty();
    break;
  case 'cobble-hot-store-split':
  case 'cobble-hot-store':
  case 'cobbledb-split':
  case 'hot-store-split':
    cobbleHotStoreSplit();
    break;
  case 'token-shunt-honesty':
  case 'token-shunt':
  case 'shunt-honesty':
    tokenShuntHonesty();
    break;
  case 'board-loop':
  case 'thumbgate-board-loop':
  case 'pr-issue-loop':
    thumbgateBoardLoop();
    break;
  case 'colab-compute-honesty':
  case 'colab-honesty':
  case 'compute-unit-honesty':
    colabComputeHonestyDoctor();
    break;
  case 'omp-coordination-honesty':
  case 'omp-coordination':
  case 'omp-honesty':
    ompCoordinationHonestyDoctor();
    break;
  case 'saas-moat-honesty':
  case 'saas-moats':
  case 'moat-honesty':
    saasMoatHonestyDoctor();
    break;
  case 'claude-routines-honesty':
  case 'routines-honesty':
  case 'workspace-routines':
    claudeRoutinesHonestyDoctor();
    break;
  case 'herdr-civilization-honesty':
  case 'herdr-honesty':
  case 'herdr-civilization':
    herdrCivilizationHonestyDoctor();
    break;
  case 'strands-decider-honesty':
  case 'strands-decider':
  case 'decider-honesty':
    strandsDeciderHonestyDoctor();
    break;
  case 'launchvideo-honesty':
  case 'launchvideo':
  case 'shipvideo-honesty':
    launchVideoHonestyDoctor();
    break;
  case 'torchtpu-honesty':
  case 'torchtpu':
  case 'torch-tpu-honesty':
    torchTpuHonestyDoctor();
    break;
  case 'fairstress-honesty':
  case 'fairstress':
  case 'ai2-fairstress':
    fairStressHonestyDoctor();
    break;
  case 'granite-switch-honesty':
  case 'granite-switch':
    graniteSwitchHonestyDoctor();
    break;
  case 'ml-intern-honesty':
  case 'ml-intern':
    mlInternHonestyDoctor();
    break;
  case 'pytorchcon-2026-honesty':
  case 'memt-honesty':
  case 'deepinfer-honesty':
  case 'llmd-honesty':
    pytorchCon2026HonestyDoctor();
    break;
  case 'devin-fusion-honesty':
  case 'devin-fusion':
  case 'sidekick-routing-honesty':
    devinFusionHonestyDoctor();
    break;
  case 'harness-ceiling':
  case 'harness-ceiling-doctor':
    harnessCeilingDoctor();
    break;
  case 'decisive-step':
  case 'decisive-step-doctor':
  case 'nvidia-decisive-step':
    decisiveStepDoctor();
    break;
  case 'llm-obs-honesty':
  case 'datadog-llm-obs':
  case 'llm-observability-honesty':
    llmObsHonesty();
    break;
  case 'meko-datapack-honesty':
  case 'meko-datapack':
  case 'meko-honesty':
    mekoDatapackHonesty();
    break;
  case 'mintlify-knowledge-honesty':
  case 'mintlify-knowledge':
  case 'mintlify-state-of-knowledge':
    mintlifyKnowledgeHonesty();
    break;
  case 'siren-mcp-governance':
  case 'siren-governance':
  case 'siren-mcp':
    sirenMcpGovernance();
    break;
  case 'ci-gha-buildkite-patterns':
  case 'ci-buildkite-patterns':
  case 'gha-buildkite-honesty':
  case 'first-fail-gha':
    ciGhaBuildkitePatternsDoctor();
    break;
  case 'deeppattern-discipline-honesty':
  case 'deeppattern-honesty':
  case 'layer-check-honesty':
  case 'evidence-closeout-honesty':
  case 'aqg-de-honesty':
    deeppatternDisciplineHonestyDoctor();
    break;
  case 'salt-code-policy-honesty':
  case 'salt-code-honesty':
  case 'salt-code':
  case 'saltcode':
    saltCodePolicyHonestyDoctor();
    break;
  case 'infoq-architect-honesty':
  case 'infoq-architects':
  case 'architect-honesty':
    infoqArchitectHonesty();
    break;
  case 'qwenwork-policy-group':
    qwenworkPolicyGroup();
    break;
  case 'workspace-search-route':
  case 'zg-search-route':
  case 'zvec-grep-route':
  case 'search-route':
    workspaceSearchRoute().catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exitCode = 1;
    });
    break;
  case 'intent-governed-execution':
  case 'governed-intent':
  case 'cyberstrike-governed':
  case 'intent-govern':
    intentGovernedExecution();
    break;
  case 'long-running-agent-context-guardrails':
  case 'agent-context-guardrails':
  case 'slack-context-guardrails':
    longRunningAgentContextGuardrails();
    break;
  case 'reasoning-efficiency-guardrails':
  case 'sas-guardrails':
  case 'reasoning-compression-guardrails':
    reasoningEfficiencyGuardrails();
    break;
  case 'background-governance':
  case 'background-agent-governance':
  case 'agent-governance':
    backgroundGovernance();
    break;
  case 'optimize':
    optimize();
    break;
  case 'force-gate': {
    const context = process.argv.slice(3).find(a => !a.startsWith('--'));
    if (!context) {
      console.error('Error: context string is required for force-gate');
      process.exit(1);
    }
    const { forcePromote } = require('../scripts/auto-promote-gates');
    const result = forcePromote(context, 'block');
    console.log(`✅ Forced block gate created: ${result.gateId}`);
    console.log(`Total auto-promoted gates: ${result.totalGates}`);
    break;
  }
  case 'meta-agent': {
    const metaArgs = parseArgs(process.argv.slice(3));
    if (metaArgs.status) {
      const { getMetaAgentStatus } = require(path.join(PKG_ROOT, 'scripts', 'meta-agent-loop'));
      const status = getMetaAgentStatus();
      if (!status) {
        console.log('No meta-agent runs recorded yet. Run: thumbgate meta-agent');
      } else {
        console.log(JSON.stringify(status, null, 2));
      }
    } else {
      const { runMetaAgentLoop } = require(path.join(PKG_ROOT, 'scripts', 'meta-agent-loop'));
      runMetaAgentLoop({ dryRun: Boolean(metaArgs['dry-run']), verbose: true })
        .then((manifest) => {
          console.log(`\nMeta-agent run complete.`);
          console.log(`  Promoted : ${manifest.promotedCount} rule(s)`);
          console.log(`  Reverted : ${manifest.revertedCount} candidate(s)`);
          if (manifest.dryRun) console.log('  [DRY RUN] No rules written.');
        })
        .catch((err) => {
          console.error('Meta-agent failed:', err.message);
          process.exit(1);
        });
    }
    break;
  }
  case 'self-heal':
    selfHeal();
    break;
  case 'workflow':
  case 'swarm': {
    const args = parseArgs(process.argv.slice(3));
    let objective = args.objective;
    if (!objective) {
      const firstPositional = process.argv.slice(3).find((a, idx, arr) => {
        if (a.startsWith('--')) return false;
        const prev = arr[idx - 1];
        if (prev && prev.startsWith('--') && !prev.includes('=')) return false;
        return true;
      });
      if (firstPositional) objective = firstPositional;
    }
    if (!objective) {
      console.error('Error: objective is required. Run with --objective="your objective" or provide it as a positional argument.');
      process.exit(1);
    }
    const { executeWorkflow } = require(path.join(PKG_ROOT, 'scripts', 'parallel-workflow-orchestrator'));
    const concurrency = args.concurrency ? Number(args.concurrency) : undefined;
    const timeoutMs = args.timeoutMs ? Number(args.timeoutMs) : undefined;
    executeWorkflow(objective, { concurrency, timeoutMs, cwd: CWD })
      .then((res) => {
        if (args.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`\n✅ Parallel workflow execution complete.`);
          console.log(`  Workflow ID: ${res.workflowId}`);
          console.log(`  Objective  : ${res.objective}`);
          console.log(`  Duration   : ${(res.durationMs / 1000).toFixed(2)}s`);
          console.log(`  Report Path: ${res.reportPath}`);
          console.log(`\nReport Summary:\n`);
          console.log(fs.readFileSync(res.reportPath, 'utf8'));
        }
        process.exit(0);
      })
      .catch((err) => {
        console.error('Workflow execution failed:', err.message);
        process.exit(1);
      });
    break;
  }
  case 'trial': {
    // Show trial status — connects the 4K monthly npm installers to checkout
    const { isProTier, isInTrialPeriod, trialDaysRemaining, getInstallAgeDays } = require(path.join(PKG_ROOT, 'scripts', 'rate-limiter'));
    const ageDays = getInstallAgeDays();
    const inTrial = isInTrialPeriod();
    const remaining = trialDaysRemaining();
    const isPro = isProTier();
    console.log('');
    console.log('  ThumbGate Pro Trial');
    console.log('  ──────────────────');
    if (isPro && !inTrial) {
      console.log('  Status: ✅ Pro (active license or API key)');
    } else if (inTrial) {
      const expiryDate = new Date(Date.now() + remaining * 86400000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      console.log(`  Status: 🎁 Active (${remaining} day${remaining === 1 ? '' : 's'} remaining)`);
      console.log(`  Expires: ${expiryDate}`);
      console.log('');
      console.log('  All Pro features unlocked:');
      console.log('    • Unlimited prevention rules (free tier: 5)');
      console.log('    • Recall, lesson search, DPO export');
      console.log('    • Cross-machine sync via API key');
    } else {
      console.log('  Status: ⏰ Expired');
      if (ageDays !== null) {
        console.log(`  Installed: ${Math.floor(ageDays)} days ago`);
      }
      console.log('');
      console.log('  Free tier: 5 active rules, no recall/search/export');
    }
    console.log('');
    console.log(`  Keep Pro: ${PRO_CHECKOUT_URL}`);
    console.log(`  Or set: THUMBGATE_API_KEY=<your-key>`);
    console.log('');
    break;
  }
  case 'pro':
    pro();
    break;
  case 'connect':
    // Free hosted key for the Claude connector sign-in (one per install).
    require(path.join(PKG_ROOT, 'scripts', 'free-account-key')).connectCommand({
      baseUrl: (process.env.THUMBGATE_HOSTED_URL || 'https://thumbgate.ai').replace(/\/+$/, ''),
      installId: require(path.join(PKG_ROOT, 'scripts', 'cli-telemetry')).getInstallId(),
      home: process.env.HOME || process.env.USERPROFILE || '.',
    }).then((code) => process.exit(code), (err) => { console.error(err && err.message ? err.message : err); process.exit(1); });
    break;
  case 'upgrade':
  case 'plan':
    // `upgrade` is the plan and Pro screen (same as `plan`). Updating the install is `thumbgate update`.
    console.log('To update ThumbGate itself, run: thumbgate update');
    upgradeCmd();
    break;
  case 'update':
    require(path.join(PKG_ROOT, 'scripts', 'update-command')).runUpdate(process.argv.slice(3))
      .then((code) => process.exit(code), (err) => { console.error(err && err.message ? err.message : err); process.exit(1); });
    break;
  case 'finish-update':
    // Run by install.sh and `thumbgate update` with the version they just installed.
    process.exit(require(path.join(PKG_ROOT, 'scripts', 'update-command')).finishUpdate(process.argv.slice(3)));
    break;
  case 'diagnostic':
  case 'workflow-diagnostic':
  case 'sprint-diagnostic':
    diagnostic();
    break;
  case 'activate':
    // Top-level alias: thumbgate activate <key>
    process.argv.splice(3, 0, '--activate');
    pro();
    break;
  case 'prove':
    prove();
    break;
  case 'watch':
    watchCmd();
    break;
  case 'status':
    status();
    break;
  case 'break-glass':
  case 'breakglass':
    breakGlass();
    break;
  case 'holds':
    holdsCommand();
    break;
  case 'label':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'action-labels')).main(process.argv.slice(3));
    break;
  case 'mcp-pin':
    require(path.join(PKG_ROOT, 'scripts', 'mcp-pin')).runCli(process.argv.slice(3), { cwd: CWD })
      .then((code) => { process.exitCode = code; })
      .catch((err) => { console.error('thumbgate mcp-pin: ' + (err && err.message || err)); process.exitCode = 1; });
    break;
  case 'mcp-approve':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'mcp-mutation-approval')).runCli(process.argv.slice(3), { cwd: CWD });
    break;
  case 'unblock':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'unblock')).runCli(process.argv.slice(3), { cwd: CWD });
    break;
  case 'contacts':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'contact-guard')).runCli(process.argv.slice(3), { cwd: CWD });
    break;
  case 'rule-preview':
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'rule-preview')).runCli(process.argv.slice(3));
    break;
  case 'adr-check':
    // Read-only: ADR decisions' forbidden commands through the same pre-action check as the hook.
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'adr-check')).runCli(process.argv.slice(3), { projectDir: CWD });
    break;
  case 'migrate-to-plugin': {
    const dd = require(path.join(PKG_ROOT, 'scripts', 'plugin-dedupe'));
    const res = dd.migrate({ dryRun: process.argv.includes('--dry-run'), force: process.argv.includes('--force'), projectDir: CWD });
    console.log(dd.formatReport(res));
    if (!res.ok) process.exitCode = 1;
    break;
  }
  case 'uninstall': {
    const { runUninstall } = require(path.join(PKG_ROOT, 'scripts', 'uninstall'));
    runUninstall({ argv: process.argv, projectDir: CWD }).then((r) => { process.exitCode = r.code; });
    break;
  }
  case 'satisfy':
    // Satisfy a gate condition with evidence, e.g. outbound_send_evidence with a proof file (works in hook-only installs).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'gate-satisfy')).runCli(process.argv.slice(3), { cwd: CWD });
    break;
  case 'funnel':
    funnel();
    break;
  case 'pulse':
    pulse();
    break;
  case 'check-update':
  case 'upgrade-check':
    checkUpdateCmd();
    break;
  case 'self-update':
  case 'upgrade-cli':
    selfUpdateCmd();
    break;
  case 'dispatch':
  case 'dispatch-brief':
    dispatchBrief();
    break;
  case 'hermes-gate': {
    // Nous Research Hermes Agent `pre_tool_call` shell hook.
    // Hermes pipes each pending tool call as JSON to stdin and reads a decision from stdout;
    // {"decision":"block","reason":...} vetoes the call. We reuse the SAME gate pipeline as
    // `gate-check` (runAsync → secret guard, security scan, force-push / skill_manage / learned
    // prevention rules) and translate the verdict into Hermes's format.
    //
    // Hermes `pre_tool_call` is binary (block or allow) with no warn channel, and the whole point
    // of wiring it is to gate, so we run STRICT enforcement by default — otherwise ThumbGate's
    // warn-by-default posture would pass every deny through and the hook would block nothing.
    // Opt out with THUMBGATE_HERMES_WARN_ONLY=1; the operator bypass also leaves ordinary gates advisory.
    // Wire it in ~/.hermes/config.yaml — see adapters/hermes/config.yaml.
    if (process.env.THUMBGATE_HERMES_WARN_ONLY !== '1' && process.env.THUMBGATE_HOTFIX_BYPASS !== '1') {
      process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    }
    const { runAsync: hermesGateRun } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    let hermesStdin = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { hermesStdin += chunk; });
    process.stdin.on('end', async () => {
      try {
        const payload = JSON.parse(hermesStdin);
        const hermesToolName = String(payload.tool_name || '');
        const canonicalToolNames = {
          terminal: 'Bash',
          process: 'Bash',
          execute_code: 'Bash',
          patch: 'Edit',
          write_file: 'Write',
          read_file: 'Read',
        };
        const verdict = await hermesGateRun({
          tool_name: canonicalToolNames[hermesToolName] || hermesToolName,
          tool_input: {
            ...(payload.tool_input || {}),
            hermes_tool_name: hermesToolName,
          },
        });
        let parsed = {};
        try { parsed = JSON.parse(verdict); } catch (_e) { parsed = {}; }
        const hso = parsed.hookSpecificOutput || {};
        if (hso.permissionDecision === 'deny') {
          process.stdout.write(JSON.stringify({
            decision: 'block',
            reason: hso.permissionDecisionReason || 'Blocked by ThumbGate prevention rule.',
          }) + '\n');
        } else {
          // warn / no match → allow. The gate engine already logged the decision.
          process.stdout.write(JSON.stringify({}) + '\n');
        }
        process.exit(0);
      } catch (err) {
        // Hermes hooks fail OPEN on error/timeout — emit an explicit allow so a gate fault
        // never wedges the agent (reliability ≈ enforcement; keep this fast).
        process.stderr.write(`hermes-gate error: ${err.message}\n`);
        process.stdout.write(JSON.stringify({}) + '\n');
        process.exit(0);
      }
    });
    break;
  }
  case 'gate-stats':
    gateStats();
    break;
  case 'blocks':
    require(path.join(PKG_ROOT, 'scripts', 'block-report')).blocksCmd(process.argv.slice(3));
    break;
  case 'brief': {
    // Pre-task packet: lessons that fit the task plus pinned rules checked against the code (scripts/brief.js).
    const { code, out } = require(path.join(PKG_ROOT, 'scripts', 'brief')).run(process.argv.slice(3), { root: CWD });
    console.log(out);
    process.exitCode = code;
    break;
  }
  case 'scan':
    // Read-only "what we found in your repo" first-run report: scripts/first-run-report.js.
    require(path.join(PKG_ROOT, 'scripts', 'first-run-report')).scanCmd(process.argv.slice(3));
    break;
  case 'liveness':
    // Optional "feels alive" touches: a master switch and one switch per effect, on by default (scripts/liveness.js).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'liveness')).livenessCmd(process.argv.slice(3));
    break;
  case 'saves':
    // Read-only "what ThumbGate saved you" count with the glove line (scripts/liveness.js).
    process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'liveness')).savesCmd(process.argv.slice(3));
    break;
  case 'recap':
    // Shareable markdown summary of blocks, false blocks, lessons and the commit each block happened around: scripts/recap.js.
    require(path.join(PKG_ROOT, 'scripts', 'recap')).recapCmd(process.argv.slice(3));
    break;
  case 'effect': {
    // Is it helping? Lessons retrieved vs. repeat mistakes, and blocks later overridden (likely false positives).
    const { buildEffectReport, formatEffectReport, formatCorrectionReceipts } = require(path.join(PKG_ROOT, 'scripts', 'lesson-effect'));
    const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    let lessonEffect = null;
    let lessonLift = null;
    let receipts = null;
    const wantReceipts = process.argv.includes('--receipts');
    try { ({ lessonEffect, lessonLift, receipts } = require(path.join(PKG_ROOT, 'scripts', 'statusline-human-counts')).computeHumanCounts({ withLift: true, withReceipts: wantReceipts })); } catch (_) { /* fall back to retrieval counts only */ }
    if (wantReceipts) {
      // Did each thumbs-down correction stick? One row per correction (scripts/lesson-effect.js buildCorrectionReceipts).
      const receiptReport = receipts || { available: false, windowDays: 30, totals: null, receipts: [] };
      console.log(process.argv.includes('--json') ? JSON.stringify(receiptReport, null, 2) : formatCorrectionReceipts(receiptReport));
      break;
    }
    const report = buildEffectReport({ feedbackDir: getFeedbackPaths().FEEDBACK_DIR, lessonEffect, lessonLift });
    console.log(process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatEffectReport(report));
    break;
  }
  case 'gate-audit': {
    // Read-only: replays each learned rule on past allowed actions (arXiv 2611.26450 trigger audit).
    const { auditGateTriggers, formatTriggerAudit } = require(path.join(PKG_ROOT, 'scripts', 'auto-promote-gates'));
    const rows = auditGateTriggers();
    console.log(process.argv.includes('--json') ? JSON.stringify(rows, null, 2) : '\n' + formatTriggerAudit(rows) + '\n');
    break;
  }
  case 'assurance-report': {
    const { runAssuranceReport } = require(path.join(PKG_ROOT, 'scripts', 'assurance-report'));
    const { output, written } = runAssuranceReport(process.argv.slice(3));
    console.log(written ? `Assurance report written to ${written}` : output);
    break;
  }
  case 'desktop-snapshot':
    require(path.join(PKG_ROOT, 'scripts', 'explore-subcommands')).runDesktopSnapshotCli(process.argv.slice(3));
    break;
  case 'verify-claims':
  case 'verify-claim':
    verifyClaimsCmd();
    break;
  case 'eval':
  case 'prompt-eval':
    evalCmd();
    break;
  case 'explore': {
    const subCmd = process.argv[3];
    const exploreArgs = parseArgs(process.argv.slice(3));
    // If a known subcommand is given (or --json), use non-interactive mode
    const knownSubs = ['lessons', 'rules', 'gates', 'firings'];
    if (knownSubs.includes(subCmd) || exploreArgs.json) {
      const { exploreLessons, exploreRules, exploreGates, exploreGateFirings } = require(path.join(PKG_ROOT, 'scripts', 'explore-subcommands'));
      const { getFeedbackPaths } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop'));
      const { FEEDBACK_DIR } = getFeedbackPaths();
      const subOptions = {
        feedbackDir: FEEDBACK_DIR,
        pkgRoot: PKG_ROOT,
        limit: Number(exploreArgs.limit || 20),
        json: Boolean(exploreArgs.json),
      };
      const effectiveSub = knownSubs.includes(subCmd) ? subCmd : 'lessons';
      let output;
      switch (effectiveSub) {
        case 'lessons': output = exploreLessons(subOptions); break;
        case 'rules':   output = exploreRules(subOptions); break;
        case 'gates':   output = exploreGates(subOptions); break;
        case 'firings': output = exploreGateFirings(subOptions); break;
        default:        output = exploreLessons(subOptions); break;
      }
      if (exploreArgs.json) {
        console.log(JSON.stringify(output, null, 2));
      } else {
        process.stdout.write(output);
      }
    } else {
      // No subcommand and no --json → launch interactive TUI
      const { run: runExplore } = require(path.join(PKG_ROOT, 'scripts', 'explore'));
      runExplore();
    }
    break;
  }
  case 'demo': {
    const demoArgs = parseArgs(process.argv.slice(3));
    const { runDemo } = require(path.join(PKG_ROOT, 'scripts', 'cli-demo'));
    const demoOutput = runDemo({ json: Boolean(demoArgs.json) });
    if (demoArgs.json) {
      console.log(JSON.stringify(demoOutput, null, 2));
    } else {
      process.stdout.write(demoOutput);
    }
    break;
  }
  case 'audit': {
    const auditFile = process.argv[3];
    if (!auditFile) {
      console.error('Usage: thumbgate audit <path-to-transcript.txt>');
      process.exit(1);
    }
    const { runAudit } = require(path.join(PKG_ROOT, 'scripts', 'audit'));
    const { results, totalWaste, error } = runAudit(auditFile);
    if (error) {
      console.error(error);
      process.exit(1);
    }
    console.log('\n🔍 AI Bill Audit Results\n');
    if (results.length === 0) {
      console.log('✅ No repeat-offender patterns found. Your sessions are efficient!');
    } else {
      console.table(results);
      console.log('\n💰 Total estimated monthly waste: $' + totalWaste);
      console.log('\nBlock these mistakes permanently with ThumbGate Pro:');
      console.log(PRO_CHECKOUT_URL);
    }
    break;
  }
  case 'dashboard':
    dashboard();
    break;
  case 'artifact':
  case 'artifacts':
    artifacts();
    break;
  case 'analytics': {
    const { run: runAnalytics } = require(path.join(PKG_ROOT, 'scripts', 'analytics-report'));
    runAnalytics();
    break;
  }
  case 'inventory': {
    // Read-only rollup of what agents did in this repo's ThumbGate store:
    // tool calls, allow/deny counts, deny reasons per gate, per-day activity,
    // and the false-deny rate (null when it cannot be honestly computed).
    const inventoryArgs = parseArgs(process.argv.slice(3));
    const {
      buildInventory,
      renderInventoryText,
    } = require(path.join(PKG_ROOT, 'scripts', 'agent-action-inventory'));
    const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const inventory = buildInventory({
      dataDir: inventoryArgs['data-dir'] || resolveFeedbackDir(),
      windowDays: inventoryArgs.days,
      maxBytes: inventoryArgs['max-bytes'] ? Number(inventoryArgs['max-bytes']) : undefined,
    });
    if (inventoryArgs.json) {
      console.log(JSON.stringify(inventory, null, 2));
    } else {
      process.stdout.write(renderInventoryText(inventory));
    }
    break;
  }
  case 'footprint': {
    // Read-only local-first agent footprint + deterministic 0-100 composite risk score (Issue #6973).
    const fpArgs = parseArgs(process.argv.slice(3));
    const { buildFootprint, renderFootprintText } = require(path.join(PKG_ROOT, 'scripts', 'footprint'));
    const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const report = buildFootprint({
      dataDir: fpArgs['data-dir'] || resolveFeedbackDir(),
      windowDays: fpArgs.days,
      agentId: fpArgs.agent || undefined,
      sessionId: fpArgs.session || undefined,
      maxBytes: fpArgs['max-bytes'] ? Number(fpArgs['max-bytes']) : undefined,
    });
    if (fpArgs.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(renderFootprintText(report));
    }
    break;
  }
  case 'telemetry': {
    // Anonymous usage pings are off until you turn them on. `status` reads, `on` and `off` save your choice.
    const consent = require(path.join(PKG_ROOT, 'scripts', 'cli-telemetry'));
    const choice = String(process.argv[3] || 'status').toLowerCase();
    if (choice === 'on' || choice === 'off') consent.setTelemetry(choice === 'on');
    else if (choice !== 'status') {
      console.error('Usage: thumbgate telemetry [on|off|status]');
      process.exitCode = 1;
      break;
    }
    const state = consent.telemetryState();
    console.log(`Anonymous usage pings: ${state.enabled ? 'ON' : 'OFF'} (${state.reason}).`);
    if (state.enabled) console.log('Sends: a random install id, versions, the event name and which built-in check fired. Never your code, commands, file paths or lesson text. Turn off: thumbgate telemetry off');
    else console.log('Turn on to help improve ThumbGate: thumbgate telemetry on   (what is sent: thumbgate data-control)');
    break;
  }
  case 'control':
  case 'data-control': {
    // Read-only: where ThumbGate keeps your data, what the usage ping sends, the off switch.
    // Writes nothing and opens no socket.
    const controlArgs = parseArgs(process.argv.slice(3));
    const { buildControlReport, renderControlReportText } = require(path.join(PKG_ROOT, 'scripts', 'data-control-report'));
    const controlReport = buildControlReport({ dataDir: controlArgs['data-dir'] });
    if (controlArgs.json) {
      console.log(JSON.stringify(controlReport, null, 2));
    } else {
      process.stdout.write(renderControlReportText(controlReport));
    }
    break;
  }
  case 'agents': {
    const agentArgs = parseArgs(process.argv.slice(3));
    const {
      buildAgentRegister,
      renderAgentRegisterText,
      updateAgentRegisterEntry,
    } = require(path.join(PKG_ROOT, 'scripts', 'agent-action-inventory'));
    const { resolveFeedbackDir } = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths'));
    const targetDir = agentArgs['data-dir'] || resolveFeedbackDir();
    if (typeof agentArgs.owner === 'string' && agentArgs.owner.includes('=')) {
      const eq = agentArgs.owner.indexOf('=');
      const targetId = agentArgs.owner.slice(0, eq).trim();
      const nextOwner = agentArgs.owner.slice(eq + 1).trim();
      updateAgentRegisterEntry({ dataDir: targetDir, id: targetId, owner: nextOwner });
    }
    if (typeof agentArgs.register === 'string' && agentArgs.register.trim()) {
      const ownerOpt = typeof agentArgs.owner === 'string' && !agentArgs.owner.includes('=')
        ? agentArgs.owner.trim()
        : undefined;
      updateAgentRegisterEntry({
        dataDir: targetDir,
        id: agentArgs.register.trim(),
        owner: ownerOpt,
        registered: true,
      });
    }
    const registerReport = buildAgentRegister({
      dataDir: targetDir,
      windowDays: agentArgs.days,
      maxBytes: agentArgs['max-bytes'] ? Number(agentArgs['max-bytes']) : undefined,
    });
    if (agentArgs.json) {
      console.log(JSON.stringify(registerReport, null, 2));
    } else {
      process.stdout.write(renderAgentRegisterText(registerReport));
    }
    break;
  }
  case 'conflict-audit': {
    // Deterministic sweep for controls that report success but enforce
    // nothing. Each detector reports its own status, so a surface that could
    // not be inspected is never rendered as a clean bill of health.
    const conflictArgs = parseArgs(process.argv.slice(3));
    const {
      auditGovernanceConflicts,
      renderConflictAuditText,
    } = require(path.join(PKG_ROOT, 'scripts', 'governance-conflict-audit'));
    const conflictReport = auditGovernanceConflicts({
      repoRoot: conflictArgs['repo-root'] || process.cwd(),
      gitHubRepo: conflictArgs['github-repo'],
      branch: conflictArgs.branch,
      consecutiveFailureThreshold: conflictArgs['consecutive-failures'],
      excludedLineThreshold: conflictArgs['excluded-lines'],
      commitLimit: conflictArgs.commits,
      offline: Boolean(conflictArgs.offline),
    });
    if (conflictArgs.json) {
      console.log(JSON.stringify(conflictReport, null, 2));
    } else {
      process.stdout.write(`${renderConflictAuditText(conflictReport)}\n`);
    }
    break;
  }
  case 'dream':
  case 'dream-mode': {
    // ThumbGate Dream Mode (Anthropic REM memory consolidation, read-only on source code)
    const { dreamCmd } = require(path.join(PKG_ROOT, 'scripts', 'thumbgate-dream'));
    dreamCmd();
    break;
  }
  case 'cuda-gate':
  case 'cuda-gate-batch': {
    // CUDA-inspired parallel PreToolUse gate evaluation
    const { cudaGateBatchCmd } = require(path.join(PKG_ROOT, 'scripts', 'cuda-gate-batch'));
    cudaGateBatchCmd();
    break;
  }
  case 'start-api':
    startApi();
    break;
  case 'help':
  case '--help':
  case '-h':
    help();
    break;
  case 'compact':
    compact();
    break;
  case 'subscribe': {
    // Non-interactive installer email subscription (/v1/marketing/install-email)
    const args = process.argv.slice(3);
    let email = '';
    for (const arg of args) {
      if (arg.startsWith('--email=')) email = arg.slice('--email='.length).trim();
      else if (!arg.startsWith('--')) email = arg.trim();
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      console.error('Usage: thumbgate subscribe <email>');
      console.error('       thumbgate subscribe --email=you@company.com');
      console.error('');
      console.error('We send a 5-minute setup guide + weekly tips. One-click unsubscribe.');
      process.exit(1);
    }
    const endpoint = process.env.THUMBGATE_INSTALL_EMAIL_ENDPOINT
      || 'https://thumbgate.ai/v1/marketing/install-email';
    const payload = JSON.stringify({
      email,
      source: 'cli_subscribe',
      installId: (() => {
        try {
          const configPath = path.join(CWD, '.thumbgate', 'config.json');
          if (!fs.existsSync(configPath)) return null;
          return (JSON.parse(fs.readFileSync(configPath, 'utf8')).installId) || null;
        } catch { return null; }
      })(),
      cliVersion: pkgVersion(),
    });
    const url = new URL(endpoint);
    const transport = url.protocol === 'https:' ? require('node:https') : require('node:http');
    const req = transport.request({
      method: 'POST',
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'User-Agent': `thumbgate-cli/${pkgVersion()}`,
      },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(`✓ Subscribed ${email}.`);
          console.log('  Check your inbox in ~30 seconds for the setup guide.');
          console.log('  Unsubscribe link is in every email.');
          process.exit(0);
        } else {
          console.error(`✗ Subscribe failed: HTTP ${res.statusCode}${body ? ` — ${body.slice(0, 200)}` : ''}`);
          process.exit(2);
        }
      });
    });
    req.on('error', (err) => {
      console.error(`✗ Subscribe failed: ${err.message}`);
      console.error('  Network issue? Try again, or email support@thumbgate.ai directly.');
      process.exit(3);
    });
    req.on('timeout', () => {
      req.destroy(new Error('timeout after 8000ms'));
    });
    req.write(payload);
    req.end();
    break;
  }
  case 'checkin': {
    // User check-in command — asks how it's going after install
    const thumbgateDir = path.join(CWD, '.thumbgate');
    const configPath = path.join(thumbgateDir, 'config.json');
    let installAge = 'unknown';
    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (config.installedAt) {
          const days = Math.floor((Date.now() - new Date(config.installedAt).getTime()) / 86400000);
          installAge = `${days} day${days !== 1 ? 's' : ''}`;
        }
      } catch { /* ignore */ }
    }
    console.log(`\n🔔 thumbgate check-in (installed ${installAge} ago)\n`);
    console.log('Quick questions to help improve this tool:\n');
    console.log('1. Is the gate engine catching real mistakes for you? (y/n/haven\'t tried)');
    console.log('2. What failure pattern do you wish it caught but doesn\'t?');
    console.log('3. Anything confusing or broken?\n');
    console.log('Reply to any of these at: https://github.com/IgorGanapolsky/ThumbGate/discussions');
    console.log('Or email: iganapolsky@gmail.com\n');

    // Log the check-in event
    const checkinLog = path.join(thumbgateDir, 'checkin-log.jsonl');
    if (fs.existsSync(thumbgateDir)) {
      const event = { event: 'checkin_shown', at: new Date().toISOString(), installAge };
      fs.appendFileSync(checkinLog, JSON.stringify(event) + '\n');
    }
    break;
  }
  case 'policy-prove': {
    const args = process.argv.slice(3);
    const jsonFlag = args.includes('--json') || args.includes('--output=json');
    const bIdx = args.indexOf('--boundary');
    const boundaryFile = bIdx >= 0 ? args[bIdx + 1] : null;
    const candidateFile = args.find((a, idx) => !a.startsWith('--') && idx !== bIdx + 1);
    if (!candidateFile || !boundaryFile) {
      console.error('Usage: thumbgate policy-prove <candidate.json> --boundary <boundary.json> [--json]');
      process.exit(2);
    }
    try {
      const { provePolicyBoundary } = require(path.join(PKG_ROOT, 'src', 'openshell-lovable-engine'));
      const candidate = JSON.parse(fs.readFileSync(path.resolve(CWD, candidateFile), 'utf8'));
      const boundary = JSON.parse(fs.readFileSync(path.resolve(CWD, boundaryFile), 'utf8'));
      const verdict = provePolicyBoundary(candidate, boundary);
      if (jsonFlag) {
        console.log(JSON.stringify(verdict, null, 2));
      } else {
        console.log(`result: ${verdict.result}`);
        console.log(`coverage: domains=${verdict.coverage.domains.join(',')}`);
        if (verdict.counterexample) console.log(`counterexample: ${verdict.counterexample}`);
        if (verdict.reason) console.log(`reason: ${verdict.reason}`);
      }
      process.exit(verdict.exitCode);
    } catch (err) {
      console.error(`result: error\nreason: ${err.message}`);
      process.exit(2);
    }
  }
  case 'design-fix': {
    const args = process.argv.slice(3);
    const writeInPlace = args.includes('--write');
    const jsonFlag = args.includes('--json');
    const allowTailwind = !args.includes('--no-tailwind');
    const fIdx = args.indexOf('--findings');
    const findingsArg = fIdx >= 0 ? args[fIdx + 1] : null;
    const targetFile = args.find((a, idx) => !a.startsWith('--') && (fIdx < 0 || idx !== fIdx + 1));
    if (!targetFile) {
      console.error('Usage: thumbgate design-fix <file.html|file.tsx|file.css> [--findings <json-or-text>] [--no-tailwind] [--write] [--json]');
      process.exit(2);
    }
    const fullPath = path.resolve(CWD, targetFile);
    let visualFindings = [];
    if (findingsArg) {
      const maybePath = path.resolve(CWD, findingsArg);
      const rawFindings = fs.existsSync(maybePath) ? fs.readFileSync(maybePath, 'utf8') : findingsArg;
      try { visualFindings = JSON.parse(rawFindings); } catch { visualFindings = [rawFindings]; }
    }
    const { runDesignSelfCorrectionPipeline } = require(path.join(PKG_ROOT, 'src', 'openshell-lovable-engine'));
    const report = runDesignSelfCorrectionPipeline({ filePath: fullPath, visualFindings, allowTailwind, applyInPlace: writeInPlace, allowDiskRead: true });
    if (jsonFlag) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`design-fix: ${report.issueCount} AST optimization(s)${report.appliedInPlace ? ` written to ${targetFile}` : ''}`);
      for (const p of report.patches) console.log(`  - [${p.type}] ${p.astPath || p.selector} -> CSS { ${p.cssOverride} }`);
    }
    process.exit(0);
  }
  default:
    if (COMMAND) {
      console.error(`Unknown command: ${COMMAND}`);
      console.error('Run: thumbgate help');
      process.exit(1);
    } else {
      help();
    }
}
