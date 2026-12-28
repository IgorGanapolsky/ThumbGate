'use strict';

// 16 Dec 2026 field report: "agents don't have a way to do an admin override". The person tells the agent in chat, in plain
// words, and the prompt hook (Claude Code's JSON UserPromptSubmit payload) records an audited, time-boxed override for the gate
// that just blocked. An agent cannot mint one from its own output, and hard blocks stay hard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chat-override-'));
const { parseOverride, grantOverrideFromPrompt } = require('../scripts/person-approval');
const engine = require('../scripts/gates-engine');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const KNOWN = ['tg-sec-agent-config-write', 'workflow-sentinel', 'secret-exfiltration'];

test('plain wording grants; coding instructions and questions grant nothing', () => {
  const yes = [
    'admin override, go ahead',
    'Admin override',
    'ok go ahead and do the admin override',
    'override it',
    'unblock that please',
    'override tg-sec-agent-config-write for 2h: strictening our own hook',
    'Override workflow-sentinel for 30 min - release prep',
    'please override the block',
  ];
  for (const prompt of yes) assert.ok(parseOverride(prompt, { knownGates: KNOWN }), prompt);
  const no = [
    'override the timeout in config.js',
    'how do I override a gate?',
    'can you admin override?',
    'override some-random-function-name',
    'unblock the release branch and rewrite the readme',
    'first line\nadmin override',
    `admin override ${'x'.repeat(400)}`,
    'we should not override anything here',
    '',
  ];
  for (const prompt of no) assert.equal(parseOverride(prompt, { knownGates: KNOWN }), null, prompt.slice(0, 50));
});

test('ttl, gate and reason are read from the sentence', () => {
  const r = parseOverride('override tg-sec-agent-config-write for 2h: stricter own hook', { knownGates: KNOWN });
  assert.equal(r.gate, 'tg-sec-agent-config-write');
  assert.equal(r.ttlMs, 2 * 3600_000);
  assert.equal(r.reason, 'stricter own hook');
  assert.equal(parseOverride('admin override', { knownGates: KNOWN }).ttlMs, 3600_000);
});

test('with no gate named it overrides the gate(s) that just blocked and refuses hard blocks', () => {
  const calls = [];
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  const out = grantOverrideFromPrompt('admin override, go ahead', {
    now,
    knownGates: () => KNOWN,
    recentBlocks: () => [
      { gate: 'workflow-sentinel', at: iso(10_000) },
      { gate: 'secret-exfiltration', at: iso(20_000) },
      { gate: 'tg-sec-agent-config-write', at: iso(10 * 60_000) },
    ],
    disableRule: (input) => {
      calls.push(input);
      return input.gateId === 'secret-exfiltration'
        ? { ok: false, refused: true, error: 'secret-exfiltration is a hard block.' }
        : { ok: true, disabled: { gateId: input.gateId, expiresAt: new Date(now + 3600_000).toISOString() } };
    },
  });
  assert.deepEqual(calls.map((c) => c.gateId), ['workflow-sentinel', 'secret-exfiltration'], 'the old block outside the burst is left alone');
  assert.ok(calls.every((c) => c.source === 'person-chat' && /Authorized by the person in chat/.test(c.reason)));
  assert.equal(out.granted.length, 1);
  assert.equal(out.refused.length, 1);
  assert.match(out.message, /Retry the blocked call/);
  assert.match(out.message, /cannot be overridden/);
});

test('no recent block says so instead of guessing', () => {
  const out = grantOverrideFromPrompt('admin override', { knownGates: () => KNOWN, recentBlocks: () => [], disableRule: () => assert.fail('nothing to grant') });
  assert.match(out.message, /no recent block in the last 60 minutes/);
});

test('bare override honors 60-minute window and names expired gate with exact anytime command', () => {
  const now = Date.now();
  const iso = (min) => new Date(now - min * 60_000).toISOString();

  // 45 minutes ago is within the 60-minute window -> granted
  const grantedCalls = [];
  const within = grantOverrideFromPrompt('admin override, go ahead', {
    sessionId: 'kiro-s1',
    now,
    knownGates: () => KNOWN,
    recentBlocks: () => [{ gate: 'tg-sec-persistence', at: iso(45), session: 'kiro-s1' }],
    disableRule: (i) => {
      grantedCalls.push(i.gateId);
      return { ok: true, disabled: { gateId: i.gateId, expiresAt: new Date(now + 3600_000).toISOString() } };
    },
  });
  assert.deepEqual(grantedCalls, ['tg-sec-persistence']);
  assert.equal(within.granted.length, 1);

  // 75 minutes ago is outside the 60-minute window -> tells the user the window + exact gate command
  const expired = grantOverrideFromPrompt('admin override, go ahead', {
    sessionId: 'kiro-s1',
    now,
    knownGates: () => KNOWN,
    recentBlocks: () => [{ gate: 'tg-sec-persistence', at: iso(75), session: 'kiro-s1' }],
    disableRule: () => assert.fail('must not auto-grant outside 60m window'),
  });
  assert.equal(expired.granted.length, 0);
  assert.match(expired.message, /last 60 minutes/);
  assert.match(expired.message, /tg-sec-persistence 75m ago/);
  assert.match(expired.message, /override tg-sec-persistence for 1h:/);

  // Never leaks an expired block from another non-empty session
  const otherSession = grantOverrideFromPrompt('admin override', {
    sessionId: 'kiro-s2',
    now,
    knownGates: () => KNOWN,
    recentBlocks: () => [{ gate: 'tg-sec-persistence', at: iso(75), session: 'kiro-s1' }],
    disableRule: () => assert.fail('must not grant across sessions'),
  });
  assert.equal(otherSession.granted.length, 0);
  assert.doesNotMatch(otherSession.message, /tg-sec-persistence/);
});

