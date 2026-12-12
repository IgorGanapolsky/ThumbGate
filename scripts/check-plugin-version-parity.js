#!/usr/bin/env node
'use strict';

// Fails when the Claude plugin's version sources disagree. Claude Code reads `version` from plugin.json and it wins
// over the marketplace entry, so a plugin.json that is not bumped means installed users never get the new code.
//
//   node scripts/check-plugin-version-parity.js           files only: package.json, plugin.json, marketplace.json
//   node scripts/check-plugin-version-parity.js --live    also the newest release on the GitHub channel (daily run)

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function readJson(rel, root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

/** Every place a version lives, as { label, version }. Pure on `root`. */
function collect(root = ROOT) {
  const out = [{ label: 'package.json', version: readJson('package.json', root).version }];
  out.push({ label: '.claude-plugin/plugin.json', version: readJson('.claude-plugin/plugin.json', root).version });
  const mp = readJson('.claude-plugin/marketplace.json', root);
  out.push({ label: '.claude-plugin/marketplace.json (top)', version: mp.version });
  for (const p of mp.plugins || []) out.push({ label: `.claude-plugin/marketplace.json (plugin ${p.name})`, version: p.version });
  return out;
}

function mismatches(entries) {
  const ref = entries[0].version;
  return entries.filter((e) => e.version !== ref).map((e) => `${e.label} is ${e.version || 'missing'}, package.json is ${ref}`);
}

async function main(argv) {
  const entries = collect();
  if (argv.includes('--live')) {
    const { channelLatest } = require('./channel-update');
    const live = await channelLatest({ env: process.env });
    if (live) entries.push({ label: 'GitHub channel latest.txt', version: live.version });
    else console.log('note: the GitHub channel could not be read, so it was not checked');
  }
  const bad = mismatches(entries);
  if (bad.length) {
    console.error('Plugin version sources disagree:\n  ' + bad.join('\n  ') + '\nRun: node scripts/sync-version.js');
    return 1;
  }
  console.log(`All ${entries.length} version sources say ${entries[0].version}.`);
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });

module.exports = { collect, mismatches };
