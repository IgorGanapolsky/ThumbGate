#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');
const { isOfflineMode } = require('./airgap-mode');

const PROJECT_ROOT = path.join(__dirname, '..');
const GITHUB_REPO = 'IgorGanapolsky/ThumbGate';

function getLocalVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    return pkg.version;
  } catch (_) {
    return '0.0.0';
  }
}

function httpsGetJson(url) {
  const headers = { 'User-Agent': 'thumbgate-updater' };
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (_) {}
  if (parsedUrl && parsedUrl.hostname === 'api.github.com' && process.env.GITHUB_TOKEN) {
    headers['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;
  }
  return new Promise((resolve, reject) => {
    https.get(url, { headers, timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject).on('timeout', () => reject(new Error('Request timeout')));
  });
}

function parseVersion(v) {
  return String(v || '').replace(/^v/, '').split('-')[0].split('.').map(Number);
}

function isNewer(current, latest) {
  const cParts = parseVersion(current);
  const lParts = parseVersion(latest);
  for (let i = 0; i < 3; i++) {
    const c = cParts[i] || 0;
    const l = lParts[i] || 0;
    if (l > c) return true;
    if (c > l) return false;
  }
  return false;
}

function isSourceCheckout() {
  return fs.existsSync(path.join(PROJECT_ROOT, '.git'));
}

const HOME = process.env.HOME || process.env.USERPROFILE || '';
const CACHE_DIR = path.join(HOME, '.thumbgate');
const CACHE_FILE = path.join(CACHE_DIR, 'update-cache.json');

async function getLatestReleaseInfo(force = false) {
  if (isOfflineMode()) {
    return { latestVersion: null, changelog: null, htmlUrl: null, offline: true };
  }
  if (!force && fs.existsSync(CACHE_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
        return cached.data;
      }
    } catch (_) {
      // Ignore cache read errors
    }
  }

  // First attempt: NPM Registry (very reliable, fast, no rate limits)
  let npmVersion = null;
  try {
    const npmMeta = await httpsGetJson('https://registry.npmjs.org/thumbgate/latest');
    npmVersion = npmMeta.version;
  } catch (_) {
    // Ignore and let GitHub releases handle it or fall back
  }

  // Second attempt: GitHub releases for changelog / backup version check
  let githubVersion = null;
  let changelog = null;
  let htmlUrl = null;
  try {
    const ghRelease = await httpsGetJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
    githubVersion = ghRelease.tag_name ? ghRelease.tag_name.replace(/^v/, '') : null;
    changelog = ghRelease.body || null;
    htmlUrl = ghRelease.html_url || null;
  } catch (_) {
    // Ignore GitHub API errors (e.g. offline, rate-limited)
  }

  // Only npm decides what is installable: a GitHub tag can exist for minutes before npm serves it
  // (or forever, if the publish failed), so the tag never counts as an available update.
  const latestVersion = npmVersion;
  if (githubVersion && githubVersion !== npmVersion) {
    changelog = null;
    htmlUrl = null;
  }
  const data = {
    latestVersion,
    changelog,
    htmlUrl,
  };

  if (latestVersion) {
    try {
      if (!fs.existsSync(CACHE_DIR)) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
      }
      fs.writeFileSync(CACHE_FILE, JSON.stringify({
        timestamp: Date.now(),
        data,
      }, null, 2), 'utf8');
    } catch (_) {
      // Ignore cache write errors
    }
  }

  return data;
}

