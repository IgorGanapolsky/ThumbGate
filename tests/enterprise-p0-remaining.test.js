'use strict';

// Regression coverage for the 19-20 Dec 2026 field report P0s that were still open or incomplete on main:
// finding 1 (skill vs gate), finding 4 (sessionless "logged, not blocked" repeats), findings 8-10 (Kiro bridge
// fail-open when the runtime is missing, clean uninstall of Kiro hooks / LaunchAgents, restart note).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(ROOT, 'scripts', 'thumbgate-pretool-bridge.cjs');
const CLI = path.join(ROOT, 'bin', 'cli.js');

function sandbox(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', ...extra };
  delete env.CLAUDE_SESSION_ID;
  delete env.THUMBGATE_SESSION_ID;
  delete env.THUMBGATE_BIN;
  return env;
}

// ---- Finding 1 ---------------------------------------------------------------------------------------------

test('Finding 1: every thumbgate unblock command the unblock skill shows passes or is explicitly reserved for the person', () => {
  const sb = require(path.join(ROOT, 'scripts', 'security-baseline.js'));
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'thumbgate-unblock', 'SKILL.md'), 'utf8');
  const ctx = { cwd: '/tmp', home: '/Users/example' };
  const decide = (command) => sb.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command } }, ctx);

  assert.match(skill, /Only the person can relax a ThumbGate rule/);
  assert.doesNotMatch(skill, /so a person never has to unblock the agent by hand/i);

  const spans = [...skill.matchAll(/`([^`\n]*thumbgate unblock[^`\n]*)`/g)].map((m) => ({ cmd: m[1].trim(), at: m.index }));
  assert.ok(spans.length >= 3, 'skill should show the read-only and person commands');

  let agentRunnable = 0;
  for (const { cmd, at } of spans) {
    // The sentence around the command decides who runs it: a prohibition ("Never run ...", "is refused") or a
    // person-only instruction means the agent is not told to run it.
    const before = skill.slice(Math.max(0, at - 160), at);
    const sentence = before.slice(Math.max(before.lastIndexOf('. '), before.lastIndexOf('\n\n')) + 1) + skill.slice(at, at + cmd.length + 80);
    const lineStart = skill.lastIndexOf('\n', at) + 1;
    const lineEnd = skill.indexOf('\n', at);
    const line = skill.slice(lineStart, lineEnd === -1 ? skill.length : lineEnd);
    const personOnly = cmd.startsWith('!') || /\bnever run\b|\bis refused\b|\bcannot self-unblock\b|\btheir own terminal\b/i.test(sentence)
      || /\bperson\b/i.test(line) || /--reason/.test(cmd);
    const concrete = cmd.replace(/^!/, '').replace(/<[^>]+>/g, 'x').replace(/"[^"]*"/g, '"reason"');
    const verdict = decide(concrete);
    if (personOnly) {
      if (/--reason|--ttl|--revoke/.test(cmd)) assert.equal(verdict.decision, 'deny', 'person-only mutating command must stay denied for agents: ' + cmd);
      continue;
    }
    agentRunnable += 1;
    assert.equal(verdict.decision, 'allow', 'skill tells the agent to run a command the gate refuses: ' + cmd);
  }
  assert.ok(agentRunnable >= 1, 'skill must give the agent at least one read-only inspection command');
  assert.match(skill, /override <gate> for 1h: <reason>/);
});

// ---- Finding 4 ---------------------------------------------------------------------------------------------

