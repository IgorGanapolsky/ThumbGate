'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Field report, 9 Dec 2026 (Claude Enterprise): "UserPromptSubmit hook hook-auto-capture timed out after 30s".
// The capture scans the whole store, so it grew past the host's 30 s limit on a big store. It now runs under a budget,
// and a slow capture is left to finish on its own (killing it would strand its event claim).
const { runCapture, captureBudgetMs } = require('../scripts/capture-budget');

function fixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-budget-'));
  const cli = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(cli, body);
  const env = { ...process.env, THUMBGATE_BLOCK_LOG: path.join(dir, 'blocks.log') };
  return { dir, cli, env };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a fast capture passes its output through untouched', async () => {
  const { dir, cli, env } = fixture("process.stdout.write('lesson saved\\n');");
  try {
    const r = await runCapture({ cli, stdin: '{}', env, budgetMs: 5000 });
    assert.equal(r.timedOut, false);
    assert.equal(r.output, 'lesson saved\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a slow capture answers within the budget with its partial output, logs TIMEOUT, and is not killed', async () => {
  const marker = 'finished-capture';
  const { dir, cli, env } = fixture(
    `const fs=require('fs');const path=require('path');
     process.stdout.write('hold placed\\n');
     setTimeout(()=>{ fs.writeFileSync(path.join(__dirname,'${marker}'),'1'); }, 2000);`);
  try {
    const t0 = Date.now();
    const r = await runCapture({ cli, stdin: '{}', env, budgetMs: 700 });
    const ms = Date.now() - t0;
    assert.ok(ms < 1900, `answered in ${ms} ms, before the child finished`);
    assert.equal(r.timedOut, true);
    assert.match(r.output, /hold placed/);
    assert.match(r.output, /finishing in the background/);
    assert.match(fs.readFileSync(env.THUMBGATE_BLOCK_LOG, 'utf8'), /TIMEOUT hook-auto-capture/);
    const deadline = Date.now() + 6000;
    while (!fs.existsSync(path.join(dir, marker)) && Date.now() < deadline) await sleep(100);
    assert.ok(fs.existsSync(path.join(dir, marker)), 'the same capture ran to completion after the hook answered');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the modules the hook loads by a built path ship in the npm package', () => {
  // bin/cli.js loads these through path.join, which the static dependency check cannot see.
  const files = require('../package.json').files;
  for (const f of ['scripts/capture-budget.js', 'scripts/feedback-actor.js', 'scripts/tail-lines.js']) {
    assert.ok(files.includes(f), `${f} must be listed in package.json files`);
  }
});

test('the budget is clamped and defaults well under 30 s', () => {
  assert.equal(captureBudgetMs({}), 8000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '99999999' }), 25000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '10' }), 500);
});

// Plain UserPromptSubmit output is read by the model and never shown to the person, so typing a thumbs-down looked like
// nothing happened (fresh plugin install, 21 Dec 2026). In Claude Code the person now gets one line.
const { PERSON_MARK, personNote, hookAnswer } = require('../scripts/capture-budget');

test('the person\'s line becomes systemMessage and the model keeps its text unchanged', () => {
  const out = `hold placed\n${PERSON_MARK}ThumbGate learned it.\nlesson saved\n`;
  const answer = JSON.parse(hookAnswer(out, { CLAUDE_PROJECT_DIR: '/p' }));
  assert.equal(answer.systemMessage, 'ThumbGate learned it.');
  assert.deepEqual(answer.hookSpecificOutput, { hookEventName: 'UserPromptSubmit', additionalContext: 'hold placed\nlesson saved\n' });
  assert.equal(hookAnswer(out, {}), 'hold placed\nlesson saved\n', 'another host keeps plain text, without the mark');
  assert.equal(hookAnswer('hold placed\n', { CLAUDE_PROJECT_DIR: '/p' }), 'hold placed\n', 'nothing to say: untouched');
  const guard = '{"decision":"block","reason":"x"}\n';
  assert.equal(hookAnswer(guard, { CLAUDE_PROJECT_DIR: '/p' }), guard);
});

