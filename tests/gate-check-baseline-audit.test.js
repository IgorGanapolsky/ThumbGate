'use strict';

// A security-baseline deny that replaces the engine's verdict must be in the audit trail as a deny, with its gate.
// Before the fix, an agent's own "thumbgate unblock" was denied by the hook but exported as decision "allow", gateId null.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-baseline-audit-'));
const project = path.join(root, 'proj');
const feedbackDir = path.join(root, 'feedback');
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(feedbackDir, { recursive: true });
process.env.HOME = path.join(root, 'home');
process.env.THUMBGATE_FEEDBACK_DIR = feedbackDir;
process.env.THUMBGATE_NO_AUTO_UPDATE = '1';
delete process.env.THUMBGATE_SANDBOX_EVAL;

const { evaluateGateCheck, withBaseline, timeoutVerdict } = require('../scripts/gate-check-core');
const audit = require('../scripts/audit-trail');
const baseline = require('../scripts/security-baseline');
const file = audit.getAuditLogPath({ cwd: project });
const source = 'security-baseline';
const input = (session_id, command = 'git status') => ({ session_id, cwd: project, tool_name: 'Bash', tool_input: { command } });
// Stage rows are the baseline's own decision; a refusal row (enforcedDecision) is added after person overrides.
const events = id => audit.readAuditLog(file).filter(row => row.source === source && row.sessionId === id);
const rows = id => events(id).filter(row => !row.enforcedDecision);
const refusals = id => events(id).filter(row => row.enforcedDecision === 'deny');
const verdict = (permissionDecision, permissionDecisionReason) => JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a baseline deny has its own chained event and gate id', async () => {
  const out = JSON.parse(await evaluateGateCheck(input('deny', 'thumbgate unblock force-push --reason "deadline"')));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(rows('deny').length, 1);
  assert.equal(rows('deny')[0].decision, 'deny');
  assert.equal(rows('deny')[0].gateId, 'tg-sec-agent-self-unblock');
  assert.deepEqual(refusals('deny').map(r => r.gateId), ['tg-sec-agent-self-unblock']);
  const chain = audit.verifyAuditChain(file);
  assert.equal(chain.ok, true);
  assert.ok(chain.chained > 0);
  assert.deepEqual(chain.errors, []);
});

test('no baseline row for a normal allow or an unchanged engine deny', async () => {
  await evaluateGateCheck(input('allow'));
  const blocked = verdict('deny', 'engine denied');
  assert.equal(withBaseline(blocked, input('allow', 'sudo -i'), process.env), blocked);
  assert.deepEqual(rows('allow'), []);
});

