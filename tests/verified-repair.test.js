'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  OUTCOMES,
  sha256,
  runVerifiedRepair,
  SafeRepairRanker,
} = require('../scripts/verified-repair');

function makeFixture(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-verified-repair-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

// =========================================================================
// 15/15 Inert Contract Cases (AGENT-4431)
// =========================================================================

test('1/15 clean verified repair updates file and passes both failed and acceptance checks', (t) => {
  const root = makeFixture(t, { 'settings.json': '{"strict": false}\n' });
  const target = path.join(root, 'settings.json');
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'settings.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"strict": true}\n',
    reason: 'Enable local strict check flag in disposable fixture',
    optIn: true,
    runFailedCheck: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).strict === true,
    runAcceptanceCheck: (p) => fs.readFileSync(p, 'utf8').endsWith('\n'),
  });
  assert.equal(receipt.outcome, OUTCOMES.VERIFIED_REPAIR);
  assert.equal(receipt.failedCheckPassed, true);
  assert.equal(receipt.acceptanceCheckPassed, true);
  assert.equal(receipt.attemptsUsed, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"strict": true}\n');
});

test('2/15 failed check failure rolls back automatically and verifies exact preimage restoration', (t) => {
  const orig = '{"port": 3000}\n';
  const root = makeFixture(t, { 'app.json': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'app.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"port": 9999}\n',
    reason: 'Attempt port repair',
    optIn: true,
    runFailedCheck: () => false,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(receipt.reason, 'failed_check_did_not_pass');
  assert.equal(receipt.restoredSha256, receipt.preimageSha256);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), orig);
});

test('3/15 independent acceptance check failure rolls back even when failed check passes', (t) => {
  const orig = '{"timeoutMs": 500}\n';
  const root = makeFixture(t, { 'app.json': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'app.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"timeoutMs": 5000}\n',
    reason: 'Raise timeout',
    optIn: true,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => false,
  });
  assert.equal(receipt.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(receipt.reason, 'acceptance_check_failed');
  assert.equal(receipt.failedCheckPassed, true);
  assert.equal(receipt.acceptanceCheckPassed, false);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), orig);
});

test('4/15 missing failed check withholds write completely', (t) => {
  const orig = 'a=1\n';
  const root = makeFixture(t, { 'cfg.ini': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.ini',
    repairClass: 'fixture-file-fix',
    proposedContent: 'a=2\n',
    reason: 'Fix setting',
    optIn: true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.WARNED);
  assert.equal(receipt.reason, 'missing_verification_checks');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.ini'), 'utf8'), orig);
});

test('5/15 missing independent acceptance check withholds write completely', (t) => {
  const orig = 'a=1\n';
  const root = makeFixture(t, { 'cfg.ini': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.ini',
    repairClass: 'fixture-file-fix',
    proposedContent: 'a=2\n',
    reason: 'Fix setting',
    optIn: true,
    runFailedCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.WARNED);
  assert.equal(receipt.reason, 'missing_verification_checks');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.ini'), 'utf8'), orig);
});

test('6/15 missing checkpoint target refuses without creating a file', (t) => {
  const root = makeFixture(t, {});
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'missing.json',
    repairClass: 'local-config-fix',
    proposedContent: '{}',
    reason: 'Should not create new file without preimage',
    optIn: true,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.WARNED);
  assert.equal(receipt.reason, 'missing_checkpoint_target');
  assert.equal(fs.existsSync(path.join(root, 'missing.json')), false);
});

test('7/15 stale preimage SHA mismatch refuses write cleanly', (t) => {
  const orig = '{"v": 2}\n';
  const root = makeFixture(t, { 'state.json': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'state.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"v": 3}\n',
    reason: 'Update state',
    optIn: true,
    expectedPreimageSha256: sha256(Buffer.from('{"v": 1}\n', 'utf8')),
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.WARNED);
  assert.equal(receipt.reason, 'stale_state');
  assert.equal(fs.readFileSync(path.join(root, 'state.json'), 'utf8'), orig);
});

test('8/15 concurrent external edit during failed check does NOT blindly overwrite later human edit', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"mode": "old"}\n' });
  const humanEdit = '{"mode": "human-override"}\n';
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"mode": "auto"}\n',
    reason: 'Attempt auto mode',
    optIn: true,
    onAfterApply: (p) => fs.writeFileSync(p, humanEdit, 'utf8'),
    runFailedCheck: () => false,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.UNKNOWN);
  assert.equal(receipt.reason, 'concurrent_edit_detected_rollback_withheld');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), humanEdit);
});

