'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function overview(timestamps, now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-local-day-'));
  const projectKey = `local_${'a'.repeat(64)}`;
  const row = (timestamp, i) => JSON.stringify({ id: `audit_${i}`, projectKey, projectName: 'play', identitySource: 'local', timestamp, toolName: 'Bash', decision: 'deny', gateId: 'rm-rf-home-or-root' });
  fs.writeFileSync(path.join(dir, 'audit-trail.jsonl'), `${timestamps.map(row).join('\n')}\n`);
  const code = `const d = require(process.argv[1]).generateProjectDashboard(process.argv[2], { projectKey: process.argv[3], now: process.argv[4] });
    process.stdout.write(JSON.stringify({ blockedToday: d.todayOverview.gateStatusChips.blockedToday, days: d.gateAudit.days.map((x) => x.dayKey), recentInterventions: d.recentInterventions }));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', code, path.join(__dirname, '..', 'scripts', 'project-dashboard.js'), dir, projectKey, now], {
    encoding: 'utf8', env: { ...process.env, HOME: dir, TZ: 'America/New_York' },
  }));
}

test('a block this afternoon still counts as today at 7:30 PM Eastern', () => {
  const out = overview(['2026-12-23T19:00:00.000Z', '2026-12-23T03:00:00.000Z'], '2026-12-24T00:30:00.000Z');
  assert.equal(out.blockedToday, 1, '2 PM Dec 23 is today; 10 PM Dec 22 is not');
  assert.equal(out.days.at(-1), '2026-12-23');
});

test('the days stay consecutive over a clock change', () => {
  const { days } = overview(['2026-11-01T12:00:00.000Z'], '2026-11-08T04:30:00.000Z');
  assert.equal(new Set(days).size, 14);
  assert.equal(days.at(-1), '2026-11-07');
  assert.equal(days[0], '2026-10-25');
});

test('recent interventions begin at local midnight 29 days ago across a clock change', () => {
  const first = '2026-10-09T04:00:00.000Z';
  const now = '2026-11-08T04:30:00.000Z'; // Nov 7 at 11:30 PM Eastern.
  const { recentInterventions } = overview(['2026-10-09T03:59:59.999Z', first, now], now);
  assert.deepEqual(recentInterventions.map((row) => row.timestamp), [now, first]);
});