test('one ask, no duplicate ask from warning context, then a deny escalation', t => {
  const call = input('prompt', 'sudo -i');
  const ask = withBaseline('{}', call, process.env);
  assert.equal(JSON.parse(ask).hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(withBaseline(ask, call, process.env), ask);
  const warned = JSON.parse(ask);
  warned.hookSpecificOutput.additionalContext = 'Warning';
  t.mock.method(baseline, 'applyBaseline', () => JSON.stringify(warned));
  withBaseline(ask, call, process.env);
  t.mock.restoreAll();
  withBaseline(ask, input('prompt', 'thumbgate unblock force-push --reason "deadline"'), process.env);
  assert.deepEqual(rows('prompt').map(r => r.decision), ['ask', 'deny']);
});

test('export omits command, nested input and free text even if redaction throws', t => {
  const marker = 'audit-test-synthetic-marker';
  const call = { cwd: project, sessionId: 'privacy', toolName: 'Bash', toolInput: { command: marker, args: { value: marker } } };
  t.mock.method(require('../scripts/secret-redaction'), 'redactSecrets', () => { throw Error('redactor unavailable'); });
  for (const reason of ['[GATE:example-id] ' + marker, marker + ' [GATE:example-id]', '[GATE:' + 'a'.repeat(129) + ']']) {
    const out = verdict('deny', reason);
    const mock = t.mock.method(baseline, 'applyBaseline', () => out);
    assert.equal(withBaseline('{}', call, process.env), out);
    mock.mock.restore();
  }
  const logged = rows('privacy');
  assert.deepEqual(logged.map(r => r.gateId), ['example-id', null, null]);
  assert.ok(logged.every(r => r.toolName === 'Bash' && Object.keys(r.toolInput).length === 0));
  assert.equal(audit.exportAuditLines(logged).join('').includes(marker), false);
});

test('an eligible browser allowance can supersede a recorded baseline decision', async t => {
  const browser = require('../scripts/admin-override').dashboard;
  const call = input('browser', 'echo test-browser');
  t.mock.method(baseline, 'applyBaseline', () => verdict('deny', '[GATE:ordinary-test-gate] example'));
  const first = JSON.parse(await evaluateGateCheck(call));
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
  const block = browser.readRecentBlocks().find(b => b.command === call.tool_input.command);
  assert.equal(browser.grantAllowOnce({ blockId: block.id }).ok, true);
  const second = JSON.parse(await evaluateGateCheck(call));
  assert.equal(second.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(rows('browser').map(r => r.decision), ['deny', 'deny']);
  assert.equal(refusals('browser').length, 0, 'a fake gate reason is not a baseline refusal');
  assert.ok(rows('browser').every(r => r.message.includes('before person overrides')));
});

test('timeout baseline event retains the conversation ID', t => {
  t.mock.method(baseline, 'applyBaseline', () => verdict('ask', '[GATE:example] review'));
  const out = timeoutVerdict({ ...input(undefined), conversation_id: 'timeout' }, 100, process.env);
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(rows('timeout').length, 1);
});

test('a failed audit write leaves the original verdict intact', t => {
  const out = verdict('deny', '[GATE:example] review');
  t.mock.method(baseline, 'applyBaseline', () => out);
  const writer = t.mock.method(audit, 'recordAuditEvent', () => { throw Error('disk full'); });
  assert.equal(withBaseline('{}', input('failed'), process.env), out);
  assert.equal(writer.mock.callCount(), 1);
});

test('a contended baseline write leaves the other lock and hash chain intact', () => {
  const lock = file + '.lock';
  fs.writeFileSync(lock, 'held', { flag: 'wx' });
  try {
    const result = withBaseline('{}', input('busy', 'sudo -i'), process.env);
    assert.equal(JSON.parse(result).hookSpecificOutput.permissionDecision, 'ask');
    assert.deepEqual(rows('busy'), []);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'held');
    assert.equal(audit.verifyAuditChain(file).ok, true);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('stage events stay visible without driving self-heal, training or cache tuning', () => {
  const dir = fs.mkdtempSync(path.join(root, 'policy-'));
  const logPath = path.join(dir, 'audit-trail.jsonl');
  const { buildExamplesFromFeedbackDir } = require('../scripts/intervention-policy');
  for (const denials of [1, 4]) {
    const timestamp = new Date().toISOString();
    const ordinary = Array.from({ length: 20 }, (_, i) => ({ timestamp, source: 'gates-engine', decision: i < denials ? 'deny' : 'allow' }));
    const entries = ordinary.concat({ timestamp, source, decision: denials === 1 ? 'ask' : 'deny' });
    fs.writeFileSync(logPath, entries.map(r => JSON.stringify(r)).join('\n') + '\n');
    assert.equal(audit.auditStats(logPath).total, 21);
    const result = audit.tuneCacheThreshold(logPath);
    assert.equal(result.denyRate, denials * 5);
    assert.equal(result.applied, false);
    const heal = audit.evaluateSelfHealTrigger({ logPath, denyThreshold: 100 });
    assert.equal(heal.recentDenials, denials);
    assert.equal(buildExamplesFromFeedbackDir(dir).sourceCounts.audit, 20);
  }
});
