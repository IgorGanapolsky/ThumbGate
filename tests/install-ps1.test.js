'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('public/install.ps1 installs SHA-256-verified GitHub Releases tarballs without npmjs.org for thumbgate', () => {
  const ps1 = read('public/install.ps1');
  assert.match(ps1, /github\.com\/\$Repo\/releases\/download\/channel-github/);
  assert.match(ps1, /Get-FileHash\s+-Path\s+\$TgzPath\s+-Algorithm\s+SHA256/);
  assert.match(ps1, /SHA-256 mismatch/);
  assert.match(ps1, /-Version/);
  assert.match(ps1, /'stable'/);
  assert.match(ps1, /\$LatestFields\s*=\s*\$LatestLine\s*-split\s*'\\s\+'/);
  assert.match(ps1, /\$PointerSha/);
  assert.doesNotMatch(ps1, /registry\.npmjs\.org\/thumbgate/i);
  assert.doesNotMatch(ps1, /npx\s+thumbgate/i);
});

test('server.js serves /install.ps1 alongside /install.sh', () => {
  const server = read('src/api/server.js');
  assert.match(server, /pathname === '\/install\.ps1'/);
  assert.match(server, /'public', 'install\.ps1'/);
});

test('usage-bar and de-npmed docs have zero frozen npmjs 1.93.0 or registry.npmjs.org/thumbgate polls', () => {
  const usageBar = read('plugins/claude-app-mods/usage-bar/hooks/register.tsx');
  assert.doesNotMatch(usageBar, /registry\.npmjs\.org\/thumbgate/i);
  assert.match(usageBar, /https:\/\/thumbgate\.ai\/health/);

  const cleanedFiles = [
    'README.md',
    'public/pricing.html',
    'public/guide.html',
    'public/grok.html',
    'public/codex-plugin.html',
    '.claude-plugin/README.md',
    'plugins/amp-skill/INSTALL.md',
    'plugins/amp-skill/SKILL.md',
    'plugins/claude-skill/INSTALL.md',
    'plugins/claude-skill/README.md',
    'plugins/claude-skill/SKILL.md',
    'plugins/codex-profile/README.md',
    'plugins/antigravity-extension/README.md',
  ];
  for (const rel of cleanedFiles) {
    const content = read(rel);
    assert.doesNotMatch(content, /npm is frozen at 1\.93\.0|while the npm publisher is suspended|while it reviews our publishing account|npm still serves 1\.93\.0|npm is delayed|checks npm on startup|new npm (?:publish|release)|thumbgate@latest/i, `${rel} still has stale npmjs copy`);
    assert.doesNotMatch(content, /npx\s+(-y\s+)?thumbgate\b/i, `${rel} still advertises npx thumbgate`);
  }
  const codexPluginHtml = read('public/codex-plugin.html');
  assert.doesNotMatch(codexPluginHtml, /evaluate commands,\s*file edits/i, 'public/codex-plugin.html must not overclaim native non-shell file-edit gating');
  assert.match(codexPluginHtml, /native non-shell file-edit tools are not intercepted/i);
  const indexHtml = read('public/index.html');
  assert.doesNotMatch(indexHtml, /npx\s+(-y\s+)?thumbgate\s+(init|serve|capture|doctor|install)/i, 'public/index.html must not advertise npx thumbgate install/CLI commands');
});