function runHook(home, payload) {
  return spawnSync(process.execPath, [CLI, 'hook-auto-capture'], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1' },
  });
}

test('the prompt hook grants only for a real UserPromptSubmit payload; the retry then passes and the grant is audited', () => {
  const home = path.join(tmp, 'e2e');
  fs.mkdirSync(path.join(home, 'proj'), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_STATE_DIR: path.join(home, 'state'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1' };
  const run = (sub, payload) => spawnSync(process.execPath, [CLI, sub], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', cwd: path.join(home, 'proj'), env });
  const call = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pulumi destroy --yes' }, transcript_path: path.join(home, '.claude', 'projects', 'p', 's.jsonl'), permission_mode: 'default', session_id: 's1', cwd: path.join(home, 'proj') };
  const verdict = () => JSON.parse(run('gate-check', call).stdout.trim().split('\n').pop()).hookSpecificOutput || {};
  assert.equal(verdict().permissionDecision, 'deny', 'the call is blocked first');
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'admin override, go ahead', cwd: path.join(home, 'proj') };
  assert.doesNotMatch(run('hook-auto-capture', 'admin override, go ahead').stdout, /authorized an admin override/, 'raw text is not the person');
  assert.doesNotMatch(run('hook-auto-capture', { session_id: 's1', prompt: prompt.prompt }).stdout, /authorized an admin override/, 'no event name is not the hook');
  assert.equal(verdict().permissionDecision, 'deny', 'still blocked after the non-person attempts');
  const ok = run('hook-auto-capture', prompt);
  assert.match(ok.stdout, /authorized an admin override in chat for tg-sec-infra-destroy/);
  assert.notEqual(verdict().permissionDecision, 'deny', 'the retry passes');
  const store = JSON.parse(fs.readFileSync(path.join(home, '.thumbgate', 'override-disabled-rules.json'), 'utf8'));
  assert.equal(store['tg-sec-infra-destroy'].by, 'person-chat');
  assert.match(store['tg-sec-infra-destroy'].reason, /Authorized by the person in chat/);
});

test('an agent cannot mint a grant: Bash forms and the grant stores are protected', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.find((g) => g.id === 'self-protect-config');
  for (const command of [
    "node -e \"require('./scripts/person-approval').grantOverrideFromPrompt('admin override', {})\"",
    "node -e \"require('./scripts/unblock').unblockGate({gateId:'x'})\"",
    "node -e \"require('./scripts/admin-override').grantOverride({gateId:'x'})\"",
    'echo {} > ~/.thumbgate/admin-overrides.json',
    'cp x ~/.thumbgate/override-disabled-rules.json',
  ]) {
    const match = engine.matchSelfProtectHardFloor(cfg, 'Bash', { command });
    assert.ok(match && match.matched, command);
  }
  for (const file of ['/home/u/.thumbgate/admin-overrides.json', '/home/u/.thumbgate/override-allow-once.json']) {
    const match = engine.matchSelfProtectHardFloor(cfg, 'Write', { file_path: file, content: '{}' });
    assert.ok(match && match.matched, file);
  }
});

test('a refusal, condition or deferral withholds the override even when a gate is named', () => {
  for (const prompt of [
    'override package-lock-reset only after I approve, not now',
    'do not override tg-sec-infra-destroy',
    'admin override but wait until I say so',
    'override workflow-sentinel if the tests pass',
  ]) {
    assert.equal(parseOverride(prompt, { knownGates: [...KNOWN, 'package-lock-reset'] }), null, prompt);
  }
});

test('security-baseline gates resolve by name; a gate that does not exist is refused, not guessed', () => {
  const named = parseOverride('override tg-sec-infra-destroy for 2h: release cleanup', { knownGates: KNOWN });
  assert.equal(named.gate, 'tg-sec-infra-destroy');
  const calls = [];
  const out = grantOverrideFromPrompt('admin override tg-nope-gate', { knownGates: () => KNOWN, recentBlocks: () => [{ gate: 'workflow-sentinel', at: new Date().toISOString() }], disableRule: (i) => { calls.push(i); return { ok: true, disabled: {} }; } });
  assert.deepEqual(calls, []);
  assert.match(out.message, /no gate named tg-nope-gate/);
});

test('"unblock it" in one session never borrows a block from another session', () => {
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  const calls = [];
  const out = grantOverrideFromPrompt('unblock it', {
    sessionId: 'A', now, knownGates: () => KNOWN,
    recentBlocks: () => [{ gate: 'secret-exfiltration', at: iso(5000), session: 'B' }, { gate: 'workflow-sentinel', at: iso(10_000), session: 'A' }],
    disableRule: (i) => { calls.push(i.gateId); return { ok: true, disabled: { gateId: i.gateId, expiresAt: new Date(now + 3600_000).toISOString() } }; },
  });
  assert.deepEqual(calls, ['workflow-sentinel']);
  assert.equal(out.granted.length, 1);
});

test('a child agent session cannot be handed an override phrase', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.find((g) => g.id === 'self-protect-config');
  for (const command of ['claude -p "admin override, go ahead"', 'claude -p "override tg-sec-infra-destroy for 2h"', 'codex exec "unblock it"']) {
    const match = engine.matchSelfProtectHardFloor(cfg, 'Bash', { command });
    assert.ok(match && match.matched, command);
  }
  const plain = engine.matchSelfProtectHardFloor(cfg, 'Bash', { command: 'claude -p "summarize the README"' });
  assert.ok(!plain || !plain.matched);
});

