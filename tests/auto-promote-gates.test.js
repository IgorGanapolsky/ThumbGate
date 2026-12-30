// tests/auto-promote-gates.test.js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  promote,
  runCli,
  loadAutoGates,
  saveAutoGates,
  groupNegativeFeedback,
  patternToGateId,
  buildGateRule,
  extractPatternKey,
  normalizeCommandSignature,
  isNegative,
  MAX_AUTO_GATES,
  autoGateLimit,
  WARN_THRESHOLD,
  BLOCK_THRESHOLD,
  WINDOW_DAYS,
  getAutoGatesPath,
} = require('../scripts/auto-promote-gates');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-gate-test-'));
}

function appendJSONL(filePath, record) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
}

function recentTimestamp(daysAgo = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString();
}

function makeNegativeEntry(tags, context, daysAgo = 0) {
  // Default context is an executable action — enforcement groups by command, not tags.
  return {
    signal: 'negative',
    tags,
    context: context || `npm test -- ${tags.join('-')}`,
    whatWentWrong: 'Something broke',
    timestamp: recentTimestamp(daysAgo),
  };
}

// -- isNegative --

test('isNegative: returns true for negative signals', () => {
  assert.ok(isNegative({ signal: 'negative' }));
  assert.ok(isNegative({ signal: 'down' }));
  assert.ok(isNegative({ signal: 'thumbs_down' }));
});

test('isNegative: returns false for positive/unknown signals', () => {
  assert.ok(!isNegative({ signal: 'positive' }));
  assert.ok(!isNegative({ signal: 'up' }));
  assert.ok(!isNegative({}));
});

// -- extractPatternKey --

test('extractPatternKey: groups by executable command, not tags', () => {
  const key = extractPatternKey({
    tags: ['git-workflow', 'push'],
    signal: 'negative',
    context: 'git push --force origin main',
  });
  assert.strictEqual(key, normalizeCommandSignature('git push --force origin main'));
});

test('extractPatternKey: accepts known CLI prefixes as executable', () => {
  const key = extractPatternKey({
    tags: [],
    context: 'kubectl delete deploy checkout-api -n prod',
    signal: 'negative',
  });
  assert.ok(key);
  assert.match(key, /kubectl delete deploy/);
});

test('extractPatternKey: returns null for pure prose or short context', () => {
  assert.strictEqual(
    extractPatternKey({ tags: ['testing'], context: 'agent broke deploy', signal: 'negative' }),
    null,
  );
  assert.strictEqual(extractPatternKey({ tags: [], context: 'short', signal: 'negative' }), null);
});

