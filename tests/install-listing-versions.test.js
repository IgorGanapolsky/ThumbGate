'use strict';
// The install page listed VS Code 1.28.1, Open VSX 1.40.10 and MCP Registry 1.39.1 while npm was on
// 1.60.0 (docs grade, 2026-12-01). scripts/sync-version.js now rewrites every data-release-version
// marker and the JSON-LD softwareVersion; this pins that nothing else on the page names an old release.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const { version } = require(path.join(root, 'package.json'));
const html = fs.readFileSync(path.join(root, 'public', 'install.html'), 'utf8');

test('install page listing versions match package.json', () => {
  const markers = [...html.matchAll(/data-release-version[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.ok(markers.length >= 4, 'npm-backed listings carry data-release-version markers');
  for (const v of markers) assert.equal(v, version);
  assert.match(html, new RegExp(`"softwareVersion": "${version.replace(/\./g, '\\.')}"`));
});

test('install page names no other release number', () => {
  const versions = [...html.matchAll(/\b1\.\d{1,3}\.\d{1,3}\b/g)].map((m) => m[0]).filter((v) => v !== version);
  assert.deepEqual(versions, [], 'stale release numbers on public/install.html');
  assert.doesNotMatch(html, /releases\/tag\/v/, 'link GitHub Release to /releases/latest');
});
