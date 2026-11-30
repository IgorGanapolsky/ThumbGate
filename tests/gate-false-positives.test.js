'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { computeBlockOverrides, buildEffectReport, formatEffectReport } = require('../scripts/gate-false-positives');

const t = (min) => new Date(Date.UTC(2026, 10, 30, 12, min)).toISOString();

test('a block later overridden or re-run and allowed counts as a likely false positive', () => {
  const rows = [
    { timestamp: t(0), decision: 'deny', gateId: 'token-shunt', toolName: 'Bash', sessionId: 'a', toolInput: { command: 'cat > notes.md <<EOF' } },
    { timestamp: t(1), decision: 'allow', toolName: 'Bash', sessionId: 'a', toolInput: { command: 'cat > notes.md <<EOF' } },
    { timestamp: t(2), decision: 'deny', gateId: 'force-push', toolName: 'Bash', sessionId: 'a', toolInput: { command: 'git push -f' } },
    { timestamp: t(5), decision: 'deny', gateId: 'scope', toolName: 'Bash', sessionId: 'a', toolInput: { command: 'git commit' } },
    { timestamp: t(6), decision: 'override', gateId: 'scope', toolName: 'satisfy_gate', sessionId: 'a', override: { gateId: 'scope' } },
    // Another session's allow does not clear this one's block.
    { timestamp: t(7), decision: 'allow', toolName: 'Bash', sessionId: 'b', toolInput: { command: 'git push -f' } },
  ];
  const r = computeBlockOverrides(rows);
  assert.equal(r.blocks, 3);
  assert.equal(r.overridden, 2);
  assert.equal(r.overriddenPct, 66.7);
  assert.deepEqual(r.gates.find((g) => g.gateId === 'force-push'), { gateId: 'force-push', blocks: 1, overridden: 0, overriddenPct: 0 });
});

test('effect report counts retrieved lessons by surface and prints one short block', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-effect-'));
  fs.writeFileSync(path.join(dir, 'lesson-injections.jsonl'), [
    { injectedAt: t(0), surface: 'prompt', lessonId: 'l1', tags: ['git'] },
    { injectedAt: t(1), surface: 'mcp-retrieve', lessonId: 'l2', tags: ['git'] },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'audit-trail.jsonl'), '');
  const report = buildEffectReport({ feedbackDir: dir, downs: [{ at: Date.parse(t(3)), tags: ['git'] }] });
  assert.equal(report.lessons.injections, 2);
  assert.equal(report.lessons.repeatMisses, 2);
  assert.deepEqual(report.lessons.bySurface, { prompt: 1, 'mcp-retrieve': 1 });
  assert.match(formatEffectReport(report), /Lessons retrieved: 2 \(prompt 1, mcp-retrieve 1\)/);
});
