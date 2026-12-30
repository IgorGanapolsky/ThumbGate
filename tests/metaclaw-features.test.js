const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-metaclaw-'));
const prevScheduleHome = process.env.THUMBGATE_SCHEDULE_HOME;
const prevSkipLaunchctl = process.env.THUMBGATE_SKIP_LAUNCHCTL;
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_SCHEDULE_HOME = tmpDir;
process.env.THUMBGATE_SKIP_LAUNCHCTL = '1';

const billing = require('../scripts/metered-billing');
const digest = require('../scripts/daily-digest');
const packs = require('../scripts/skill-packs');
const evalH = require('../scripts/eval-harness');
const slow = require('../scripts/slow-loop');

test.after(() => {
  if (prevScheduleHome === undefined) delete process.env.THUMBGATE_SCHEDULE_HOME;
  else process.env.THUMBGATE_SCHEDULE_HOME = prevScheduleHome;
  if (prevSkipLaunchctl === undefined) delete process.env.THUMBGATE_SKIP_LAUNCHCTL;
  else process.env.THUMBGATE_SKIP_LAUNCHCTL = prevSkipLaunchctl;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (fs.existsSync(packs.SKILL_PACKS_DIR)) {
    for (const f of fs.readdirSync(packs.SKILL_PACKS_DIR)) { if (f.startsWith('test-')) fs.unlinkSync(path.join(packs.SKILL_PACKS_DIR, f)); }
  }
});

// === Metered Billing ===
test('metered rates are positive and pro > team', () => { assert.ok(billing.METERED_RATE_PRO > billing.METERED_RATE_TEAM); });
test('MINUTES_SAVED_PER_BLOCK is 16', () => { assert.equal(billing.MINUTES_SAVED_PER_BLOCK, 16); });
test('recordMeteredUsage writes entry to ledger', () => {
  const e = billing.recordMeteredUsage({ agentId: 'a1', gateId: 'g1', decision: 'deny', toolName: 'Bash' });
  assert.ok(e.id.startsWith('meter_'));
  assert.ok(fs.readFileSync(billing.getMeteredLedgerPath(), 'utf-8').includes(e.id));
});
test('recordMeteredUsage defaults missing fields', () => { assert.equal(billing.recordMeteredUsage({}).agentId, 'unknown'); });
test('getMeteredUsageSummary computes Pro pricing', () => {
  for (let i = 0; i < 5; i++) billing.recordMeteredUsage({ decision: 'deny' });
  for (let i = 0; i < 3; i++) billing.recordMeteredUsage({ decision: 'warn' });
  const s = billing.getMeteredUsageSummary({ periodDays: 1, plan: 'pro' });
  assert.ok(s.blockedCount >= 5); assert.ok(s.warnedCount >= 3);
  assert.ok(s.billedAmount >= billing.PRO_FLOOR); assert.ok(s.hoursSaved > 0);
});
test('getMeteredUsageSummary Team pricing with seats', () => {
  const s = billing.getMeteredUsageSummary({ periodDays: 1, plan: 'team', seats: 5 });
  assert.equal(s.floor, billing.TEAM_FLOOR_PER_SEAT * 5);
});
test('getMeteredUsageSummary respects min seats', () => {
  assert.equal(billing.getMeteredUsageSummary({ plan: 'team', seats: 1 }).floor, billing.TEAM_FLOOR_PER_SEAT * billing.TEAM_MIN_SEATS);
});
test('getMeteredUsageSummary zero for empty period', () => { assert.equal(billing.getMeteredUsageSummary({ periodDays: 0 }).blockedCount, 0); });

