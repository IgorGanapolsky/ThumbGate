'use strict';

// Field report, 2 Dec 2026: an agent counted 500 "blocks" for one gate from its name in injected lesson text, while
// the tool results showed 32 refusals. gate-stats now counts decisions from the decision log: refusals (deny) and
// warnings (warn) apart, and never mentions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { decisionCounts, formatDecisions } = require('../scripts/lesson-effect');

const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

test('refusals and warnings are counted apart, per gate, and allows and overrides are not counted', () => {
  const rows = [
    { timestamp: at(5), decision: 'deny', gateId: 'secret-exfiltration', sessionId: 's1' },
    { timestamp: at(4), decision: 'deny', gateId: 'secret-exfiltration', sessionId: 's1' },
    { timestamp: at(3), decision: 'deny', gateId: 'force-push', sessionId: 's2' },
    { timestamp: at(3), decision: 'warn', gateId: 'pr-thread-check', sessionId: 's1' },
    { timestamp: at(2), decision: 'allow', gateId: null, sessionId: 's1' },
    { timestamp: at(1), decision: 'override', gateId: 'force-push', sessionId: 's2' },
    { timestamp: at(60 * 48), decision: 'deny', gateId: 'old-gate', sessionId: 's0' },
    { message: 'Lesson: [GATE:pr-thread-check] always check threads', decision: 'allow' },
  ];
  const day = decisionCounts(rows, { since: Date.now() - 24 * 3600 * 1000 });
  assert.equal(day.refused, 3);
  assert.equal(day.warned, 1);
  assert.deepEqual(day.gates.map((g) => [g.gateId, g.refused, g.warned]), [
    ['secret-exfiltration', 2, 0], ['force-push', 1, 0], ['pr-thread-check', 0, 1],
  ]);
  const s1 = decisionCounts(rows, { sessionId: 's1' });
  assert.deepEqual([s1.refused, s1.warned], [2, 1]);
  const text = formatDecisions({ hours: 24, sessionId: null, ...day }).join('\n');
  assert.match(text, /Refused \(the tool call did not run\): 3 \(secret-exfiltration 2, force-push 1\)/);
  assert.match(text, /Warned \(the call ran with a note\): 1 \(pr-thread-check 1\)/);
  assert.match(text, /mention, not a refusal/);
});

test('cli: gate-stats reads the project decision log', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gate-stats-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gate-stats-fb-'));
  const rows = [
    { timestamp: at(5), decision: 'deny', gateId: 'force-push', sessionId: 'abc' },
    { timestamp: at(4), decision: 'warn', gateId: 'pr-thread-check', sessionId: 'abc' },
    { timestamp: at(3), decision: 'warn', gateId: 'pr-thread-check', sessionId: 'other' },
    // A deny row from a gate warn-by-default turns into a warning: the call ran (Codex on #5636).
    { timestamp: at(2), decision: 'deny', gateId: 'pr-thread-check', sessionId: 'abc' },
  ];
  fs.writeFileSync(path.join(feedbackDir, 'audit-trail.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const out = spawnSync(process.execPath, [cli, 'gate-stats', '--session=abc'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Decisions \(session abc, from the decision log\)/);
  assert.match(out.stdout, /Refused \(the tool call did not run\): 1 \(force-push 1\)/);
  assert.match(out.stdout, /Warned \(the call ran with a note\): 2 \(pr-thread-check 2\)/);
  const strict = spawnSync(process.execPath, [cli, 'gate-stats', '--session=abc'], { cwd, env: { ...env, THUMBGATE_STRICT_ENFORCEMENT: '1' }, encoding: 'utf8', timeout: 60000 });
  assert.equal(strict.status, 0, strict.stderr);
  assert.match(strict.stdout, /Refused \(the tool call did not run\): 2 \((force-push 1, pr-thread-check 1|pr-thread-check 1, force-push 1)\)/);
});

test('a deny the posture turns into a warning counts as warned, and a cut-off log says so', () => {
  const rows = [
    { timestamp: at(2), decision: 'deny', gateId: 'force-push' },
    { timestamp: at(1), decision: 'deny', gateId: 'pr-thread-check' },
  ];
  const d = decisionCounts(rows, { keepsDeny: (id) => id === 'force-push' });
  assert.deepEqual([d.refused, d.warned], [1, 1]);
  const text = formatDecisions({ hours: 24, sessionId: null, truncated: true, ...d }).join('\n');
  assert.match(text, /Only the newest 64 MB of the decision log were read/);
});
