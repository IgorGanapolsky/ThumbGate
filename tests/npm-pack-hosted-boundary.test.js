'use strict';

// npm pack boundary guard (2026-12-20 IP moat fix).
// The published MIT tarball must not ship hosted Team / billing / Stripe-webhook /
// operator-grant surfaces or grant stores. Detection is deterministic: it runs
// npm pack --dry-run --json and inspects the packed file list and contents.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function packedFiles() {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(out);
  const pkg = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  return pkg.files.map((f) => f.path);
}

// Hosted-surface markers: route registrations and grant writers that belong to the
// operated hosted service, not to the local MIT client.
const HOSTED_MARKERS = [
  { id: 'team-routes', re: /['"`]\/v1\/team\// },
  { id: 'billing-webhook', re: /['"`]\/v1\/billing\/webhook['"`]/ },
  { id: 'stripe-webhook', re: /['"`]\/webhook\/stripe['"`]/ },
  { id: 'operator-grant', re: /function\s+operatorGrant\s*\(/ },
];

// Files that must never ship in the public tarball.
const FORBIDDEN_PACKED_PATHS = [
  /^(.+\/)?team-store\.json$/,
  /^(.+\/)?operator-grants?\.json$/,
  /^docs\/business\/OUTREACH_TARGETS\.md$/,
  /^docs\/commercial\/sales\//,
  /^config\/outreach-seed\.json$/,
];

// Known hosted surfaces still shipped today (baseline 2026-12-20).
// This is a ratchet: the list may shrink, never grow. Removing a surface from the
// tarball requires deleting it from this list, which keeps the guard honest.
const KNOWN_HOSTED_SURFACES = {
  'src/api/server.js': ['team-routes', 'billing-webhook', 'stripe-webhook'],
  'scripts/team-rules.js': ['operator-grant', 'team-routes'],
};

function detectHostedSurfaces(files) {
  const found = {};
  for (const file of files) {
    if (!/\.(js|cjs|mjs)$/.test(file)) continue;
    let text;
    try { text = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { continue; }
    const hits = HOSTED_MARKERS.filter((m) => m.re.test(text)).map((m) => m.id);
    if (hits.length) found[file] = hits.sort();
  }
  return found;
}

test('npm tarball never ships grant stores or private commercial lists', () => {
  const files = packedFiles();
  assert.ok(files.length > 100, 'npm pack --dry-run returned a plausible file list');
  const leaked = files.filter((f) => FORBIDDEN_PACKED_PATHS.some((re) => re.test(f)));
  assert.deepEqual(leaked, [], 'forbidden files in npm tarball: ' + leaked.join(', '));
});

test('hosted Team/billing/Stripe-webhook/grant surfaces in the npm tarball do not grow beyond the known baseline', () => {
  const found = detectHostedSurfaces(packedFiles());
  const unexpected = [];
  for (const [file, hits] of Object.entries(found)) {
    const known = new Set(KNOWN_HOSTED_SURFACES[file] || []);
    for (const hit of hits) if (!known.has(hit)) unexpected.push(file + ': ' + hit);
  }
  assert.deepEqual(unexpected, [], 'new hosted surfaces shipped in the public MIT tarball: ' + unexpected.join('; '));
});

test('hosted-surface detector is live (finds the known baseline markers)', () => {
  const found = detectHostedSurfaces(Object.keys(KNOWN_HOSTED_SURFACES));
  for (const [file, hits] of Object.entries(KNOWN_HOSTED_SURFACES)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), "baseline file is missing, update KNOWN_HOSTED_SURFACES: " + file);
    for (const hit of hits) {
      assert.ok((found[file] || []).includes(hit), 'detector should find ' + hit + ' in ' + file);
    }
  }
});
