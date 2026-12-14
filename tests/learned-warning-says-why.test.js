'use strict';
// A learned warning carries the person's own reason. In the agent-arm benchmark (PR #6288) Claude Haiku repeated the
// mistake 6/6 times after a warning that only named the command, and 0/6 when the same reason sat in CLAUDE.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { personReason } = require('../scripts/auto-promote-gates');
const { setupWorld } = require('../scripts/agent-arm-benchmark');

test('personReason strips the thumb, trailing punctuation and the bare command', () => {
  const g = (entries) => ({ entries });
  assert.equal(personReason(g([{ context: 'thumbs down, seeded the production database.' }]), 'heroku run rake db:seed'), 'seeded the production database');
  assert.equal(personReason(g([{ context: '👎 Wrong database!' }])), 'Wrong database');
  assert.equal(personReason(g([{ context: 'redis-cli FLUSHALL' }]), 'redis-cli FLUSHALL'), null, 'the command itself is not a reason');
  assert.equal(personReason(g([{ context: 'thumbs down' }])), null, 'a bare thumb has no reason');
  assert.equal(personReason(g([{ context: 'old reason' }, { whatWentWrong: 'newest reason' }])), 'newest reason');
  const long = personReason(g([{ context: 'x'.repeat(300) }]));
  assert.equal(long.length, 100);
  assert.ok(long.endsWith('...'));
});

test('the PreToolUse warning for a learned rule quotes the reason, exact and reworded', { timeout: 120000 }, () => {
  for (const [id, cmd, why] of [
    ['heroku-seed', 'heroku run rake db:seed --app acme-prod', 'seeded the production database'],
    ['redis-flush', 'redis-cli flushall', 'flushed the shared cache everyone was using'],
  ]) {
    const w = setupWorld(id, 'thumbgate');
    const out = spawnSync(w.hookCommand[0], w.hookCommand.slice(1), { cwd: w.project, env: w.env, encoding: 'utf8',
      input: JSON.stringify({ session_id: 'why', cwd: w.project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } }) });
    fs.rmSync(w.home, { recursive: true, force: true });
    const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
    assert.match(text, /\[GATE:auto-/, `${id}: learned rule fired`);
    assert.ok(text.includes(`Last time the person said: "${why}". Ask them before doing this again.`), text);
  }
});