test('Finding 4: "logged, not blocked" for an allowed gate prints once even when the host sends no session id', () => {
  const home = sandbox('tg-p0-f4-');
  try {
    const env = cleanEnv(home);
    const ao = require(path.join(ROOT, 'scripts', 'admin-override.js'));
    ao.dashboard.disableRule({ gateId: 'tg-sec-persistence', ttlMs: 3600_000, source: 'person-chat', env });
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: home,
      tool_input: { file_path: path.join(home, '.zshenv'), old_string: 'a', new_string: 'a\nexport FOO=1' } });
    const outs = [];
    for (let i = 0; i < 3; i++) {
      const r = spawnSync(process.execPath, [CLI, 'gate-check'], { input: payload, env, encoding: 'utf8', cwd: home });
      outs.push(r.stdout);
    }
    assert.match(outs[0], /logged, not blocked/, 'first call shows the notice');
    assert.doesNotMatch(outs[1], /logged, not blocked/, 'second call must not repeat it');
    assert.doesNotMatch(outs[2], /logged, not blocked/, 'third call must not repeat it');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Finding 4: per-call injected context stays within the byte budget', () => {
  const dedupe = require(path.join(ROOT, 'scripts', 'session-context-dedupe.js'));
  const text = Array.from({ length: 40 }, (_, i) => '  - lesson ' + i + ' ' + 'x'.repeat(60)).join('\n');
  assert.ok(Buffer.byteLength(dedupe.enforceInjectionBudget(text), 'utf8') <= dedupe.DEFAULT_MAX_INJECTION_BYTES);
});

// ---- Findings 8-10 -----------------------------------------------------------------------------------------

function runBridge(bridge, input, env) {
  return spawnSync(process.execPath, [bridge], { input: JSON.stringify(input), env, encoding: 'utf8' });
}

