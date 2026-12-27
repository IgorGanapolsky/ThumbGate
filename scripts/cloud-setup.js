'use strict';

/**
 * cloud-setup.js — `npx thumbgate cloud-setup`
 *
 * Makes ThumbGate enforce in cloud agents, where nothing from the laptop install exists:
 *   - Claude Code cloud sessions (claude.ai/code, Claude project threads, `claude -p` in CI): wires the user-level
 *     ~/.claude/settings.json hooks (PreToolUse gate-check, UserPromptSubmit thumbs capture, SessionStart, Stop).
 *     Run it from the cloud environment's setup script; project threads start outside the repo, so repo-level
 *     .claude/settings.json hooks never load there.
 *   - Cursor cloud agents: with --cursor, writes project-level .cursor/hooks.json (commit it). Cursor cloud agents
 *     run project hooks; the commands use `npx --yes thumbgate@<version>`, or `node bin/cli.js` inside this repo.
 *   - Rules: refreshes an existing `thumbgate export-rules` file so the agent reads the learned rules too.
 *   - Feedback: a thumbs-down typed in a cloud chat is captured locally (and holds the action at once). When
 *     THUMBGATE_API_KEY is set it is also forwarded to the hosted store, which the laptop pulls with `sync-hosted`.
 *
 * Idempotent: a second run changes nothing. Never blocks anything by itself and never prints a key.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PKG_ROOT = path.join(__dirname, '..');

const CURSOR_PROJECT_HOOKS = [
  { lifecycle: 'beforeShellExecution', subcommand: 'cursor-gate', extra: { timeout: 20, failClosed: true }, first: true },
  { lifecycle: 'beforeMCPExecution', subcommand: 'cursor-mcp-gate', extra: { timeout: 20, failClosed: true } },
  // Cloud agents call hosted HTTP MCP tools without beforeMCPExecution; preToolUse sees them as "MCP:<tool>".
  { lifecycle: 'preToolUse', subcommand: 'cursor-pretool', extra: { timeout: 20 } },
  { lifecycle: 'beforeSubmitPrompt', subcommand: 'cursor-prompt', extra: { timeout: 20 } },
  { lifecycle: 'afterShellExecution', subcommand: 'cursor-record', extra: { timeout: 10 } },
  { lifecycle: 'afterMCPExecution', subcommand: 'cursor-record', extra: { timeout: 10 } },
  // cursor-stop reads the turn's response text, which only afterAgentResponse records.
  { lifecycle: 'afterAgentResponse', subcommand: 'cursor-record', extra: { timeout: 10 } },
  { lifecycle: 'stop', subcommand: 'cursor-stop', extra: { timeout: 15, loop_limit: 1 } },
];

function packageVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version; } catch { return 'latest'; }
}

function isThumbgateRepo(projectDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
    return pkg.name === 'thumbgate' && fs.existsSync(path.join(projectDir, 'bin', 'cli.js'));
  } catch { return false; }
}

function isCloudSession(env = process.env) {
  return Boolean(env.CLAUDE_CODE_REMOTE || env.CURSOR_AGENT || env.CURSOR_BACKGROUND_AGENT || env.CODEX_CLOUD || env.THUMBGATE_CLOUD === '1');
}

/** The runner a committed .cursor/hooks.json uses: repo-relative inside ThumbGate itself, else a pinned npx. */
function cursorRunner(projectDir, options = {}) {
  if (options.runner) return options.runner;
  return isThumbgateRepo(projectDir) ? 'node bin/cli.js' : `npx --yes thumbgate@${options.version || packageVersion()}`;
}

function sameHook(entry, subcommand, prefix = '') {
  const command = String((entry && entry.command) || '').trim();
  if (prefix && command === `${prefix} ${subcommand}`) return true; // a custom --runner is ours too
  return /thumbgate|cli\.js/i.test(command) && new RegExp(`\\s["']?${subcommand}["']?(\\s|$)`).test(command);
}

function wireCursorProjectHooks({ projectDir, dryRun = false, runner, version } = {}) {
  const hooksPath = path.join(projectDir, '.cursor', 'hooks.json');
  let doc = { version: 1, hooks: {} };
  if (fs.existsSync(hooksPath)) {
    try { doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8')); } catch {
      return { changed: false, error: `Could not parse ${hooksPath}`, hooksPath, added: [] };
    }
  }
  if (!doc.version) doc.version = 1;
  if (!doc.hooks || typeof doc.hooks !== 'object') doc.hooks = {};
  const prefix = cursorRunner(projectDir, { runner, version });
  const added = [];
  for (const spec of CURSOR_PROJECT_HOOKS) {
    const list = Array.isArray(doc.hooks[spec.lifecycle]) ? doc.hooks[spec.lifecycle] : [];
    doc.hooks[spec.lifecycle] = list;
    if (list.some((entry) => sameHook(entry, spec.subcommand, prefix))) continue;
    const entry = { command: `${prefix} ${spec.subcommand}`, ...spec.extra };
    if (spec.first) list.unshift(entry); else list.push(entry);
    added.push({ lifecycle: spec.lifecycle, command: entry.command });
  }
  if (!added.length) return { changed: false, hooksPath, added };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(hooksPath, JSON.stringify(doc, null, 2) + '\n');
  }
  return { changed: true, dryRun, hooksPath, added };
}