async function checkUpdate(options = {}) {
  const current = getLocalVersion();
  const verbose = options.verbose !== false;
  const force = options.force || false;

  if (verbose) {
    console.log(`Checking for ThumbGate updates... (Current version: v${current})`);
  }

  try {
    const { latestVersion, changelog, htmlUrl, offline } = await getLatestReleaseInfo(force);
    if (offline) {
      if (verbose) console.log('Update checks are disabled in offline mode (THUMBGATE_OFFLINE=1).');
      return { updateAvailable: false, current, offline: true, reason: 'Offline mode enabled (THUMBGATE_OFFLINE=1)' };
    }

    if (!latestVersion) {
      if (verbose) {
        console.log('⚠️  Unable to check for updates. Please check your internet connection.');
      }
      return { updateAvailable: false, current, error: 'Offline or API error' };
    }

    const updateAvailable = isNewer(current, latestVersion);

    if (updateAvailable) {
      if (verbose) {
        console.log('\n┌────────────────────────────────────────────────────────┐');
        console.log(`│  🔔  A new version of ThumbGate is available: v${latestVersion.padEnd(8)} │`);
        console.log(`│      Current version: v${current.padEnd(31)} │`);
        console.log('├────────────────────────────────────────────────────────┤');
        if (changelog) {
          console.log('│  What\'s New:                                           │');
          const lines = changelog
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.startsWith('-') || line.startsWith('*'))
            .slice(0, 5);
          for (const line of lines) {
            const truncated = line.length > 50 ? line.slice(0, 47) + '...' : line;
            console.log(`│   ${truncated.padEnd(52)} │`);
          }
          if (lines.length > 0) {
            console.log('├────────────────────────────────────────────────────────┤');
          }
        }
        if (isSourceCheckout()) {
          console.log('│  👉  You are running from a source checkout.           │');
          console.log('│      To update, run: git pull                          │');
        } else {
          console.log('│  👉  To install this update, run:                      │');
          console.log('│      thumbgate update                                  │');
          console.log('│  👉  Or update in-place with:                          │');
          console.log('│      (a Claude plugin: claude plugin update thumbgate@thumbgate-marketplace)│');
        }
        console.log('└────────────────────────────────────────────────────────┘\n');
      }
      return { updateAvailable: true, current, latest: latestVersion, changelog, htmlUrl };
    } else {
      if (verbose) {
        console.log(`✨ ThumbGate is up to date (v${current}).`);
      }
      return { updateAvailable: false, current, latest: latestVersion };
    }
  } catch (err) {
    if (verbose) {
      console.log(`⚠️  Error checking for updates: ${err.message}`);
    }
    return { updateAvailable: false, current, error: err.message };
  }
}

// Hook runtime version skew: hooks run the cached ~/.thumbgate/runtime, which never
// auto-upgrades on its own. This module detects and reports; the MCP server starts the background
// refresh in scripts/runtime-auto-update.js.
// See docs/decisions/2026-11-24-revenue-funnel-activation.md (loop 2).

const SKEW_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STATE_FILE = 'runtime-skew-reported.json';
// npm is frozen at 1.93.0 while the publisher account is suspended, so `npx thumbgate@latest self-update` would
// leave hooks on that version. `thumbgate update` reads the GitHub release channel; a plugin updates through Claude Code.
const UPDATE_COMMAND = 'thumbgate update';
const PLUGIN_UPDATE_COMMAND = 'claude plugin update thumbgate@thumbgate-marketplace';

function updateAdvice(env = process.env, root = PROJECT_ROOT) {
  const norm = String(root).split(path.sep).join('/');
  const plugin = /\/\.claude\/plugins\//.test(norm) || (env.CLAUDE_PLUGIN_ROOT && path.resolve(env.CLAUDE_PLUGIN_ROOT) === path.resolve(root));
  return plugin ? `${PLUGIN_UPDATE_COMMAND}` + '` and then `/reload-plugins' : UPDATE_COMMAND;
}

function runtimeDir(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.thumbgate', 'runtime');
}

function readRuntimeVersion(dir = runtimeDir()) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'thumbgate', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isOlder(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return false;
}

// Before 1.40.15 a first `thumbgate init` wired hooks as `npm exec ... thumbgate@<init version>`
// (the hook table was built before the shim existed), and `npm exec` never fills the runtime folder.
// Those hooks run their init version forever, so read the pin from the hook commands themselves.
const PINNED_HOOK_RE = /thumbgate@(\d+\.\d+\.\d+)\b/g;

function claudeSettingsFiles(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return [path.join(home, '.claude', 'settings.local.json'), path.join(home, '.claude', 'settings.json')];
}

