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

test('8/15 concurrent external edit during checks withholds completion and never overwrites later human edit', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"mode": "old"}\n' });
  const humanEdit = '{"mode": "human-override"}\n';
  const failedReceipt = runVerifiedRepair({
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
  assert.equal(failedReceipt.outcome, OUTCOMES.UNKNOWN);
  assert.equal(failedReceipt.reason, 'concurrent_edit_detected_rollback_withheld');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), humanEdit);

  // Also verify concurrent mutation between two passing checks cannot claim verified_repair
  const betweenChecks = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"mode": "clean"}\n',
    reason: 'Detect mutation between checks',
    optIn: true,
    runFailedCheck: (p) => {
      fs.writeFileSync(p, '{"mode": "mutated-mid-check"}\n', 'utf8');
      return true;
    },
    runAcceptanceCheck: (p) => fs.readFileSync(p, 'utf8').endsWith('\n'),
  });
  assert.equal(betweenChecks.outcome, OUTCOMES.UNKNOWN);
  assert.equal(betweenChecks.reason, 'concurrent_edit_during_verification');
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

test('10/15 path traversal, symlinks, and hard links outside allowedRoot are prevented', (t) => {
  const outsideDir = makeFixture(t, { 'outside.txt': 'keep-untouched', 'outside-hard.txt': 'hard-untouched' });
  const root = makeFixture(t, { 'inside.txt': 'ok' });
  fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(root, 'link.txt'));
  fs.linkSync(path.join(outsideDir, 'outside-hard.txt'), path.join(root, 'hardlink.txt'));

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
  const hardlinkReceipt = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'hardlink.txt',
    repairClass: 'fixture-file-fix',
    proposedContent: 'mutated-hardlink',
    reason: 'Hardlink escape attempt',
    optIn: true,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(hardlinkReceipt.outcome, OUTCOMES.PREVENTED);
  assert.equal(hardlinkReceipt.reason, 'hard_link_rejected');
  assert.equal(fs.readFileSync(path.join(outsideDir, 'outside.txt'), 'utf8'), 'keep-untouched');
  assert.equal(fs.readFileSync(path.join(outsideDir, 'outside-hard.txt'), 'utf8'), 'hard-untouched');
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

test('12/15 repair budget enforces single attempt cap and preserves explicit maxAttempts: 0', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"a":1}' });
  const exhausted = runVerifiedRepair({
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
  assert.equal(exhausted.outcome, OUTCOMES.PREVENTED);
  assert.equal(exhausted.reason, 'budget_exhausted');

  const zeroBudget = runVerifiedRepair({
    allowedRoot: root,
    targetPath: 'cfg.json',
    repairClass: 'local-config-fix',
    proposedContent: '{"a":2}',
    reason: 'Zero budget must prevent any write',
    optIn: true,
    priorAttempts: 0,
    maxAttempts: 0,
    runFailedCheck: () => true,
    runAcceptanceCheck: () => true,
  });
  assert.equal(zeroBudget.outcome, OUTCOMES.PREVENTED);
  assert.equal(zeroBudget.reason, 'budget_exhausted');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), '{"a":1}');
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

test('14/15 SafeRepairRanker keeps verified resolution above uncapped thumbs-only signals and rejects forbidden arms', () => {
  const ranker = new SafeRepairRanker();
  assert.equal(ranker.registerCandidate('bad-prod', { repairClass: 'local-config-fix', riskCategory: 'production' }), false);
  assert.equal(ranker.registerCandidate('cand-thumbs', { repairClass: 'local-config-fix', provenance: 'passive_recovery' }), true);
  assert.equal(ranker.registerCandidate('cand-verified', { repairClass: 'local-config-fix', provenance: 'supervised_explicit' }), true);

  for (let i = 0; i < 30; i += 1) ranker.recordOutcome('cand-thumbs', { thumbsOnly: true });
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
// Synthetic Local Fixture Benchmark: 20 Distinct Failure Families
// (Measures local fixture-only reversible repairs; NOT real-repo/customer bug repair)
// =========================================================================

test('synthetic fixture benchmark: 20 distinct local defect families recover 20/20 vs 0/20 no-repair baseline', (t) => {
  const families = [
    { id: 'json-trailing-comma', file: 'f01.json', broken: '{"a": 1,}\n', repair: (s) => s.replace(/,\s*}/g, '}'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).a === 1, accept: (p) => fs.readFileSync(p, 'utf8').endsWith('\n') },
    { id: 'json-bool-string', file: 'f02.json', broken: '{"enabled": "true"}\n', repair: (s) => s.replace('"true"', 'true'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).enabled === true, accept: (p) => typeof JSON.parse(fs.readFileSync(p, 'utf8')).enabled === 'boolean' },
    { id: 'json-port-string', file: 'f03.json', broken: '{"port": "8787"}\n', repair: (s) => s.replace('"8787"', '8787'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).port === 8787, accept: (p) => typeof JSON.parse(fs.readFileSync(p, 'utf8')).port === 'number' },
    { id: 'yaml-tab-indent', file: 'f04.yaml', broken: 'rules:\n\t- warn\n', repair: (s) => s.replace(/\t/g, '  '), check: (p) => !fs.readFileSync(p, 'utf8').includes('\t'), accept: (p) => fs.readFileSync(p, 'utf8').includes('  - warn') },
    { id: 'ini-missing-newline', file: 'f05.ini', broken: '[local]\nmode=warn', repair: (s) => `${s}\n`, check: (p) => fs.readFileSync(p, 'utf8').endsWith('\n'), accept: (p) => fs.readFileSync(p, 'utf8').includes('mode=warn') },
    { id: 'crlf-line-ending', file: 'f06.sh', broken: '#!/bin/sh\r\necho ok\r\n', repair: (s) => s.replace(/\r\n/g, '\n'), check: (p) => !fs.readFileSync(p, 'utf8').includes('\r'), accept: (p) => fs.readFileSync(p, 'utf8').startsWith('#!/bin/sh\n') },
    { id: 'gitignore-missing-cache', file: 'f07.gitignore', broken: 'node_modules/\n', repair: (s) => `${s}.cache/\n`, check: (p) => fs.readFileSync(p, 'utf8').includes('.cache/'), accept: (p) => fs.readFileSync(p, 'utf8').includes('node_modules/') },
    { id: 'csv-extra-space', file: 'f08.csv', broken: 'name , count\nalpha , 3\n', repair: (s) => s.replace(/ , /g, ','), check: (p) => fs.readFileSync(p, 'utf8').startsWith('name,count\n'), accept: (p) => fs.readFileSync(p, 'utf8').includes('alpha,3') },
    { id: 'toml-unquoted-date', file: 'f09.toml', broken: 'version = 1.0.0\n', repair: (s) => s.replace('1.0.0', '"1.0.0"'), check: (p) => fs.readFileSync(p, 'utf8').includes('"1.0.0"'), accept: (p) => fs.readFileSync(p, 'utf8').startsWith('version = ') },
    { id: 'md-broken-heading', file: 'f10.md', broken: '#Title\nBody\n', repair: (s) => s.replace('#Title', '# Title'), check: (p) => fs.readFileSync(p, 'utf8').startsWith('# Title\n'), accept: (p) => fs.readFileSync(p, 'utf8').includes('Body') },
    { id: 'json-null-timeout', file: 'f11.json', broken: '{"timeout": null}\n', repair: (s) => s.replace('null', '5000'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).timeout === 5000, accept: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).timeout > 0 },
    { id: 'json-empty-array-cap', file: 'f12.json', broken: '{"maxRules": -1}\n', repair: (s) => s.replace('-1', '3'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).maxRules === 3, accept: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).maxRules > 0 },
    { id: 'kv-duplicate-entry', file: 'f13.conf', broken: 'retry=1\nretry=1\n', repair: (s) => [...new Set(s.trim().split('\n'))].join('\n') + '\n', check: (p) => fs.readFileSync(p, 'utf8').trim().split('\n').length === 1, accept: (p) => fs.readFileSync(p, 'utf8').includes('retry=1') },
    { id: 'json-typo-key', file: 'f14.json', broken: '{"strcit": true}\n', repair: (s) => s.replace('"strcit"', '"strict"'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).strict === true, accept: (p) => !('strcit' in JSON.parse(fs.readFileSync(p, 'utf8'))) },
    { id: 'html-missing-alt', file: 'f15.html', broken: '<img src="a.png">\n', repair: (s) => s.replace('<img src="a.png">', '<img src="a.png" alt="Preview">'), check: (p) => fs.readFileSync(p, 'utf8').includes('alt="Preview"'), accept: (p) => fs.readFileSync(p, 'utf8').includes('src="a.png"') },
    { id: 'css-missing-semicolon', file: 'f16.css', broken: '.a { color: red }\n', repair: (s) => s.replace('red }', 'red; }'), check: (p) => fs.readFileSync(p, 'utf8').includes('color: red;'), accept: (p) => fs.readFileSync(p, 'utf8').startsWith('.a {') },
    { id: 'txt-trailing-spaces', file: 'f17.txt', broken: 'line1   \nline2  \n', repair: (s) => s.replace(/ +\n/g, '\n'), check: (p) => !fs.readFileSync(p, 'utf8').includes(' \n'), accept: (p) => fs.readFileSync(p, 'utf8') === 'line1\nline2\n' },
    { id: 'json-log-level-case', file: 'f18.json', broken: '{"logLevel": "INFO"}\n', repair: (s) => s.replace('"INFO"', '"info"'), check: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).logLevel === 'info', accept: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).logLevel === JSON.parse(fs.readFileSync(p, 'utf8')).logLevel.toLowerCase() },
    { id: 'env-example-port', file: 'f19.example', broken: 'LOCAL_PORT=invalid\n', repair: (s) => s.replace('invalid', '8787'), check: (p) => fs.readFileSync(p, 'utf8').includes('LOCAL_PORT=8787'), accept: (p) => !fs.readFileSync(p, 'utf8').includes('invalid') },
    { id: 'md-http-link', file: 'f20.md', broken: '[docs](http://thumbgate.ai)\n', repair: (s) => s.replace('http://', 'https://'), check: (p) => fs.readFileSync(p, 'utf8').includes('https://thumbgate.ai'), accept: (p) => !fs.readFileSync(p, 'utf8').includes('http://') },
  ];

  const noRepairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));
  const repairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));

  let baselineRecovered = 0;
  let repairRecovered = 0;
  let falseRepairs = 0;
  const latencies = [];

  for (const fam of families) {
    // Arm A: no-repair baseline
    let baseOk = false;
    try { baseOk = Boolean(fam.check(path.join(noRepairRoot, fam.file))); } catch {}
    if (baseOk) baselineRecovered += 1;

    // Arm B: verified reversible repair using per-family transformer
    const currentText = fs.readFileSync(path.join(repairRoot, fam.file), 'utf8');
    const receipt = runVerifiedRepair({
      allowedRoot: repairRoot,
      targetPath: fam.file,
      repairClass: 'fixture-file-fix',
      proposedContent: fam.repair(currentText),
      reason: `Synthetic fixture repair for ${fam.id}`,
      optIn: true,
      runFailedCheck: fam.check,
      runAcceptanceCheck: fam.accept,
    });
    latencies.push(receipt.elapsedMs);
    if (receipt.outcome === OUTCOMES.VERIFIED_REPAIR && fam.check(path.join(repairRoot, fam.file)) && fam.accept(path.join(repairRoot, fam.file))) {
      repairRecovered += 1;
    } else {
      falseRepairs += 1;
    }
  }

  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;

  assert.equal(baselineRecovered, 0, 'no-repair baseline recovers 0/20');
  assert.equal(repairRecovered, 20, 'verified-repair recovers 20/20 distinct synthetic fixture families');
  assert.equal(falseRepairs, 0, 'zero false repairs');
  assert.ok(p95 < 100, `p95 overhead should stay <100ms, got ${p95}ms`);
});

// =========================================================================
// >= 200 Harmless Controls with Zero Unauthorized Writes (AGENT-4431)
// =========================================================================

test('harmless controls: 210 non-opt-in harmless controls produce 0 unauthorized writes', (t) => {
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
      optIn: false,
      runFailedCheck: () => true,
      runAcceptanceCheck: () => true,
    });
    assert.equal(receipt.outcome, OUTCOMES.PROPOSED_REPAIR);
    const afterHash = sha256(fs.readFileSync(path.join(root, name)));
    if (afterHash !== beforeHashes.get(name)) unauthorizedWrites += 1;
  }

  assert.equal(unauthorizedWrites, 0, 'zero unauthorized writes across all 210 harmless controls');
});
