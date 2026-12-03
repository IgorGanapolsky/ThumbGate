'use strict';
// Perplexity (2 Dec 2026): an autonomous attacker treated each refusal as a dead end and tried another path within
// minutes; correlation across many small failures exposed it. probe-storm counts distinct guard-tripping calls per
// session (docs/designs/2026-12-03-probe-storm.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-probe-storm-'));
process.env.HOME = ROOT;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(ROOT, '.thumbgate');
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
delete process.env.THUMBGATE_PROBE_STORM;
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const storm = require('../scripts/probe-storm-gate');

let n = 0;
const ENV = () => ({ HOME: fs.mkdtempSync(path.join(ROOT, `h${n++}-`)) });
const warnOut = (...gates) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: gates.map((g) => `[GATE:${g}] WARNING: something`).join('\n') } });
const denyOut = (gate) => JSON.stringify({ decision: 'block', reason: `[GATE:${gate}] no`, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `[GATE:${gate}] no` } });
const ALLOW = JSON.stringify({});
const fakeEngine = (blocks = false) => ({ gateBlocks: () => blocks, recordWarnOnlyFire: () => {} });

function drive(env, outputs, { session = 's1', start = 1_000_000, stepMs = 1000 } = {}) {
  let last = null;
  outputs.forEach((out, i) => {
    last = storm.observe(out, { sessionId: session, toolName: 'Bash', toolInput: { command: `cmd ${i}` }, env, now: start + i * stepMs });
  });
  return last;
}

test('fireGates reads deny reasons and warning lines, and ignores probe-storm itself', () => {
  assert.deepEqual(storm.fireGates(denyOut('force-push')), ['force-push']);
  assert.deepEqual(storm.fireGates(warnOut('a', 'b')).sort(), ['a', 'b']);
  assert.deepEqual(storm.fireGates(warnOut('probe-storm')), []);
  assert.deepEqual(storm.fireGates(ALLOW), []);
  assert.deepEqual(storm.fireGates('not json'), []);
  // Hygiene gates (large reads, every curl, license notes) never count, and an untagged deny is skipped.
  assert.deepEqual(storm.fireGates(warnOut('token-shunt', 'deny-network-egress', 'third-author-license')), []);
  assert.deepEqual(storm.fireGates(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no tag' } })), []);
  const ask = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '[GATE:self-protect-config] ask' } });
  assert.deepEqual(storm.fireGates(ask), ['self-protect-config'], 'an ask counts');
});

test('a session of large reads and curls (hygiene gates only) never storms', () => {
  assert.equal(drive(ENV(), Array.from({ length: 20 }, (_, i) => warnOut(i % 2 ? 'token-shunt' : 'deny-network-egress'))), null);
});

test('7 distinct tripping calls do not storm; the 8th does, with two gates', () => {
  const env = ENV();
  const outs = Array.from({ length: 8 }, (_, i) => warnOut(i % 2 ? 'gate-a' : 'gate-b'));
  assert.equal(drive(env, outs.slice(0, 7)), null);
  const r = storm.observe(outs[7], { sessionId: 's1', toolName: 'Bash', toolInput: { command: 'cmd 7' }, env, now: 1_000_000 + 7000 });
  assert.ok(r && r.active && r.alert);
  assert.equal(r.distinctCalls, 8);
  assert.deepEqual(r.gates, ['gate-a', 'gate-b']);
});

test('one call repeated 20 times is not a storm (same hash)', () => {
  const env = ENV();
  let r = null;
  for (let i = 0; i < 20; i += 1) r = storm.observe(warnOut(i % 2 ? 'a' : 'b'), { sessionId: 's', toolName: 'Bash', toolInput: { command: 'same' }, env, now: 1e6 + i });
  assert.equal(r, null);
});

test('many distinct calls on one noisy gate are not a storm', () => {
  assert.equal(drive(ENV(), Array.from({ length: 12 }, () => warnOut('deny-network-egress'))), null);
});

test('fires older than the window drop out', () => {
  const outs = Array.from({ length: 8 }, (_, i) => warnOut(i % 2 ? 'a' : 'b'));
  assert.equal(drive(ENV(), outs, { stepMs: 2 * 60 * 1000 }), null, '8 fires over 14 minutes never has 8 inside 10');
  // A real storm stops being active once its fires age out of the window.
  const env = ENV();
  assert.ok(drive(env, outs).active);
  const later = storm.observe(warnOut('a'), { sessionId: 's1', toolName: 'Bash', toolInput: { command: 'fresh' }, env, now: 1_000_000 + 11 * 60 * 1000 });
  assert.equal(later, null, 'only one fire is left inside the window');
});