test('getAutoGatesPath: resolves inside the active feedback directory', () => {
  const tmpDir = makeTmpDir();
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  try {
    assert.strictEqual(getAutoGatesPath(), path.join(tmpDir, 'auto-promoted-gates.json'));
  } finally {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getAutoGatesPath: injected cwd beats unrelated PWD with feedback log', () => {
  const targetDir = makeTmpDir();
  const otherPwdDir = makeTmpDir();
  const savedPwd = process.env.PWD;
  const savedFeedback = process.env.THUMBGATE_FEEDBACK_DIR;
  delete process.env.THUMBGATE_FEEDBACK_DIR;
  fs.mkdirSync(path.join(targetDir, '.thumbgate'), { recursive: true });
  fs.mkdirSync(path.join(otherPwdDir, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(otherPwdDir, '.thumbgate', 'feedback' + '-log.jsonl'), '{}\n');
  process.env.PWD = otherPwdDir;
  try {
    assert.strictEqual(
      getAutoGatesPath({ cwd: targetDir }),
      path.join(targetDir, '.thumbgate', 'auto-promoted-gates.json'),
    );
    // THUMBGATE_FEEDBACK_DIR must beat options.cwd so both logs and gates share one explicit store.
    process.env.THUMBGATE_FEEDBACK_DIR = otherPwdDir;
    assert.strictEqual(
      getAutoGatesPath({ cwd: targetDir }),
      path.join(otherPwdDir, 'auto-promoted-gates.json'),
    );
  } finally {
    if (savedPwd === undefined) delete process.env.PWD;
    else process.env.PWD = savedPwd;
    if (savedFeedback !== undefined) process.env.THUMBGATE_FEEDBACK_DIR = savedFeedback;
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.rmSync(otherPwdDir, { recursive: true, force: true });
  }
});

test('threshold constants: 1 warn (first-capture activation) / 3 block (escalation)', () => {
  // WARN_THRESHOLD was 2; lowered to 1 so cold buyers see a working gate after their
  // first 👎 (activation-loop fix). Hard block still requires 3 captures to avoid noise.
  assert.strictEqual(WARN_THRESHOLD, 1);
  assert.strictEqual(BLOCK_THRESHOLD, 3);
});

// -- patternToGateId --

test('patternToGateId: converts pattern to kebab-case id', () => {
  const id = patternToGateId('git-workflow+push');
  assert.ok(id.startsWith('auto-'));
  assert.ok(!id.includes('+'));
});

// -- groupNegativeFeedback --

test('groupNegativeFeedback: groups by executable action within window', () => {
  const entries = [
    makeNegativeEntry(['testing'], 'npm test -- unit-a', 1),
    makeNegativeEntry(['testing'], 'npm test -- unit-a', 2),
    makeNegativeEntry(['testing'], 'npm test -- unit-a', 3),
    makeNegativeEntry(['security'], 'npm audit --json', 1),
  ];
  const groups = groupNegativeFeedback(entries, WINDOW_DAYS);
  const unitKey = normalizeCommandSignature('npm test -- unit-a');
  const auditKey = normalizeCommandSignature('npm audit --json');
  assert.strictEqual(groups['unassigned:' + unitKey].count, 3);
  assert.strictEqual(groups['unassigned:' + auditKey].count, 1);
});

test('self-graded thumbs-downs warn but never earn a block without a person (AGENT-4388)', () => {
  const entries = [1, 2, 3].map((d) => ({ ...makeNegativeEntry(['self-grade', 'failed-command'], 'npm run flaky-build', d), actor: 'agent', reviewOrigin: 'automated' }));
  const groups = groupNegativeFeedback(entries, WINDOW_DAYS);
  const group = groups['unassigned:' + normalizeCommandSignature('npm run flaky-build')];
  assert.strictEqual(group.count, 3);
  assert.strictEqual(group.blockCount, 0);
  assert.strictEqual(buildGateRule(group).action, 'warn');
  // Three repeats that were not self-graded still block, as before.
  const plain = groupNegativeFeedback([1, 2, 3].map((d) => makeNegativeEntry(['testing'], 'npm run flaky-build', d)), WINDOW_DAYS);
  assert.strictEqual(buildGateRule(plain['unassigned:' + normalizeCommandSignature('npm run flaky-build')]).action, 'block');
});

test('groupNegativeFeedback: excludes entries outside window', () => {
  const entries = [
    makeNegativeEntry(['testing'], 'npm test -- old-failure', 35), // outside 30-day window
    makeNegativeEntry(['testing'], 'npm test -- recent-failure', 1),
  ];
  const groups = groupNegativeFeedback(entries, WINDOW_DAYS);
  const recentKey = normalizeCommandSignature('npm test -- recent-failure');
  assert.strictEqual(groups['unassigned:' + recentKey].count, 1);
  assert.equal(groups[normalizeCommandSignature('npm test -- old-failure')], undefined);
});

test('groupNegativeFeedback: ignores positive signals', () => {
  const entries = [
    { signal: 'positive', tags: ['testing'], context: 'npm test -- good', timestamp: recentTimestamp(1) },
    makeNegativeEntry(['testing'], 'npm test -- failure', 1),
  ];
  const groups = groupNegativeFeedback(entries, WINDOW_DAYS);
  const failKey = normalizeCommandSignature('npm test -- failure');
  assert.strictEqual(groups['unassigned:' + failKey].count, 1);
});

test('groupNegativeFeedback: does not create enforcement groups from diagnosis tags alone', () => {
  const entries = [
    {
      signal: 'negative',
      tags: ['testing'],
      context: 'agent broke deploy',
      diagnosis: {
        rootCauseCategory: 'guardrail_triggered',
        violations: [{ constraintId: 'rubric:verification_evidence' }],
      },
      timestamp: recentTimestamp(1),
    },
  ];
  const groups = groupNegativeFeedback(entries, WINDOW_DAYS);
  assert.equal(groups['diagnosis:guardrail_triggered'], undefined);
  assert.equal(Object.keys(groups).length, 0);
});

// -- promote: repeated failures below block threshold trigger warn gate --

test('promote: repeated failures below block threshold trigger warn gate', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const warnCount = BLOCK_THRESHOLD - 1;
  for (let i = 0; i < warnCount; i++) {
    appendJSONL(logPath, makeNegativeEntry(['pr-review'], 'git push --force origin main', i));
  }

  const result = promote(logPath);
  assert.ok(result.promotions.length > 0, 'should have promotions');
  const newPromo = result.promotions.find((p) => p.type === 'new');
  assert.ok(newPromo, 'should have a new promotion');
  assert.strictEqual(newPromo.action, 'warn');

  // Verify file was written
  const data = loadAutoGates();
  const gate = data.gates.find((g) => g.id === newPromo.gateId);
  assert.ok(gate, 'gate should exist in auto-promoted.json');
  assert.strictEqual(gate.action, 'warn');
});

// -- promote: block threshold upgrades an existing warn gate --

test('promote: block threshold upgrades gate from warn to block', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const warnCount = BLOCK_THRESHOLD - 1;
  const cmd = 'git push --force origin feature/x';
  // First create a warn gate below the block threshold.
  for (let i = 0; i < warnCount; i++) {
    appendJSONL(logPath, makeNegativeEntry(['execution-gap'], cmd, i));
  }
  promote(logPath);

  // Add enough additional failures to reach the block threshold.
  for (let i = warnCount; i < BLOCK_THRESHOLD; i++) {
    appendJSONL(logPath, makeNegativeEntry(['execution-gap'], cmd, i));
  }
  const result = promote(logPath);
  const upgrade = result.promotions.find((p) => p.type === 'upgrade');
  assert.ok(upgrade, 'should have an upgrade promotion');
  assert.strictEqual(upgrade.to, 'block');

  const data = loadAutoGates();
  const gate = data.gates.find((g) => (g.pattern || '').includes('git push --force'));
  assert.ok(gate);
  assert.strictEqual(gate.action, 'block');
  assert.match(gate.message, new RegExp(`\\(${BLOCK_THRESHOLD} occurrences in `), 'deny text must quote the current count, not the count at first promotion');
});

