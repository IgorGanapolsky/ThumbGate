'use strict';

// Item 2 of Igor's A+ critique (1 Dec 2026): a typed thumb is about the reply it rates and the request behind it,
// not the last shell command. On 1 Dec a 👎 on a reply ("One decision is yours…") was filed against an unrelated
// python script from an earlier turn. A thumb whose turn cannot be found is still counted, but makes no lesson.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const OLD_COMMAND = 'python3 scratchpad/ado16.py';

const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const said = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const ran = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });

function setup(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rated-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feedbackDir = path.join(dir, 'feedback');
  fs.mkdirSync(feedbackDir);
  const transcript = path.join(dir, 'session.jsonl');
  fs.writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n'));
  // The pre-action hook recorded the old command, so recent-commands would hand it to the thumb.
  require('../scripts/recent-commands').recordCommand({ feedbackDir, command: OLD_COMMAND, sessionId: 's1' });
  return { feedbackDir, transcript };
}

function thumb({ feedbackDir, transcript }, prompt) {
  const env = {
    ...process.env,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_NO_NUDGE: '1',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1',
  };
  for (const key of ['CLAUDE_USER_PROMPT', 'THUMBGATE_USER_PROMPT', 'CODEX_USER_PROMPT', 'USER_PROMPT', 'CLAUDE_TRANSCRIPT_PATH']) delete env[key];
  const out = spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: ROOT,
    env,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt_id: 'p1', cwd: ROOT, transcript_path: transcript, prompt }),
    encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
  const rows = fs.readFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return rows[rows.length - 1];
}

test('a 👎 on a reply is filed against that reply and its request, not an older shell command', (t) => {
  const f = setup(t, [
    user('check the ADO PRs'), ran('Bash', { command: OLD_COMMAND }), said('Two PRs are open.'),
    user('finish all PRs today'), said('One decision is yours: report-only or fail-on-harm for 8597?'),
    user('thumbs down'),
  ]);
  const row = thumb(f, 'thumbs down');
  assert.deepEqual(row.ratedTurn, { request: 'finish all PRs today', reply: 'One decision is yours: report-only or fail-on-harm for 8597?' });
  assert.equal(row.failedCommand, undefined, 'the command from an older turn must not be attached');
  assert.match(row.context, /^Thumbs-down on the reply to "finish all PRs today": One decision is yours/);
});

test('a 👎 keeps the command when the rated turn ran it', (t) => {
  const f = setup(t, [user('run the ADO script'), ran('Bash', { command: OLD_COMMAND }), said('Done.'), user('thumbs down')]);
  const row = thumb(f, 'thumbs down');
  assert.equal(row.failedCommand, OLD_COMMAND);
  assert.equal(row.ratedTurn.request, 'run the ADO script');
});

test('a 👍 names the reply it rates, not a history-distilled sentence', (t) => {
  const f = setup(t, [user('is Pax worth it?'), said('Pax would add little to what we have.'), user('👍')]);
  const row = thumb(f, '👍');
  assert.equal(row.signal, 'positive');
  assert.equal(row.ratedTurn.reply, 'Pax would add little to what we have.');
  assert.doesNotMatch(row.context, /History-aware distillation/);
});

test('a thumb with no rated turn is counted but makes no lesson', (t) => {
  const f = setup(t, [user('thumbs down')]);
  const row = thumb(f, 'thumbs down');
  assert.equal(row.reviewOrigin, 'human');
  assert.equal(row.actionType, 'no-action');
  assert.match(row.actionReason, /no rated turn/);
  assert.deepEqual(row.ratedTurn, { request: '', reply: '' });
});

test('a 👎 after an acknowledgment rates the acknowledgment, not the older task and its command', (t) => {
  const f = setup(t, [user('run the ADO script'), ran('Bash', { command: OLD_COMMAND }), said('Done.'), user('ok'), said('Understood.'), user('thumbs down')]);
  const row = thumb(f, 'thumbs down');
  assert.deepEqual(row.ratedTurn, { request: 'ok', reply: 'Understood.' });
  assert.equal(row.failedCommand, undefined);
});