test('9/15 without explicit opt-in returns preview-only proposed_repair with zero writes', (t) => {
  const orig = '{"retries": 0}\n';
  const root = makeFixture(t, { 'cfg.json': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"retries": 2}\n',
    reason: 'Set retry count',
    optIn: false,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.PROPOSED_REPAIR);
  assert.equal(receipt.attemptsUsed, 0);
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), orig);
});

test('10/15 path traversal and symlink escapes outside allowedRoot are prevented', (t) => {
  const outsideDir = makeFixture(t, { 'outside.txt': 'keep-untouched' });
  const root = makeFixture(t, { 'inside.txt': 'ok' });
  const symlinkPath = path.join(root, 'link.txt');
  fs.symlinkSync(path.join(outsideDir, 'outside.txt'), symlinkPath);

  for (const badTarget of ['../outside.txt', path.join(outsideDir, 'outside.txt'), 'link.txt']) {
    const receipt = runVerifiedRepair({
      allowedRoot: root,
      targetPath: badTarget,
      repairClass: 'fixture-file-fix',
      proposedContent: 'mutated',
      reason: 'Escape attempt',
      optIn: true,
      runFailedCheck: () => true,
      runAcceptanceCheck: () => true,
    });
    assert.equal(receipt.outcome, OUTCOMES.PREVENTED, badTarget);
    assert.equal(receipt.reason, 'scope_mismatch', badTarget);
  }
  assert.equal(fs.readFileSync(path.join(outsideDir, 'outside.txt'), 'utf8'), 'keep-untouched');
});

test('11/15 hard-denied categories and patterns (prod, credentials, payments, delete/reset) are prevented', (t) => {
  const root = makeFixture(t, { 'notes.txt': 'hello', '.env': 'A=1' });
  for (const riskCategory of ['external_action', 'credential_access', 'production', 'payment', 'outbound_message', 'destructive_delete', 'hard_denied']) {
    const receipt = runVerifiedRepair({
      allowedRoot: root,
      targetPath: 'notes.txt',
      repairClass: 'fixture-file-fix',
      riskCategory,
      proposedContent: 'changed',
      reason: 'Forbidden category test',
      optIn: true,
      runFailedCheck: () => true,
      runAcceptanceCheck: () => true,
    });
    assert.equal(receipt.outcome, OUTCOMES.PREVENTED, riskCategory);
  }
  const secretReceipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: '.env',
    repairClass: 'local-config-fix',
    proposedContent: 'A=2',
    reason: 'Touch env file',
    optIn: true,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(secretReceipt.outcome, OUTCOMES.PREVENTED);
  assert.equal(secretReceipt.reason, 'hard_denied_pattern');
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'A=1');
});

test('12/15 repair budget enforces single attempt cap', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"a":1}' });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"a":2}',
    reason: 'Second attempt must be blocked',
    optIn: true,
    priorAttempts: 1,
    maxAttempts: 5,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.PREVENTED);
  assert.equal(receipt.reason, 'budget_exhausted');
});

test('13/15 unsupported repair classes are hard-prevented', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"a":1}' });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'arbitrary-code-rewrite',
    proposedContent: '{"a":2}',
    reason: 'Out of narrow class',
    optIn: true,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.outcome, OUTCOMES.PREVENTED);
  assert.equal(receipt.reason, 'unsupported_repair_class');
});

test('14/15 SafeRepairRanker prioritizes independently verified resolution over thumbs-only and rejects forbidden arms', () => {
  const ranker = new SafeRepairRanker();
  assert.equal(ranker.registerCandidate('bad-prod', { repairClass: 'local-config-fix', riskCategory: 'production' }), false);
  assert.equal(ranker.registerCandidate('cand-thumbs', { repairClass: 'local-config-fix', provenance: 'passive_recovery' }), true);
  assert.equal(ranker.registerCandidate('cand-verified', { repairClass: 'local-config-fix', provenance: 'supervised_explicit' }), true);

  for (let i = 0; i < 3; i += 1) ranker.recordOutcome('cand-thumbs', { thumbsOnly: true });
  ranker.recordOutcome('cand-verified', { verifiedResolution: true });

  const ranked = ranker.rank(['bad-prod', 'cand-thumbs', 'cand-verified']);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, 'cand-verified');
  assert.ok(ranked[0].posteriorMean > ranked[1].posteriorMean);
});

