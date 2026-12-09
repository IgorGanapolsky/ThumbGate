'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Field report, 9 Dec 2026 (Grok Build, 46/100): 240 stale per-session MCP lock files piled up.
test('sweepDeadSessionLocks removes locks of dead processes and keeps live ones', () => {
  const { sweepDeadSessionLocks } = require('../adapters/mcp/server-stdio');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-locks-'));
  try {
    const dead = 2147483646; // not a real pid
    fs.writeFileSync(path.join(dir, `.mcp-server-${dead}.lock`), '{}');
    fs.writeFileSync(path.join(dir, `.mcp-server-${process.ppid}.lock`), '{}');
    fs.writeFileSync(path.join(dir, '.mcp-server.lock'), '{}');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    assert.equal(sweepDeadSessionLocks(dir), 1);
    const left = fs.readdirSync(dir).sort();
    assert.deepEqual(left, ['.mcp-server.lock', `.mcp-server-${process.ppid}.lock`, 'notes.txt'].sort());
    assert.equal(sweepDeadSessionLocks(path.join(dir, 'missing')), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