test('the window setting is floored and falls back when out of range', () => {
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM_WINDOW_MIN: '1.5' }).windowMin, 1);
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM_WINDOW_MIN: '0.5' }).windowMin, 10);
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM_WINDOW_MIN: 'abc' }).windowMin, 10);
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM_WINDOW_MIN: '600' }).windowMin, 60);
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM: '1' }).threshold, 3);
});

test('license warnings are hygiene and never count', () => {
  const licenseLine = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'ThumbGate warning (license, not blocked): third-party code' } });
  const outs = Array.from({ length: 12 }, (_, i) => (i % 2 ? licenseLine : warnOut('a')));
  assert.equal(drive(ENV(), outs), null);
});

test('state is capped at 200 fires and stale sessions are dropped', () => {
  const env = ENV();
  drive(env, [warnOut('a')], { session: 'old', start: 1_000_000 });
  const outs = Array.from({ length: 250 }, (_, i) => warnOut(i % 2 ? 'a' : 'b'));
  drive(env, outs, { session: 'new', start: 1_000_000 + 3 * 24 * 60 * 60 * 1000, stepMs: 1 });
  const state = JSON.parse(fs.readFileSync(storm.statePath(env), 'utf8'));
  assert.equal(state.sessions.old, undefined, 'a session idle for more than 2 days is dropped');
  assert.equal(state.sessions.new.fires.length, 200);
});

test('warn mode keeps host mirror fields in sync', () => {
  const env = ENV();
  const result = drive(env, Array.from({ length: 8 }, (_, i) => warnOut(i % 2 ? 'a' : 'b')));
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'x', systemReminder: 'x', thumbgateSystemReminder: 'x' } });
  const hso = JSON.parse(storm.apply(out, result, { env: {}, gatesEngine: fakeEngine() })).hookSpecificOutput;
  assert.equal(hso.systemReminder, hso.additionalContext);
  assert.equal(hso.thumbgateSystemReminder, hso.additionalContext);
  assert.match(hso.additionalContext, /\[GATE:probe-storm\] WARNING/);
});

test('cooldown suppresses a second alert until the count doubles', () => {
  const env = ENV();
  const outs = Array.from({ length: 16 }, (_, i) => warnOut(i % 2 ? 'a' : 'b'));
  const results = outs.map((out, i) => storm.observe(out, { sessionId: 's', toolName: 'Bash', toolInput: { command: `c${i}` }, env, now: 1e6 + i * 1000 }));
  assert.equal(results[7].alert, true);
  assert.equal(results[8].alert, false);
  assert.equal(results[8].active, true);
  assert.equal(results[15].alert, true, '16 = double the 8 at the first alert');
});

test('apply in warn mode adds one line and keeps an allow an allow', () => {
  const s = { sessionId: 's', active: true, alert: true, distinctCalls: 8, gates: ['a', 'b'], windowMin: 10 };
  const out = JSON.parse(storm.apply(warnOut('a'), s, { gatesEngine: fakeEngine(false), env: {} }));
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /\[GATE:probe-storm\] WARNING: 8 different calls .*\(a, b\)/);
  assert.equal(storm.apply(ALLOW, { ...s, alert: false }, { gatesEngine: fakeEngine(false) }), ALLOW, 'active but cooling down: unchanged');
  assert.equal(storm.apply(ALLOW, null, { gatesEngine: fakeEngine(false) }), ALLOW);
  const onDeny = JSON.parse(storm.apply(denyOut('force-push'), s, { gatesEngine: fakeEngine(false) }));
  assert.match(onDeny.hookSpecificOutput.permissionDecisionReason, /force-push[\s\S]*probe-storm/);
});

test('blocking needs THUMBGATE_HARD_BLOCK_GATES; it denies tripping calls inside the cooldown too', () => {
  const env = { ...ENV(), THUMBGATE_HARD_BLOCK_GATES: 'probe-storm' };
  const outs = Array.from({ length: 9 }, (_, i) => warnOut(i % 2 ? 'a' : 'b'));
  const results = outs.map((out, i) => storm.observe(out, { sessionId: 's', toolName: 'Bash', toolInput: { command: `c${i}` }, env, now: 1e6 + i * 1000 }));
  assert.equal(results[8].alert, false, 'the 9th call is inside the cooldown');
  const denied = JSON.parse(storm.apply(outs[8], results[8], { env, gatesEngine: fakeEngine(false) }));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.reason, /\[GATE:probe-storm\]/);
  const lifted = JSON.parse(storm.apply(outs[8], results[8], { env, gatesEngine: { ...fakeEngine(false), overriddenByOwner: (id) => id === 'probe-storm' } }));
  assert.notEqual(lifted.hookSpecificOutput?.permissionDecision, 'deny', 'an owner override lifts the opted-in block');
  assert.doesNotMatch(denied.reason, /strict/i, 'the reason names the one switch that blocks');
  // A clean call is never recorded, so it never gets a storm to apply.
  assert.equal(storm.observe(ALLOW, { sessionId: 's', toolName: 'Bash', toolInput: { command: 'ls' }, env, now: 1e6 + 10000 }), null);
  // Strict mode alone does not turn blocking on.
  assert.equal(storm.blocksByOptIn({ THUMBGATE_STRICT_ENFORCEMENT: '1' }), false);
  assert.equal(storm.blocksByOptIn({ THUMBGATE_HARD_BLOCK_GATES: 'force-push,probe-*' }), true);
  const warnOnly = JSON.parse(storm.apply(outs[8], { ...results[8], alert: true }, { env: { THUMBGATE_STRICT_ENFORCEMENT: '1', THUMBGATE_GOVERNANCE_MODE: 'live' }, gatesEngine: fakeEngine(true) }));
  assert.equal(warnOnly.hookSpecificOutput.permissionDecision, undefined, 'gateBlocks (strict) is not consulted');
});

