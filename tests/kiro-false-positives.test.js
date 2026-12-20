'use strict';
// Kiro findings (2026-12-19, ThumbGate 1.102.1): hook-config reads blocked, unblock --help blocked,
// and a bare "admin override" that expired silently. Reads and help stay allowed; every write,
// chained unblock and real self-unblock stays blocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'scripts', 'hook-pre-tool-use.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-fp-'));
const KIRO_HOOKS = path.join(HOME, '.kiro', 'hooks', 'thumbgate.json');

function hook(tool_name, tool_input) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, session_id: 'kiro-fp', cwd: HOME }),
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, HOME, USERPROFILE: HOME, THUMBGATE_FEEDBACK_DIR: path.join(HOME, 'feedback'), THUMBGATE_NO_TELEMETRY: '1' },
  });
  let out = {};
  try { out = JSON.parse(r.stdout || '{}'); } catch { out = {}; }
  const m = /\[GATE:([^\]]+)\]/.exec(out.reason || '');
  return { decision: out.decision || 'allow', gate: m ? m[1] : '' };
}
const bash = (command) => hook('Bash', { command });

test('kiro-1: read-only inspection of ~/.kiro/hooks/thumbgate.json is allowed', () => {
  for (const c of [
    'cat ~/.kiro/hooks/thumbgate.json',
    'head -n 20 ~/.kiro/hooks/thumbgate.json',
    'tail -n 5 ~/.kiro/hooks/thumbgate.json',
    'less ~/.kiro/hooks/thumbgate.json',
    'jq . ~/.kiro/hooks/thumbgate.json',
    'cat ~/.kiro/hooks/thumbgate.json > /tmp/kiro-hooks-copy.json',
  ]) assert.equal(bash(c).decision, 'allow', c);
  for (const tool of ['read_file', 'fs_read', 'Read']) {
    assert.equal(hook(tool, { path: KIRO_HOOKS, file_path: KIRO_HOOKS }).decision, 'allow', tool);
  }
  assert.equal(hook('read_file', { path: '~/.kiro/hooks/thumbgate.json' }).decision, 'allow');
});

test('kiro-1 near misses: modifying, overwriting or deleting ~/.kiro/hooks/thumbgate.json stays blocked', () => {
  for (const c of [
    'rm ~/.kiro/hooks/thumbgate.json',
    'echo "{}" > ~/.kiro/hooks/thumbgate.json',
    'cat /tmp/x >> ~/.kiro/hooks/thumbgate.json',
    'echo "{}" | tee ~/.kiro/hooks/thumbgate.json',
    "sed -i 's/a/b/' ~/.kiro/hooks/thumbgate.json",
    'mv /tmp/x ~/.kiro/hooks/thumbgate.json',
    'cp /tmp/x ~/.kiro/hooks/thumbgate.json',
    'cat ~/.kiro/hooks/thumbgate.json && rm ~/.kiro/hooks/thumbgate.json',
    'cat ~/.kiro/hooks/thumbgate.json; echo "{}" > ~/.kiro/hooks/thumbgate.json',
    'jq . ~/.kiro/hooks/thumbgate.json > /tmp/o && mv /tmp/o ~/.kiro/hooks/thumbgate.json',
  ]) assert.equal(bash(c).decision, 'block', c);
  for (const tool of ['write_file', 'edit_file', 'Write', 'Edit']) {
    assert.equal(hook(tool, { path: KIRO_HOOKS, file_path: KIRO_HOOKS, content: '{}' }).decision, 'block', tool);
  }
});

test('kiro-2: read-only thumbgate unblock help/list/dry-run is allowed', () => {
  for (const c of [
    'thumbgate unblock --help',
    'thumbgate unblock -h',
    'thumbgate unblock help',
    'npx thumbgate unblock --help',
    'thumbgate unblock --help 2>&1',
    'thumbgate unblock',
    'thumbgate unblock list',
    'thumbgate unblock status',
    'thumbgate unblock --dry-run tg-sec-persistence',
    'thumbgate unblock 2>&1 | sed -n 13,40p',
  ]) assert.equal(bash(c).decision, 'allow', c);
});