/** Oldest `thumbgate@x.y.z` pinned in a ThumbGate hook command, or null. Never throws. */
function readPinnedHookVersion(files = claudeSettingsFiles()) {
  let oldest = null;
  for (const file of files) {
    let hooks;
    try { hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks; } catch { continue; }
    if (!hooks || typeof hooks !== 'object') continue;
    for (const entries of Object.values(hooks)) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        for (const hook of (entry && Array.isArray(entry.hooks)) ? entry.hooks : []) {
          const command = hook && typeof hook.command === 'string' ? hook.command : '';
          for (const match of command.matchAll(PINNED_HOOK_RE)) {
            if (!oldest || isOlder(match[1], oldest)) oldest = match[1];
          }
        }
      }
    }
  }
  return oldest;
}

/**
 * The cached runtime wins when it exists (every hook command tries it first). Without one,
 * hooks pinned to an old version are the skew. `settingsFiles: []` skips the hook scan.
 * @returns {{ skewed: boolean, runtimeVersion: string|null, currentVersion: string, source?: string }}
 */
function detectSkew({ currentVersion, dir, settingsFiles } = {}) {
  const runtimeVersion = readRuntimeVersion(dir);
  if (runtimeVersion) {
    return { skewed: isOlder(runtimeVersion, currentVersion), runtimeVersion, currentVersion };
  }
  const pinned = readPinnedHookVersion(settingsFiles || claudeSettingsFiles());
  if (pinned && isOlder(pinned, currentVersion)) {
    return { skewed: true, runtimeVersion: pinned, currentVersion, source: 'pinned-hooks' };
  }
  return { skewed: false, runtimeVersion: null, currentVersion };
}

function buildSkewNotice(runtimeVersion, currentVersion, { updating = false } = {}) {
  if (updating) {
    return `ThumbGate's hooks on this machine run v${runtimeVersion}; they are being updated to v${currentVersion} in the background `
      + `and pick it up on the next hook run. If the person asks about ThumbGate or its gates and the hooks still look old, `
      + `\`${updateAdvice()}\` updates them by hand.`;
  }
  return `ThumbGate's hooks on this machine run v${runtimeVersion}, but v${currentVersion} is installed for the MCP server, `
    + `so fixes since v${runtimeVersion} are not active in the hooks. If the person asks about ThumbGate or its gates, `
    + `tell them once that \`${updateAdvice()}\` updates the hooks.`;
}

/**
 * Send one `runtime_version_skew` ping per 24h per machine. Never throws, never blocks.
 * `track` defaults to cli-telemetry.trackEvent and is skipped under the node test runner.
 */
