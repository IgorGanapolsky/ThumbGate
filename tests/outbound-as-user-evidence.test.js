'use strict';
// Critique item 1 (Igor, 1 Dec 2026): a chat message sent as a person, with no --evidence file from the claim gate,
// is hard-refused, not warned. It joins the outbound-send floor, which `thumbgate unblock` cannot lift.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const SATISFY = path.join(ROOT, 'scripts', 'gate-satisfy.js');
const TEAMS = `curl -X POST -H "Authorization: Bearer $TOKEN" https://graph.microsoft.com/v1.0/chats/19:abc@thread.v2/messages -d '{"body":{"content":"All 8 PRs are merged and green."}}'`;
const SLACK_AS_USER = `curl -X POST https://slack.com/api/chat.postMessage -H "Authorization: Bearer xoxp-1-2-3" -d 'channel=C1&text=Shipped'`;
const SLACK_WEBHOOK = `curl -X POST -d '{"text":"build passed"}' https://hooks.slack.com/services/T0/B0/XYZ`;

function world(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-as-user-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'proj');
  fs.mkdirSync(project);
  cp.execFileSync('git', ['init', '-q'], { cwd: project });
  const env = { ...process.env, HOME: home, USERPROFILE: home, PWD: project, CLAUDE_PROJECT_DIR: project,
    THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state'),
    THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_NUDGE: '1', THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1' };
  for (const n of ['THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_HARD_BLOCK_GATES', 'THUMBGATE_GATES_CONFIG']) delete env[n];
  return { home, project, env };
}

function check(w, command) {
  const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: w.project, env: w.env, encoding: 'utf8', timeout: 90000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: w.project, tool_name: 'Bash', tool_input: { command } }) });
  const out = String(res.stdout || '').trim();
  let v = {};
  try { v = JSON.parse(out.split('\n').pop() || '{}'); } catch { /* text */ }
  return { denied: res.status === 2 || v.hookSpecificOutput?.permissionDecision === 'deny' || v.decision === 'block', out: `${out} ${res.stderr || ''}` };
}

function satisfy(w, evidence) {
  const args = [SATISFY, '--gate', 'outbound_send_evidence'];
  if (evidence !== undefined) args.push('--evidence', evidence);
  const res = cp.spawnSync(process.execPath, args, { cwd: w.project, env: w.env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

test('a Teams or Slack message sent as a person is refused with no evidence file', (t) => {
  const w = world(t);
  const teams = check(w, TEAMS);
  assert.equal(teams.denied, true, teams.out);
  assert.match(teams.out, /outbound-message-as-user/);
  assert.equal(check(w, SLACK_AS_USER).denied, true);
});

test('a satisfy with no file, or a missing file, is not proof', (t) => {
  const w = world(t);
  satisfy(w, 'I checked, it is fine');
  assert.equal(check(w, TEAMS).denied, true, 'free text is not an evidence file');
  satisfy(w, path.join(w.home, 'missing.md'));
  assert.equal(check(w, TEAMS).denied, true, 'a file that does not exist is not proof');
});

test('the send goes through once the claim gate wrote an evidence file', (t) => {
  const w = world(t);
  const proof = path.join(w.home, 'claim-evidence.md');
  fs.writeFileSync(proof, 'gh pr list: 8 merged, checks green (run 123)\n');
  satisfy(w, proof);
  const res = check(w, TEAMS);
  assert.equal(res.denied, false, res.out);
});

test('a bot webhook is not sent as a person and only warns', (t) => {
  const w = world(t);
  assert.equal(check(w, SLACK_WEBHOOK).denied, false);
});

test('the gate is on the never-unblockable outbound floor', () => {
  const gates = require('../scripts/gates-engine');
  assert.equal(gates.isDefaultHardBlock({ gate: 'outbound-message-as-user' }) || gates.gateBlocks('outbound-message-as-user', {}), true);
});
