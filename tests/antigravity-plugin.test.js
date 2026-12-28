'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'antigravity');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const mcpOauth = require('../scripts/mcp-oauth');

test('plugins/antigravity/plugin.json meets Antigravity Marketplace strict manifest requirements', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.equal(manifest.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(manifest.name, 'thumbgate');
  assert.equal(manifest.displayName, 'ThumbGate');
  assert.doesNotMatch(manifest.displayName, /^(Antigravity|Gemini|Claude|Cursor)\b/i);
  assert.equal(manifest.version, pkg.version);
  assert.ok(manifest.description.length >= 40 && manifest.description.length <= 180);
  assert.equal(manifest.logo, 'assets/logo.png');
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.logo)), 'bundled logo exists');
  assert.equal(manifest.suggestedPrompts.length, 3);
  for (const p of manifest.suggestedPrompts) assert.ok(typeof p === 'string' && p.trim().length > 10);
  assert.match(manifest.homepage, /^https:\/\//);
  assert.match(manifest.repository, /^https:\/\//);
  assert.match(manifest.author.url, /^https:\/\//);
});

test('plugins/antigravity/mcp_config.json ships Remote-Agents-compatible HTTPS MCP with no secrets', () => {
  const raw = fs.readFileSync(path.join(PLUGIN_DIR, 'mcp_config.json'), 'utf8');
  assert.doesNotMatch(raw, /clientSecret|sk_live|tg_live/i);
  const cfg = JSON.parse(raw);
  assert.equal(cfg.mcpServers.thumbgate.url, 'https://thumbgate.ai/mcp');
});

test('plugins/antigravity bundles valid skill frontmatter, always-on rule, and README', () => {
  const skill = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'thumbgate-safety', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\n[\s\S]*name:\s*thumbgate-safety\n[\s\S]*description:\s*.+\n[\s\S]*---/);
  const rule = fs.readFileSync(path.join(PLUGIN_DIR, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(rule.includes('gate_check') && rule.includes('capture_feedback'));
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, 'README.md'), 'utf8');
  const readmeUrls = readme.match(/https:\/\/[^\s`"'<>)]+/g) || [];
  const hasMcpEndpoint = readmeUrls.some((rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      return parsed.origin === 'https://thumbgate.ai' && parsed.pathname === '/mcp';
    } catch {
      return false;
    }
  });
  assert.ok(hasMcpEndpoint && readme.includes('Remote Agents'));
});

test('ThumbGate OAuth RFC 7591 registration accepts Antigravity local and Remote Agents callback URIs', () => {
  const store = mcpOauth.createStore();
  const res = mcpOauth.registerClient(store, {
    client_name: 'Google Antigravity Remote',
    redirect_uris: [
      'https://antigravity.google/oauth-callback',
      'https://antigravity.google.com/oauth/callback',
    ],
  });
  assert.ok(!res.error, `unexpected OAuth DCR error: ${res.error}`);
  assert.ok(res.client_id);
  assert.deepEqual(res.redirect_uris, [
    'https://antigravity.google/oauth-callback',
    'https://antigravity.google.com/oauth/callback',
  ]);
});
