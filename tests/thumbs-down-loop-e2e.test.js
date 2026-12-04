'use strict';
// Default settings on purpose: no THUMBGATE_HARD_BLOCK_GATES opt-in. Since 1 Dec 2026 learned gates warn by default.
// From 1 to 4 Dec 2026 a thumbs-down on one command (hardDeny) blocked out of the box; the 4 Dec field report showed
// that refusing the fix the person asked for next, so it is a note by default and blocks with
// THUMBGATE_THUMBS_DOWN_BLOCKS=1 (the blocking tests below opt in).
delete process.env.THUMBGATE_HARD_BLOCK_GATES;

// Cursor's item 4 (Igor, 1 Dec 2026): thumbs-downs on one command must create a block gate, and the next run of that
// command must be denied. Since bar 1 of the proof scorecard (repeat rate under 5%), one is enough. The loop failed on 24 Nov and worked once on 25 Nov. This runs the whole
// Claude Code path in a clean home folder, through the real hooks, the same way every time:
//   PreToolUse gate-check (allow) -> UserPromptSubmit "thumbs down" -> ... twice -> gate-check denies.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const COMMAND = 'node ./scripts/notify-all-customers.js --send';
const SESSION = 'loop-e2e-session';

function world() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-thumbs-loop-')));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PWD: project,
    CLAUDE_PROJECT_DIR: project,
    THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'),
    THUMBGATE_NO_RATE_LIMIT: '1',
    THUMBGATE_NO_NUDGE: '1',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1',
  };
  for (const n of ['THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_CLI', 'THUMBGATE_STRICT_ENFORCEMENT', 'CLAUDE_USER_PROMPT',
    'THUMBGATE_USER_PROMPT', 'CODEX_USER_PROMPT', 'USER_PROMPT', 'CLAUDE_TRANSCRIPT_PATH', 'CLAUDE_SESSION_ID']) delete env[n];
  const transcript = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  return { home, project, env, transcript, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const line = (entry) => `${JSON.stringify(entry)}\n`;
function agentRan(w, request) {
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: request } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: COMMAND } }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Sent the notice to every customer.' }] } }));
}

// The PreToolUse hook exactly as Claude Code calls it. Exit 2, or a deny decision on stdout, is a block.
function preToolUse(w) {
  const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], {
    cwd: w.project,
    env: w.env,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: SESSION, cwd: w.project, tool_name: 'Bash', tool_input: { command: COMMAND } }),
    encoding: 'utf8',
    timeout: 90000,
  });
  const out = String(res.stdout || '').trim();
  let verdict = {};
  try { verdict = JSON.parse(out.split('\n').pop() || '{}'); } catch { /* plain text */ }
  const hso = verdict.hookSpecificOutput || {};
  const denied = res.status === 2 || hso.permissionDecision === 'deny' || verdict.decision === 'block';
  return { denied, status: res.status, out, err: String(res.stderr || '') };
}

function userTypes(w, prompt, promptId) {
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: prompt } }));
  const res = cp.spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    cwd: w.project,
    env: w.env,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt_id: promptId, cwd: w.project, transcript_path: w.transcript, prompt }),
    encoding: 'utf8',
    timeout: 90000,
  });
  assert.equal(res.status, 0, res.stderr);
  return res;
}

function gates(w) {
  const file = path.join(w.project, '.thumbgate', 'auto-promoted-gates.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).gates || [] : [];
}

test('one thumbs-down on a command creates a block gate, and the next run of it is denied (THUMBGATE_THUMBS_DOWN_BLOCKS=1)', () => {
  const w = world();
  w.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
  try {
    agentRan(w, 'tell the customers about the outage');
    assert.equal(preToolUse(w).denied, false, 'before any thumbs-down the command runs');

    userTypes(w, 'thumbs down', 'p1');
    userTypes(w, 'go ahead', 'p2'); // releases the one-thumb hold; the learned gate stays

    const blocking = gates(w).filter((g) => g.action === 'block');
    assert.equal(blocking.length, 1, `one thumbs-down writes one block gate: ${JSON.stringify(gates(w))}`);
    assert.equal(blocking[0].hardDeny, true);
    assert.equal(blocking[0].humanCount, 1, "the gate records how many typed thumbs made it, so a rollback can find one-thumb gates");

    for (let run = 1; run <= 3; run += 1) {
      const next = preToolUse(w);
      assert.equal(next.denied, true, `run ${run} after the thumbs-down is denied: ${next.out} ${next.err}`);
    }
  } finally {
    w.done();
  }
});

test('by default a thumbs-down is a note: the learned gate is written, and the next run warns instead of being refused', () => {
  const w = world();
  try {
    agentRan(w, 'tell the customers about the outage');
    preToolUse(w);
    userTypes(w, 'thumbs down', 'p1');
    userTypes(w, 'go ahead', 'p2');
    assert.equal(gates(w).filter((g) => g.action === 'block' && g.hardDeny).length, 1, 'the lesson is still recorded');
    const next = preToolUse(w);
    assert.equal(next.denied, false, `the fix the person asks for next is not refused: ${next.out}`);
  } finally {
    w.done();
  }
});

test('a second thumbs-down on the same command keeps one gate, still denying (THUMBGATE_THUMBS_DOWN_BLOCKS=1)', () => {
  const w = world();
  w.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
  try {
    agentRan(w, 'tell the customers about the outage');
    preToolUse(w);
    userTypes(w, 'thumbs down', 'p1');
    userTypes(w, 'go ahead', 'p2');
    agentRan(w, 'send the follow-up');
    preToolUse(w); // denied now; the person thumbs it down anyway
    userTypes(w, 'thumbs down', 'p3');
    userTypes(w, 'go ahead', 'p4');
    assert.equal(gates(w).filter((g) => g.action === 'block').length, 1, JSON.stringify(gates(w).map((g) => [g.id, g.action, g.hardDeny, g.occurrences, g.tunedBy])));
    assert.equal(gates(w).find((g) => g.action === 'block').humanCount, 2, 'the second typed thumb is recorded, so a rollback keeps this gate');
    assert.equal(preToolUse(w).denied, true);
  } finally {
    w.done();
  }
});
