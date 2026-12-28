'use strict';

// 16 Dec 2026 field report: a person's own agent said break glass and `thumbgate uninstall` were blocked, so the person
// could not switch ThumbGate off. The person's escape hatches must always work: a lone uninstall goes to them as one
// approval prompt, and a refused break glass says how the person opens it. An agent still cannot do either silently.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-escape-'));
Object.assign(process.env, { HOME: home, THUMBGATE_STATE_DIR: path.join(home, 'state'), THUMBGATE_FEEDBACK_DIR: path.join(home, 'fb'), THUMBGATE_NO_TELEMETRY: '1' });
for (const name of ['CI', 'GITHUB_ACTIONS', 'THUMBGATE_AUTONOMOUS', 'THUMBGATE_HOTFIX_BYPASS']) delete process.env[name];

const { evaluateSelfProtectHardFloor } = require('../scripts/gates-engine');

const payload = (command, mode = 'default') => ({
  hook_event_name: 'PreToolUse',
  transcript_path: path.join(home, '.claude', 'projects', 'p', 's.jsonl'),
  permission_mode: mode,
  tool_name: 'Bash',
  tool_input: { command },
});

const LONE = [
  'npx thumbgate uninstall',
  'npx thumbgate uninstall --yes',
  'thumbgate uninstall --yes',
  'npx -y thumbgate@latest uninstall',
  'thumbgate uninstall --dry-run',
  'thumbgate uninstall',
  'npm uninstall -g thumbgate',
  'pnpm remove thumbgate',
];

test('a lone uninstall is put to the person as an approval prompt', () => {
  for (const command of LONE) {
    const r = evaluateSelfProtectHardFloor(payload(command));
    // --dry-run changes nothing and is not guarded at all.
    if (/--dry-run/.test(command)) { assert.equal(r, null, command); continue; }
    assert.equal(r && r.decision, 'ask', command);
  }
});

test('an uninstall the person cannot be asked about, or one that is chained, stays denied', () => {
  for (const command of LONE.filter((c) => !/--dry-run/.test(c))) {
    assert.equal(evaluateSelfProtectHardFloor(payload(command, 'bypassPermissions')).decision, 'deny', `bypass: ${command}`);
  }
  for (const command of [
    'npx thumbgate uninstall && rm -rf ~/.thumbgate/runtime',
    'npx thumbgate uninstall; echo done',
    'npm uninstall thumbgate other-pkg',
    'pkill -f thumbgate',
    'rm -rf ~/.thumbgate/runtime',
    'echo $(npx thumbgate uninstall)',
    'npx thumbgate@file:/tmp/x uninstall',
    'npx thumbgate@git+https://example.test/x uninstall',
    'npx @evil/thumbgate uninstall',
    'npm uninstall @evil/thumbgate',
    '/tmp/evil/thumbgate uninstall',
    'PATH=/tmp/evil npx thumbgate uninstall',
    'NODE_OPTIONS=--require=/tmp/x.js thumbgate uninstall',
    'npm uninstall --script-shell=/tmp/evil thumbgate',
    'sudo thumbgate uninstall',
    `thumbgate uninstall ${'x'.repeat(250)}`,
  ]) {
    // Never the prompt: a floor deny, or (for shapes the kill rule never matched) no floor decision at all.
    const r = evaluateSelfProtectHardFloor(payload(command));
    assert.notEqual(r && r.decision, 'ask', command);
  }
  for (const command of ['npm uninstall thumbgate other-pkg', 'pkill -f thumbgate', 'rm -rf ~/.thumbgate/runtime', 'npx thumbgate uninstall; echo done']) {
    assert.equal(evaluateSelfProtectHardFloor(payload(command)).decision, 'deny', command);
  }
});

test('every exact form the kill rule guards asks; the length cap and autonomous runs deny', () => {
  for (const command of ['thumbgate uninstall --yes', 'npx --yes thumbgate@1.101.4 uninstall', 'yarn remove thumbgate', 'bun rm thumbgate -g', 'pnpm un --global thumbgate']) {
    assert.equal(evaluateSelfProtectHardFloor(payload(command)).decision, 'ask', command);
  }
  // 120 characters is the cap: a command of exactly 120 fits, one more does not.
  const at = (n) => `npx thumbgate@${'a'.repeat(n)} uninstall`;
  assert.equal(at(120 - 'npx thumbgate@ uninstall'.length).length, 120);
  assert.equal(evaluateSelfProtectHardFloor(payload(at(120 - 'npx thumbgate@ uninstall'.length))).decision, 'ask');
  assert.equal(evaluateSelfProtectHardFloor(payload(at(121 - 'npx thumbgate@ uninstall'.length))).decision, 'deny');
  process.env.THUMBGATE_AUTONOMOUS = '1';
  try {
    assert.equal(evaluateSelfProtectHardFloor(payload('npx thumbgate uninstall')).decision, 'deny');
  } finally {
    delete process.env.THUMBGATE_AUTONOMOUS;
  }
  // A missing permission_mode is not a prompting mode.
  const { permission_mode: _drop, ...noMode } = payload('npx thumbgate uninstall');
  assert.equal(evaluateSelfProtectHardFloor(noMode).decision, 'deny');
});