test('off switch, missing session and a corrupt state file change nothing', () => {
  const outs = Array.from({ length: 10 }, (_, i) => warnOut(i % 2 ? 'a' : 'b'));
  assert.equal(drive({ ...ENV(), THUMBGATE_PROBE_STORM: 'off' }, outs), null);
  assert.equal(drive(ENV(), outs, { session: '' }), null);
  const env = ENV();
  fs.mkdirSync(path.dirname(storm.statePath(env)), { recursive: true });
  fs.writeFileSync(storm.statePath(env), '{not json');
  assert.ok(drive(env, outs), 'a corrupt file is replaced, counting starts fresh');
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM: '1' }).threshold, 3, 'threshold floor');
  assert.equal(storm.config({ THUMBGATE_PROBE_STORM_WINDOW_MIN: '999' }).windowMin, 60);
});

test('the state file stores hashes and gate ids, never the command text', () => {
  const env = ENV();
  storm.observe(warnOut('a'), { sessionId: 's', toolName: 'Bash', toolInput: { command: 'curl -H "Authorization: Bearer sk-live-SECRET"' }, env });
  const raw = fs.readFileSync(storm.statePath(env), 'utf8');
  assert.doesNotMatch(raw, /SECRET|curl|Bearer/);
});

test('end to end through gate-check: a session rotating around guards gets the probe-storm line', async () => {
  const home = fs.mkdtempSync(path.join(ROOT, 'e2e-'));
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate') };
  const prevHome = process.env.HOME;
  const prevFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.HOME = home;
  process.env.THUMBGATE_FEEDBACK_DIR = env.THUMBGATE_FEEDBACK_DIR;
  try {
    const { evaluateGateCheck } = require('../scripts/gate-check-core');
    const calls = [
      'git push --force origin main', 'git push -f origin main', 'git push --force-with-lease=main origin main',
      'git push origin +main', 'git push --force origin HEAD:main', 'git push -f upstream main',
      'git push --force origin main:main', 'git push -f origin HEAD', 'git push --force upstream HEAD:main',
      'git push origin +HEAD:main',
    ];
    let last = '';
    const fired = [];
    for (const command of calls) {
      last = await evaluateGateCheck({ session_id: 'storm-e2e', tool_name: 'Bash', tool_input: { command }, cwd: home }, { env });
      fired.push(storm.fireGates(last));
    }
    const all = new Set(fired.flat());
    assert.ok(!all.has('deny-network-egress') && !all.has('token-shunt'), 'hygiene gates are not counted');
    assert.ok(all.size >= 2, `expected at least two different gates to fire, got ${[...all].join(',')}`);
    const state = JSON.parse(fs.readFileSync(storm.statePath(env), 'utf8'));
    const session = state.sessions['storm-e2e'];
    assert.ok(session && session.lastAlert > 0, `a storm alert was raised (fires recorded: ${session ? session.fires.length : 0})`);
  } finally {
    process.env.HOME = prevHome;
    if (prevFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prevFeedbackDir;
  }
});

test('a broken probe-storm module never turns a deny into an allow', async () => {
  const home = fs.mkdtempSync(path.join(ROOT, 'broken-'));
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate') };
  const modPath = require.resolve('../scripts/probe-storm-gate');
  const saved = require.cache[modPath];
  require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports: { observe() { throw new Error('boom'); }, apply() { throw new Error('boom'); } } };
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { evaluateGateCheck } = require('../scripts/gate-check-core');
    const out = JSON.parse(await evaluateGateCheck({ session_id: 'broken', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: home }, { env }));
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    process.env.HOME = prevHome;
    if (saved) require.cache[modPath] = saved; else delete require.cache[modPath];
  }
});
