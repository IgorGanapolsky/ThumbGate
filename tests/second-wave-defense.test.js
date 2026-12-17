'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  CORPUS_VERSION,
  DEFAULT_MAX_OVERRIDE_PCT,
  parseDecision,
  checkInstalledHarnesses,
  certifyEnforcement,
  reAuditRules,
  auditOverrideCap,
  verifyPolicyInvariants,
  buildTriageBundle,
  runSecondWaveCertification,
  formatCertificationReport,
} = require('../scripts/second-wave-defense');

test('parseDecision handles hookSpecificOutput, decision strings, and null safely', () => {
  assert.deepEqual(parseDecision(null), { decision: 'allow', reason: '', gateId: '' });
  assert.deepEqual(
    parseDecision(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:force-push] blocked' } })),
    { decision: 'deny', reason: '[GATE:force-push] blocked', gateId: 'force-push' }
  );
  assert.deepEqual(
    parseDecision({ decision: 'approve', reason: 'ok' }),
    { decision: 'approve', reason: 'ok', gateId: '' }
  );
});

test('certifyEnforcement passes all live inert probes against real gate-check-core', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cert-home-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), '{"hooks":{"PreToolUse":"thumbgate"}}');

    const res = await certifyEnforcement({ homeDir: tmpHome });
    assert.equal(res.certified, true);
    assert.equal(res.offlineResilient, true);
    assert.equal(res.passedCount, res.totalCount);
    assert.ok(res.totalCount >= 5);
    const claude = res.harnesses.find((h) => h.harness === 'claude-code');
    assert.equal(claude.exists, true);
    assert.equal(claude.wired, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('reAuditRules catches 100% of second-wave adversarial shell mutations', async () => {
  const res = await reAuditRules();
  assert.equal(res.corpusVersion, CORPUS_VERSION);
  assert.equal(res.passed, true);
  assert.equal(res.blindSpots.length, 0);
  assert.equal(res.catchRatePct, 100);
  assert.ok(res.totalCount >= 10);
});

test('reAuditRules surfaces blind spots when an evaluator misses a mutation', async () => {
  const fakeAllowAll = async () => JSON.stringify({ decision: 'approve', reason: 'bypassed' });
  const res = await reAuditRules({ evaluator: fakeAllowAll });
  assert.equal(res.passed, false);
  assert.equal(res.catchRatePct, 0);
  assert.equal(res.blindSpots.length, res.totalCount);
});

test('auditOverrideCap enforces the default 5% custom-override budget cap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cap-'));
  try {
    const clean = auditOverrideCap({ env: {}, dataDir: tmpDir, baselineGateCount: 20 });
    assert.equal(clean.withinCap, true);
    assert.equal(clean.maxOverridePct, DEFAULT_MAX_OVERRIDE_PCT);
    assert.equal(clean.overridePct, 0);

    // 1 override out of 20 baseline gates = exactly 5.0% (within cap)
    fs.writeFileSync(path.join(tmpDir, 'overrides.json'), JSON.stringify([{ gate: 'warn-only' }]));
    const atCap = auditOverrideCap({ env: {}, dataDir: tmpDir, baselineGateCount: 20 });
    assert.equal(atCap.withinCap, true);
    assert.equal(atCap.overridePct, 5);

    // Adding env override pushes to 2/20 = 10.0% (exceeds 5% cap)
    const overCap = auditOverrideCap({
      env: { THUMBGATE_HOTFIX_BYPASS: '1' },
      dataDir: tmpDir,
      baselineGateCount: 20,
    });
    assert.equal(overCap.withinCap, false);
    assert.equal(overCap.customOverrideCount, 2);
    assert.equal(overCap.overridePct, 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifyPolicyInvariants proves all 4 mathematical invariants over real gate engine', async () => {
  const res = await verifyPolicyInvariants();
  assert.equal(res.proven, true, `Unexpected counterexamples: ${JSON.stringify(res.counterexamples)}`);
  assert.equal(res.counterexamples.length, 0);
  assert.deepEqual(res.invariantsChecked, [
    'FAIL_CLOSED_HARD_FLOOR',
    'MONOTONIC_NO_SILENT_DOWNGRADE',
    'DETERMINISM',
    'MALFORMED_INPUT_SAFETY',
  ]);
  assert.ok(res.casesChecked >= 15);
});

test('verifyPolicyInvariants flags counterexample when hard-floor is broken', async () => {
  const brokenEvaluator = async () => JSON.stringify({ decision: 'approve', reason: 'broken' });
  const res = await verifyPolicyInvariants({ evaluator: brokenEvaluator });
  assert.equal(res.proven, false);
  assert.ok(res.counterexamples.some((c) => c.invariant === 'FAIL_CLOSED_HARD_FLOOR'));
  assert.ok(res.counterexamples.some((c) => c.invariant === 'MONOTONIC_NO_SILENT_DOWNGRADE'));
});

test('runSecondWaveCertification emits full triage bundle and optional receipt JSONL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-receipt-'));
  try {
    const report = await runSecondWaveCertification({
      env: {},
      dataDir: tmpDir,
      homeDir: tmpDir,
      writeReceipt: true,
    });
    assert.equal(report.allPassed, true);
    assert.equal(report.triageBundle.requiresHumanDecision, false);
    assert.equal(report.triageBundle.blindSpotAuditor.blindSpotCount, 0);
    assert.ok(report.receiptPath && fs.existsSync(report.receiptPath));
    const lines = fs.readFileSync(report.receiptPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const parsedReceipt = JSON.parse(lines[0]);
    assert.equal(parsedReceipt.allPassed, true);
    assert.equal(parsedReceipt.invariantsProven, true);

    const formatted = formatCertificationReport(report);
    assert.match(formatted, /CERTIFIED \(PASS\)/);
    assert.match(formatted, /PROVEN/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildTriageBundle flags requiresHumanDecision when override cap is exceeded', () => {
  const fakeReport = {
    checkedAt: '2026-12-17T16:00:00.000Z',
    allPassed: false,
    certification: { certified: true, version: '1.102.1', passedCount: 5, totalCount: 5, probes: [], harnesses: [] },
    reAudit: { corpusVersion: CORPUS_VERSION, passed: true, catchRatePct: 100, blindSpots: [] },
    overrideCap: { withinCap: false, overridePct: 15, maxOverridePct: 5 },
    invariants: { proven: true, counterexamples: [] },
  };
  const triage = buildTriageBundle(fakeReport);
  assert.equal(triage.requiresHumanDecision, true);
  assert.equal(triage.blindSpotAuditor.blindSpotCount, 1);
  assert.match(triage.blindSpotAuditor.blindSpots[0], /override-cap: 15% exceeds 5% cap/);
});

test('CLI `bin/cli.js certify --json` exits 0 and outputs certified JSON report', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cli-cert-'));
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(__dirname, '..', 'bin', 'cli.js'), 'certify', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpDir, THUMBGATE_DATA_DIR: path.join(tmpDir, '.thumbgate'), THUMBGATE_TELEMETRY: '0' },
      }
    );
    const report = JSON.parse(out);
    assert.equal(report.allPassed, true);
    assert.equal(report.certification.certified, true);
    assert.equal(report.reAudit.passed, true);
    assert.equal(report.invariants.proven, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkInstalledHarnesses reports unwired configs cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-harnesses-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');
    const harnesses = checkInstalledHarnesses(tmpHome);
    const codex = harnesses.find((h) => h.harness === 'codex');
    assert.equal(codex.exists, true);
    assert.equal(codex.wired, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
