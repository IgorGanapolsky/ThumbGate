'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('AGENT-4616: /calculator page ships zero-signup 3-step AI agent mistake cost calculator with no innerHTML', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'calculator.html'), 'utf8');
  assert.match(html, /Free · 3 min · No signup/i);
  assert.match(html, /What are repeat AI agent mistakes costing your team\?/i);
  assert.match(html, /id="calc-seats"/);
  assert.match(html, /id="out-total"/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
  assert.match(server, /pathname === '\/calculator'/);
});

test('AGENT-4594: plugins/chatgpt v0.3.0 bundle is versioned with unified ThumbGate MCP casing and cross-agent sync copy', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'chatgpt', 'plugin.json'), 'utf8'));
  const codexPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'chatgpt', '.codex-plugin', 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'chatgpt', 'mcp.json'), 'utf8'));
  const dotMcp = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'chatgpt', '.mcp.json'), 'utf8'));
  assert.equal(plugin.version, '0.3.0');
  assert.equal(codexPlugin.version, '0.3.0');
  assert.match(plugin.description, /ChatGPT, Claude, Grok Build, Codex, and Kiro/);
  assert.ok(mcp.mcpServers.ThumbGate, 'mcp.json uses ThumbGate casing');
  assert.ok(dotMcp.mcpServers.ThumbGate, '.mcp.json uses ThumbGate casing');
  assert.equal(mcp.mcpServers.thumbgate, undefined);
  assert.ok(fs.existsSync(path.join(ROOT, 'plugins', 'chatgpt', 'assets', 'icon.png')));
  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'chatgpt-app.html'), 'utf8');
  assert.match(appHtml, /https:\/\/chatgpt\.com\/plugins\/Plugin_91cf388bb25081919deebca887a7e429/);
});