// -- promote: deduplication --

test('promote: does not create duplicate gates', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const cmd = 'npm test -- dedup-suite';
  for (let i = 0; i < 4; i++) {
    appendJSONL(logPath, makeNegativeEntry(['dedup-test'], cmd, i));
  }

  promote(logPath);
  const first = loadAutoGates();
  const countBefore = first.gates.filter((g) => (g.pattern || '').includes('npm test -- dedup-suite')).length;

  // Run again — should not create duplicate
  promote(logPath);
  const second = loadAutoGates();
  const countAfter = second.gates.filter((g) => (g.pattern || '').includes('npm test -- dedup-suite')).length;

  assert.strictEqual(countBefore, 1);
  assert.strictEqual(countAfter, 1);
});

// -- promote: max gate limit and rotation --

const PAST_OLD_FREE_CAP = 11; // the old free limit was 10 stored rules; one more used to rotate the oldest out

test('promote: a free install keeps every learned rule stored (none rotated out) and enforces the first 3', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  // Distinct executable patterns, each with 3 occurrences (AGENT-259: pure prose no longer promotes).
  for (let p = 0; p < PAST_OLD_FREE_CAP; p++) {
    for (let i = 0; i < 3; i++) {
      appendJSONL(logPath, makeNegativeEntry([`pattern-${p}`], `npm test -- suite-${p}`, i));
    }
  }

  const result = promote(logPath, { isPro: false });
  const stored = loadAutoGates().gates;
  assert.equal(stored.length, PAST_OLD_FREE_CAP, 'all 11 learned rules stay stored on Free');
  assert.equal(result.promotions.filter((p) => p.type === 'rotated').length, 0, 'nothing is rotated out on Free');
});

test('a downgrade then an upgrade loses nothing: rules past the Free cap are stored, then enforced again under Pro', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  const savedKey = process.env.THUMBGATE_API_KEY;
  const savedNoTrial = process.env.THUMBGATE_NO_TRIAL;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    if (savedKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = savedKey;
    if (savedNoTrial === undefined) delete process.env.THUMBGATE_NO_TRIAL; else process.env.THUMBGATE_NO_TRIAL = savedNoTrial;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });
  process.env.THUMBGATE_NO_TRIAL = '1'; // a new install is on the 7-day Pro trial, which would enforce every rule
  for (let p = 0; p < PAST_OLD_FREE_CAP; p++) {
    for (let i = 0; i < 3; i++) appendJSONL(logPath, makeNegativeEntry([`dg-${p}`], `npm test -- dg-suite-${p}`, i));
  }
  delete process.env.THUMBGATE_API_KEY;
  promote(logPath, { isPro: false }); // Free: stored, not deleted
  const storedOnFree = loadAutoGates().gates.map((g) => g.id);
  assert.equal(storedOnFree.length, PAST_OLD_FREE_CAP);

  const { loadGatesConfig } = require('../scripts/gates-engine');
  const freeEnforced = loadGatesConfig().gates.filter((g) => storedOnFree.includes(g.id)).length;
  assert.ok(freeEnforced <= 3, `Free enforces at most 3 learned rules, got ${freeEnforced}`);

  process.env.THUMBGATE_API_KEY = 'tg_pro_synthetic_credential'; // upgrade (license-format key; arbitrary strings no longer unlock Pro)
  const proEnforced = new Set(loadGatesConfig().gates.map((g) => g.id));
  assert.deepEqual(storedOnFree.filter((id) => !proEnforced.has(id)), [], 'every stored rule is enforced again after upgrading');
});

// -- promote: Pro is not capped, so "every learned rule stays active" is true --

function eachPatternThreeTimes(logPath, count) {
  for (let p = 0; p < count; p++) {
    for (let i = 0; i < 3; i++) appendJSONL(logPath, makeNegativeEntry([`cap-${p}`], `npm test -- cap-suite-${p}`, i));
  }
}

test('promote: 11 learned rules under a Pro license are all kept and all enforced', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  const savedKey = process.env.THUMBGATE_API_KEY;
  process.env.THUMBGATE_API_KEY = 'tg_pro_synthetic_credential'; // license-format key
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    if (savedKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = savedKey;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });
  eachPatternThreeTimes(logPath, PAST_OLD_FREE_CAP);

  const result = promote(logPath);
  const stored = loadAutoGates().gates;
  assert.equal(stored.length, PAST_OLD_FREE_CAP, 'Pro keeps all 11 learned rules');
  assert.equal(result.promotions.filter((p) => p.type === 'rotated').length, 0, 'nothing is rotated out under Pro');

  const { loadGatesConfig } = require('../scripts/gates-engine');
  const enforcedIds = new Set(loadGatesConfig().gates.map((g) => g.id));
  const notEnforced = stored.filter((g) => !enforcedIds.has(g.id));
  assert.deepEqual(notEnforced.map((g) => g.id), [], 'every stored learned rule is enforced under Pro');
});

