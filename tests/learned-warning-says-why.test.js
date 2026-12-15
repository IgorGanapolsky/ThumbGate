'use strict';
// 1.101.2 (#6320) appended a quoted "reason" to learned-gate warnings. Review found the text could be the agent's
// own reply presented as "the person said", and that it flowed into rule exports and team pushes, so #6321
// reverted it. These tests pin the reverted behaviour and the one-time scrub of stores written by 1.101.2.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadAutoGates } = require('../scripts/auto-promote-gates');
const { setupWorld } = require('../scripts/agent-arm-benchmark');

test('a learned warning does not attribute any quoted reason to the person', { timeout: 120000 }, () => {
  const w = setupWorld('heroku-seed', 'thumbgate');
  const out = spawnSync(w.hookCommand[0], w.hookCommand.slice(1), { cwd: w.project, env: w.env, encoding: 'utf8',
    input: JSON.stringify({ session_id: 'why', cwd: w.project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'heroku run rake db:seed --app acme-prod' } }) });
  fs.rmSync(w.home, { recursive: true, force: true });
  const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /\[GATE:auto-/, 'the learned rule still fires');
  assert.doesNotMatch(text, /the person said/i);
});

test('a store written by 1.101.2 is scrubbed on load and on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scrub-'));
  const file = path.join(dir, 'auto-promoted-gates.json');
  const old = 'Auto-promoted repeated executable action: "vercel --prod" (1 occurrences in 30 days)';
  fs.writeFileSync(file, JSON.stringify({ version: 1, promotionLog: [], gates: [
    { id: 'a', message: `${old}. Last time the person said: "The reply to "deploy" was thumbed down: Done". Ask them before doing this again.` },
    { id: 'b', message: old },
  ] }));
  const data = loadAutoGates({ feedbackDir: dir });
  assert.deepEqual(data.gates.map((g) => g.message), [old, old]);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /the person said/);
  fs.rmSync(dir, { recursive: true, force: true });
});