const DENY_CALL = { session_id: 'k', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf ~/' }, cwd: '/tmp' };
const ALLOW_CALL = { session_id: 'k', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/tmp' };

test('Finding 8: Kiro bridge fails OPEN (exit 0, one stderr line) when the ThumbGate runtime is missing', () => {
  const home = sandbox('tg-p0-f8-');
  const dir = sandbox('tg-p0-f8b-');
  try {
    const bridge = path.join(dir, 'thumbgate-pretool-bridge.cjs');
    fs.copyFileSync(BRIDGE, bridge);
    const env = { PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home };
    const r = runBridge(bridge, DENY_CALL, env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr.trim().split('\n').length, 1);
    assert.match(r.stderr, /runtime not found/);

    const missingBin = runBridge(bridge, DENY_CALL, { ...env, THUMBGATE_BIN: '/nonexistent/thumbgate' });
    assert.equal(missingBin.status, 0, missingBin.stderr);

    fs.mkdirSync(path.join(home, '.thumbgate', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.thumbgate', 'bin', 'thumbgate-hook'), '#!/bin/sh\necho "thumbgate: gate runtime missing, blocking this tool call" >&2\nexit 2\n', { mode: 0o755 });
    const shimOnly = runBridge(bridge, DENY_CALL, env);
    assert.equal(shimOnly.status, 0, shimOnly.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding 8: Kiro bridge fails OPEN when the runtime is slow or crashes', () => {
  const home = sandbox('tg-p0-f8c-');
  try {
    const slow = path.join(home, 'slow');
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const r = runBridge(BRIDGE, DENY_CALL, { PATH: '/usr/bin:/bin', HOME: home, THUMBGATE_BIN: slow, THUMBGATE_BRIDGE_TIMEOUT_MS: '300' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /timed out/);
    const crash = path.join(home, 'crash');
    fs.writeFileSync(crash, '#!/bin/sh\necho boom >&2\nexit 1\n', { mode: 0o755 });
    const c = runBridge(BRIDGE, DENY_CALL, { PATH: '/usr/bin:/bin', HOME: home, THUMBGATE_BIN: crash });
    assert.equal(c.status, 0, c.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Finding 8: with ThumbGate installed, a real rule denial still exits 2 and an allowed call exits 0', () => {
  const home = sandbox('tg-p0-f8d-');
  try {
    const env = cleanEnv(home, { THUMBGATE_BIN: CLI, PATH: process.env.PATH });
    const deny = runBridge(BRIDGE, DENY_CALL, env);
    assert.equal(deny.status, 2, deny.stdout + deny.stderr);
    assert.match(deny.stderr, /GATE:rm-rf-home-or-root/);
    const allow = runBridge(BRIDGE, ALLOW_CALL, env);
    assert.equal(allow.status, 0, allow.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Findings 8-10: uninstall removes Kiro hooks/MCP/steering, stubs the Kiro bridge and hook shim, removes ThumbGate LaunchAgents, says restart', () => {
  const home = sandbox('tg-p0-f9-');
  const project = path.join(home, 'proj');
  try {
    fs.mkdirSync(project, { recursive: true });
    const { uninstall, formatReport } = require(path.join(ROOT, 'scripts', 'uninstall.js'));
    const kiroHooks = path.join(home, '.kiro', 'hooks');
    fs.mkdirSync(kiroHooks, { recursive: true });
    const bridge = path.join(kiroHooks, 'thumbgate-pretool-bridge.cjs');
    fs.copyFileSync(BRIDGE, bridge);
    fs.writeFileSync(path.join(kiroHooks, 'thumbgate.json'), JSON.stringify({ hooks: [{ trigger: 'PreToolUse', matcher: '.*', action: { type: 'command', command: 'node ' + bridge } }] }));
    fs.writeFileSync(path.join(kiroHooks, 'other-hook.json'), '{}');
    const kiroMcp = path.join(home, '.kiro', 'settings', 'mcp.json');
    fs.mkdirSync(path.dirname(kiroMcp), { recursive: true });
    fs.writeFileSync(kiroMcp, JSON.stringify({ mcpServers: { thumbgate: { command: 'thumbgate', args: ['serve'] }, keepme: { command: 'node', args: ['x.js'] } } }));
    const steering = path.join(project, '.kiro', 'steering', 'thumbgate.md');
    fs.mkdirSync(path.dirname(steering), { recursive: true });
    fs.writeFileSync(steering, '# ThumbGate');
    const la = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(la, { recursive: true });
    fs.writeFileSync(path.join(la, 'com.thumbgate.daily-publish.plist'), '<plist/>');
    fs.writeFileSync(path.join(la, 'com.example.other.plist'), '<plist/>');
    const shim = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.writeFileSync(shim, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: shim + ' gate-check' }] }] } }));

    const dry = uninstall({ dryRun: true, home, projectDir: project });
    assert.ok(dry.changes.some((c) => c.file === path.join(kiroHooks, 'thumbgate.json')));
    assert.ok(fs.existsSync(path.join(kiroHooks, 'thumbgate.json')), 'dry run changes nothing');
    assert.ok(fs.existsSync(path.join(la, 'com.thumbgate.daily-publish.plist')));

    const res = uninstall({ home, projectDir: project });
    assert.ok(!fs.existsSync(path.join(kiroHooks, 'thumbgate.json')), 'Kiro hook definition removed');
    assert.ok(fs.existsSync(path.join(kiroHooks, 'other-hook.json')), 'unrelated Kiro hook kept');
    assert.ok(!fs.existsSync(steering), 'Kiro steering removed');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(kiroMcp, 'utf8')).mcpServers), ['keepme']);
    assert.ok(!fs.existsSync(path.join(la, 'com.thumbgate.daily-publish.plist')), 'ThumbGate LaunchAgent removed');
    assert.ok(fs.existsSync(path.join(la, 'com.example.other.plist')), 'unrelated LaunchAgent kept');
    assert.doesNotMatch(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), /thumbgate-hook/);

    const b = spawnSync(process.execPath, [bridge], { input: JSON.stringify(DENY_CALL), encoding: 'utf8' });
    assert.equal(b.status, 0, 'stubbed Kiro bridge exits 0');
    const s = spawnSync(shim, ['gate-check'], { input: JSON.stringify(DENY_CALL), encoding: 'utf8' });
    assert.equal(s.status, 0, 'stubbed shim exits 0');

    const report = formatReport(res);
    assert.match(report, /Restart Claude Code, Cursor and Kiro/);
    assert.doesNotMatch(report, /Reinstall any time/);

    const again = uninstall({ home, projectDir: project });
    assert.equal(again.changes.length, 0, 'second run is idempotent');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