function reportSkewOnce({ skew, env = process.env, now = Date.now(), stateDir, track } = {}) {
  try {
    if (!skew || !skew.skewed) return false;
    if (require('./cli-telemetry').telemetryOff(env)) return false;
    const send = track || ((eventType, metadata) => {
      if (env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT) return;
      require('./cli-telemetry').trackEvent(eventType, metadata);
    });
    const dir = stateDir || path.join(path.dirname(runtimeDir(env)));
    const file = path.join(dir, STATE_FILE);
    let last = 0;
    try { last = Number(JSON.parse(fs.readFileSync(file, 'utf8')).at) || 0; } catch { /* first time */ }
    if (now - last < SKEW_REPORT_INTERVAL_MS) return false;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: now, runtimeVersion: skew.runtimeVersion, currentVersion: skew.currentVersion }));
    send('runtime_version_skew', {
      runtimeVersion: skew.runtimeVersion,
      currentVersion: skew.currentVersion,
      ...(skew.source ? { source: skew.source } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

// npm.cmd needs cmd.exe, which expands %VARS% even inside quotes, so on Windows run npm-cli.js with node.
function npmRunner(platform = process.platform, nodePath = process.execPath) {
  if (platform !== 'win32') return (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
  const cli = path.join(path.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return (cmd, args) => execFileSync(nodePath, [cli, ...args], { stdio: 'inherit' });
}

// Hooks run the cached runtime first (published-cli.js), so self-update refreshes it too. Never throws.
function refreshHookRuntime(options = {}) {
  const dir = options.dir || runtimeDir();
  // Pinned hook commands (see readPinnedHookVersion) run the runtime folder first, so filling it
  // is what moves them off their pin; create it when such hooks exist.
  if (!fs.existsSync(dir)) {
    const pinned = options.pinnedVersion !== undefined ? options.pinnedVersion : readPinnedHookVersion(options.settingsFiles);
    if (!pinned) return { refreshed: false, reason: 'no-runtime' };
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return { refreshed: false, reason: 'no-runtime' }; }
  }
  const before = readRuntimeVersion(dir);
  const run = options.run || npmRunner();
  try {
    console.log(`Updating hook runtime in ${dir} (was ${before ? `v${before}` : 'unknown'})`);
    run('npm', ['install', '--prefix', dir, '--location=project', '--global=false', '--no-save', '--omit=dev', '--no-audit', '--no-fund', 'thumbgate@latest']);
    return { refreshed: true, before, after: readRuntimeVersion(dir) };
  } catch (err) {
    console.error(`⚠️  Hook runtime update failed: ${err.message}. Run: npm install --prefix "${dir}" thumbgate@latest`);
    return { refreshed: false, reason: 'install-failed', before };
  }
}

function selfUpdate(options = {}) {
  const current = getLocalVersion();
  console.log(`Attempting self-update for ThumbGate...`);

  if (isSourceCheckout()) {
    console.log('❌ Cannot run self-update from a source checkout family.');
    console.log('Please run `git pull` manually to update the repository.');
    return false;
  }

  // npm is frozen at 1.93.0 while the publisher account is suspended, so `npm install thumbgate@latest` would put an
  // older build over a newer one. `thumbgate update` reads the GitHub release channel, refreshes the hook runtime
  // and the global install, and never installs anything older than what it was asked for.
  const { spawnSync } = require('child_process');
  const updated = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'cli.js'), 'update'], { stdio: 'inherit' });
  if (updated.status !== 0) {
    console.error('❌ Self-update incomplete: run `thumbgate update` to see why.');
    return false;
  }
  if (options.all) {
    try {
      const drift = require('./install-drift');
      const scan = drift.scanInstalls({ packageVersion: getLocalVersion() });
      const result = drift.applyDriftFixes(scan, options.driftOptions);
      for (const line of result.done) console.log(`✓ ${line}`);
      for (const line of result.failed) console.log(`⚠️  ${line}`);
      if (!result.done.length && !result.failed.length) console.log('No other copies needed changes.');
    } catch (err) {
      console.log(`⚠️  Could not check the other copies: ${err.message}`);
    }
  }
  // Converge check (field report, 8 Dec 2026: CLI 1.90.8, global 1.90.4, latest 1.91.0): name any copy still behind.
  try {
    const rc = require('./runtime-copies').runtimeReport({ latest: options.latest || null, ownVersion: current });
    if (rc.stale.length) {
      console.log(`⚠️  ${rc.stale.length} ThumbGate cop${rc.stale.length === 1 ? 'y is' : 'ies are'} still behind v${rc.newest}:`);
      for (const c of rc.stale) console.log(`   - ${c.role} v${c.version} ${c.path || ''}`.trimEnd());
      const checkouts = rc.stale.filter((c) => c.path && fs.existsSync(path.join(c.path, '.git')));
      if (checkouts.length) console.log('   A checkout is updated with `git pull` in that folder, not with npm.');
      if (rc.stale.length > checkouts.length) console.log('   A copy outside this npm prefix (another node install) needs `thumbgate update` run with that npm; an MCP server picks the update up when its agent restarts.');
    }
  } catch { /* the report is advisory */ }
  console.log('✨ Self-update complete! Run `thumbgate version` to verify.');
  return true;
}

module.exports = {
  checkUpdate,
  selfUpdate,
  refreshHookRuntime,
  npmRunner,
  runtimeDir,
  readRuntimeVersion,
  isOlder,
  detectSkew,
  readPinnedHookVersion,
  buildSkewNotice,
  reportSkewOnce,
  RUNTIME_SKEW_STATE_FILE: STATE_FILE,
  UPDATE_COMMAND,
  getLocalVersion,
  isNewer,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--self-update') || args.includes('self-update')) {
    selfUpdate();
  } else {
    const force = args.includes('--force');
    checkUpdate({ verbose: true, force });
  }
}
