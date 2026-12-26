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
  const again = log.handlePermissionRequest({ tool_name: tool, session_id: 's1', transcript_path: transcriptWithRun(dir, tool) }, { dir, capture });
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

test('protected git commands stay ungraded and env credentials never reach the ledger', () => {
  const dir = tmp();
  const capture = () => ({ accepted: true });
  const clean = log.handlePermissionRequest({ tool_name: 'Bash', session_id: 'p1', tool_input: { command: 'git clean -fd' } }, { dir, capture });
  assert.equal(clean.grade, 'none');
  const credential = ['sk', 'live', 'abcdefghijklmnop1234'].join('-');
  log.handlePermissionRequest({ tool_name: 'Bash', session_id: 'p2', tool_input: { command: `API_KEY=${credential} curl https://example.com` } }, { dir, capture });
  const ledger = fs.readFileSync(path.join(dir, 'permission-requests.jsonl'), 'utf8');
  assert.ok(!ledger.includes(credential) && !ledger.includes('API_KEY'));
  assert.match(ledger, /Bash\(curl\)/);
});

test('plain rm is protected and git subcommands are separate actions', () => {
  assert.equal(log.protectedAction('Bash', { command: 'rm important.txt' }), true);
  assert.notEqual(log.actionKey('Bash', { command: 'git status' }), log.actionKey('Bash', { command: 'git push origin main' }));
  assert.equal(log.actionKey('Bash', { command: 'git -C repo status' }), 'Bash(git)');
});

test('a failed run in the same session leaves the repeat ungraded', () => {
  const dir = tmp();
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const transcript = path.join(dir, 'same.jsonl');
  fs.writeFileSync(transcript, '');
  log.handlePermissionRequest({ tool_name: 'Edit', session_id: 'same', transcript_path: transcript }, { dir, capture });
  fs.writeFileSync(transcript, [
    { message: { content: [{ type: 'tool_use', id: 'tu9', name: 'Edit', input: {} }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: 'tu9', is_error: true }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const repeat = log.handlePermissionRequest({ tool_name: 'Edit', session_id: 'same', transcript_path: transcript }, { dir, capture });
  assert.equal(repeat.grade, 'none');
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

test('an allowed shell command does not make a different or destructive command a repeat', () => {
  const dir = tmp();
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, [
    { message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'echo hello' } }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: false }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const first = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'echo hello' }, session_id: 's1' }, { dir, capture });
  const other = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls -la' }, session_id: 's1', transcript_path: file }, { dir, capture });
  const destructive = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'rm -rf production' }, session_id: 's1', transcript_path: file }, { dir, capture });
  const same = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'echo again' }, session_id: 's1', transcript_path: file }, { dir, capture });
  assert.equal(first.grade, 'first-time');
  assert.equal(other.grade, 'first-time');
  assert.equal(destructive.grade, 'none');
  assert.equal(same.grade, 'needless');
});

test('a ledger past the size limit keeps its recent history instead of going blind', () => {
  const dir = tmp();
  const file = path.join(dir, 'permission-requests.jsonl');
  const pad = 'x'.repeat(1000);
  const old = Array.from({ length: 2500 }, (_, i) => JSON.stringify({ tool: 'Old', action: 'Old', session: 's', pad, i })).join('\n') + '\n';
  fs.writeFileSync(file, old + JSON.stringify({ tool: 'Edit', action: 'Edit', session: 's0', grade: 'first-time' }) + '\n');
  assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);
  const calls = [];
  const res = log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's1' }, { dir, capture: (p) => { calls.push(p); return { accepted: true }; } });
  assert.notEqual(res.grade, 'first-time');
  assert.equal(calls.length, 0);
});

test('a run before the first dialog is not proof the dialog was allowed', () => {
  const dir = tmp();
  const calls = [];
  const capture = (p) => { calls.push(p); return { accepted: true }; };
  const file = transcriptWithRun(dir, 'Edit');
  log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's1', transcript_path: file }, { dir, capture });
  const second = log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's1', transcript_path: file }, { dir, capture });
  assert.notEqual(second.grade, 'needless');
  assert.deepEqual(calls.map((c) => c.signal), ['up']);
});

test('feedback is stored under the graded project directory', () => {
  const dir = tmp();
  const seen = [];
  log.handlePermissionRequest({ tool_name: 'Edit', session_id: 's1', cwd: '/some/project' }, { dir, capture: (p, o) => { seen.push(o); return { accepted: true }; } });
  assert.equal(seen[0].cwd, '/some/project');
});

test('a call already pending at the dialog counts when its success arrives afterwards', () => {
  const dir = tmp();
  const file = path.join(dir, 't.jsonl');
  const use = { message: { content: [{ type: 'tool_use', id: 'p1', name: 'Bash', input: { command: 'git status' } }] } };
  fs.writeFileSync(file, JSON.stringify(use) + '\n');
  const capture = () => ({ accepted: true });
  const first = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git status' }, session_id: 's1', transcript_path: file }, { dir, capture });
  fs.appendFileSync(file, JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 'p1', is_error: false }] } }) + '\n');
  const second = log.handlePermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git status' }, session_id: 's1', transcript_path: file }, { dir, capture });
  assert.equal(first.grade, 'first-time');
  assert.equal(second.grade, 'needless');
});

test('an empty log says nothing is being recorded instead of claiming nothing prompted', () => {
  const text = log.runReportCli([], { dir: tmp() });
  assert.match(text, /No permission prompts have been recorded/);
  assert.match(text, /PermissionRequest/);
  assert.doesNotMatch(text, /Nothing to change/);
  assert.equal(log.runReportCli(['--json'], { dir: tmp() }), '[]\n');
});