test('the person\'s line promises a check only when one exists, and never shows a secret', () => {
  const saved = { accepted: true, promoted: true, memoryRecord: { id: 'm' } };
  const gate = { active: true, humanCount: 1, incidentContexts: ['npm run migrate:prod'] };
  const note = (over) => personNote({ feedbackResult: saved, failedCommand: 'npm run migrate:prod', loadGates: () => [gate], ...over });
  assert.match(note({}), /will flag `npm run migrate:prod` the next time/);
  assert.match(note({ loadGates: () => [] }), /saved your thumbs-down as a lesson/);
  assert.match(note({ loadGates: () => [{ ...gate, humanCount: 0 }] }), /saved your thumbs-down as a lesson/);
  assert.match(note({ loadGates: () => { throw new Error('x'); } }), /saved your thumbs-down as a lesson/);
  assert.match(note({ failedCommand: undefined, feedbackResult: { accepted: true, promoted: false } }), /nothing to learn from yet.*thumbs down: </);
  assert.equal(note({ feedbackResult: { ...saved, duplicate: true } }), null);
  assert.equal(note({ feedbackResult: { accepted: false } }), null);
  const secret = `curl -H "Authorization: Bearer ghp_${'a1B2'.repeat(9)}" https://x.test/${'y'.repeat(200)}`;
  const shown = note({ failedCommand: secret, loadGates: () => [{ ...gate, incidentContexts: [secret] }] });
  assert.ok(!shown.includes('ghp_a1B2'), shown);
  assert.ok(shown.length < 260);
});

test('Claude Code end to end: the person sees what was learned, then sees their own rule fire in a later session', () => {
  const { spawnSync } = require('node:child_process');
  const root = path.join(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-loop-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-loop-proj-'));
  spawnSync('git', ['init', '-q'], { cwd: project });
  // A plain person's environment: no test-runner or CI variables, and no way to reach the network.
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: root, THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_API_URL: 'http://127.0.0.1:1', THUMBGATE_NO_UPDATE_CHECK: '1' };
  const hook = (args, payload) => {
    const r = spawnSync(process.execPath, args, { cwd: project, env, input: JSON.stringify({ cwd: project, ...payload }), encoding: 'utf8', timeout: 60000 });
    return String(r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).pop() || {};
  };
  const cli = path.join(root, 'bin', 'cli.js');
  const tool = (session) => hook([cli, 'gate-check'], { hook_event_name: 'PreToolUse', session_id: session, tool_name: 'Bash', tool_input: { command: 'npm run migrate:prod' } });
  try {
    assert.equal(tool('s1').systemMessage, undefined, 'nothing learned yet');
    const thumb = hook([cli, 'hook-auto-capture'], { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'thumbs down: never migrate prod without asking me' });
    assert.match(thumb.systemMessage, /^ThumbGate learned from your thumbs-down\. It will flag `npm run migrate:prod`/);
    assert.match(thumb.hookSpecificOutput.additionalContext, /Thumbs down recorded/);
    assert.doesNotMatch(thumb.hookSpecificOutput.additionalContext, /thumbgate:person/);
    assert.match(tool('s2').systemMessage, /^ThumbGate just (?:flagged|stopped) a command you gave a thumbs-down\./);
    // The Pro and Team offer rests for 7 days; the person's own rule still says so when it fires.
    assert.match(tool('s3').systemMessage, /^ThumbGate just (?:flagged|stopped) a command you gave a thumbs-down\.$/);
    // A rule the person switched off no longer fires, so another thumbs-down must not promise that it will.
    const store = path.join(project, '.thumbgate', 'auto-promoted-gates.json');
    const learned = JSON.parse(fs.readFileSync(store, 'utf8'));
    for (const gate of learned.gates) gate.disabled = true;
    fs.writeFileSync(store, JSON.stringify(learned));
    tool('s4');
    const again = hook([cli, 'hook-auto-capture'], { hook_event_name: 'UserPromptSubmit', session_id: 's4', prompt: 'thumbs down: you migrated prod again without asking' });
    assert.match(again.systemMessage, /^ThumbGate saved your thumbs-down as a lesson/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});
