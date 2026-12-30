#!/usr/bin/env node
'use strict';

// `thumbgate update`: find out how this copy of ThumbGate was installed and update it the way that install
// can be updated. npm is frozen at 1.93.0 while the publisher account is suspended, so the GitHub release
// channel (install.sh, `channel-github`) and the Claude plugin marketplace are the routes that stay current.
//
//   thumbgate update                  update in place for this install method
//   thumbgate update --check          only say whether a newer version exists
//   thumbgate update --version 1.99.3 install that exact version (roll back a bad release)
//   thumbgate update --channel stable newest version that has been public for 24h or more
//   thumbgate update --dry-run        print what would run
//
// Also here: the once-a-day "newer version available" line shown at session start.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { spawnSync, spawn } = require('node:child_process');

const PKG_ROOT = path.join(__dirname, '..');
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const STABLE_AGE_MS = 24 * 60 * 60 * 1000;
const NOTICE_EVERY_MS = 24 * 60 * 60 * 1000;
const RELEASE_API = 'https://api.github.com/repos/IgorGanapolsky/ThumbGate/releases/tags/channel-github';
const PLUGIN_REF = 'thumbgate@thumbgate-marketplace';

function home(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function stateFile(env = process.env) {
  return path.join(home(env), '.thumbgate', 'update-notice.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch { /* best effort: a missing cache only means the notice is skipped */ }
}

function compare(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

function currentVersion(pkgRoot = PKG_ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; }
}

const PACKAGE_MANAGERS = {
  homebrew: { name: 'Homebrew', command: 'brew update && brew upgrade thumbgate' },
  scoop: { name: 'Scoop', command: 'scoop update; scoop update thumbgate' },
};

/**
 * How this copy got here: 'source' (a git checkout), 'plugin' (Claude plugin cache or CLAUDE_PLUGIN_ROOT),
 * 'runtime' (the hook runtime under ~/.thumbgate/runtime), 'npx' (npm's npx cache), 'homebrew', 'scoop' or 'global'
 * (npm install -g, which is also what install.sh does).
 */
function detectInstallMethod({ pkgRoot = PKG_ROOT, env = process.env } = {}) {
  const real = (() => { try { return fs.realpathSync(pkgRoot); } catch { return pkgRoot; } })();
  const norm = real.split(path.sep).join('/');
  if (fs.existsSync(path.join(real, '.git'))) return 'source';
  if (/\/\.claude\/plugins\//.test(norm) || (env.CLAUDE_PLUGIN_ROOT && path.resolve(env.CLAUDE_PLUGIN_ROOT) === path.resolve(real))) return 'plugin';
  if (/\/\.thumbgate\/runtime\//.test(norm)) return 'runtime';
  if (/\/_npx\//.test(norm)) return 'npx';
  if (/\/Cellar\/thumbgate\//.test(norm)) return 'homebrew';
  // <any Scoop root>/apps/thumbgate/<version>/node_modules/thumbgate: SCOOP can point the root anywhere.
  if (/\/apps\/thumbgate\/[^/]+\/node_modules\/thumbgate$/i.test(norm)) return 'scoop';
  return 'global';
}

function getText(url, { get = https.get, hops = 4, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('https-only'));
    const req = get(url, { timeout: 15000, headers: { 'User-Agent': 'thumbgate-update', ...headers } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops > 0) {
        res.resume();
        return getText(new URL(res.headers.location, url).toString(), { get, hops: hops - 1, headers }).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`http-${res.statusCode}`)); }
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(new Error('too-large')); });
      res.on('end', () => resolve(body));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * Newest channel release that has been public for `minAgeMs` or more. A bad release then reaches the people
 * who follow `stable` a day later than everyone else, which is the time to withdraw it. Pure on `releaseJson`.
 */
function pickStable(releaseJson, { now = Date.now(), minAgeMs = STABLE_AGE_MS } = {}) {
  let best = null;
  for (const asset of (releaseJson && releaseJson.assets) || []) {
    const m = /^thumbgate-(\d+\.\d+\.\d+)\.tgz$/.exec(asset.name || '');
    if (!m) continue;
    const at = Date.parse(asset.created_at || asset.updated_at || '');
    if (!Number.isFinite(at) || now - at < minAgeMs) continue;
    if (!best || compare(m[1], best) > 0) best = m[1];
  }
  return best;
}

async function stableVersion({ fetchText = getText, now = Date.now() } = {}) {
  try {
    return pickStable(JSON.parse(await fetchText(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } })), { now });
  } catch {
    return null;
  }
}

/** The newest version on the chosen channel: 'latest' (default) or 'stable'. */
async function targetVersion({ channel = 'latest', env = process.env, fetchText = getText } = {}) {
  if (channel === 'stable') return stableVersion({ fetchText });
  const { channelLatest } = require('./channel-update');
  const found = await channelLatest({ env });
  return found ? found.version : null;
}

function runCommand(cmd, args, { dryRun = false, stdio = 'inherit' } = {}) {
  console.log(`  $ ${[cmd, ...args].join(' ')}`);
  if (dryRun) return { status: 0 };
  return spawnSync(cmd, args, { stdio, shell: process.platform === 'win32' });
}

function npmRootGlobal() {
  const r = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

/** better-sqlite3 must load from the installed package; npm 12 can skip its install script without saying so. */
function nativeLoads(pkgDir) {
  const r = spawnSync(process.execPath, ['-e', 'const D=require("module").createRequire(process.argv[1]+"/package.json")("better-sqlite3");new D(":memory:").close()', pkgDir], { stdio: 'ignore' });
  return r.status === 0;
}

/** `npm install -g` of the verified tarball with the installer's recovery: retry without scripts, then build better-sqlite3. */
function installGlobal(file, { dryRun }) {
  const base = ['install', '-g', '--no-audit', '--no-fund', '--loglevel=error'];
  console.log(`  $ npm ${[...base, file].join(' ')}`);
  if (dryRun) return 0;
  const shell = process.platform === 'win32';
  let r = spawnSync('npm', [...base, file], { encoding: 'utf8', shell });
  if (r.status !== 0) {
    if (/EALLOWSCRIPTS|allow-scripts/i.test(`${r.stderr || ''}`)) {
      console.log('  npm refused dependency install scripts; retrying without them and building better-sqlite3');
      r = spawnSync('npm', [...base, '--ignore-scripts', file], { encoding: 'utf8', shell });
    }
    if (r.status !== 0) {
      process.stderr.write(r.stderr || '');
      console.error('npm could not install it. If it is a permissions error, use a Node version manager or set a user npm prefix, then run this again.');
      return r.status || 1;
    }
  }
  const pkgDir = path.join(npmRootGlobal(), 'thumbgate');
  if (!nativeLoads(pkgDir)) {
    const bin = path.join(pkgDir, 'node_modules', '.bin');
    const cwd = path.join(pkgDir, 'node_modules', 'better-sqlite3');
    let built = spawnSync('prebuild-install', [], { cwd, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, stdio: 'ignore', shell });
    if (built.status !== 0) built = spawnSync('npm', ['rebuild', 'better-sqlite3', '--ignore-scripts=false', '--loglevel=error'], { cwd: pkgDir, stdio: 'ignore', shell });
    if (!nativeLoads(pkgDir)) console.log('  warning: better-sqlite3 did not load; ThumbGate will run with reduced features until it is rebuilt');
  }
  return 0;
}

/** Hooks hand off to ~/.thumbgate/runtime when it is newer, so it moves with the update (and with a rollback). */
function refreshRuntimeCopy(file, version, { dryRun, env, create = false }) {
  const dir = path.join(home(env), '.thumbgate', 'runtime');
  if (!create && !fs.existsSync(dir)) return { present: false, ok: true };
  console.log(`  runtime copy: ${dir}`);
  if (dryRun) return { present: true, ok: true };
  const au = require('./runtime-auto-update');
  const result = au.refreshRuntime(dir, version, {
    allowDowngrade: true,
    install: (staging, v) => au.defaultInstall(staging, v, undefined, file),
  });
  if (!result.ok) console.error(`  runtime copy was not updated (${result.reason}); the previous one is kept.`);
  return { present: true, ok: result.ok };
}

/**
 * What the newly installed version does right after an update: move the hook runtime to it (install.sh passes the
 * tarball it verified) and replace Gemini CLI hooks that an older init wrote under names Gemini never runs.
 * Without this the person had to run `thumbgate init` again before Gemini CLI was protected.
 */
function finishUpdate(argv = [], { env = process.env, pkgRoot = PKG_ROOT } = {}) {
  const tarball = (argv.find((a) => a.startsWith('--tarball=')) || '').slice('--tarball='.length);
  const version = currentVersion(pkgRoot);
  const runtime = readJson(path.join(home(env), '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json')).version;
  const { geminiIsWired, geminiRuntimeWarning, repairGeminiHooks } = require('./google-agent-hooks');
  let ok = true;
  // Gemini CLI's hooks need a runtime even when none is there yet: the first session may be offline. The package's
  // install step may already have repaired them, so ask whether ThumbGate gates Gemini, not whether a repair is due.
  const wired = geminiIsWired({ env });
  const create = !runtime && wired;
  if (tarball && runtime !== version && (runtime || create)) ok = refreshRuntimeCopy(path.resolve(tarball), version, { env, create }).ok;
  const repaired = repairGeminiHooks({ env });
  const warning = wired && !repaired.changed ? geminiRuntimeWarning(home(env)) : ''; // a repair says it itself
  if (warning) console.error(`[thumbgate] ${warning}`);
  return ok && !repaired.error ? 0 : 1;
}

/** Hand over to the version that was just installed: this process still runs the old code. */
function finishWithInstalledVersion({ method, env, file }) {
  const root = method === 'runtime' ? path.join(home(env), '.thumbgate', 'runtime', 'node_modules') : npmRootGlobal();
  const cli = path.join(root, 'thumbgate', 'bin', 'cli.js');
  // A rollback can install a version from before this command existed.
  if (!root || !fs.existsSync(cli) || !fs.readFileSync(cli, 'utf8').includes("case 'finish-update'")) return;
  const r = spawnSync(process.execPath, [cli, 'finish-update', ...(file ? [`--tarball=${file}`] : [])], { stdio: 'inherit', env });
  if (r.status !== 0) console.error('  warning: ThumbGate was updated, but its hooks were not. Run  thumbgate init  to finish.');
}

async function installFromChannel(version, { dryRun, env, method }) {
  const { channelSha, downloadVerified } = require('./channel-update');
  const sha = await channelSha(version, { env });
  if (!sha) { console.error(`Version ${version} is not on the GitHub release channel (or it was withdrawn).`); return 1; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-update-'));
  try {
    const file = dryRun ? path.join(dir, `thumbgate-${version}.tgz`) : await downloadVerified(dir, version, sha, { env });
    console.log(`  SHA-256 ${dryRun ? 'to verify' : 'verified'}: ${sha}`);
    if (method !== 'runtime') {
      const code = installGlobal(file, { dryRun });
      if (code !== 0) return code;
    }
    const rt = refreshRuntimeCopy(file, version, { dryRun, env });
    if (method === 'runtime' && !rt.ok) return 1;
    if (!dryRun) finishWithInstalledVersion({ method, env, file });
    return 0;
  } catch (err) {
    console.error(`Update failed before installing anything: ${err.message}`);
    return 1;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
  }
}

/**
 * Run the update. Returns an exit code. `io` lets tests capture output.
 */
async function runUpdate(argv = [], { env = process.env, pkgRoot = PKG_ROOT } = {}) {
  const flag = (name) => argv.includes(`--${name}`);
  const value = (name) => {
    const eq = argv.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
  };
  const dryRun = flag('dry-run');
  const pinned = value('version');
  const channel = value('channel') || 'latest';
  if (pinned && !VERSION_RE.test(pinned)) { console.error(`--version must look like 1.99.3 (got "${pinned}").`); return 2; }
  if (!['latest', 'stable'].includes(channel)) { console.error('--channel must be latest or stable.'); return 2; }

  const method = detectInstallMethod({ pkgRoot, env });
  const current = currentVersion(pkgRoot);
  console.log(`ThumbGate ${current} (installed as: ${method})`);

  if (PACKAGE_MANAGERS[method] && !flag('check') && (pinned || channel === 'stable')) {
    console.log(`${PACKAGE_MANAGERS[method].name} always installs the newest version, so it cannot follow ${pinned ? `version ${pinned}` : 'the stable channel'}. Nothing was changed.`);
    return 1;
  }
  const target = pinned || await targetVersion({ channel, env });
  if (!target && PACKAGE_MANAGERS[method] && !flag('check')) {
    // The package manager does not need our release channel, so its command still works when the lookup is off or fails.
    console.log(`${PACKAGE_MANAGERS[method].name} manages this copy. Update it with: ${PACKAGE_MANAGERS[method].command}`);
    return 0;
  }
  if (!target) { console.error('Could not reach the release channel. Check your connection and try again.'); return 1; }
  writeJson(stateFile(env), { ...readJson(stateFile(env)), latestVersion: target, checkedAt: Date.now() });

  if (flag('check')) {
    console.log(compare(current, target) < 0 ? `Update available: ${target}. Run: thumbgate update` : `Up to date (${current}).`);
    return 0;
  }
  if (!pinned && compare(current, target) >= 0) {
    console.log(`Already on the newest ${channel} version (${current}).`);
    if (!dryRun && method !== 'source') require('./google-agent-hooks').repairGeminiHooks({ env });
    // The hook runtime copy can lag behind an up-to-date install; hooks run it, so bring it forward too.
    const rtVersion = readJson(path.join(home(env), '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json')).version
      || readJson(path.join(home(env), '.thumbgate', 'runtime', 'package.json')).version;
    if (rtVersion && compare(rtVersion, current) < 0 && method !== 'plugin' && method !== 'source') {
      console.log(`  hook runtime is ${rtVersion}; updating it to ${current}`);
      return installFromChannel(current, { dryRun, env, method: 'runtime' });
    }
    return 0;
  }

  console.log(`Updating ${current} → ${target}`);
  if (method === 'source') {
    console.log('This is a git checkout. Update it with: git pull');
    return 0;
  }
  if (method === 'plugin') {
    if (pinned) {
      console.log(`A plugin follows its marketplace and cannot be pinned. To run ${pinned}, use the installer: curl -fsSL https://thumbgate.ai/install.sh | sh -s -- --version ${pinned}`);
      return 1;
    }
    const r = runCommand('claude', ['plugin', 'update', PLUGIN_REF], { dryRun });
    if (r.error || r.status !== 0) {
      console.log(`Run this inside Claude Code instead: /plugin → Marketplaces → thumbgate-marketplace → Update, or  claude plugin update ${PLUGIN_REF}`);
      return r.status || 1;
    }
    console.log('Now run /reload-plugins in Claude Code. Turn on auto-update once: /plugin → Marketplaces → thumbgate-marketplace → Enable auto-update.');
    return 0;
  }
  if (method === 'npx') {
    console.log('npx fetches its own copy. For updates that stay current, install once: curl -fsSL https://thumbgate.ai/install.sh | sh');
    return 0;
  }
  if (PACKAGE_MANAGERS[method]) {
    // The package manager owns these files. An npm install on top would leave two copies fighting over one command.
    const { name, command } = PACKAGE_MANAGERS[method];
    console.log(`${name} manages this copy. Update it with: ${command}`);
    return 0;
  }
  // global (install.sh, npm install -g) and runtime copies update from the verified GitHub tarball.
  const code = await installFromChannel(target, { dryRun, env, method });
  if (code === 0) console.log(`Done. Check with: thumbgate version`);
  return code;
}

/**
 * The once-a-day session-start line. Reads the cached newest version only (never waits on the network) and starts a
 * detached `thumbgate update --check` when the cache is stale. Returns a string or null.
 */
function dailyNotice({ env = process.env, pkgRoot = PKG_ROOT, now = Date.now(), refresh = true, cliPath = path.join(PKG_ROOT, 'bin', 'cli.js') } = {}) {
  if (env.THUMBGATE_UPDATE_NOTICE === '0') return null;
  const file = stateFile(env);
  const state = readJson(file);
  const current = currentVersion(pkgRoot);
  if (refresh && (!state.checkedAt || now - state.checkedAt > NOTICE_EVERY_MS)) {
    try {
      spawn(process.execPath, [cliPath, 'update', '--check'], { detached: true, stdio: 'ignore', env: { ...env, THUMBGATE_UPDATE_NOTICE: '0' } }).unref();
    } catch { /* the notice just waits for the next session */ }
  }
  if (!VERSION_RE.test(state.latestVersion || '') || compare(current, state.latestVersion) >= 0) return null;
  if (state.noticeAt && now - state.noticeAt < NOTICE_EVERY_MS) return null;
  writeJson(file, { ...state, noticeAt: now });
  return `ThumbGate ${state.latestVersion} is available (you have ${current}). Update: thumbgate update`;
}

// The "what did ThumbGate do for me lately" line at session start. A person who sees one block and then never hears from
// ThumbGate again has no reason to come back. ONE short line, at most every 3 days, only when the audit trail holds blocks
// held in the last 7 days. Local only: reads this machine's audit trail, writes one small state file, sends nothing.
// Off with THUMBGATE_VALUE_NOTICE=0.
const VALUE_NOTICE_EVERY_MS = 3 * 24 * 60 * 60 * 1000;
const VALUE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function valueNotice({ env = process.env, now = Date.now(), report = (at) => require('./block-report').buildBlockReport({ sinceMs: VALUE_WINDOW_MS, now: at }) } = {}) {
  if (env.THUMBGATE_VALUE_NOTICE === '0') return null;
  try {
    const file = path.join(home(env), '.thumbgate', 'value-notice.json');
    const state = readJson(file);
    if (state.shownAt && now - state.shownAt < VALUE_NOTICE_EVERY_MS) return null;
    const held = Number(((report(now) || {}).totals || {}).held) || 0;
    if (held < 1) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...state, shownAt: now, held }));
    const text = `ThumbGate held ${held === 1 ? 'one risky tool call' : `${held} risky tool calls`} in the last 7 days. See them: thumbgate recap`;
    // Liveness (optional, on by default, scripts/liveness.js): a red glove and "saved you" wording. Off leaves the text exactly as it was.
    const live = require('./liveness');
    return live.isOn('saves', { env }) ? `${live.glove('red', { env })}Stopped ${held === 1 ? 'one risky command' : `${held} risky commands`} this week, and each block stood. ${text}` : text;
  } catch {
    return null;
  }
}

const FIRST_THUMB_EVERY_MS = 24 * 60 * 60 * 1000;
const FIRST_THUMB_MAX_SHOWS = 3;

// True when any known feedback log (this project's, the home fallback and ~/.thumbgate) holds a thumbs-down.
function hasCapturedFeedback(env = process.env) {
  const files = [path.join(home(env), '.thumbgate', 'feedback-log.jsonl')];
  try { files.push(...require('./feedback-paths').listFeedbackArtifactPaths('feedback-log.jsonl')); } catch { /* home log only */ }
  const isDown = (line) => {
    try {
      const e = JSON.parse(line);
      return [e.signal, e.feedback, e.type].some((v) => ['down', 'negative', 'thumbs_down', 'thumbs-down'].includes(String(v || '').toLowerCase()));
    } catch { return false; }
  };
  return [...new Set(files)].some((file) => {
    try { return fs.readFileSync(file, 'utf8').split('\n').some((line) => line.trim() && isDown(line)); } catch { return false; }
  });
}

// Nudge people who installed but never gave a thumbs-down (1 of 183 active installs did in the week to 19 Dec 2026).
// Shown at session start at most 3 times, a day apart, never once any feedback exists. Off with THUMBGATE_VALUE_NOTICE=0.
// It teaches the chat gesture, which every install that runs this hook also captures: a plugin has no `thumbgate` on PATH,
// and the old text printed a long `node '<plugin cache>/cli.js' capture ...` command to run in a terminal.
function firstThumbNotice({ env = process.env, now = Date.now(), hasFeedback = () => hasCapturedFeedback(env) } = {}) {
  if (env.THUMBGATE_VALUE_NOTICE === '0') return null;
  try {
    if (hasFeedback()) return null;
    const file = path.join(home(env), '.thumbgate', 'first-thumb-notice.json');
    const state = readJson(file);
    const shown = Number(state.shown) || 0;
    if (shown >= FIRST_THUMB_MAX_SHOWS) return null;
    if (state.shownAt && now - state.shownAt < FIRST_THUMB_EVERY_MS) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ shown: shown + 1, shownAt: now }));
    return 'ThumbGate has not learned a rule from you yet. When your agent does something wrong, type in chat: thumbs down: <what it did wrong>. ThumbGate then checks for it in your later sessions too.';
  } catch {
    return null;
  }
}

module.exports = { hasCapturedFeedback, detectInstallMethod, pickStable, stableVersion, targetVersion, runUpdate, finishUpdate, finishWithInstalledVersion, dailyNotice, valueNotice, firstThumbNotice, stateFile, compare };
