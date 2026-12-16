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

const { evaluateGateCheck } = require('../scripts/gate-check-core');
const { getAuditLogPath, verifyAuditChain } = require('../scripts/audit-trail');

function rowsFor(command) {
  const file = getAuditLogPath({ cwd: project });
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((r) => r.toolInput && r.toolInput.command === command);
}

test('agent self-unblock deny is audited as deny with its gate id', async () => {
  const command = 'thumbgate unblock force-push --reason "deadline"';
  const out = JSON.parse(await evaluateGateCheck({ session_id: 's1', cwd: project, tool_name: 'Bash', tool_input: { command } }));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  const rows = rowsFor(command);
  const last = rows[rows.length - 1];
  assert.ok(last, 'an audit row exists for the call');
  assert.equal(last.decision, 'deny');
  assert.equal(last.gateId, 'tg-sec-agent-self-unblock');
  assert.equal(last.source, 'security-baseline');
  assert.equal(last.sessionId, 's1');
});

test('an allowed command gets no extra baseline row', async () => {
  const command = 'git status';
  await evaluateGateCheck({ session_id: 's1', cwd: project, tool_name: 'Bash', tool_input: { command } });
  assert.equal(rowsFor(command).filter((r) => r.source === 'security-baseline').length, 0);
});

test('the audit hash chain still verifies after baseline rows', () => {
  if (typeof verifyAuditChain !== 'function') return;
  const res = verifyAuditChain(getAuditLogPath({ cwd: project }));
  if (res && typeof res.ok === 'boolean') assert.equal(res.ok, true);
});
