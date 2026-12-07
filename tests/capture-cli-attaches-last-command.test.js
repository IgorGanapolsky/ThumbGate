'use strict';

// 7 Dec 2026: `npx thumbgate capture --feedback=down "<text>"` (the documented CLI path) attached no command, so the
// promoter built a gate from the typed words and a corrected `./deploy.sh` ran again in a new session. A 👎 from the
// CLI now names the last command the pre-action hook recorded, like the typed 👎 hook does, and --command overrides it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

function capture(t, args, { recorded, recordedAfter, sessionId = '', env: extraEnv = {}, transcript } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feedbackDir = path.join(dir, 'feedback');
  fs.mkdirSync(feedbackDir);
  if (recorded) require('../scripts/recent-commands').recordCommand({ feedbackDir, command: recorded, sessionId });
  if (recordedAfter) require('../scripts/recent-commands').recordCommand({ feedbackDir, command: recordedAfter, sessionId });
  // Own HOME and no rate limit: the free-tier usage counter must not leak in from the operator's machine.
  const env = { ...process.env, HOME: dir, THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1' };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_SESSION_ID;
  delete env.CLAUDE_TRANSCRIPT_PATH;
  Object.assign(env, extraEnv);
  if (transcript) {
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, transcript.map((e) => JSON.stringify(e)).join('\n'));
    env.CLAUDE_TRANSCRIPT_PATH = file;
  }
  const out = spawnSync(process.execPath, [CLI, 'capture', ...args], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const rows = fs.readFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return rows[rows.length - 1];
}

const DOWN = ['--feedback=down', '--context=agent ran the deploy script', '--what-went-wrong=ran ./deploy.sh unprompted', '--what-to-change=never run ./deploy.sh'];

test('a CLI thumbs-down names the last command the hook recorded', (t) => {
  const row = capture(t, DOWN, { recorded: './deploy.sh' });
  assert.equal(row.failedCommand, './deploy.sh');
});

test('--command wins over the recorded command', (t) => {
  const row = capture(t, [...DOWN, '--command=sh deploy.sh'], { recorded: './deploy.sh' });
  assert.equal(row.failedCommand, 'sh deploy.sh');
});

test('the capture call itself, which the hook records first, is not the command attached', (t) => {
  const row = capture(t, DOWN, { recorded: './deploy.sh', recordedAfter: 'npx thumbgate capture --feedback=down --context=x' });
  assert.equal(row.failedCommand, './deploy.sh');
});

test('a thumbs-up and a thumbs-down with no recorded command attach nothing', (t) => {
  assert.equal(capture(t, DOWN).failedCommand, undefined);
  const up = capture(t, ['--feedback=up', '--context=good', '--what-worked=ran the tests'], { recorded: './deploy.sh' });
  assert.equal(up.failedCommand, undefined);
});

test('a quoted node ./bin/cli.js capture call is skipped like an unquoted one', (t) => {
  const row = capture(t, DOWN, { recorded: './deploy.sh', recordedAfter: 'node "./bin/cli.js" capture --feedback=down --context=x' });
  assert.equal(row.failedCommand, './deploy.sh');
});

test('a command that only mentions a capture invocation is a real command, not skipped', (t) => {
  const row = capture(t, DOWN, { recorded: './deploy.sh', recordedAfter: "grep -n 'thumbgate capture' README.md" });
  assert.equal(row.failedCommand, "grep -n 'thumbgate capture' README.md");
});

test('the CLAUDE_SESSION_ID fallback keeps another session\'s command out', (t) => {
  const other = capture(t, DOWN, { recorded: './deploy.sh', sessionId: 'A', env: { CLAUDE_SESSION_ID: 'B' } });
  assert.equal(other.failedCommand, undefined);
  const same = capture(t, DOWN, { recorded: './deploy.sh', sessionId: 'A', env: { CLAUDE_SESSION_ID: 'A' } });
  assert.equal(same.failedCommand, './deploy.sh');
});

test('a thumbs-down on an unchecked claim is not attached to the last command', (t) => {
  const row = capture(t, ['--feedback=down', '--context=you claimed the deploy succeeded without checking', '--what-went-wrong=unverified claim, said it was live without evidence', '--what-to-change=check before claiming'], { recorded: 'git status' });
  assert.equal(row.failedCommand, undefined);
});

test('a claim complaint drops an explicit --command too, so it cannot be promoted into a gate', (t) => {
  const row = capture(t, ['--feedback=down', '--context=you claimed the deploy succeeded without checking', '--what-went-wrong=unverified claim, said it was live without evidence', '--what-to-change=check before claiming', '--command=git status'], { recorded: 'git status' });
  assert.equal(row.failedCommand, undefined);
});

const user = (text) => ({ type: 'user', message: { role: 'user', content: text }, timestamp: '2026-12-07T10:00:00Z' });
const assistant = (text, command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }, ...(command ? [{ type: 'tool_use', name: 'Bash', input: { command } }] : [])] } });

test('only a command from the rated turn is attached; a reply-only turn attaches nothing', (t) => {
  const older = [user('deploy it'), assistant('running', './deploy.sh'), user('thanks, what next?'), assistant('Next we can look at the docs.')];
  assert.equal(capture(t, DOWN, { recorded: './deploy.sh', transcript: older }).failedCommand, undefined);
  const same = [user('deploy it'), assistant('running', './deploy.sh')];
  assert.equal(capture(t, DOWN, { recorded: './deploy.sh', transcript: same }).failedCommand, './deploy.sh');
});