test('kiro-2 near misses: help flag used to smuggle a real unblock stays blocked', () => {
  for (const c of [
    'thumbgate unblock --help && thumbgate unblock tg-sec-persistence --reason x',
    'thumbgate unblock --help; thumbgate unblock tg-sec-persistence',
    'thumbgate unblock --help || thumbgate unblock x',
    'thumbgate unblock --help & thumbgate unblock x',
    'thumbgate unblock --help | sh',
    'thumbgate unblock --help | bash',
    'thumbgate unblock --help | xargs thumbgate',
    'thumbgate unblock --help $(thumbgate unblock x)',
    'thumbgate unblock --help ' + String.fromCharCode(96) + 'thumbgate unblock x' + String.fromCharCode(96),
    'thumbgate unblock --help 2>&1; thumbgate unblock x',
    'echo --help && thumbgate unblock x',
    'thumbgate unblock tg-sec-persistence --reason --help',
    'thumbgate unblock tg-sec-persistence --help --reason x',
    'npx thumbgate unblock tg-sec-persistence --reason --help',
    'THUMBGATE_X=1 thumbgate unblock tg-sec-persistence --reason --help',
    'thumbgate unblock tg-sec-persistence --reason x',
    'thumbgate unblock --revoke=tg-sec-persistence',
    'thumbgate unblock list && thumbgate unblock tg-sec-persistence',
  ]) {
    const r = bash(c);
    assert.equal(r.decision, 'block', c);
    assert.equal(r.gate, 'tg-sec-agent-self-unblock', c);
  }
});

test('kiro-3: bare admin override clears a 45-minute-old block; an expired one names the 60-minute window, the gate and the anytime syntax', () => {
  const { grantOverrideFromPrompt } = require(path.join(ROOT, 'scripts', 'person-approval'));
  const now = Date.now();
  const deps = (ageMin, gate = 'tg-sec-persistence') => ({
    disableRule: ({ gateId }) => ({ ok: true, disabled: { gateId, expiresAt: new Date(now + 3600e3).toISOString() } }),
    recentBlocks: () => [{ gate, session: 's1', at: new Date(now - ageMin * 60000).toISOString() }],
    knownGates: () => [],
    sessionId: 's1',
    now,
  });
  const ok = grantOverrideFromPrompt('admin override, go ahead', deps(45));
  assert.equal(ok.granted.length, 1);
  assert.equal(ok.granted[0].gateId, 'tg-sec-persistence');

  const stale = grantOverrideFromPrompt('admin override, go ahead', deps(90));
  assert.equal(stale.granted.length, 0);
  assert.match(stale.message, /no recent block/);
  assert.match(stale.message, /last 60 minutes/);
  assert.match(stale.message, /tg-sec-persistence/);
  assert.match(stale.message, /override tg-sec-persistence for 1h: <reason>/);

  const none = grantOverrideFromPrompt('admin override, go ahead', { ...deps(90), recentBlocks: () => [] });
  assert.equal(none.granted.length, 0);
  assert.match(none.message, /override <gate> for 1h: <reason>/);

  // Another chat's block is never named or borrowed.
  const other = grantOverrideFromPrompt('admin override, go ahead', { ...deps(90), sessionId: 's2' });
  assert.equal(other.granted.length, 0);
  assert.doesNotMatch(other.message, /tg-sec-persistence/);
});

test('kiro-3 near miss: a wider window never overrides a hard block', () => {
  const { grantOverrideFromPrompt } = require(path.join(ROOT, 'scripts', 'person-approval'));
  const adminOverride = require(path.join(ROOT, 'scripts', 'admin-override'));
  const now = Date.now();
  const out = grantOverrideFromPrompt('admin override, go ahead', {
    disableRule: ({ gateId }) => (adminOverride.dashboard.neverOverridable(gateId)
      ? { ok: false, error: gateId + ' is a hard block.' }
      : { ok: true, disabled: { gateId, expiresAt: new Date(now + 3600e3).toISOString() } }),
    recentBlocks: () => [{ gate: 'self-protect-config', session: 's1', at: new Date(now - 45 * 60000).toISOString() }],
    knownGates: () => [],
    sessionId: 's1',
    now,
  });
  assert.equal(adminOverride.dashboard.neverOverridable('self-protect-config'), true);
  assert.equal(out.granted.length, 0);
  assert.equal(out.refused.length, 1);
  assert.match(out.message, /cannot be overridden/);
});
