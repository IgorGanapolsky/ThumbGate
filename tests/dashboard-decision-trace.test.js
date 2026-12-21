'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withDataScope } = require('../scripts/feedback-scope');
const { computeDecisionTrace, generateDashboard, DEFAULT_JSONL_MAX_ENTRIES } = require('../scripts/dashboard');

const now = '2026-10-31T18:00:00.000Z';
const alpha = 'repo_' + 'a'.repeat(64);
const beta = 'repo_' + 'b'.repeat(64);
const rule = { id: 'same-rule', scope: 'project', projectKey: alpha, action: 'block' };
function event(secondsAgo, extra = {}) {
  return {
    timestamp: new Date(Date.parse(now) - secondsAgo * 1000).toISOString(),
    projectKey: alpha, decision: 'deny', gateId: rule.id, toolName: 'Bash', ...extra,
  };
}

test('decision trace orders the latest 20, counting strictly earlier warnings and blocks throughout the window', () => {
  const limit = 30 * 86400;
  const rows = [
    event(limit + 1), event(limit), event(-1), event(0, { decision: 'allow' }), event(0, { decision: 'ask' }),
    ...Array.from({ length: 24 }, (_, i) => event(23 - i, { decision: i % 2 ? 'warn' : 'block' })),
  ];
  const trace = computeDecisionTrace(rows, [rule], { now });
  assert.equal(trace.incomplete, false);
  assert.equal(trace.items.length, 20);
  assert.equal(trace.items[0].timestamp, now);
  assert.equal(trace.items[0].decision, 'warn');
  assert.equal(trace.items[0].prior, 24);
  assert.equal(trace.items[0].nextIndex, null);
  assert.equal(trace.items[1].decision, 'deny');
  assert.equal(trace.items[1].nextIndex, 0);
  assert.equal(trace.items[19].timestamp, event(19).timestamp);
  assert.equal(trace.items[19].prior, 5);
  assert.equal(trace.items[19].nextIndex, 18);
});

test('equal timestamps, unassigned events and other projects never create false recurrences', () => {
  const global = { id: rule.id, scope: 'global', action: 'warn' };
  const rows = [
    event(1), event(3), event(2, { projectKey: beta }), event(3), event(4, { projectKey: 'unassigned' }),
    event(5, { projectKey: undefined }), event(0, { gateId: 'missing-rule' }),
  ];
  const { items } = computeDecisionTrace(rows, [global], { now });
  assert.deepEqual(items.map((item) => [item.prior, item.nextIndex]), [
    [null, null], [2, null], [0, null], [0, 1], [0, 1], [null, null], [null, null],
  ]);
  for (const i of [0, 5, 6]) assert.equal(items[i].gateIndex, null);
  const ambiguous = computeDecisionTrace([event(1)], [global, rule], { now }).items[0];
  assert.equal(ambiguous.gateIndex, null);
  assert.equal(ambiguous.origin, 'unknown');
  assert.equal(ambiguous.action, null);
  assert.equal(ambiguous.scope, null);
  assert.equal(ambiguous.prior, null);
});

test('trace whitelists fields and tool names and never publishes custom ids, even for a claimed built-in', () => {
  const sensitive = 'private-fixture';
  const gate = { ...rule, id: sensitive, pattern: sensitive, message: sensitive, source: 'built-in', action: sensitive };
  const row = event(1, {
    gateId: sensitive, toolName: 'mcp__private-fixture', host: sensitive, source: sensitive, severity: sensitive, toolInput: { command: sensitive },
    sourceLessonId: sensitive, sessionId: sensitive, message: sensitive, cwd: '/private-fixture',
  });
  const trace = computeDecisionTrace([row], [gate], { now });
  assert.deepEqual(trace, { incomplete: false, items: [{
    timestamp: row.timestamp, gateId: null, gateIndex: 0, tool: null, host: null, stage: null, severity: null, decision: 'deny',
    scope: 'project', origin: 'unknown', action: null, overridden: false, prior: 0, nextIndex: null,
  }] });
  for (const unsafe of ['sk-test-private-fixture', '/private-fixture', '<img>', { name: sensitive }, ['Bash']]) {
    const item = computeDecisionTrace([{ ...row, toolName: unsafe, gateId: unsafe }], [gate], { now }).items[0];
    assert.equal(item.tool, null);
    assert.equal(item.gateId, null);
    assert.equal(item.gateIndex, null);
  }
});