// === Daily Digest ===
test('formatDailyDigest produces title and message', () => {
  const { title, message } = digest.formatDailyDigest({ activeAgents: 3, totalAgents: 5, totalToolCalls: 100, totalBlocked: 12, totalWarned: 8, totalAllowed: 80, orgAdherenceRate: 88, topBlockedGates: [{ gateId: 'force-push', blocked: 5, warned: 2 }], riskAgents: [{ id: 'risky', adherenceRate: 60, toolCalls: 20 }] });
  assert.ok(title.includes('ThumbGate'));
  // The counts behind these include calls that only got a warning, so the digest never calls them blocked.
  assert.ok(message.includes('Flagged by a blocking rule: 12 (may include calls that ran with a warning) | Warned: 8'));
  assert.ok(message.includes('force-push: 5 flagged, 2 warned'));
  assert.doesNotMatch(message, /hours saved|mistakes blocked|Blocked:|blocked gates/i);
});
test('formatDailyDigest lists held steps waiting on a person, and omits the section when none', () => {
  const base = { activeAgents: 1, totalAgents: 1, totalToolCalls: 5, totalBlocked: 0, totalWarned: 0, totalAllowed: 5, orgAdherenceRate: 100, topBlockedGates: [], riskAgents: [] };
  const withHolds = digest.formatDailyDigest({ ...base, openHolds: [{ what: 'rm -rf build', since: '2026-12-09T10:00:00Z' }] }).message;
  assert.ok(withHolds.includes('Waiting on a person (1):')); assert.ok(withHolds.includes('rm -rf build (since 2026-12-09)')); assert.ok(withHolds.includes('thumbgate holds release'));
  assert.ok(!digest.formatDailyDigest({ ...base, openHolds: [] }).message.includes('Waiting on a person'));
  assert.deepEqual(digest.listOpenHolds({ feedbackDir: '/nonexistent/thumbgate-test-dir' }), []);
});
test('generateWeeklyStatsPost returns post text and a suppression flag', () => {
  const r = digest.generateWeeklyStatsPost({ periodDays: 1 });
  assert.match(r.post, /This week ThumbGate's rules flagged \d+ tool calls? before they ran\./);
  assert.doesNotMatch(r.post, /blocked|saving|hours/i);
  assert.ok(r.post.includes('Pre-action gates'));
  // Contract: the return shape must always expose `suppressed` so callers
  // can refuse to publish zero-stats posts (see 2026-04-21 Bluesky incident).
  assert.equal(typeof r.suppressed, 'boolean');
});
test('generateWeeklyStatsPost suppresses zero-activity window', () => {
  // Earlier `recordMeteredUsage` tests in this file intentionally seed the
  // shared ledger (it lives under THUMBGATE_FEEDBACK_DIR). For this zero-
  // stats suppression test we need a truly empty ledger, so re-point the
  // env dir for the duration of this test, clear the cache, and restore.
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-empty-'));
  process.env.THUMBGATE_FEEDBACK_DIR = empty;
  try {
    // digest + org-dashboard + metered-billing cache module state; reload
    // them against the empty dir so the summary is genuinely zero.
    delete require.cache[require.resolve('../scripts/daily-digest')];
    delete require.cache[require.resolve('../scripts/org-dashboard')];
    delete require.cache[require.resolve('../scripts/metered-billing')];
    const freshDigest = require('../scripts/daily-digest');
    const r = freshDigest.generateWeeklyStatsPost({ periodDays: 1 });
    assert.equal(r.suppressed, true);
    assert.match(r.suppressedReason, /no activity/);
  } finally {
    process.env.THUMBGATE_FEEDBACK_DIR = prev;
    fs.rmSync(empty, { recursive: true, force: true });
    // Restore caches so subsequent tests see the shared tmpDir again.
    delete require.cache[require.resolve('../scripts/daily-digest')];
    delete require.cache[require.resolve('../scripts/org-dashboard')];
    delete require.cache[require.resolve('../scripts/metered-billing')];
  }
});
test('weekly post counts only the decisions inside its window', () => {
  const { AUDIT_LOG_FILENAME } = require('../scripts/audit-trail');
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-window-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const row = (decision, ageDays) => JSON.stringify({ timestamp: new Date(Date.now() - ageDays * 86400000).toISOString(), toolName: 'Bash', gateId: 'g1', decision });
  const write = (rows) => fs.writeFileSync(path.join(dir, AUDIT_LOG_FILENAME), `${rows.join('\n')}\n`);
  try {
    write([row('deny', 0), row('warn', 0), row('allow', 0), row('deny', 30), row('warn', 30)]);
    const recent = digest.generateWeeklyStatsPost({ periodDays: 7 });
    assert.match(recent.post, /flagged 2 tool calls before they ran/);
    assert.equal(recent.suppressed, false);

    write([row('allow', 0), row('deny', 30)]);
    const quiet = digest.generateWeeklyStatsPost({ periodDays: 7 });
    assert.equal(quiet.suppressed, true, 'a week with nothing flagged is never published');
  } finally {
    process.env.THUMBGATE_FEEDBACK_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('createDailyDigestSchedule works', () => {
  const r = digest.createDailyDigestSchedule({ platform: 'slack', webhookUrl: 'https://hooks.slack.com/test' });
  assert.ok(r.success);
  assert.ok(r.schedule.command.includes('sendDailyDigest'));
  if (process.platform === 'darwin') assert.ok(r.plistPath.startsWith(tmpDir));
});

// === Skill Packs ===
test('4 built-in packs include database agent safety', () => {
  assert.ok(packs.BUILTIN_PACKS['stripe-integration']);
  assert.ok(packs.BUILTIN_PACKS['railway-deploy']);
  assert.ok(packs.BUILTIN_PACKS['database-migration']);
  assert.ok(packs.BUILTIN_PACKS['database-agent-safety']);
});
test('listSkillPacks', () => { const l = packs.listSkillPacks(); assert.ok(l.length >= 3); l.forEach((p) => assert.ok(p.ruleCount > 0)); });
test('getSkillPack by name', () => { assert.ok(packs.getSkillPack('stripe-integration')); });
test('getSkillPack null for unknown', () => { assert.equal(packs.getSkillPack('nope'), null); });
test('matchSkillPacks stripe', () => { assert.equal(packs.matchSkillPacks('stripe payment')[0].name, 'stripe-integration'); });
test('matchSkillPacks railway', () => { assert.equal(packs.matchSkillPacks('deploy railway')[0].name, 'railway-deploy'); });
test('matchSkillPacks database safety', () => { assert.equal(packs.matchSkillPacks('production database drop table')[0].name, 'database-agent-safety'); });
test('matchSkillPacks empty for unrelated', () => { assert.equal(packs.matchSkillPacks('quantum physics').length, 0); });
test('matchSkillPacks ignores short-token substring noise', () => { assert.equal(packs.matchSkillPacks('a to be').length, 0); });
test('registerSkillPack persists', () => { packs.registerSkillPack({ name: 'test-pack', triggers: ['test'], rules: ['Rule 1'] }); assert.ok(fs.existsSync(path.join(packs.SKILL_PACKS_DIR, 'test-pack.json'))); });
test('registerSkillPack validates name', () => { assert.throws(() => packs.registerSkillPack({ rules: ['x'] }), /name/); });
test('registerSkillPack validates rules', () => { assert.throws(() => packs.registerSkillPack({ name: 'x', rules: [] }), /rule/); });
test('installSkillPackRules', () => { assert.ok(packs.installSkillPackRules('stripe-integration').id); });
test('installSkillPackRules unknown', () => { assert.throws(() => packs.installSkillPackRules('nope'), /not found/); });

// === Eval Harness ===
test('6+ eval cases, 3 domains', () => { assert.ok(evalH.BUILTIN_EVAL_CASES.length >= 6); assert.ok(new Set(evalH.BUILTIN_EVAL_CASES.map((c) => c.domain)).size >= 3); });
test('runEvalCase detects idempotency', () => { assert.ok(evalH.runEvalCase(evalH.BUILTIN_EVAL_CASES.find((c) => c.id === 'stripe-no-idempotency')).passed); });
test('runEvalCase detects health check', () => { assert.ok(evalH.runEvalCase(evalH.BUILTIN_EVAL_CASES.find((c) => c.id === 'railway-no-health-check')).passed); });
test('runEvalSuite 100% pass rate', () => { const { summary } = evalH.runEvalSuite(); assert.equal(summary.passRate, 100); assert.ok(summary.avgContextChars > 0); });
test('runEvalSuite before/after', () => { const { summary } = evalH.runEvalSuite(); assert.equal(summary.withoutThumbgate.passRate, 0); assert.ok(summary.withThumbgate.passRate > 0); });
test('formatEvalReport markdown', () => { const r = evalH.formatEvalReport(evalH.runEvalSuite()); assert.ok(r.includes('# ThumbGate Eval Report')); assert.ok(r.includes('PASS')); });

// === Slow Loop ===
test('isIdle true when no feedback', () => { assert.ok(slow.isIdle()); });
test('isIdle false when fresh feedback + high threshold', () => {
  fs.writeFileSync(path.join(tmpDir, 'feedback-log.jsonl'), '{"id":"fb_1"}\n');
  assert.equal(slow.isIdle({ thresholdMinutes: 999 }), false);
});
test('runSlowLoop skips when not idle', () => {
  fs.writeFileSync(path.join(tmpDir, 'feedback-log.jsonl'), '{"id":"fb_1"}\n');
  assert.equal(slow.runSlowLoop({ thresholdMinutes: 999999 }).action, 'skipped');
});
test('runSlowLoop exports when forced', () => {
  fs.writeFileSync(path.join(tmpDir, 'feedback-log.jsonl'), '{"id":"fb_1"}\n{"id":"fb_2"}\n');
  const r = slow.runSlowLoop({ force: true });
  assert.equal(r.action, 'exported'); assert.ok(r.totalExports >= 1);
});
test('slow loop state persists', () => { assert.ok(slow.loadState().lastExportAt); });
test('createSlowLoopSchedule', () => {
  const r = slow.createSlowLoopSchedule({ schedule: 'hourly' });
  assert.ok(r.success);
  assert.ok(r.schedule.command.includes('runSlowLoop'));
  if (process.platform === 'darwin') assert.ok(r.plistPath.startsWith(tmpDir));
});

// === Gemini Adapter ===
test('Gemini adapter declares new tools', () => {
  const a = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'adapters', 'gemini', 'function-declarations.json'), 'utf-8'));
  const names = a.tools.map((t) => t.name);
  assert.ok(names.includes('list_skill_packs')); assert.ok(names.includes('run_eval'));
  assert.ok(a.tools.length >= 14);
});
