'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const INSTALL_HTML = fs.readFileSync(path.join(ROOT, 'public', 'install.html'), 'utf8');

test('/install renders the 2-axis Agent x Method (Plugin | MCP | CLI) matrix with Kling MCP split-card UX', () => {
  assert.match(INSTALL_HTML, /id="agent-setup-matrix"/);
  assert.match(INSTALL_HTML, /data-agent-matrix/);
  assert.match(INSTALL_HTML, /id="connect-panel" data-install-picker/);

  for (const agent of ['claude', 'grok', 'cursor', 'kiro', 'gemini', 'antigravity', 'codex', 'other']) {
    assert.match(INSTALL_HTML, new RegExp(`data-matrix-agent="${agent}"`), `missing agent tab: ${agent}`);
  }
  for (const method of ['plugin', 'mcp', 'cli']) {
    assert.match(INSTALL_HTML, new RegExp(`data-matrix-method="${method}"`), `missing method tab: ${method}`);
  }

  assert.match(INSTALL_HTML, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
  assert.match(INSTALL_HTML, /grok plugin install 'IgorGanapolsky\/ThumbGate' --trust/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/mcp/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/install\.sh/);
  assert.match(INSTALL_HTML, /https:\/\/thumbgate\.ai\/install\.ps1/);
  assert.match(INSTALL_HTML, /matrix-mcp-split/);
  assert.match(INSTALL_HTML, /Install via AI Agent/);
  assert.match(INSTALL_HTML, /Install MCP manually/);
  assert.match(INSTALL_HTML, /Recommended/);
  assert.match(INSTALL_HTML, /Please help me set up a new custom MCP server via the following endpoint/);
  assert.match(INSTALL_HTML, /"thumbgate": \{"url": "https:\/\/thumbgate\.ai\/mcp"\}/);
  assert.match(INSTALL_HTML, /ThumbGate Universal Installer/);
});

test('/install matrix stays honest on MCP advisory scope, Gemini CLI shell blocking, and Codex status', () => {
  assert.match(INSTALL_HTML, /MCP tools alone cannot block local shell commands/i);
  assert.match(INSTALL_HTML, /Gemini CLI local shell blocking \(latest release\)/);
  assert.match(INSTALL_HTML, /verification pending/i);
  assert.doesNotMatch(INSTALL_HTML, /npx thumbgate init/);
  assert.doesNotMatch(INSTALL_HTML, /No terminal\?/);
  assert.doesNotMatch(INSTALL_HTML, /buy the diagnostic/i);
});