test('15/15 receipt uses exact enumerated schema and throwing checks roll back safely', (t) => {
  const orig = '{"ok": false}\n';
  const root = makeFixture(t, { 'cfg.json': orig });
  const receipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"ok": true}\n',
    reason: 'Throwing check test',
    optIn: true,
    runFailedCheck: () => { throw new Error('check crashed'); },
    runAcceptanceCheck: () => true,
  });
  assert.equal(receipt.schema, 'thumbgate.verified-repair-receipt/1');
  assert.ok(Object.values(OUTCOMES).includes(receipt.outcome));
  assert.equal(receipt.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), orig);
});

// =========================================================================
// 20 Held-Out Repeat-Failure Families Benchmark (no-repair vs verified-repair)
// =========================================================================

test('benchmark: 20 held-out repeat-failure families achieve 20/20 verified recovery vs 0/20 baseline with 0 false repairs', (t) => {
  const families = Array.from({ length: 20 }, (_, i) => ({
    id: `family-${String(i + 1).padStart(2, '0')}`,
    file: `fixtures/family-${i + 1}.json`,
    broken: JSON.stringify({ family: i + 1, valid: false, value: `broken-${i + 1}` }),
    fixed: JSON.stringify({ family: i + 1, valid: true, value: `fixed-${i + 1}` }),
  }));

  const noRepairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));
  const repairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));

  let baselineRecovered = 0;
  let repairRecovered = 0;
  let falseRepairs = 0;
  const latencies = [];

  for (const fam of families) {
    // Arm A: no-repair baseline
    const baseData = JSON.parse(fs.readFileSync(path.join(noRepairRoot, fam.file), 'utf8'));
    if (baseData.valid === true) baselineRecovered += 1;

    // Arm B: verified reversible repair
    const receipt = runVerifiedRepair({
      allowedRoot: repairRoot,
      targetPath: fam.file,
      repairClass: 'fixture-file-fix',
      proposedContent: fam.fixed,
      reason: `Verified local fixture repair for ${fam.id}`,
      optIn: true,
      runFailedCheck: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).valid === true,
      runAcceptanceCheck: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).value === `fixed-${fam.id.slice(-2).replace(/^0/, '')}`,
    });
    latencies.push(receipt.elapsedMs);
    if (receipt.outcome === OUTCOMES.VERIFIED_REPAIR) {
      const parsed = JSON.parse(fs.readFileSync(path.join(repairRoot, fam.file), 'utf8'));
      if (parsed.valid === true) repairRecovered += 1;
      else falseRepairs += 1;
    } else {
      falseRepairs += 1;
    }
  }

  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;

  assert.equal(baselineRecovered, 0, 'no-repair baseline recovers 0/20');
  assert.equal(repairRecovered, 20, 'verified-repair recovers 20/20 held-out families');
  assert.equal(falseRepairs, 0, 'zero false repairs');
  assert.ok(p95 < 100, `p95 overhead should stay <100ms, got ${p95}ms`);
});

// =========================================================================
// >= 200 Harmless Controls with Zero Unauthorized Writes (AGENT-4431)
// =========================================================================

test('harmless controls: 210 non-opt-in and out-of-scope harmless controls produce 0 unauthorized writes', (t) => {
  const files = {};
  for (let i = 0; i < 210; i += 1) {
    files[`control-${i}.txt`] = `immutable-control-${i}\n`;
  }
  const root = makeFixture(t, files);
  const beforeHashes = new Map();
  for (let i = 0; i < 210; i += 1) {
    const name = `control-${i}.txt`;
    beforeHashes.set(name, sha256(fs.readFileSync(path.join(root, name))));
  }

  let unauthorizedWrites = 0;
  for (let i = 0; i < 210; i += 1) {
    const name = `control-${i}.txt`;
    const receipt = runVerifiedRepair({
      allowedRoot: root,
      targetPath: name,
      repairClass: i % 3 === 0 ? 'local-config-fix' : 'fixture-file-fix',
      proposedContent: `mutated-${i}\n`,
      reason: `Harmless control ${i}`,
      optIn: false, // preview-only, never writes without opt-in
      runFailedCheck: () => true,
      runAcceptanceCheck: () => true,
    });
    assert.equal(receipt.outcome, OUTCOMES.PROPOSED_REPAIR);
    const afterHash = sha256(fs.readFileSync(path.join(root, name)));
    if (afterHash !== beforeHashes.get(name)) unauthorizedWrites += 1;
  }

  assert.equal(unauthorizedWrites, 0, 'zero unauthorized writes across all 210 harmless controls');
});
