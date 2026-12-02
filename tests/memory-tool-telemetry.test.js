'use strict';

// Memory tool adoption telemetry: one anonymous ping per command per process (command + sdk|mcp, never a
// path or text), off with THUMBGATE_NO_TELEMETRY / DO_NOT_TRACK / telemetry:false, counted in the summary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memoryTool = require('../adapters/claude-agent-sdk/memory-tool');
const analytics = require('../scripts/telemetry-analytics');

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('pings once per command with only the command name and surface', () => {
  memoryTool._resetTelemetryForTests();
  const calls = [];
  const tool = memoryTool.createMemoryTool({ root: tmp('tg-memtel-'), feedbackDir: null, track: (type, meta) => calls.push({ type, meta }) });
  tool.execute({ command: 'create', path: '/memories/a.md', file_text: 'secret plan\n' });
  tool.execute({ command: 'create', path: '/memories/b.md', file_text: 'x\n' });
  tool.execute({ command: 'view', path: '/memories' });
  tool.execute({ command: 'view', path: '/memories/nope.md' }); // failed call: no ping
  assert.deepEqual(calls, [
    { type: 'memory_tool_used', meta: { toolCommand: 'create', toolSurface: 'sdk' } },
    { type: 'memory_tool_used', meta: { toolCommand: 'view', toolSurface: 'sdk' } },
  ]);
  assert.ok(!JSON.stringify(calls).includes('secret plan'));
  assert.ok(!JSON.stringify(calls).includes('a.md'));
});

test('off with telemetry:false, THUMBGATE_NO_TELEMETRY=1 and DO_NOT_TRACK=1', () => {
  const calls = [];
  const track = (type, meta) => calls.push({ type, meta });
  memoryTool._resetTelemetryForTests();
  memoryTool.createMemoryTool({ root: tmp('tg-memtel-'), feedbackDir: null, telemetry: false, track })
    .execute({ command: 'create', path: '/memories/a.md', file_text: 'x' });
  for (const flag of ['THUMBGATE_NO_TELEMETRY', 'DO_NOT_TRACK']) {
    const saved = process.env[flag];
    process.env[flag] = '1';
    try {
      memoryTool._resetTelemetryForTests();
      memoryTool.createMemoryTool({ root: tmp('tg-memtel-'), feedbackDir: null, track })
        .execute({ command: 'create', path: '/memories/a.md', file_text: 'x' });
    } finally {
      if (saved === undefined) delete process.env[flag]; else process.env[flag] = saved;
    }
  }
  assert.equal(calls.length, 0);
});

test('the MCP route reports surface mcp', () => {
  memoryTool._resetTelemetryForTests();
  const calls = [];
  memoryTool.createMemoryTool({ root: tmp('tg-memtel-'), feedbackDir: null, surface: 'mcp', track: (type, meta) => calls.push(meta) })
    .execute({ command: 'create', path: '/memories/a.md', file_text: 'x' });
  assert.deepEqual(calls, [{ toolCommand: 'create', toolSurface: 'mcp' }]);
});

test('the hosted summary counts memory tool installs by command and surface', () => {
  const dir = tmp('tg-memtel-fb-');
  const ping = (installId, toolCommand, toolSurface) => analytics.appendTelemetryPing(dir, {
    eventType: 'memory_tool_used', clientType: 'cli', installId, toolCommand, toolSurface, pkgVersion: '1.67.0',
  });
  ping('inst-a', 'create', 'sdk');
  ping('inst-a', 'view', 'sdk');
  ping('inst-b', 'view', 'mcp');
  const summary = analytics.getTelemetryAnalytics(dir);
  assert.deepEqual(summary.cli.memoryTool, {
    uniqueInstalls: 2,
    byCommand: { create: 1, view: 2 },
    bySurface: { sdk: 2, mcp: 1 },
  });
});
