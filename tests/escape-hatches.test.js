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
  ]) {
    assert.equal(evaluateSelfProtectHardFloor(payload(command)).decision, 'deny', command);
  }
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