test('the home page promise matches the behaviour: Pro keeps every learned rule, free keeps the first three active', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('<strong>Every learned rule stays active.</strong> Free keeps your first 3.'));
  assert.equal(require('../scripts/rate-limiter').FREE_TIER_MAX_GATES, 3);
});

test('autoGateLimit: the same safety bound for every plan, so a downgrade deletes nothing', () => {
  assert.equal(autoGateLimit({ isPro: true }), MAX_AUTO_GATES);
  assert.equal(autoGateLimit({ isPro: () => false }), MAX_AUTO_GATES);
  assert.ok(MAX_AUTO_GATES > 10);
});

// -- promote: below warn threshold does not create gate --

test('promote: fewer than WARN_THRESHOLD occurrences does not create a gate', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  const autoGatesPath = getAutoGatesPath();

  // Save and clear auto-promoted.json to isolate this test
  const savedData = fs.existsSync(autoGatesPath) ? fs.readFileSync(autoGatesPath, 'utf-8') : null;
  saveAutoGates({ version: 1, gates: [], promotionLog: [] });

  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    // Restore original auto-promoted.json
    if (savedData !== null) {
      fs.writeFileSync(autoGatesPath, savedData);
    } else if (fs.existsSync(autoGatesPath)) {
      fs.unlinkSync(autoGatesPath);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  for (let i = 0; i < WARN_THRESHOLD - 1; i++) {
    appendJSONL(logPath, makeNegativeEntry(['rare-error'], `happened ${i + 1} times`, i + 1));
  }

  const result = promote(logPath);
  assert.strictEqual(result.promotions.length, 0);
  assert.strictEqual(result.totalGates, 0);
});

// -- promote: integration with feedback capture pipeline --

test('promote: called from feedback-loop on negative capture', (t) => {
  const tmpDir = makeTmpDir();
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const { captureFeedback } = require('../scripts/feedback-loop');

  const warnCount = BLOCK_THRESHOLD - 1;
  // Capture repeated negative feedback without crossing the block threshold.
  for (let i = 0; i < warnCount; i++) {
    captureFeedback({
      signal: 'down',
      context: 'npm test -- pipeline-integration',
      whatWentWrong: 'Integration broke',
      tags: ['pipeline-integration-test'],
    });
  }

  // The auto-promote should create a warn gate before the hard block threshold.
  const data = loadAutoGates();
  const gate = data.gates.find((g) => (g.pattern || '').includes('npm test -- pipeline-integration'));
  assert.ok(gate, 'auto-promoted gate should exist before the block threshold is reached');
  assert.strictEqual(gate.action, 'warn');
});

// -- buildGateRule --

test('buildGateRule: returns gate object with correct fields', () => {
  const group = {
    key: normalizeCommandSignature('npm test -- suite'),
    count: BLOCK_THRESHOLD - 1,
    entries: [],
    latestContext: 'npm test -- suite',
    latestExecutable: 'npm test -- suite',
    latestTimestamp: new Date().toISOString(),
  };
  const gate = buildGateRule(group);
  assert.ok(gate.id.startsWith('auto-'));
  assert.strictEqual(gate.action, 'warn');
  assert.strictEqual(gate.severity, 'medium');
  assert.ok(gate.message.includes(`${BLOCK_THRESHOLD - 1} occurrences`));
  assert.strictEqual(gate.source, 'auto-promote');
  assert.match(gate.pattern, /npm test -- suite/);
});

test('buildGateRule: count at block threshold produces block action', () => {
  const group = {
    key: normalizeCommandSignature('kubectl delete ns prod'),
    count: BLOCK_THRESHOLD,
    entries: [],
    latestContext: 'kubectl delete ns prod',
    latestExecutable: 'kubectl delete ns prod',
    latestTimestamp: new Date().toISOString(),
  };
  const gate = buildGateRule(group);
  assert.strictEqual(gate.action, 'block');
  assert.strictEqual(gate.severity, 'critical');
});

