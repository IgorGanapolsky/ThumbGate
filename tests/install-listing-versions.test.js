'use strict';
// The install page listed VS Code 1.28.1, Open VSX 1.40.10 and MCP Registry 1.39.1 while npm was on
// 1.60.0 (docs grade, 2026-12-01). Listing versions are no longer printed (a listing can lag npm if its
// publish is skipped); scripts/docs-drift-check.js --live compares them with npm daily. sync-version.js keeps
// the JSON-LD softwareVersion on the npm version, and this pins that no old release number reappears.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const { version } = require(path.join(root, 'package.json'));
const html = fs.readFileSync(path.join(root, 'public', 'install.html'), 'utf8');

test('install page softwareVersion matches package.json', () => {
  assert.match(html, new RegExp(`"softwareVersion": "${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
});

test('install page names no other release number', () => {
  const versions = [...html.matchAll(/\b1\.\d{1,3}\.\d{1,3}\b/g)].map((m) => m[0]).filter((v) => v !== version);
  assert.deepEqual(versions, [], 'stale release numbers on public/install.html');
  assert.doesNotMatch(html, /releases\/tag\/v/, 'link GitHub Release to /releases/latest');
});

test('install page offers no npx or npm install command', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'install.html'), 'utf8');
  const commands = [...html.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1]);
  const offenders = commands.filter((c) => /\bnpx\b|\bnpm\s+(i|install)\b|thumbgate@latest/.test(c));
  assert.deepEqual(offenders, []);
  assert.doesNotMatch(html, /"command"\s*:\s*"npx"/);
});
