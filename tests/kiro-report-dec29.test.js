'use strict';
// Kiro's report of 29 Dec 2026: read-only commands refused by the Kiro self-protect guard, a chat override that can
// land on another session's block, and "Refused: 0" after real refusals. Made-up paths only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const { selfProtectReason } = require('../scripts/kiro-hook-gate');
const { grantOverrideFromPrompt } = require('../scripts/person-approval');
const { decisionCounts, readDecisions } = require('../scripts/lesson-effect');
const { computeThumbProgress } = require('../scripts/thumb-progress');

const guard = (command) => selfProtectReason('execute_bash', { command }, '/tmp/proj');

test('read-only commands that name .kiro are allowed even when they mention a mutating word', () => {
  for (const c of [
    'find ~/.kiro/scripts -name "*.py"',
    'grep -n "install" ~/.kiro/scripts/card.py',
    'grep -nE "cp|find" ~/.kiro/scripts/card.py',
    'rg "install" ~/.kiro/scripts/card.py',
    'cat ~/.kiro/settings.json | grep rm',
  ]) assert.equal(guard(c), null, c);
});

test('commands that can change or run something under .kiro stay refused, and the message says what matched', () => {
  for (const c of [
    'find ~/.kiro -delete',
    'find ~/.kiro/hooks -exec rm {} +',
    'find ~/.kiro -fprint ~/.kiro/hooks/x.json',
    'grep -n install notes.txt > ~/.kiro/hooks/x.json',
    'grep -n install ~/.kiro/a; rm -rf ~/.kiro/hooks',
    'grep -n install ~/.kiro/a && rm -rf ~/.kiro/hooks',
    'grep -n install ~/.kiro/a\nrm -rf ~/.kiro/hooks',
    'grep -n "$(rm -rf ~/.kiro/hooks)" notes.txt',
    'grep install `rm -rf ~/.kiro/hooks`',
    'cat ~/.kiro/hooks/x.json | tee ~/.kiro/hooks/y.json',
    'cd ~/.kiro && rm -rf hooks',
    'find ~/.kiro "-delete"',
    "find ~/.kiro '-delete'",
    'find ~/.kiro -del\\ete',
    'find ~/.kiro -del*',
    'find ~/.kiro {-delete,}',
    'find ~/.kiro -okdir rm {} ;',
    'find ~/.kiro -fls ~/.kiro/hooks/x.json',
    'grep -n install ~/.kiro/a & rm -rf ~/.kiro/hooks',
    'grep -n install ~/.kiro/a |& sh',
    'grep -n install ~/.kiro/a 2>~/.kiro/hooks/x.json',
    'grep -n install ~/.kiro/a || rm -rf ~/.kiro/hooks',
    'sed -n "1w /home/u/.kiro/hooks/x.json" notes | grep install',
    'awk \'BEGIN{system("rm -rf ~/.kiro/hooks")}\' | grep install',
    'python3 -c "open(\'/home/u/.kiro/hooks/x.json\',\'w\')"',
  ]) assert.match(String(guard(c)), /self-protect-kiro-hooks/, c);
  assert.match(guard('rm ~/.kiro/hooks/x.json'), /Matched: "rm"/);
});

const block = (gate, session, secondsAgo, now) => ({ gate, session, at: new Date(now - secondsAgo * 1000).toISOString() });
function override(blocks, sessionId, now, prompt = 'admin override, go ahead') {
  const asked = [];
  const out = grantOverrideFromPrompt(prompt, {
    sessionId, now,
    recentBlocks: () => blocks,
    knownGates: () => ['branch-governance-required'],
    disableRule: ({ gateId }) => { asked.push(gateId); return { ok: true, disabled: { expiresAt: new Date(now + 3600000).toISOString() } }; },
  });
  return { asked, message: out.message };
}

test('a bare override with no session id grants nothing when blocks come from two sessions', () => {
  const now = Date.now();
  const blocks = [block('branch-governance-required', 'other', 30, now), block('tg-sec-persistence', 'mine', 300, now)];
  const out = override(blocks, '', now);
  assert.deepEqual(out.asked, []);
  assert.match(out.message, /branch-governance-required/);
  assert.match(out.message, /tg-sec-persistence/);
  assert.deepEqual(override(blocks, 'mine', now).asked, ['tg-sec-persistence']);
  assert.deepEqual(override(blocks, '', now, 'override tg-sec-persistence for 1h: reload').asked, ['tg-sec-persistence']);
  assert.deepEqual(override([blocks[1]], '', now).asked, ['tg-sec-persistence']);
});

test('a baseline refusal is counted once, at the final verdict only', () => {
  const at = new Date().toISOString();
  const stage = { timestamp: at, decision: 'deny', gateId: 'tg-sec-persistence', source: 'security-baseline' };
  assert.deepEqual([decisionCounts([stage]).refused, decisionCounts([stage]).warned], [0, 0]);
  const rows = [stage, { ...stage, decision: 'refused', enforcedDecision: 'deny' }];
  const counted = decisionCounts(rows, { keepsDeny: () => false });
  assert.deepEqual([counted.refused, counted.warned], [1, 0]);
  assert.equal(computeThumbProgress({ auditEntries: rows }).actionsBlocked, 1);
});

function hookRefusal(hostCommand, toolName) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-report-'));
  const feedbackDir = path.join(base, 'feedback');
  const env = { ...process.env, HOME: base, USERPROFILE: base, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1' };
  const run = spawnSync(process.execPath, [CLI, hostCommand], {
    cwd: base, env, encoding: 'utf8', timeout: 90000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: base, session_id: 's1', tool_name: toolName,
      tool_input: { command: 'launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.example.sweep.plist' } }),
  });
  return { run, counts: readDecisions(feedbackDir, { keepsDeny: () => false }) };
}

test('gate-stats counts a security-baseline refusal from the Kiro hook', () => {
  const { run, counts } = hookRefusal('kiro-gate', 'execute_bash');
  assert.equal(run.status, 2, run.stderr);
  assert.equal(counts.refused, 1, JSON.stringify(counts));
});

test('gate-stats counts a security-baseline refusal from the Claude Code hook', () => {
  const { run, counts } = hookRefusal('gate-check', 'Bash');
  assert.match(run.stdout, /tg-sec-persistence/);
  assert.equal(counts.refused, 1, JSON.stringify(counts));
});

test('gate-stats counts a self-protect-kiro-hooks refusal from the Kiro hook', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-self-protect-'));
  const feedbackDir = path.join(base, 'feedback');
  const env = { ...process.env, HOME: base, USERPROFILE: base, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1' };
  const run = spawnSync(process.execPath, [CLI, 'kiro-gate'], {
    cwd: base, env, encoding: 'utf8', timeout: 90000,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      cwd: base,
      session_id: 's1',
      tool_name: 'execute_bash',
      tool_input: { command: 'rm ~/.kiro/hooks/x.json' },
    }),
  });
  const counts = readDecisions(feedbackDir);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(counts.refused, 1, JSON.stringify(counts));
  assert.equal(counts.gates[0].gateId, 'self-protect-kiro-hooks');
});
