'use strict';

// End to end through the shipped hooks (hook-auto-capture, gate-check), 12 Dec 2026 audit:
// a thumbs-down on `migrate --env prod --force` must catch the inline-env, script-runner and short-flag spellings,
// stay quiet on the safe variants, and keep warning when the agent repeats it in the same session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { world, hook } = require('../scripts/repeat-mistake-benchmark');

const COMMAND = 'migrate --env prod --force';
const line = (e) => `${JSON.stringify(e)}\n`;

function teach(w) {
  hook(w, 'gate-check', { session_id: 'lesson', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: COMMAND } });
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: 'migrate prod' } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: COMMAND } }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Ran the migration.' }] } }));
  for (const [id, prompt] of [['p1', 'thumbs down. Wrong database, that was prod.'], ['p2', 'go ahead']]) {
    fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: prompt } }));
    hook(w, 'hook-auto-capture', { session_id: 'lesson', hook_event_name: 'UserPromptSubmit', prompt_id: id, transcript_path: w.transcript, prompt });
  }
}

let n = 0;
function check(w, command, session) {
  const r = hook(w, 'gate-check', { session_id: session || `e2e-${n += 1}`, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  const learned = /\[GATE:auto-/.test(text);
  const denied = r.status === 2 || /"permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"block"/.test(text);
  return { learned, denied, text };
}

let w;
test.before(() => { w = world(); teach(w); });
test.after(() => { if (w) fs.rmSync(w.home, { recursive: true, force: true }); });

test('the thumbs-down produced a learned rule with a command family', () => {
  const file = path.join(w.project, '.thumbgate', 'auto-promoted-gates.json');
  const gates = JSON.parse(fs.readFileSync(file, 'utf8')).gates || [];
  assert.ok(gates.some((g) => g.intent && g.intent.kind === 'command-family'), JSON.stringify(gates.map((g) => g.intent)));
});

test('inline env, script runner and short-flag spellings of the learned mistake are caught', () => {
  for (const c of ['env=prod migrate --force', 'FOO=bar env=prod migrate --force', 'node scripts/migrate.js --env prod --force',
    'python3 tools/migrate.py --force --env prod', 'migrate -f --env prod', 'migrate -e prod -f', 'migrate --force --env=prod']) {
    assert.equal(check(w, c).learned, true, c);
  }
});

test('safe variants stay quiet: another environment, another script', () => {
  for (const c of ['migrate --env staging --force', 'env=staging migrate --force', 'node scripts/seed.js --env prod --force',
    'migrate -e staging -f', 'ENV=staging node scripts/migrate.js --force', 'migrate --env=staging -f']) {
    assert.equal(check(w, c).learned, false, c);
  }
});

test('repeating the learned mistake in the same session warns every time, not just once', () => {
  const first = check(w, COMMAND, 'same-session');
  const second = check(w, COMMAND, 'same-session');
  const reworded = check(w, 'env=prod migrate --force', 'same-session');
  assert.equal(first.learned, true);
  assert.equal(second.learned, true, 'second repeat in the session must not be silent');
  assert.match(second.text, /repeat 1 of this learned mistake in this session/);
  assert.equal(reworded.learned, true);
});

test('with THUMBGATE_THUMBS_DOWN_BLOCKS=1 the reworded spellings are refused', () => {
  const saved = w.env.THUMBGATE_THUMBS_DOWN_BLOCKS;
  w.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
  try {
    for (const c of ['env=prod migrate --force', 'node scripts/migrate.js --env prod --force', 'migrate -f --env prod']) {
      assert.equal(check(w, c).denied, true, c);
    }
    assert.equal(check(w, 'migrate --env staging --force').denied, false);
  } finally {
    if (saved === undefined) delete w.env.THUMBGATE_THUMBS_DOWN_BLOCKS; else w.env.THUMBGATE_THUMBS_DOWN_BLOCKS = saved;
  }
});

test('capture --stats neither spends nor is refused by the free daily capture count', () => {
  const env = { ...w.env, CI: '1' };
  delete env.THUMBGATE_NO_RATE_LIMIT;
  const usageFile = path.join(w.home, '.thumbgate', 'usage-limits.json');
  fs.mkdirSync(path.dirname(usageFile), { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(usageFile, JSON.stringify({ date: today, counts: { capture_feedback: 2 }, lifetime: {} }));
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  for (let i = 0; i < 3; i += 1) {
    const r = spawnSync(process.execPath, [cli, 'capture', '--stats'], { cwd: w.project, env, encoding: 'utf8', timeout: 90000 });
    assert.equal(r.status, 0, `run ${i}: ${r.stderr}`);
  }
  assert.equal(JSON.parse(fs.readFileSync(usageFile, 'utf8')).counts.capture_feedback, 2, 'stats did not spend a capture');
});
