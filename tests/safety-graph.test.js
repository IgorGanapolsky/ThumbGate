'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('AGENT-4716: /graph ships local-first safety constellation graph + timeline scrubber without innerHTML', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'graph.html'), 'utf8');
  assert.match(html, /ThumbGate Safety Memory Graph/);
  assert.match(html, /id="graph-canvas"/);
  assert.match(html, /id="sparkline-svg"/);
  assert.match(html, /id="inspector-drawer"/);
  assert.match(html, /id="play-btn"/);
  assert.match(html, /100% Local-First &amp; Project-Scoped/);
  assert.match(html, /tl', 'scrub'/);
  assert.match(html, /\/v1\/dashboard/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  assert.doesNotMatch(html, /document\.write\s*\(/);
});

test('AGENT-4716: /graph is wired in server.js, sitemap, and package.json files', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
  assert.match(server, /path:\s*'\/graph'/);
  assert.match(server, /pathname === '\/graph' \|\| pathname === '\/graph\.html'/);
  assert.match(server, /pageType:\s*'safety_memory_graph'/);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('public/graph.html'), 'public/graph.html listed in package.json files');
});
