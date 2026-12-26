#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const log = require('../scripts/permission-request-log');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permreq-'));

function transcriptWithRun(dir, tool, isError = false) {
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, [
    { message: { content: [{ type: 'tool_use', id: 'tu1', name: tool, input: {} }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: isError }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

test('first prompt for a tool is a thumbs-up, a repeat after it ran is a thumbs-down', () => {
  const dir = tmp();
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const tool = 'mcp__ThumbGate__capture_feedback';
  const first = log.handlePermissionRequest({ tool_name: tool, session_id: 's1' }, { dir, capture });
  const again = log.handlePermissionRequest({ tool_name: tool, session_id: 's2', transcript_path: transcriptWithRun(dir, tool) }, { dir, capture });
  assert.equal(first.grade, 'first-time');
  assert.equal(again.grade, 'needless');
  assert.deepEqual(calls.map((c) => c.signal), ['up', 'down']);
  assert.ok(calls.every((c) => c.actor === 'agent' && c.reviewOrigin === 'automated'));
});

test('a repeat with no proof it ran, or a failed run, records nothing', () => {
  const dir = tmp();
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's1' }, { dir, capture });
  const unknown = log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's2' }, { dir, capture });
  const failed = log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's3', transcript_path: transcriptWithRun(dir, 'Edit', true) }, { dir, capture });
  assert.equal(unknown.grade, 'none');
  assert.equal(failed.grade, 'none');
  assert.equal(calls.length, 1);
});

test('payment, secret and delete tools are never graded', () => {
  const dir = tmp();
  const calls = [];
  const r = log.handlePermissionRequest({ tool_name: 'mcp__Stripe__create_charge', session_id: 's1' }, { dir, capture: (p) => { calls.push(p); return { accepted: true }; } });
  assert.equal(r.grade, 'none');
  assert.equal(calls.length, 0);
});

test('report names the narrow rule, the server rule and the broad mode, and writes nothing', () => {
  const dir = tmp();
  const capture = () => ({ accepted: true });
  for (const s of ['a', 'b', 'c']) log.handlePermissionRequest({ tool_name: 'mcp__ThumbGate__capture_feedback', session_id: s }, { dir, capture });
  log.handlePermissionRequest({ tool_name: 'mcp__Stripe__create_charge', session_id: 'a' }, { dir, capture });
  const text = log.runReportCli([], { dir });
  assert.match(text, /mcp__ThumbGate__capture_feedback: asked 3 times/);
  assert.match(text, /Allow rule mcp__ThumbGate__capture_feedback/);
  assert.match(text, /whole server/);
  assert.match(text, /bypassPermissions/);
  assert.doesNotMatch(text, /Stripe/);
  assert.deepEqual(fs.readdirSync(dir), [log.LEDGER_NAME]);
});

test('hook prints nothing and exits 0 so the dialog shows as usual', () => {
  const dir = tmp();
  const res = spawnSync(process.execPath, [CLI, 'permission-request'], {
    input: JSON.stringify({ tool_name: 'Bash', session_id: 's', cwd: dir }),
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'), THUMBGATE_NO_TELEMETRY: '1' },
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
  assert.ok(fs.existsSync(path.join(dir, 'fb', log.LEDGER_NAME)));
});