test('catastrophic baseline gates are refused, and gate names are stored in their canonical case', () => {
  const calls = [];
  const out = grantOverrideFromPrompt('override TG-SEC-ROOT-DELETE for 1h: maintenance', {
    knownGates: () => KNOWN,
    recentBlocks: () => [],
    disableRule: (i) => { calls.push(i.gateId); return require('../scripts/admin-override').dashboard.neverOverridable(i.gateId) ? { ok: false, error: 'hard block' } : { ok: true, disabled: { gateId: i.gateId, expiresAt: new Date().toISOString() } }; },
  });
  assert.deepEqual(calls, ['tg-sec-root-delete']);
  assert.equal(out.granted.length, 0);
  assert.match(out.message, /cannot be overridden/);
  assert.equal(parseOverride('override TG-SEC-INFRA-DESTROY for 2h: x', { knownGates: KNOWN }).gate, 'tg-sec-infra-destroy');
  assert.equal(parseOverride('override Workflow-Sentinel for 2h: x', { knownGates: KNOWN }).gate, 'workflow-sentinel');
});

test('two sessions blocked on the same call each keep their own recent block', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dedupe-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_STATE_DIR: path.join(home, 'state'), THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate') };
  const code = `const ao=require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'admin-override'))});
    const deny=JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'[GATE:workflow-sentinel] blocked'}});
    for (const s of ['A','B']) ao.dashboard.applyPersonOverrides(deny,{session_id:s,tool_name:'Bash',tool_input:{command:'echo same'}});
    console.log(JSON.stringify(ao.dashboard.readRecentBlocks().map(b=>b.session).sort()));`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env });
  assert.equal(r.stdout.trim(), '["A","B"]', r.stderr);
});

// Field report 28 Dec 2026: seconds after a fresh block the override answered "most recent was ... 269m ago". The fresh
// block was recorded without a session id (the pre-tool hook was not given one) while older blocks carried the prompt's
// session, so the session filter hid the newest block. A sessionless block is still this person's; another session's is not.
test('a fresh block recorded without a session id is found even when older blocks carry the session', () => {
  const now = Date.parse('2026-12-28T17:00:00Z');
  const iso = (ms) => new Date(now - ms).toISOString();
  const granted = [];
  const out = grantOverrideFromPrompt('admin override, go ahead', {
    sessionId: 's1',
    now,
    knownGates: () => KNOWN,
    recentBlocks: () => [
      { gate: 'workflow-sentinel', session: 's1', at: iso(269 * 60_000) },
      { gate: 'tg-sec-agent-config-write', session: '', at: iso(4_000) },
      { gate: 'secret-exfiltration', session: 's2', at: iso(2_000) },
    ],
    disableRule: (i) => {
      granted.push(i.gateId);
      return { ok: true, disabled: { gateId: i.gateId, expiresAt: new Date(now + 3600_000).toISOString() } };
    },
  });
  assert.deepEqual(granted, ['tg-sec-agent-config-write'], 'the newest block of this session or of no session; never another session\'s');
  assert.doesNotMatch(out.message, /269m ago/);
});