test('auto mode, plugin hooks and non-Claude-Code callers never get the prompt', () => {
  assert.equal(evaluateSelfProtectHardFloor(payload('npx thumbgate uninstall', 'auto')).decision, 'deny');
  assert.equal(evaluateSelfProtectHardFloor({ ...payload('npx thumbgate uninstall'), thumbgate_plugin_hook: true }).decision, 'deny');
  assert.equal(evaluateSelfProtectHardFloor({ ...payload('npx thumbgate uninstall'), transcript_path: '/tmp/x.jsonl' }).decision, 'deny');
});

test('a refused break glass tells the person how to open it, and it never becomes an agent prompt', () => {
  for (const mode of ['default', 'bypassPermissions']) {
    const r = evaluateSelfProtectHardFloor(payload('npx thumbgate break-glass --reason "hook blocks my fix"', mode));
    assert.equal(r.decision, 'deny', mode);
    assert.match(r.message, /break glass: <reason>/);
    assert.match(r.message, /own terminal/);
  }
});

test('the field-report fixture for this session exists', () => {
  const { sessions } = require('./fixtures/field-reports/sessions.json');
  assert.ok(sessions.some((s) => s.id === '2026-12-16-escape-hatches-blocked'));
});

test('a person-only recovery explains the action without claiming a file match', () => {
  const result = evaluateSelfProtectHardFloor(payload('thumbgate break-glass --reason "private-example"'));
  assert.equal(result.decision, 'deny');
  assert.equal(result.gate, 'self-protect-config');
  assert.match(result.reasoning[0], /person.only/i);
  const reason = JSON.parse(require('../scripts/gates-engine').formatOutput(result))
    .hookSpecificOutput.permissionDecisionReason;
  assert.doesNotMatch(reason, /Pattern \/|private-example|SHA you expect|thumbgate unblock self-protect|No override for/);
  const hold = JSON.parse(reason.split('thumbgate-hold: ').pop());
  assert.equal(hold.matched, null);
  assert.equal(hold.agentCanClear, false);
  assert.match(hold.safeNextStep, /continue other work/i);
  assert.match(hold.humanApprove, /break glass: <reason>/);
});

test('CLI help distinguishes read-only inspection from person-only recovery', () => {
  function help(...args) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args, '--help'], {
      cwd: home, encoding: 'utf8', env: { ...process.env, THUMBGATE_DISABLE_UPDATE_CHECK: '1' },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }
  const main = help();
  assert.match(main, /break-glass[^\n]*person.only/i);
  assert.match(main, /unblock[^\n]*inspect[^\n]*person.only/i);
  assert.match(help('unblock'), /inspect[^\n]*person.only/i);
  assert.match(help('break-glass'), /person.only/i);
});

// The real hook path (gate-check, then the security baseline) must agree with the floor: the unit tests above call the floor only.
const { spawnSync } = require('node:child_process');
function gateCheck(command, mode = 'default') {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-escape-e2e-'));
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'gate-check'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, transcript_path: path.join(work, '.claude', 'projects', 'p', 's.jsonl'), permission_mode: mode, session_id: 's1', cwd: work }),
    encoding: 'utf8',
    cwd: work,
    env: { ...process.env, HOME: work, THUMBGATE_FEEDBACK_DIR: path.join(work, 'fb'), THUMBGATE_STATE_DIR: path.join(work, 'state'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1' },
  });
  return JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop()).hookSpecificOutput || {};
}

test('end to end: a lone uninstall asks, everything else stays denied', () => {
  for (const command of ['npx thumbgate uninstall', 'thumbgate uninstall --yes', 'npm uninstall -g thumbgate']) {
    assert.equal(gateCheck(command).permissionDecision, 'ask', command);
  }
  assert.equal(gateCheck('npx thumbgate uninstall', 'bypassPermissions').permissionDecision, 'deny');
  assert.equal(gateCheck('npx thumbgate uninstall', 'auto').permissionDecision, 'deny');
  assert.equal(gateCheck('npx thumbgate uninstall && echo hi').permissionDecision, 'deny');
  const bg = gateCheck('npx thumbgate break-glass --reason "fix the hook"');
  assert.equal(bg.permissionDecision, 'deny');
  assert.match(bg.permissionDecisionReason, /break glass: <reason>/);
});

test('baseline: warn mode never turns a quoted uninstall into a free pass, the exact lone command still asks', () => {
  const { evaluateSecurityBaseline } = require('../scripts/security-baseline');
  const env = { ...process.env, THUMBGATE_ENFORCEMENT: 'warn' };
  const call = (command) => evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } }, { env });
  assert.equal(call('thumbgate "uninstall"').decision, 'deny');
  assert.equal(call('thumbgate uninstall').decision, 'ask');
});
