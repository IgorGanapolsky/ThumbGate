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

function capture(t, args, { recorded, recordedAfter } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feedbackDir = path.join(dir, 'feedback');
  fs.mkdirSync(feedbackDir);
  if (recorded) require('../scripts/recent-commands').recordCommand({ feedbackDir, command: recorded, sessionId: '' });
  if (recordedAfter) require('../scripts/recent-commands').recordCommand({ feedbackDir, command: recordedAfter, sessionId: '' });
  // Own HOME and no rate limit: the free-tier usage counter must not leak in from the operator's machine.
  const env = { ...process.env, HOME: dir, THUMBGATE_NO_RATE_LIMIT: '1', THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1' };
  delete env.CLAUDE_CODE_SESSION_ID;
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