// Project .cursor/mcp.json ThumbGate server, so Cursor cloud agents get the tools too. Keeps an existing entry.
function wireCursorProjectMcp({ projectDir, dryRun = false, runner, version } = {}) {
  const mcpPath = path.join(projectDir, '.cursor', 'mcp.json');
  let doc = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    try { doc = JSON.parse(fs.readFileSync(mcpPath, 'utf8')); } catch {
      return { changed: false, error: `Could not parse ${mcpPath}`, mcpPath };
    }
  }
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object') doc.mcpServers = {};
  if (doc.mcpServers.thumbgate) return { changed: false, mcpPath };
  const parts = cursorRunner(projectDir, { runner, version }).split(/\s+/).filter(Boolean);
  doc.mcpServers.thumbgate = { command: parts[0], args: [...parts.slice(1), 'serve'] };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
    fs.writeFileSync(mcpPath, JSON.stringify(doc, null, 2) + '\n');
  }
  return { changed: true, dryRun, mcpPath, server: doc.mcpServers.thumbgate };
}

function wireClaudeUserHooks({ home, projectDir, dryRun = false } = {}) {
  const settingsPath = path.join(home, '.claude', 'settings.json');
  // Never rewrite a settings file we cannot parse: the wiring would replace it and lose the user's other settings.
  if (fs.existsSync(settingsPath)) {
    try { JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {
      return { changed: false, settingsPath, added: [], error: `Could not parse ${settingsPath}; left it unchanged. Fix the JSON and run again.` };
    }
  }
  const { wireClaudeHooks } = require('./auto-wire-hooks');
  const result = wireClaudeHooks({ settingsPath, sharedSettingsPath: settingsPath, projectDir, dryRun });
  return { changed: Boolean(result.changed), settingsPath, added: result.added || [], ...(result.error && { error: result.error }) };
}

/**
 * Inside the ThumbGate repo, also wire the owner's anti-babysitting reply gate (scripts/reply-discipline-gates.js).
 * The environment setup script wires it only when the repo is cloned at container start; a repo attached later in
 * the session got nothing, so hand-offs like "these items still need you" went through unchecked (12 Dec 2026).
 * Claude Code picks up user-level hook changes mid-session, so running cloud-setup after attaching is enough.
 */
const REPLY_GATE_PRE_MATCHER = 'mcp__hearthbot__post_message|mcp__hearthbot__request_decision|mcp__hearthbot__edit_message';

function wireReplyDiscipline({ home, projectDir, dryRun = false } = {}) {
  const script = path.join(projectDir, 'scripts', 'reply-discipline-gates.js');
  if (!isThumbgateRepo(projectDir) || !fs.existsSync(script)) return null;
  const settingsPath = path.join(home, '.claude', 'settings.json');
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {
      return { changed: false, settingsPath, added: [], error: `Could not parse ${settingsPath}; left it unchanged.` };
    }
  }
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const wired = (lifecycle) => JSON.stringify(settings.hooks[lifecycle] || []).includes('reply-discipline-gates.js');
  // Scoped at run time: user-level hooks fire in every project, so the gate only acts inside this checkout.
  const command = (mode) => `node "${script}" ${mode} --only-under="${projectDir}"`;
  const added = [];
  if (!wired('Stop')) {
    settings.hooks.Stop = [...(settings.hooks.Stop || []), { hooks: [{ type: 'command', command: command('stop') }] }];
    added.push({ lifecycle: 'Stop', command: command('stop') });
  }
  if (!wired('PreToolUse')) {
    settings.hooks.PreToolUse = [...(settings.hooks.PreToolUse || []), { matcher: REPLY_GATE_PRE_MATCHER, hooks: [{ type: 'command', command: command('pre') }] }];
    added.push({ lifecycle: 'PreToolUse', command: command('pre') });
  }
  if (!added.length) return { changed: false, settingsPath, added };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }
  return { changed: true, dryRun, settingsPath, added };
}