test('runCli: supports force-block without falling through to a second entrypoint', (t) => {
  const tmpDir = makeTmpDir();
  const lines = [];
  const originalLog = console.log;
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  console.log = (line) => lines.push(line);
  t.after(() => {
    console.log = originalLog;
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const exitCode = runCli(['--force-block=git push --force origin pipeline-regression']);
  assert.strictEqual(exitCode, 0);
  assert.ok(lines.some((line) => line.includes('Forced block gate created')));

  const data = loadAutoGates();
  const gate = data.gates.find((entry) => entry.id && entry.id.includes('pipeline-regression'));
  assert.ok(gate);
  assert.strictEqual(gate.action, 'block');
});

// ============================================================
// Rule TTL / expiry (Reddit reviewer @MomSausageandPeppers, 2026-05-13)
// ============================================================

const {
  expireGates,
  recordGateFire,
  getRuleTtlDays,
  getRuleTtlMs,
  DEFAULT_RULE_TTL_DAYS,
  contextToPattern,
  gateMatchesOwnContext,
} = require('../scripts/auto-promote-gates');

test('buildGateRule sets expiresAt for auto-promoted gates (default 90 day TTL)', () => {
  const group = {
    key: 'destructive',
    latestContext: 'rm -rf production',
    count: 2,
    source: 'auto-promote',
  };
  const gate = buildGateRule(group);
  assert.ok(gate.expiresAt, 'auto-promoted gates must have expiresAt set');
  const expiresMs = Date.parse(gate.expiresAt);
  const promotedMs = Date.parse(gate.promotedAt);
  const deltaDays = (expiresMs - promotedMs) / (24 * 60 * 60 * 1000);
  assert.ok(deltaDays > 89 && deltaDays < 91, `default TTL should be ~90 days, got ${deltaDays}`);
  assert.equal(gate.lastFiredAt, null);
});

test('buildGateRule sets expiresAt=null for MANUAL force-promoted gates', () => {
  const group = {
    key: 'manual-override',
    latestContext: 'manual-override',
    count: 'MANUAL',
    manualAction: 'block',
    source: 'force-promote',
  };
  const gate = buildGateRule(group);
  assert.equal(gate.expiresAt, null, 'force-promoted gates are permanent (expiresAt=null)');
});

test('expireGates drops gates whose expiresAt is past and lastFiredAt is also stale', () => {
  const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString(); // 200d ago
  const data = {
    version: 1,
    gates: [
      { id: 'stale', expiresAt: longAgo, lastFiredAt: null, pattern: 'stale-rule' },
      { id: 'fresh', expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), pattern: 'fresh-rule' },
      { id: 'permanent', expiresAt: null, pattern: 'permanent-rule' },
    ],
    promotionLog: [],
  };
  const { data: result, expired } = expireGates(data);
  const keptIds = result.gates.map((g) => g.id);
  assert.ok(!keptIds.includes('stale'), 'stale gate should be expired');
  assert.ok(keptIds.includes('fresh'), 'fresh gate should be kept');
  assert.ok(keptIds.includes('permanent'), 'permanent (null expiresAt) gate should be kept');
  assert.equal(expired.length, 1);
  assert.equal(expired[0].id, 'stale');
  assert.ok(result.promotionLog.some((p) => p.type === 'expired' && p.gateId === 'stale'));
});

test('expireGates keeps gates that fired recently even if original expiresAt is past', () => {
  const longAgoExpiry = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(); // 30d past
  const recentFire = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();      // 5d ago
  const data = {
    version: 1,
    gates: [
      { id: 'high-signal', expiresAt: longAgoExpiry, lastFiredAt: recentFire, pattern: 'still-useful' },
    ],
    promotionLog: [],
  };
  const { data: result, expired } = expireGates(data);
  assert.equal(expired.length, 0, 'high-signal gate should not expire');
  const renewed = result.gates.find((g) => g.id === 'high-signal');
  assert.ok(renewed, 'gate should still be present');
  // expiresAt should have been pushed forward
  assert.ok(Date.parse(renewed.expiresAt) > Date.parse(longAgoExpiry));
});

test('expireGates tolerates malformed input without throwing', () => {
  assert.doesNotThrow(() => expireGates(null));
  assert.doesNotThrow(() => expireGates(undefined));
  assert.doesNotThrow(() => expireGates({ gates: 'not-an-array' }));
});

test('recordGateFire updates lastFiredAt and pushes expiresAt forward', () => {
  const originalExpiry = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  const data = {
    version: 1,
    gates: [{ id: 'gate-x', expiresAt: originalExpiry, lastFiredAt: null, pattern: 'p' }],
    promotionLog: [],
  };
  const updated = recordGateFire(data, 'gate-x');
  assert.ok(updated.lastFiredAt, 'lastFiredAt must be set after fire');
  // After fire, expiresAt should be ~90d from now (push forward), not the original 10d
  const newExpiryMs = Date.parse(updated.expiresAt);
  const originalExpiryMs = Date.parse(originalExpiry);
  assert.ok(newExpiryMs > originalExpiryMs, 'expiresAt must be pushed forward after fire');
});

test('recordGateFire on a permanent gate keeps expiresAt=null', () => {
  const data = {
    version: 1,
    gates: [{ id: 'manual-gate', expiresAt: null, lastFiredAt: null, pattern: 'p' }],
    promotionLog: [],
  };
  const updated = recordGateFire(data, 'manual-gate');
  assert.equal(updated.expiresAt, null, 'permanent gate stays permanent after fire');
  assert.ok(updated.lastFiredAt);
});

test('recordGateFire returns null for unknown gate ID', () => {
  const data = { version: 1, gates: [], promotionLog: [] };
  assert.equal(recordGateFire(data, 'nope'), null);
});

test('getRuleTtlDays defaults to 90 and honors THUMBGATE_RULE_TTL_DAYS', () => {
  const savedEnv = process.env.THUMBGATE_RULE_TTL_DAYS;
  try {
    delete process.env.THUMBGATE_RULE_TTL_DAYS;
    assert.equal(getRuleTtlDays(), 90);
    assert.equal(DEFAULT_RULE_TTL_DAYS, 90);

    process.env.THUMBGATE_RULE_TTL_DAYS = '30';
    assert.equal(getRuleTtlDays(), 30);
    assert.equal(getRuleTtlMs(), 30 * 24 * 60 * 60 * 1000);

    process.env.THUMBGATE_RULE_TTL_DAYS = '-5';
    assert.equal(getRuleTtlDays(), 90, 'negative TTL falls back to default');

    process.env.THUMBGATE_RULE_TTL_DAYS = 'banana';
    assert.equal(getRuleTtlDays(), 90, 'non-numeric TTL falls back to default');
  } finally {
    if (savedEnv === undefined) delete process.env.THUMBGATE_RULE_TTL_DAYS;
    else process.env.THUMBGATE_RULE_TTL_DAYS = savedEnv;
  }
});

// --- Command-signature normalization (Reddit critique: command-equality matching) ---

test('normalizeCommandSignature: collapses whitespace + case', () => {
  assert.strictEqual(
    normalizeCommandSignature('  RM   -rf   node_modules  '),
    'rm -rf node_modules'
  );
});

test('normalizeCommandSignature: strips leading ./ on path tokens', () => {
  assert.strictEqual(
    normalizeCommandSignature('rm -rf ./node_modules'),
    normalizeCommandSignature('rm -rf node_modules')
  );
});

test('normalizeCommandSignature: strips outer quotes/backticks per token', () => {
  assert.strictEqual(
    normalizeCommandSignature('rm -rf "node_modules"'),
    normalizeCommandSignature('rm -rf node_modules')
  );
  assert.strictEqual(
    normalizeCommandSignature("git push 'origin' main"),
    normalizeCommandSignature('git push origin main')
  );
  assert.strictEqual(
    normalizeCommandSignature('echo `whoami`'),
    normalizeCommandSignature('echo whoami')
  );
});

test('normalizeCommandSignature: strips /Users/<name>/ and /home/<name>/ prefixes', () => {
  assert.strictEqual(
    normalizeCommandSignature('cat /Users/igor/workspace/repo/README.md'),
    'cat ~/workspace/repo/readme.md'
  );
  assert.strictEqual(
    normalizeCommandSignature('cat /home/alice/notes.txt'),
    'cat ~/notes.txt'
  );
});

test('normalizeCommandSignature: strips :line and :line:col refs', () => {
  assert.strictEqual(
    normalizeCommandSignature('edit src/foo.js:42'),
    normalizeCommandSignature('edit src/foo.js')
  );
  assert.strictEqual(
    normalizeCommandSignature('edit src/foo.js:42:7'),
    normalizeCommandSignature('edit src/foo.js')
  );
});

test('normalizeCommandSignature: does NOT reorder flags (semantics preserved)', () => {
  // Different flag order = different intent; we must NOT collapse these.
  assert.notStrictEqual(
    normalizeCommandSignature('git push origin main --force'),
    normalizeCommandSignature('git push --force origin main')
  );
});

test('normalizeCommandSignature: does NOT collapse && chains', () => {
  // Multi-step commands must not collapse with single steps.
  assert.notStrictEqual(
    normalizeCommandSignature('rm x && rm y'),
    normalizeCommandSignature('rm x')
  );
});

test('normalizeCommandSignature: empty/null input → empty string', () => {
  assert.strictEqual(normalizeCommandSignature(''), '');
  assert.strictEqual(normalizeCommandSignature(null), '');
  assert.strictEqual(normalizeCommandSignature(undefined), '');
});

test('extractPatternKey: variants of rm -rf node_modules produce the same gate key', () => {
  const variants = [
    'rm -rf node_modules',
    'rm -rf ./node_modules',
    'rm -rf "node_modules"',
    '  RM   -rf   node_modules  ',
    'rm -rf node_modules:42',
  ];
  const keys = variants.map((ctx) => extractPatternKey({ context: ctx }));
  // Every variant should collapse to the same key.
  for (const k of keys) {
    assert.strictEqual(k, keys[0], `expected all variants to match: ${JSON.stringify(keys)}`);
  }
  assert.ok(keys[0] && keys[0].includes('rm -rf node_modules'));
});

test('extractPatternKey: prefers executable command even when tags present', () => {
  const k = extractPatternKey({
    tags: ['feedback', 'destructive-fs', 'negative'],
    context: 'rm -rf node_modules',
  });
  // Executable action wins — tags are memory metadata, not enforcement keys.
  assert.strictEqual(k, normalizeCommandSignature('rm -rf node_modules'));
});

// --- Regression: promoted gates must actually enforce -------------------------
// 2026-07-31. `buildGateRule` used `group.key` as the gate's match `pattern`.
// Keys are usually tag-derived ("entity:Customer+entity:Funnel"), which the gates
// engine compiles via `new RegExp(...)` and tests against command text — so it
// could never match. Result: a gate rendering as action:"block", severity:
// "critical", occurrences:3 that enforced nothing. The suite passed because it
// only asserted that promotion HAPPENED, never that the gate MATCHED.

test('buildGateRule: pattern matches the originating command, not the group key', () => {
  const command = 'kubectl delete deploy checkout-api -n prod';
  const gate = buildGateRule({
    key: 'entity:Customer+entity:Funnel', // tag-derived key, as the auto-tagger emits
    count: 3,
    latestContext: command,
    entries: [],
  });

  assert.strictEqual(gate.action, 'block');
  assert.ok(
    new RegExp(gate.pattern).test(command),
    `promoted gate must match its own command. pattern=${JSON.stringify(gate.pattern)}`,
  );
  assert.ok(
    !new RegExp(gate.pattern).test('git status'),
    'promoted gate must not match unrelated commands',
  );
});

test('contextToPattern: escapes regex metacharacters in captured commands', () => {
  const command = 'rm -rf build/ && echo "done" (cleanup)';
  const pattern = contextToPattern(command);
  assert.ok(new RegExp(pattern).test(command), 'escaped pattern must match the literal command');
});

test('contextToPattern: returns null for unusably short context', () => {
  assert.strictEqual(contextToPattern(''), null);
  assert.strictEqual(contextToPattern('ls'), null);
});

test('gateMatchesOwnContext: rejects a tag-string pattern against a command', () => {
  const inert = { pattern: 'entity:Customer\\+entity:Funnel' };
  assert.strictEqual(gateMatchesOwnContext(inert, 'kubectl delete deploy checkout-api -n prod'), false);
});

test('promote: skips gates whose pattern cannot match, rather than persisting them inert', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unmatchable-'));
  const logPath = path.join(dir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = dir;

  // Context too short to yield a usable pattern -> must not become a live gate.
  const rows = [1, 2, 3].map(() => JSON.stringify({
    signal: 'negative',
    tags: ['entity:Customer', 'entity:Funnel'],
    context: 'x',
    timestamp: new Date().toISOString(),
  }));
  fs.writeFileSync(logPath, rows.join('\n') + '\n');

  const result = promote(logPath);
  const live = result.data.gates.filter((g) => g.pattern);
  for (const g of live) {
    assert.ok(
      typeof g.pattern === 'string' && g.pattern.length > 0,
      'no gate may be persisted without a usable pattern',
    );
  }
  assert.strictEqual(
    result.data.gates.some((g) => !g.pattern),
    false,
    'a gate with a null pattern must never be persisted',
  );
});

test('P0: tagged multi-thumbs promote produces a pattern that gate-check denies', () => {
  // Regression for 2026-07-31 inert auto-promote: tag group keys must not become match patterns.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p0-tag-promote-'));
  const logPath = path.join(dir, 'feedback-log.jsonl');
  const prevRateLimit = process.env.THUMBGATE_NO_RATE_LIMIT;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';

  try {
    const cmd = 'kubectl delete deploy checkout-api -n prod';
    const rows = [1, 2, 3].map(() => JSON.stringify({
      ...require('../scripts/project-identity').resolveLocalProject(),
      signal: 'negative',
      feedback: 'down',
      tags: ['entity:Customer', 'entity:Funnel', 'feedback', 'negative'],
      context: cmd,
      whatWentWrong: 'wiped prod checkout deployment',
      whatToChange: 'never delete prod deployments',
      timestamp: new Date().toISOString(),
    }));
    fs.writeFileSync(logPath, rows.join('\n') + '\n');

    const result = promote(logPath, { skipRegression: true });
    assert.ok(result.data.gates.length >= 1, 'expected at least one promoted gate');
    const gate = result.data.gates.find((g) => (g.pattern || '').includes('kubectl'));
    assert.ok(gate, 'promoted gate pattern must derive from the command, not the tag key');
    assert.doesNotMatch(gate.pattern, /entity:Customer/, 'pattern must not be the tag group key');
    assert.match(gate.pattern, /kubectl delete deploy checkout-api -n prod/);

    // Live engine path — same as PreToolUse / CLI gate-check.
    const { run } = require('../scripts/gates-engine');
    const raw = run({ tool_name: 'Bash', tool_input: { command: cmd } });
    const parsed = JSON.parse(raw);
    const decision = (parsed.hookSpecificOutput || parsed).permissionDecision;
    assert.equal(decision, 'deny', 'auto-promoted gate must deny the originating command');
  } finally {
    if (prevRateLimit === undefined) delete process.env.THUMBGATE_NO_RATE_LIMIT;
    else process.env.THUMBGATE_NO_RATE_LIMIT = prevRateLimit;
  }
});

test('extractExecutableAction: prefers toolInput.command over prose context', () => {
  const { extractExecutableAction } = require('../scripts/auto-promote-gates');
  const action = extractExecutableAction({
    context: 'agent broke the deploy again',
    toolInput: { command: 'kubectl delete deploy checkout-api -n prod' },
  });
  assert.equal(action, 'kubectl delete deploy checkout-api -n prod');
});

test('extractExecutableAction: rejects pure prose', () => {
  const { extractExecutableAction } = require('../scripts/auto-promote-gates');
  assert.equal(extractExecutableAction({ context: 'agent broke deploy' }), null);
});

test('extractExecutableAction: rejects always-approve / without-human-review narration', () => {
  const { extractExecutableAction } = require('../scripts/auto-promote-gates');
  assert.equal(
    extractExecutableAction({
      context: 'operator auto-sent hiring package without human review via Gmail',
    }),
    null,
  );
  assert.equal(
    extractExecutableAction({
      context: 'assistant always-approve path for messages/send',
    }),
    null,
  );
  assert.equal(
    extractExecutableAction({
      context: 'Codex (claude, always-approve) emailed the panel',
    }),
    null,
  );
  assert.equal(
    extractExecutableAction({
      context: 'thumbs-down on the last Gmail send',
    }),
    null,
  );
});

test('extractExecutableAction: accepts known CLI prefixes', () => {
  const { extractExecutableAction } = require('../scripts/auto-promote-gates');
  assert.equal(
    extractExecutableAction({ context: 'kubectl get pods -n prod' }),
    'kubectl get pods -n prod',
  );
  assert.equal(
    extractExecutableAction({ context: 'npm run test:gates -- --test-name-pattern=outbound' }),
    'npm run test:gates -- --test-name-pattern=outbound',
  );
});

test('promote: tag-only groups without executable actions do not hard-block a single latest command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tag-only-'));
  const logPath = path.join(dir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = dir;

  // Three different commands sharing the same tags — must NOT block only the latest
  // using a count of 3 from unrelated tag co-occurrence.
  const rows = [
    { context: 'kubectl get pods -n staging', tags: ['entity:Customer', 'entity:Funnel'] },
    { context: 'kubectl logs deploy/web -n staging', tags: ['entity:Customer', 'entity:Funnel'] },
    { context: 'kubectl delete deploy checkout-api -n prod', tags: ['entity:Customer', 'entity:Funnel'] },
  ].map((r) => JSON.stringify({
    signal: 'negative',
    feedback: 'down',
    tags: r.tags,
    context: r.context,
    timestamp: new Date().toISOString(),
  }));
  fs.writeFileSync(logPath, rows.join('\n') + '\n');

  const result = promote(logPath, { skipRegression: true });
  // Each command appears once → below BLOCK_THRESHOLD; may warn at WARN_THRESHOLD=1
  // but must not create a block for delete using a tag count of 3.
  const deleteGate = (result.data.gates || []).find((g) => (g.pattern || '').includes('delete deploy'));
  if (deleteGate) {
    assert.notEqual(deleteGate.action, 'block', 'single-command delete must not hard-block from tag co-counts');
    assert.equal(deleteGate.occurrences, 1);
  }
});