test('only explicit override warnings count, never grants, words in messages or a difference in configured action', () => {
  const rows = [
    event(0, { decision: 'override', override: { reason: 'private' } }),
    event(1, { decision: 'warn', source: 'admin-override', host: 'codex' }),
    event(2, { decision: 'warn', source: 'gates-engine', message: 'override', override: 'true' }),
    event(3, { decision: 'deny', source: 'admin-override' }),
    event(4, { decision: 'warn', source: 'person-chat' }),
    event(5, { decision: 'allow', source: 'gates-engine-admin-override' }),
  ];
  const { items } = computeDecisionTrace(rows, [rule], { now });
  assert.deepEqual(items.map((item) => item.overridden), [true, false, false, true]);
  assert.equal(items[0].host, 'codex');
  assert.equal(items[1].host, null);
  assert.equal(items[1].decision, 'warn');
  assert.equal(items[1].action, 'deny');
});

test('unknown, disabled and incomplete history degrade without dropping valid events', () => {
  assert.deepEqual(computeDecisionTrace([], [], { now }), { items: [], incomplete: false });
  assert.deepEqual(computeDecisionTrace(null, [], { now }), { items: [], incomplete: true });
  const rows = [null, event(1, { timestamp: 'invalid' }), event(2, { decision: 'bogus' }), event(3)];
  const trace = computeDecisionTrace(rows, [{ ...rule, disabled: true }], { now });
  assert.equal(trace.incomplete, true);
  assert.equal(trace.items.length, 1);
  assert.equal(trace.items[0].gateIndex, null);
  assert.equal(trace.items[0].prior, null);
});

test('all and project dashboards use their own scoped rows and exact rule positions with trusted catalog provenance', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-decision-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rules = [
    { ...rule, sourceLessonId: 'private-lesson', pattern: 'private-pattern' },
    { ...rule, projectKey: beta, sourceFeedbackId: 'private-feedback', action: 'warn' },
  ];
  fs.writeFileSync(path.join(dir, 'custom-gates.json'), JSON.stringify({ gates: rules }));
  const rows = [
    event(4), event(1, { decision: 'warn', projectKey: beta }),
    event(0, { gateId: 'force-push' }), event(2, { decision: 'block' }),
  ];
  const log = path.join(dir, 'audit-trail.jsonl');
  fs.writeFileSync(log, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const dashboard = (projectKey) => withDataScope({ kind: 'tenant', tenantId: 'fixture', feedbackDir: dir },
    () => generateDashboard(dir, { now, projectKey }));
  const all = dashboard();
  const a = dashboard(alpha);
  const b = dashboard(beta);
  assert.deepEqual(all.decisionTrace.items.map((item) => item.origin), ['built-in', 'feedback', 'lesson', 'lesson']);
  assert.deepEqual(a.decisionTrace.items.map((item) => item.origin), ['built-in', 'lesson', 'lesson']);
  assert.deepEqual(b.decisionTrace.items.map((item) => item.origin), ['feedback']);
  assert.equal(all.decisionTrace.items[3].nextIndex, 2);
  assert.equal(a.decisionTrace.items[2].nextIndex, 1);
  assert.equal(b.decisionTrace.items[0].prior, 0);
  for (const data of [all, a, b]) {
    assert.equal(data.decisionTrace.incomplete, false);
    assert.doesNotMatch(JSON.stringify(data.decisionTrace), /private-|same-rule|repo_/);
    for (const item of data.decisionTrace.items) {
      const gate = data.gates[item.gateIndex];
      if (item.origin === 'built-in') {
        assert.equal(item.gateId, 'force-push');
        assert.equal(gate.id, 'force-push');
      } else {
        assert.equal(item.gateId, null);
        assert.equal(gate.projectKey, item.origin === 'lesson' ? alpha : beta);
      }
    }
  }
  fs.appendFileSync(log, '{bad line}\n');
  assert.equal(dashboard().decisionTrace.incomplete, true);
  assert.equal(dashboard(alpha).decisionTrace.incomplete, true);
  fs.writeFileSync(log, JSON.stringify(event(5)) + '\n'.repeat(DEFAULT_JSONL_MAX_ENTRIES) + JSON.stringify(event(0)));
  const partial = dashboard().decisionTrace;
  assert.equal(partial.incomplete, true);
  assert.equal(partial.items.length, 1);
  assert.equal(partial.items[0].timestamp, now);
  assert.equal(dashboard(alpha).decisionTrace.incomplete, false);
});