function refreshRules({ projectDir }) {
  try {
    const { refreshExistingExports } = require('./cloud-rules-export');
    const { resolveFeedbackDir } = require('./feedback-paths');
    // The target project's store (an explicit THUMBGATE_FEEDBACK_DIR still wins inside resolveFeedbackDir).
    return refreshExistingExports({ cwd: projectDir, feedbackDir: resolveFeedbackDir({ cwd: projectDir }) }) || null;
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
}

function feedbackForwarding(env = process.env) {
  const { isRemoteCaptureConfigured } = require('./remote-feedback-capture');
  return isRemoteCaptureConfigured(withDefaultBase(env));
}

/** Remote capture defaults to the hosted server once a key exists. */
function withDefaultBase(env = process.env) {
  if (env.THUMBGATE_API_BASE_URL || env.THUMBGATE_API_URL || !env.THUMBGATE_API_KEY) return env;
  return { ...env, THUMBGATE_API_BASE_URL: 'https://thumbgate.ai' };
}

/**
 * Forward a thumbs signal captured in a cloud session to the hosted store, detached so the prompt never waits.
 * Only in a cloud session (or THUMBGATE_FORWARD_FEEDBACK=1) with a key: on the laptop the local store is the
 * source of truth and `sync-hosted` pulls the other way, so forwarding there would echo every thumb back.
 */
/** Why forwarding would not run here, or null when it would. Shared by the hook and the setup report. */
function forwardingBlocker(env = process.env) {
  if (env.THUMBGATE_FORWARD_FEEDBACK === '0') return 'disabled';
  if (!isCloudSession(env) && env.THUMBGATE_FORWARD_FEEDBACK !== '1') return 'not_cloud';
  if (!feedbackForwarding(withDefaultBase(env))) return 'no_key';
  return null;
}

function forwardCloudFeedback(payload = {}, options = {}) {
  const env = options.env || process.env;
  const blocker = forwardingBlocker(env);
  if (blocker) return { forwarded: false, reason: blocker };
  const childEnv = withDefaultBase(env);
  const clip = (value) => String(value || '').slice(0, 2000);
  const args = [
    path.join(__dirname, 'remote-feedback-capture.js'),
    `--feedback=${payload.signal === 'up' || payload.signal === 'positive' ? 'up' : 'down'}`,
    `--context=${clip(payload.context)}`,
    `--tags=${['cloud-origin', ...(payload.tags || [])].join(',')}`,
    '--retries=3', // best effort: the child retries a failed upload with backoff before giving up
  ];
  if (Number(payload.strength) === 2) args.push('--strength=2');
  if (payload.whatWentWrong) args.push(`--what-went-wrong=${clip(payload.whatWentWrong)}`);
  if (payload.whatWorked) args.push(`--what-worked=${clip(payload.whatWorked)}`);
  if (options.dryRun) return { forwarded: true, dryRun: true, args };
  const spawnImpl = options.spawn || require('node:child_process').spawn;
  const child = spawnImpl(process.execPath, args, { detached: true, stdio: 'ignore', env: childEnv });
  if (child && typeof child.unref === 'function') child.unref();
  return { forwarded: true };
}

/**
 * A fresh clone has no git hooks until the installer runs, and `npm install` is not part of every cloud session, so
 * pre-commit and pre-push were silently off there. Runs the repo's own installer; a failure is reported, never thrown.
 */
function installRepoGitHooks({ projectDir, dryRun = false } = {}) {
  if (dryRun || !isThumbgateRepo(projectDir) || !fs.existsSync(path.join(projectDir, '.githooks'))) return null;
  try {
    const r = require('./git-hook-installer').installGitHooks({ repoRoot: projectDir });
    return { changed: Boolean(r.changed), mode: r.mode };
  } catch (err) { return { changed: false, error: err.message }; }
}

function setupCloud(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const projectDir = path.resolve(options.projectDir || process.cwd());
  const dryRun = Boolean(options.dryRun);
  const report = { home, projectDir, dryRun, cloud: isCloudSession(env) };
  if (options.claude !== false) {
    report.claude = wireClaudeUserHooks({ home, projectDir, dryRun });
    report.replyGate = wireReplyDiscipline({ home, projectDir, dryRun });
  }
  if (options.cursor) {
    report.cursor = wireCursorProjectHooks({ projectDir, dryRun, runner: options.runner, version: options.version });
    report.cursorMcp = wireCursorProjectMcp({ projectDir, dryRun, runner: options.runner, version: options.version });
  }
  if (options.gitHooks !== false) report.gitHooks = installRepoGitHooks({ projectDir, dryRun });
  if (!dryRun && options.rules !== false) report.rules = refreshRules({ projectDir });
  report.feedbackForwarding = forwardingBlocker(env) === null;
  report.feedbackForwardingBlocker = forwardingBlocker(env);
  if (!dryRun) report.licenseRefresh = refreshMarkerLicense({ env, home, run: options.runLicenseRefresh });
  return report;
}

// A marker-key buyer's container never renews automatically in CI or short-lived sessions, so
// fetch the signed token here, in any environment. Bounded, and it never fails the setup.
function refreshMarkerLicense({ env, home, run }) {
  try {
    const { getEffectiveKey, isMarkerKey } = require('./license');
    if (!isMarkerKey(getEffectiveKey({ env, homeDir: home }).key)) return { attempted: false };
    const runner = run || (() => require('child_process').spawnSync(
      process.execPath,
      [path.join(__dirname, '..', 'bin', 'cli.js'), 'pro', '--refresh', '--quiet'],
      { env: { ...env, HOME: home, USERPROFILE: home }, timeout: 8000, stdio: 'ignore' },
    ));
    runner();
    return { attempted: true };
  } catch {
    return { attempted: false };
  }
}

function formatReport(report) {
  const lines = [];
  lines.push(`ThumbGate cloud setup${report.dryRun ? ' (dry run)' : ''}${report.cloud ? ' — cloud session detected' : ''}`);
  if (report.claude) {
    if (report.claude.error) lines.push(`  Claude Code hooks: ${report.claude.error}`);
    else lines.push(`  Claude Code hooks: ${report.claude.changed ? `wired in ${report.claude.settingsPath}` : `already wired in ${report.claude.settingsPath}`}`);
    for (const a of report.claude.added) lines.push(`    + ${a.lifecycle}: ${a.command}`);
  }
  if (report.replyGate) {
    if (report.replyGate.error) lines.push(`  Reply gate (anti-babysitting): ${report.replyGate.error}`);
    else lines.push(`  Reply gate (anti-babysitting): ${report.replyGate.changed ? 'wired' : 'already wired'}`);
    for (const a of report.replyGate.added) lines.push(`    + ${a.lifecycle}: ${a.command}`);
  }
  if (report.cursor) {
    if (report.cursor.error) lines.push(`  Cursor hooks: ${report.cursor.error}`);
    else lines.push(`  Cursor project hooks: ${report.cursor.changed ? `wrote ${report.cursor.hooksPath} (commit it so Cursor cloud agents run it)` : `already wired in ${report.cursor.hooksPath}`}`);
    for (const a of (report.cursor.added || [])) lines.push(`    + ${a.lifecycle}: ${a.command}`);
  }
  if (report.cursorMcp) {
    if (report.cursorMcp.error) lines.push(`  Cursor MCP: ${report.cursorMcp.error}`);
    else lines.push(`  Cursor MCP server: ${report.cursorMcp.changed ? `added to ${report.cursorMcp.mcpPath} (commit it too)` : `already in ${report.cursorMcp.mcpPath}`}`);
  }
  if (report.gitHooks) lines.push(`  Git hooks (pre-commit, pre-push): ${report.gitHooks.error ? `not installed, ${report.gitHooks.error}` : report.gitHooks.changed ? `installed (${report.gitHooks.mode})` : 'already installed'}`);
  const why = { disabled: 'forwarding is off (THUMBGATE_FORWARD_FEEDBACK=0)', not_cloud: 'not forwarded outside a cloud session (THUMBGATE_FORWARD_FEEDBACK=1 forces it)', no_key: 'set THUMBGATE_API_KEY to also forward it to your hosted store' };
  lines.push(`  Thumbs feedback: captured in this session${report.feedbackForwarding ? ' and forwarded to the hosted store, best effort with retries' : `; ${why[report.feedbackForwardingBlocker] || 'not forwarded'}`}`);
  lines.push('  Enforcement: catastrophic commands and secrets block; everything else warns. Escape hatch: npx thumbgate unblock <gate-id> --reason "..." --ttl 1h');
  return lines.join('\n');
}

function parseArgs(argv = []) {
  const opts = {};
  for (const arg of argv) {
    if (arg === '--cursor') opts.cursor = true;
    else if (arg === '--no-claude') opts.claude = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--project=')) opts.projectDir = arg.slice('--project='.length);
    else if (arg.startsWith('--home=')) opts.home = arg.slice('--home='.length);
    else if (arg.startsWith('--runner=')) opts.runner = arg.slice('--runner='.length);
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const report = setupCloud(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
  const failed = (report.cursor && report.cursor.error) || (report.cursorMcp && report.cursorMcp.error) || (report.claude && report.claude.error) || (report.replyGate && report.replyGate.error);
  return failed ? 1 : 0;
}

module.exports = {
  CURSOR_PROJECT_HOOKS,
  setupCloud,
  wireCursorProjectMcp,
  installRepoGitHooks,
  forwardCloudFeedback,
  forwardingBlocker,
  sameHook,
  wireCursorProjectHooks,
  wireClaudeUserHooks,
  wireReplyDiscipline,
  cursorRunner,
  isCloudSession,
  isThumbgateRepo,
  withDefaultBase,
  formatReport,
  parseArgs,
  main,
};

if (require.main === module) process.exitCode = main();