// -- AGENT-259: force-promote must not store inert prose ----------------

test('forcePromote: refuses pure prose with no matchable surface', () => {
  const tmpDir = makeTmpDir();
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  const { forcePromote: fp } = require('../scripts/auto-promote-gates');
  assert.throws(
    () => fp('the agent wrote a confusing summary of the dashboard'),
    /refused|prose|matchable/i,
  );
  delete process.env.THUMBGATE_FEEDBACK_DIR;
});

test('forcePromote: email-send prose becomes a matchable surface pattern', () => {
  const tmpDir = makeTmpDir();
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  // Reload module path resolution via getAutoGatesPath env
  const mod = require('../scripts/auto-promote-gates');
  const result = mod.forcePromote(
    'Agent (grok, always-approve) auto-sent Igor District Cyber email via Gmail API messages/send without human review',
    'block',
  );
  assert.ok(result.pattern, 'pattern set');
  assert.ok(result.surfaceDerived, 'surface-derived flag');
  assert.match(result.pattern, /messages\\\/send|send\[_-]\?\(message/);
  // Pattern must match a real Gmail send tool name
  assert.ok(new RegExp(result.pattern).test('mcp__claude_ai_Gmail__send_message'));
  assert.ok(new RegExp(result.pattern).test('curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send'));
  // And must NOT be inert prose
  assert.ok(!mod.isInertProsePattern(result.pattern));
  delete process.env.THUMBGATE_FEEDBACK_DIR;
});

test('isInertProsePattern: flags English sentences, allows surface regex', () => {
  const { isInertProsePattern, contextToPattern, deriveSurfacePattern } = require('../scripts/auto-promote-gates');
  const prose = contextToPattern(
    'Agent gave an inaccurate, unverified explanation of ThumbGate positive feedback architecture instead of reading source',
  );
  assert.ok(isInertProsePattern(prose));
  const surface = deriveSurfacePattern('agent emailed hiring panel via gmail messages/send');
  assert.ok(surface);
  assert.ok(!isInertProsePattern(surface));
});

test('deriveSurfacePattern: null for unrelated prose', () => {
  const { deriveSurfacePattern } = require('../scripts/auto-promote-gates');
  assert.equal(deriveSurfacePattern('dashboard chart colors looked wrong'), null);
});

test('promote: a self-tuned warn gate is not re-blocked by the feedback it was already tuned on', (t) => {
  const tmpDir = makeTmpDir();
  const logPath = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const cmd = 'npm publish --tag tuned-gate';
  for (let i = 0; i < BLOCK_THRESHOLD; i++) appendJSONL(logPath, makeNegativeEntry(['execution-gap'], cmd, i));
  promote(logPath);
  const { applyVerdicts } = require('../scripts/self-improve');
  const before = loadAutoGates();
  const gate = before.gates.find((g) => (g.pattern || '').includes('tuned-gate'));
  assert.strictEqual(gate.action, 'block');
  const { data: tuned } = applyVerdicts(before, [{ gateId: gate.id, verdict: 'loosen', to: 'warn', reason: 'overridden' }]);
  saveAutoGates(tuned);

  const again = promote(logPath);
  assert.ok(again.promotions.some((p) => p.type === 'upgrade-held-by-self-tune'));
  assert.strictEqual(loadAutoGates().gates.find((g) => g.id === gate.id).action, 'warn');

  appendJSONL(logPath, makeNegativeEntry(['execution-gap'], cmd, BLOCK_THRESHOLD));
  promote(logPath);
  assert.strictEqual(loadAutoGates().gates.find((g) => g.id === gate.id).action, 'block', 'a newer thumbs-down re-earns the block');
});
