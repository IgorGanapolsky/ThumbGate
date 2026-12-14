#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verifyLicense, isProLicensed, isValidKey } = require('./license');

function readDiskOperatorKey(homeDir) {
  try {
    const configPath = path.join(homeDir, '.config', 'thumbgate', 'operator.json');
    if (!fs.existsSync(configPath)) return '';
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return config.operatorKey || config.apiKey || '';
  } catch {
    // Ignore missing or unreadable operator.json on personal machines
    return '';
  }
}

function resolveActiveTier(licenseResult, apiKey, options, env, homeDir) {
  // The local dashboard launches with the creator key's enterprise plan; the status line must say the same.
  let creator = false;
  try { creator = require('./pro-local-dashboard').isCreatorDev({ env, homeDir }); } catch { creator = false; }
  if (creator) return 'Enterprise';
  if ((licenseResult.valid && licenseResult.tier === 'enterprise') || apiKey.startsWith('tg_ent_')) {
    return 'Enterprise';
  }
  if (licenseResult.valid && licenseResult.tier === 'team') {
    return 'Team';
  }
  if (isProLicensed({ ...options, env, homeDir }) || apiKey.startsWith('tg_pro_')) {
    return 'Pro';
  }
  return 'Free';
}

// npm's latest as last seen by the background check (every 4h) (scripts/runtime-auto-update.js).
// A file read only: the status line never waits on the network. Empty unless it is newer than `version`.
function newerPublishedVersion(version, env = process.env) {
  try {
    const { stateFile, readState } = require('./runtime-auto-update');
    const { isOlder } = require('./check-update');
    let latest = String(readState(stateFile(env)).latestVersion || '');
    // The release channel is ahead of npm while npm publishing is suspended; take the newer of the two.
    try {
      const { stateFile: noticeFile, compare } = require('./update-command');
      const seen = String(JSON.parse(fs.readFileSync(noticeFile(env), 'utf8')).latestVersion || '');
      const ok = (v) => /^\d+\.\d+\.\d+$/.test(v);
      if (ok(seen) && (!ok(latest) || compare(latest, seen) < 0)) latest = seen;
    } catch { /* no channel check yet */ }
    return /^\d+\.\d+\.\d+$/.test(latest) && /^\d+\.\d+\.\d+$/.test(version) && isOlder(version, latest) ? latest : '';
  } catch {
    return '';
  }
}

function getStatuslineMeta(options = {}) {
  const pkg = require(path.join(__dirname, '..', 'package.json'));
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || '.';

  let apiKey = env.THUMBGATE_OPERATOR_KEY || env.THUMBGATE_API_KEY || '';
  if (apiKey && !isValidKey(apiKey, { env, homeDir })) {
    apiKey = '';
  }
  if (!apiKey) {
    apiKey = readDiskOperatorKey(homeDir);
  }

  const licenseResult = verifyLicense({ ...options, env, homeDir });
  const activeTier = resolveActiveTier(licenseResult, apiKey, options, env, homeDir);

  const version = String(pkg.version || '').trim() || 'unknown';
  return {
    version,
    tier: activeTier,
    latest: newerPublishedVersion(version, env),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  process.stdout.write(JSON.stringify(getStatuslineMeta()));
}

module.exports = { getStatuslineMeta };
