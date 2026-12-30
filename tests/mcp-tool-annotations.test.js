'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { __test__ } = require('../src/api/server');
const { getPublicMcpTools, getServerCardTools } = __test__;

// The Claude Connectors Directory requires every tool to declare either
// readOnlyHint:true or destructiveHint:true (missing annotations is the #1
// rejection cause). The remote /mcp tools/list (getPublicMcpTools) was dropping
// the tool-registry annotations entirely; this test pins them back on.

// tests/hosted-thumbs-down-note.test.js pins that these never change anything saved before.
const ADD_ONLY_TOOLS = new Set(['add_thumbs_down_note']);

function assertEveryToolAnnotated(tools, label) {
  assert.ok(Array.isArray(tools) && tools.length > 0, `${label}: non-empty tool list`);
  const missingHint = tools.filter((t) => {
    const a = t.annotations || {};
    // A write that only adds declares both hints false; nothing else may.
    const addOnly = ADD_ONLY_TOOLS.has(t.name) && a.readOnlyHint === false && a.destructiveHint === false;
    return !addOnly && a.readOnlyHint !== true && a.destructiveHint !== true;
  });
  assert.equal(
    missingHint.length,
    0,
    `${label}: ${missingHint.length} tool(s) missing a readOnlyHint/destructiveHint annotation: ${missingHint.map((t) => t.name).join(', ')}`,
  );
  // Connectors Directory requires a title on every tool, in addition to a hint.
  const missingTitle = tools.filter((t) => !t.title || typeof t.title !== 'string');
  assert.equal(
    missingTitle.length,
    0,
    `${label}: ${missingTitle.length} tool(s) missing a title: ${missingTitle.map((t) => t.name).join(', ')}`,
  );
}

test('getPublicMcpTools (remote /mcp tools/list) annotates every tool', () => {
  assertEveryToolAnnotated(getPublicMcpTools(), 'getPublicMcpTools');
});

test('getServerCardTools (discovery) annotates every tool', () => {
  assertEveryToolAnnotated(getServerCardTools(), 'getServerCardTools');
});

test('served tools keep name + inputSchema alongside annotations', () => {
  const tools = getPublicMcpTools();
  for (const t of tools) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.inputSchema, `${t.name} keeps its inputSchema`);
  }
});

// Hosted prevention_rules is served read-only because the hosted call only builds text. These tests keep
// the label and the behavior together: the label cannot say read-only unless the call writes nothing.
test('hosted prevention_rules is read-only and takes no output path', () => {
  const tool = getPublicMcpTools().find((t) => t.name === 'prevention_rules');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.writeRiskTier, 'read-only');
  assert.equal(Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, 'outputPath'), false);
});

test('hosted capture_feedback stays destructive: a repeat can rewrite an earlier lesson', () => {
  const tool = getPublicMcpTools().find((t) => t.name === 'capture_feedback');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, true);
});

test('a hosted prevention_rules call writes only what a read-only tool call writes', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  // Every tool call leaves call telemetry and audit lines; a read-only tool is the baseline for those.
  function filesAfter(tool, args) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hosted-rules-'));
    const fb = path.join(home, 'fb');
    fs.mkdirSync(fb, { recursive: true });
    const env = {
      ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: fb, THUMBGATE_STATE_DIR: path.join(home, 'state'), XDG_STATE_HOME: path.join(home, 'xdg'), THUMBGATE_NO_TELEMETRY: '1',
      TG_TEST_MODULE: path.join(__dirname, '..', 'adapters', 'mcp', 'server-stdio.js'), TG_TEST_TOOL: tool, TG_TEST_ARGS: JSON.stringify(args), TG_TEST_HOME: home,
    };
    const script = `
      const m = require(process.env.TG_TEST_MODULE);
      (async () => {
        const res = await m.callTool(process.env.TG_TEST_TOOL, JSON.parse(process.env.TG_TEST_ARGS), { serverName: 'mcp-http' });
        process.stdout.write(JSON.stringify({ text: JSON.stringify(res), files: require('fs').readdirSync(process.env.TG_TEST_HOME, { recursive: true }).sort() }));
      })();
    `;
    const run = spawnSync(process.execPath, ['-e', script], { cwd: home, env, encoding: 'utf8', timeout: 60000 });
    const out = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
    return { ...out, home };
  }
  const stray = path.join(os.tmpdir(), 'tg-stray-rules.md');
  const rules = filesAfter('prevention_rules', { outputPath: stray });
  const baseline = filesAfter('feedback_summary', {});
  assert.match(rules.text, /Prevention Rules/);
  assert.deepEqual(rules.files, baseline.files, 'no file beyond what a read-only call leaves');
  assert.equal(rules.files.some((f) => /prevention-rules|contextfs/i.test(f)), false);
  assert.equal(fs.existsSync(stray), false);
});
