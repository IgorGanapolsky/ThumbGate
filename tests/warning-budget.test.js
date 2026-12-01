'use strict';
// 2026-12-01 field report: the same three warnings fired on nearly every tool call and changed nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-warn-budget-'));
process.env.HOME = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.THUMBGATE_VERBOSE_WARNINGS;

const engine = require('../scripts/gates-engine');

function warnOutput(gate, extra = '') {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `[GATE:${gate}] WARNING: something${extra}` } });
}

test('a built-in warning shows once per session, then is muted and counted', () => {
  const input = { session_id: 'sess-a', tool_name: 'Bash' };
  const first = engine.applyWarningBudget(input, warnOutput('deny-network-egress'));
  assert.match(first, /deny-network-egress/);
  const second = engine.applyWarningBudget(input, warnOutput('deny-network-egress'));
  assert.equal(second, '{}');
  const stats = engine.loadStats();
  assert.equal(stats.byGate['deny-network-egress'].muted, 1);
  // A new session sees it again.
  assert.match(engine.applyWarningBudget({ session_id: 'sess-b' }, warnOutput('deny-network-egress')), /deny-network-egress/);
});

test('a muted repeat keeps the rest of the context', () => {
  const input = { session_id: 'sess-c' };
  engine.applyWarningBudget(input, warnOutput('pr-thread-resolution-verified-required'));
  const out = JSON.parse(engine.applyWarningBudget(input, warnOutput('pr-thread-resolution-verified-required', '\nLesson: keep this')));
  assert.equal(out.hookSpecificOutput.additionalContext, 'Lesson: keep this');
});

test('learned rules, sends and secret checks always show', () => {
  const input = { session_id: 'sess-d' };
  for (const gate of ['outbound-chat-send', 'secret-exfiltration', 'auto-no-mention-reply-1a2b3c']) {
    assert.equal(engine.isMutableRepeatWarning(gate), false, gate);
    engine.applyWarningBudget(input, warnOutput(gate));
    assert.match(engine.applyWarningBudget(input, warnOutput(gate)), new RegExp(gate));
  }
  assert.equal(engine.isMutableRepeatWarning('task-scope-required'), true);
  assert.equal(engine.isMutableRepeatWarning('workflow-sentinel'), true);
});

test('blocks are never muted, and without a session nothing is muted', () => {
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'x' } });
  assert.equal(engine.applyWarningBudget({ session_id: 'sess-e' }, deny), deny);
  const w = warnOutput('deny-network-egress');
  delete process.env.THUMBGATE_SESSION_ID;
  delete process.env.CLAUDE_SESSION_ID;
  delete process.env.THUMBGATE_SESSION_AGENT;
  assert.equal(engine.applyWarningBudget({}, w), w);
  assert.equal(engine.applyWarningBudget({}, w), w);
});

test('THUMBGATE_VERBOSE_WARNINGS=1 shows every repeat', () => {
  process.env.THUMBGATE_VERBOSE_WARNINGS = '1';
  try {
    const input = { session_id: 'sess-f' };
    engine.applyWarningBudget(input, warnOutput('deny-network-egress'));
    assert.match(engine.applyWarningBudget(input, warnOutput('deny-network-egress')), /deny-network-egress/);
  } finally {
    delete process.env.THUMBGATE_VERBOSE_WARNINGS;
  }
});
