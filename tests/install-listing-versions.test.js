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

// npm is frozen at 1.93.0, so no public page may tell a visitor to install ThumbGate from npm.
// A command an agent was refused (an `unblock` attempt) is an example, not an install step.
function publicHtmlFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return publicHtmlFiles(full);
    return e.name.endsWith('.html') ? [full] : [];
  });
}

test('no public page shows an npx or npm install command for ThumbGate', () => {
  const offenders = [];
  for (const file of publicHtmlFiles(path.join(root, 'public'))) {
    const html = fs.readFileSync(file, 'utf8');
    for (const m of html.matchAll(/<(?:code|pre)[^>]*>([\s\S]*?)<\/(?:code|pre)>/g)) {
      const text = m[1];
      if (/\bunblock\b/.test(text)) continue;
      if (/\bnpx(\s+-\S+)*\s+(--package\s+)?thumbgate\b|\bnpm\s+(i|install)(\s+-\S+)*\s+thumbgate\b|thumbgate@latest|"command"\s*:\s*"npx"[^}]*thumbgate/.test(text)) {
        offenders.push(path.relative(root, file) + ': ' + text.trim().slice(0, 80));
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('install page has no npx Claude Desktop config', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'install.html'), 'utf8');
  assert.doesNotMatch(html, /"command"\s*:\s*"npx"/);
});

// scripts/seo-gsd.js generates guide, compare and learn pages at build time, so the static-file scan above
// does not see its text. The live /guides/claude-desktop still said "npx thumbgate init" until this pin.
test('the generated SEO pages never tell a reader to run npx thumbgate', () => {
  const src = fs.readFileSync(path.join(root, 'scripts', 'seo-gsd.js'), 'utf8');
  const hits = src.split('\n').filter((line) => /\bnpx(\s+-\S+)*\s+thumbgate\b|thumbgate@latest/.test(line));
  assert.deepEqual(hits, []);
});
