'use strict';

// 2026-11-30 field report: a 👍 came back "Reusable memory: not created". A bare thumbs-up names nothing, so the
// approved request and answer are read from the Claude Code transcript and saved as the pattern.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { patternFromTranscript, findTranscript } = require('../scripts/thumbs-up-pattern');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function writeTranscript(dir, name = 'session-abc.jsonl') {
  const file = path.join(dir, name);
  const lines = [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Add a retry with backoff to the upload client' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Edit', input: { file_path: 'src/upload.js' } },
      { type: 'text', text: 'Added exponential backoff (3 tries, 250ms base) around upload() and a test that fails twice then passes.' },
    ] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: '👍' } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

test('a bare thumbs-up becomes the approved request and answer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const pattern = patternFromTranscript(writeTranscript(dir));
  assert.match(pattern.whatWorked, /^For "Add a retry with backoff to the upload client", the approved approach: Added exponential backoff/);
  assert.match(pattern.whatWorked, /tools: Edit/);
});

test('history sync reads the turn before the thumbs-up, not later ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = writeTranscript(dir);
  fs.appendFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:05:00Z', message: { role: 'user', content: 'Now delete the old cache' } },
    { type: 'assistant', timestamp: '2026-11-30T18:05:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Deleted the cache folder.' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file, { before: Date.parse('2026-11-30T18:01:00Z') });
  assert.match(pattern.whatWorked, /retry with backoff/);
  assert.equal(patternFromTranscript(path.join(dir, 'missing.jsonl')), null);
});

test('findTranscript locates a session under ~/.claude/projects', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-home-'));
  const projDir = path.join(home, '.claude', 'projects', '-Users-me-repo');
  fs.mkdirSync(projDir, { recursive: true });
  const file = writeTranscript(projDir, 'abc-123.jsonl');
  assert.equal(findTranscript({ sessionId: 'abc-123', projectDir: '/Users/me/repo', home }), file);
  assert.equal(findTranscript({ sessionId: 'abc-123', projectDir: '/elsewhere', home }), file);
  assert.equal(findTranscript({ sessionId: '../etc/passwd', home }), null);
});

test('the prompt hook saves reusable memory for a bare 👍 when a transcript exists', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-hook-'));
  const project = path.join(home, 'repo');
  fs.mkdirSync(project, { recursive: true });
  const transcript = writeTranscript(home);
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1', CI: '1' };
  delete env.CLAUDE_USER_PROMPT; delete env.THUMBGATE_USER_PROMPT; delete env.USER_PROMPT; delete env.CODEX_USER_PROMPT;
  const run = spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: project, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ prompt: '👍', session_id: 'sess-tup', cwd: project, transcript_path: transcript, hook_event_name: 'UserPromptSubmit' }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Thumbs up recorded/);
  assert.doesNotMatch(run.stdout, /Reusable memory: not created/);
  const log = fs.readFileSync(path.join(home, 'fb', 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry = log[log.length - 1];
  assert.match(entry.whatWorked, /retry with backoff/);
});

test('a "yes" that started the work is the approved turn, described by what it confirmed (CodeRabbit review on #5413)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Clean up the build folder' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Delete the oversized cache too?' }] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: 'yes' } },
    { type: 'assistant', timestamp: '2026-11-30T18:01:05Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'rm -rf .cache' } }, { type: 'text', text: 'Deleted .cache (2.1 GB).' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file);
  assert.match(pattern.whatWorked, /Clean up the build folder \(confirmed: yes\)/);
  assert.match(pattern.whatWorked, /Deleted \.cache/);
});

test('an "ok" answered only with "Understood." is skipped for the work before it (CodeRabbit follow-up on #5413)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tup-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', timestamp: '2026-11-30T18:00:00Z', message: { role: 'user', content: 'Add retries to the uploader' } },
    { type: 'assistant', timestamp: '2026-11-30T18:00:05Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'up.js' } }, { type: 'text', text: 'Added retry with backoff to the uploader.' }] } },
    { type: 'user', timestamp: '2026-11-30T18:01:00Z', message: { role: 'user', content: 'ok' } },
    { type: 'assistant', timestamp: '2026-11-30T18:01:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const pattern = patternFromTranscript(file);
  assert.match(pattern.whatWorked, /Add retries to the uploader/);
  assert.match(pattern.whatWorked, /retry with backoff/);
  assert.doesNotMatch(pattern.whatWorked, /Understood/);
});

// 23 Dec 2026 report: a thumbs-down about a handoff summary held the `claude -p` test the same reply ran.
test('thumbNamesNoCall: words about behaviour that name no call hold nothing; a bare thumb or a named call still holds', () => {
  const { thumbNamesNoCall } = require('../scripts/thumbs-up-pattern');
  const calls = [{ name: 'Bash', summary: 'claude -p "hello" --model opus' }];
  assert.equal(thumbNamesNoCall('thumbs down the handoff summary skipped the open decisions entirely', calls), true);
  assert.equal(thumbNamesNoCall('thumbs down', calls), false, 'a bare thumb rates the whole reply');
  assert.equal(thumbNamesNoCall('thumbs down that claude test run was wrong and should not have happened', calls), false);
  assert.equal(thumbNamesNoCall('thumbs down the handoff summary skipped the open decisions entirely', []), false);
  // A basename in the feedback names the full path the call edited.
  assert.equal(thumbNamesNoCall('thumbs down changing upload.js here was not requested', [{ name: 'Edit', summary: '/workspace/src/upload.js' }]), false);
});
