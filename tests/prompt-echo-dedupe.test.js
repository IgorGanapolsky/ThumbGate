'use strict';
// Field report: the same grade was echoed in full on every prompt. The first two per session show the whole block,
// later ones a single line; a different session starts over.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-echo-'));
fs.mkdirSync(path.join(home, 'proj'), { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state') };
const submit = (session, prompt) => spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
  input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt, cwd: path.join(home, 'proj') }),
  encoding: 'utf8', cwd: path.join(home, 'proj'), env,
}).stdout;

test('the same grade is echoed in full twice per session, then in one line', () => {
  const outs = ['looks good one', 'looks good two', 'looks good three', 'looks good four'].map((p) => submit('echo-a', p));
  assert.match(outs[0], /Feedback ID/, 'first echo is the full block');
  assert.match(outs[1], /Feedback ID|already captured/, 'second echo is the full block');
  assert.match(outs[2], /recorded \(3 this session\)/);
  assert.doesNotMatch(outs[2], /Feedback ID|Memory ID|Most recent lesson/);
  assert.match(outs[0], /Feedback ID/);
  assert.match(outs[3], /recorded \(4 this session\)/);
  assert.match(submit('echo-b', 'looks good five'), /Feedback ID|already captured/, 'a new session starts over');
});
