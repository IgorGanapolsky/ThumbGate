#!/usr/bin/env node
'use strict';

// Host plugins update through their host. Only the CLI uses portable releases.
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
const RELEASE_API = 'https://api.github.com/repos/IgorGanapolsky/ThumbGate/releases/tags/channel-portable';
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

function detectInstallMethod({ pkgRoot = PKG_ROOT, env = process.env } = {}) {
  const real = (() => { try { return fs.realpathSync(pkgRoot); } catch { return pkgRoot; } })();
  const norm = real.split(path.sep).join('/');
  if (fs.existsSync(path.join(real, '.git'))) return 'source';
  if (/\/\.claude\/plugins\//.test(norm) || (env.CLAUDE_PLUGIN_ROOT && path.resolve(env.CLAUDE_PLUGIN_ROOT) === path.resolve(real))) return 'plugin';
  if (/\/\.thumbgate\/runtime\//.test(norm)) return 'runtime';
  if (path.basename(path.dirname(real))==='thumbgate' && path.basename(path.dirname(path.dirname(real)))==='lib'
    && readJson(path.join(real,'package.json')).thumbgatePortable===1) return 'portable';
  if (readJson(path.join(real,'package.json')).thumbgatePortable===1) return 'embedded';
  return 'legacy';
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
    const at = Date.parse(asset.created_at || '');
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

function installFromChannel(version,{dryRun,env,pkgRoot}) {
  const script=path.join(pkgRoot,'public','install.sh');
  const prefix=path.resolve(pkgRoot,'../../..');
  if (!fs.existsSync(script) || process.platform==='win32') {
    console.error('Use the ThumbGate installer for this platform.');
    return 1;
  }
  const {DEFAULT_BASE}=require('./channel-update');
  const result=spawnSync('sh',[script,'--version',version],{stdio:'inherit',env:{
    ...env,THUMBGATE_PREFIX:prefix,THUMBGATE_BASE_URL:env.THUMBGATE_CHANNEL_BASE_URL || DEFAULT_BASE,
    THUMBGATE_DRY_RUN:dryRun?'1':'0',
  }});
  return result.status ?? 1;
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

  const target = pinned || await targetVersion({ channel, env });
  if (!target) { console.error('Could not reach the release channel. Check your connection and try again.'); return 1; }
  writeJson(stateFile(env), { ...readJson(stateFile(env)), latestVersion: target, checkedAt: Date.now() });

  if (flag('check')) {
    console.log(compare(current, target) < 0 ? `Update available: ${target}. Run: thumbgate update` : `Up to date (${current}).`);
    return 0;
  }
  if (!pinned && compare(current, target) >= 0) {
    console.log(`Already on the newest ${channel} version (${current}).`);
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
  if (method !== 'portable') {
    console.error(method==='embedded' ? 'Update this integration from its host.' : 'Install the portable CLI and run thumbgate init to migrate.');
    return 1;
  }
  const code = installFromChannel(target, {dryRun,env,pkgRoot});
  if (code===0 && !dryRun) console.log('Done. Check with thumbgate version.');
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
    return `ThumbGate held ${held === 1 ? 'one risky tool call' : `${held} risky tool calls`} in the last 7 days. See them: thumbgate recap`;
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

module.exports = { hasCapturedFeedback, detectInstallMethod, pickStable, stableVersion, targetVersion, runUpdate, dailyNotice, valueNotice, firstThumbNotice, stateFile, compare };
