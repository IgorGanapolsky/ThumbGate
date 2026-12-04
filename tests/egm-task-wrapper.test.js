'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'egm-task-wrapper.js');
const { classifyTask, alreadyInjected } = require(SCRIPT);

function run(payload, tmp) {
  const out = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, THUMBGATE_FEEDBACK_DIR: tmp },
  });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim());
}

test('classifies the prompt text, not the hook envelope', () => {
  assert.equal(classifyTask('please fix the login bug'), 'bugfix');
  assert.equal(classifyTask('deploy the release'), 'release');
});

test('same guidance is injected once per session, then skipped', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'egm-wrap-'));
  const payload = { session_id: 'sess-1', prompt: 'please fix the login bug today' };
  const first = run(payload, tmp);
  assert.match(first.hookSpecificOutput.additionalContext, /Bugfix/);
  assert.deepEqual(run(payload, tmp), {}, 'repeat prompt in the same session adds no context');
  const other = run({ ...payload, session_id: 'sess-2' }, tmp);
  assert.match(other.hookSpecificOutput.additionalContext, /Bugfix/, 'a new session gets it again');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('alreadyInjected never dedupes without a safe session id', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'egm-wrap-'));
  assert.equal(alreadyInjected('not json', 'ctx', tmp), false);
  assert.equal(alreadyInjected(JSON.stringify({ session_id: '../evil' }), 'ctx', tmp), false);
  assert.equal(alreadyInjected(JSON.stringify({ session_id: 'ok' }), 'ctx', tmp), false);
  assert.equal(alreadyInjected(JSON.stringify({ session_id: 'ok' }), 'ctx', tmp), true);
  fs.rmSync(tmp, { recursive: true, force: true });
});
