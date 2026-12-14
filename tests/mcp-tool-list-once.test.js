'use strict';
// One session loads ThumbGate's tool list once.
//
// Claude Code names an MCP tool `mcp__<server>__<tool>`, so two config files that
// declare the same server name put two copies of every tool in one session
// (Claude Enterprise review, 14 Dec 2026: the plugin's ~50 tools loaded twice).
// The plugin manifest is the one registration that ships to users; nothing else
// in the repository may repeat its server name.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// Config files Claude Code can read MCP servers from in this repository.
const CONFIG_FILES = ['.claude-plugin/plugin.json', '.mcp.json', 'opencode.json'];

function serversIn(file) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) return { file, names: [] };
  const manifest = JSON.parse(fs.readFileSync(full, 'utf8'));
  const servers = manifest && typeof manifest.mcpServers === 'object' && manifest.mcpServers ? manifest.mcpServers : {};
  return { file, names: Object.keys(servers) };
}

test('no MCP server name is declared twice across the repo configs', () => {
  const seen = new Map();
  const duplicates = [];
  for (const { file, names } of CONFIG_FILES.map(serversIn)) {
    for (const name of names) {
      if (seen.has(name)) duplicates.push(`${name} in ${seen.get(name)} and ${file}`);
      else seen.set(name, file);
    }
  }
  assert.deepStrictEqual(
    duplicates,
    [],
    `a server declared twice loads its tools twice (mcp__<server>__<tool>): ${duplicates.join('; ')}`,
  );
});

test('the repo root does not re-register the server the plugin ships', () => {
  const plugin = serversIn('.claude-plugin/plugin.json');
  assert.ok(plugin.names.includes('thumbgate'), 'the plugin manifest registers the thumbgate server');
  const root = serversIn('.mcp.json');
  assert.deepStrictEqual(
    root.names,
    [],
    'the repo root must not declare an MCP server the plugin already ships, or every mcp__thumbgate__* tool appears twice',
  );
});
