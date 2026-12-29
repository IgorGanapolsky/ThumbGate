'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { thumbgatePluginState, pluginWiring } = require('../scripts/plugin-install');
const { generateAgentReadinessReport, reportToText } = require('../scripts/agent-readiness');

const PKG_ROOT = path.join(__dirname, '..');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function enablePlugin(homeDir) {
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'thumbgate@thumbgate-marketplace': true } }),
  );
}

test('this package ships a plugin manifest that wires the gate, the Stop check and the MCP server', () => {
  const wiring = pluginWiring(PKG_ROOT);
  assert.deepEqual(wiring, { manifest: true, preToolUse: true, stop: true, mcpServer: true });
});

test('no enabledPlugins entry and not running from the plugin: not active', () => {
  const home = tmp('tg-plugin-home-');
  const project = tmp('tg-plugin-proj-');
  const state = thumbgatePluginState({ projectRoot: project, homeDir: home, env: {} });
  assert.equal(state.active, false);
  assert.equal(state.preToolUse, false);
  assert.equal(state.mcpServer, false);
});

test('a disabled plugin entry does not count', () => {
  const home = tmp('tg-plugin-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'thumbgate@thumbgate-marketplace': false } }));
  const state = thumbgatePluginState({ projectRoot: tmp('tg-plugin-proj-'), homeDir: home, env: {} });
  assert.equal(state.active, false);
});

test('enabledPlugins in user settings makes the plugin active', () => {
  const home = tmp('tg-plugin-home-');
  enablePlugin(home);
  const state = thumbgatePluginState({ projectRoot: tmp('tg-plugin-proj-'), homeDir: home, env: {} });
  assert.equal(state.active, true);
  assert.equal(state.source, 'enabledPlugins');
  assert.equal(state.preToolUse, true);
  assert.equal(state.stop, true);
  assert.equal(state.mcpServer, true);
});

test('the highest-precedence settings file decides: local beats project beats user', () => {
  const id = 'thumbgate@thumbgate-marketplace';
  const stateFor = (user, project, local) => {
    const home = tmp('tg-plugin-home-');
    const projectRoot = tmp('tg-plugin-proj-');
    const write = (root, name, on) => {
      if (on === undefined) return;
      fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(root, '.claude', name), JSON.stringify({ enabledPlugins: { [id]: on } }));
    };
    write(home, 'settings.json', user);
    write(projectRoot, 'settings.json', project);
    write(projectRoot, 'settings.local.json', local);
    return thumbgatePluginState({ projectRoot, homeDir: home, env: {} }).active;
  };
  assert.equal(stateFor(true, undefined, false), false);
  assert.equal(stateFor(true, false, undefined), false);
  assert.equal(stateFor(undefined, true, false), false);
  assert.equal(stateFor(false, undefined, true), true);
  assert.equal(stateFor(true, false, true), true);
});

test('CLAUDE_PLUGIN_ROOT pointing at this copy makes the plugin active', () => {
  const state = thumbgatePluginState({
    projectRoot: tmp('tg-plugin-proj-'), homeDir: tmp('tg-plugin-home-'), env: { CLAUDE_PLUGIN_ROOT: PKG_ROOT },
  });
  assert.equal(state.active, true);
  assert.equal(state.source, 'plugin-copy');
});

test('doctor reports a plugin-only install as ready and never suggests npx thumbgate init', () => {
  const home = tmp('tg-plugin-home-');
  const project = tmp('tg-plugin-proj-');
  enablePlugin(home);
  const plugin = thumbgatePluginState({ projectRoot: project, homeDir: home, env: {} });
  const report = generateAgentReadinessReport({ projectRoot: project, homeDir: home, plugin });
  const text = reportToText(report);
  assert.equal(report.overallStatus, 'ready', text);
  assert.match(text, /ThumbGate Claude Code plugin: active/);
  assert.doesNotMatch(text, /npx thumbgate init/);
});
