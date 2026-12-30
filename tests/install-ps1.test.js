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
  assert.match(ps1, /-OutFile\s+\$LatestPath/);
  assert.match(ps1, /Get-Content\s+-Path\s+\$LatestPath\s+-Raw/);
  assert.match(ps1, /\$LatestFields\s*=\s*\$LatestLine\s*-split\s*'\\s\+'/);
  assert.match(ps1, /\$PointerSha/);
  assert.match(ps1, /'npm\.cmd'/);
  assert.match(ps1, /finish-update[\s\S]*if\s*\(\$LASTEXITCODE\s*-ne\s*0\)/);
  assert.doesNotMatch(ps1, /registry\.npmjs\.org\/thumbgate/i);
  assert.doesNotMatch(ps1, /npx\s+thumbgate/i);

  const pkg = JSON.parse(read('package.json'));
  assert.ok(
    Array.isArray(pkg.files) && pkg.files.includes('public/install.ps1'),
    'package.json files allowlist must include public/install.ps1 so packaged API servers serve /install.ps1',
  );
});

test('server.js serves /install.ps1 with 200 text/plain and the PowerShell installer body', async () => {
  const http = require('node:http');
  const prevInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  const { startServer } = require('../src/api/server');
  const started = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${started.port}/install.ps1`, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (chunk) => { body += chunk; });
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
      });
      req.on('error', reject);
    });
    assert.equal(res.status, 200);
    assert.match(String(res.headers['content-type'] || ''), /text\/plain/i);
    assert.equal(res.body, read('public/install.ps1'));
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    if (prevInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
    else process.env.THUMBGATE_ALLOW_INSECURE = prevInsecure;
  }
});

test('update-command checks installed runtime package version under node_modules/thumbgate/package.json', () => {
  const updateCmd = read('scripts/update-command.js');
  assert.match(updateCmd, /runtime',\s*'node_modules',\s*'thumbgate',\s*'package\.json'/);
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
  // apply_patch was run through the real Codex CLI (scripts/prove-codex.js); nothing else non-shell was.
  assert.match(codexPluginHtml, /<code>apply_patch<\/code> are checked too/i);
  const indexHtml = read('public/index.html');
  assert.doesNotMatch(indexHtml, /npx\s+(-y\s+)?thumbgate\s+(init|serve|capture|doctor|install)/i, 'public/index.html must not advertise npx thumbgate install/CLI commands');
});
