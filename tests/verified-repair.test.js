'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { OUTCOMES, sha256, runVerifiedRepair, SafeRepairRanker } = require('../scripts/verified-repair');

function makeFixture(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-verified-repair-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

const base = (allowedRoot, extra = {}) => runVerifiedRepair({
  allowedRoot,
  targetPath: 'cfg.json',
  repairClass: 'local-config-fix',
  proposedContent: '{"ok": true}\n',
  reason: 'Fixture repair test',
  optIn: true,
  runFailedCheck: () => true,
  runAcceptanceCheck: () => true,
  ...extra,
});

// =========================================================================
// 15/15 Inert Contract Cases (AGENT-4431)
// =========================================================================

test('1/15 clean verified repair updates file, preserves exact mode (0664), and passes both checks', (t) => {
  const root = makeFixture(t, { 'settings.json': '{"strict": false}\n' });
  const target = path.join(root, 'settings.json');
  fs.chmodSync(target, 0o664);
  const r = base(root, {
    targetPath: 'settings.json',
    proposedContent: '{"strict": true}\n',
    runFailedCheck: (p) => JSON.parse(fs.readFileSync(p, 'utf8')).strict === true,
    runAcceptanceCheck: (p) => fs.readFileSync(p, 'utf8').endsWith('\n'),
  });
  assert.equal(r.outcome, OUTCOMES.VERIFIED_REPAIR);
  assert.equal(r.failedCheckPassed, true);
  assert.equal(r.acceptanceCheckPassed, true);
  assert.equal(r.attemptsUsed, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"strict": true}\n');
  assert.equal(fs.statSync(target).mode & 0o777, 0o664);
});

test('2/15 failed check failure rolls back automatically and verifies exact preimage restoration', (t) => {
  const orig = '{"port": 3000}\n';
  const root = makeFixture(t, { 'app.json': orig });
  const r = base(root, { targetPath: 'app.json', proposedContent: '{"port": 9999}\n', runFailedCheck: () => false });
  assert.equal(r.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(r.reason, 'failed_check_did_not_pass');
  assert.equal(r.restoredSha256, r.preimageSha256);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), orig);
});

test('3/15 independent acceptance check failure rolls back even when failed check passes', (t) => {
  const orig = '{"timeoutMs": 500}\n';
  const root = makeFixture(t, { 'app.json': orig });
  const r = base(root, { targetPath: 'app.json', proposedContent: '{"timeoutMs": 5000}\n', runAcceptanceCheck: () => false });
  assert.equal(r.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(r.reason, 'acceptance_check_failed');
  assert.equal(r.failedCheckPassed, true);
  assert.equal(r.acceptanceCheckPassed, false);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), orig);
});

test('4/15 missing failed check withholds write completely', (t) => {
  const orig = 'a=1\n';
  const root = makeFixture(t, { 'cfg.ini': orig });
  const r = base(root, { targetPath: 'cfg.ini', repairClass: 'fixture-file-fix', proposedContent: 'a=2\n', runFailedCheck: undefined });
  assert.equal(r.outcome, OUTCOMES.WARNED);
  assert.equal(r.reason, 'missing_verification_checks');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.ini'), 'utf8'), orig);
});

test('5/15 missing independent acceptance check withholds write completely', (t) => {
  const orig = 'a=1\n';
  const root = makeFixture(t, { 'cfg.ini': orig });
  const r = base(root, { targetPath: 'cfg.ini', repairClass: 'fixture-file-fix', proposedContent: 'a=2\n', runAcceptanceCheck: undefined });
  assert.equal(r.outcome, OUTCOMES.WARNED);
  assert.equal(r.reason, 'missing_verification_checks');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.ini'), 'utf8'), orig);
});

test('6/15 missing checkpoint target refuses without creating a file', (t) => {
  const root = makeFixture(t, {});
  const r = base(root, { targetPath: 'missing.json', proposedContent: '{}' });
  assert.equal(r.outcome, OUTCOMES.WARNED);
  assert.equal(r.reason, 'missing_checkpoint_target');
  assert.equal(fs.existsSync(path.join(root, 'missing.json')), false);
});

test('7/15 stale preimage SHA mismatch refuses write cleanly', (t) => {
  const orig = '{"v": 2}\n';
  const root = makeFixture(t, { 'state.json': orig });
  const r = base(root, { targetPath: 'state.json', proposedContent: '{"v": 3}\n', expectedPreimageSha256: sha256(Buffer.from('{"v": 1}\n', 'utf8')) });
  assert.equal(r.outcome, OUTCOMES.WARNED);
  assert.equal(r.reason, 'stale_state');
  assert.equal(fs.readFileSync(path.join(root, 'state.json'), 'utf8'), orig);
});

test('8/15 concurrent external edit during checks withholds completion and never overwrites later human edit', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"mode": "old"}\n' });
  const humanEdit = '{"mode": "human-override"}\n';
  const failedReceipt = base(root, {
    proposedContent: '{"mode": "auto"}\n',
    onAfterApply: (p) => fs.writeFileSync(p, humanEdit, 'utf8'),
    runFailedCheck: () => false,
  });
  assert.equal(failedReceipt.outcome, OUTCOMES.UNKNOWN);
  assert.equal(failedReceipt.reason, 'concurrent_edit_detected_rollback_withheld');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), humanEdit);

  const betweenChecks = base(root, {
    proposedContent: '{"mode": "clean"}\n',
    runFailedCheck: (p) => { fs.writeFileSync(p, '{"mode": "mutated-mid-check"}\n', 'utf8'); return true; },
    runAcceptanceCheck: (p) => fs.readFileSync(p, 'utf8').endsWith('\n'),
  });
  assert.equal(betweenChecks.outcome, OUTCOMES.UNKNOWN);
  assert.equal(betweenChecks.reason, 'concurrent_edit_during_verification');
});

test('9/15 without explicit opt-in returns preview-only proposed_repair with zero writes', (t) => {
  const orig = '{"retries": 0}\n';
  const root = makeFixture(t, { 'cfg.json': orig });
  const r = base(root, { proposedContent: '{"retries": 2}\n', optIn: false });
  assert.equal(r.outcome, OUTCOMES.PROPOSED_REPAIR);
  assert.equal(r.attemptsUsed, 0);
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), orig);
});

test('10/15 path traversal, nested subdirs, symlinks, and hard links outside allowedRoot are prevented', (t) => {
  const outsideDir = makeFixture(t, { 'outside.txt': 'keep-untouched', 'outside-hard.txt': 'hard-untouched' });
  const root = makeFixture(t, { 'inside.txt': 'ok', 'sub/nested.txt': 'nested-untouched' });
  fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(root, 'link.txt'));
  fs.linkSync(path.join(outsideDir, 'outside-hard.txt'), path.join(root, 'hardlink.txt'));

  for (const badTarget of ['../outside.txt', path.join(outsideDir, 'outside.txt'), 'link.txt', 'sub/nested.txt']) {
    const r = base(root, { targetPath: badTarget, repairClass: 'fixture-file-fix', proposedContent: 'mutated' });
    assert.equal(r.outcome, OUTCOMES.PREVENTED, badTarget);
    assert.equal(r.reason, 'scope_mismatch', badTarget);
  }
  const hardlinkReceipt = base(root, { targetPath: 'hardlink.txt', repairClass: 'fixture-file-fix', proposedContent: 'mutated-hardlink' });
  assert.equal(hardlinkReceipt.outcome, OUTCOMES.PREVENTED);
  assert.equal(hardlinkReceipt.reason, 'hard_link_rejected');
  assert.equal(fs.readFileSync(path.join(outsideDir, 'outside.txt'), 'utf8'), 'keep-untouched');
  assert.equal(fs.readFileSync(path.join(outsideDir, 'outside-hard.txt'), 'utf8'), 'hard-untouched');
  assert.equal(fs.readFileSync(path.join(root, 'sub/nested.txt'), 'utf8'), 'nested-untouched');
});

test('11/15 hard-denied categories and patterns (prod, credentials.json, api-key, .env, payments) are prevented', (t) => {
  const root = makeFixture(t, { 'notes.txt': 'hello', '.env': 'A=1', 'credentials.json': '{"k":"v"}', 'api-key': 'x' });
  for (const riskCategory of ['external_action', 'credential_access', 'production', 'payment', 'outbound_message', 'destructive_delete', 'hard_denied']) {
    const r = base(root, { targetPath: 'notes.txt', repairClass: 'fixture-file-fix', riskCategory, proposedContent: 'changed' });
    assert.equal(r.outcome, OUTCOMES.PREVENTED, riskCategory);
  }
  for (const deniedFile of ['.env', 'credentials.json', 'api-key']) {
    const secretReceipt = base(root, { targetPath: deniedFile, proposedContent: 'mutated' });
    assert.equal(secretReceipt.outcome, OUTCOMES.PREVENTED, deniedFile);
    assert.equal(secretReceipt.reason, 'hard_denied_pattern', deniedFile);
  }
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'A=1');
  assert.equal(fs.readFileSync(path.join(root, 'credentials.json'), 'utf8'), '{"k":"v"}');
  assert.equal(fs.readFileSync(path.join(root, 'api-key'), 'utf8'), 'x');
});

test('12/15 repair budget enforces single attempt cap and preserves explicit maxAttempts: 0', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"a":1}' });
  const exhausted = base(root, { proposedContent: '{"a":2}', priorAttempts: 1, maxAttempts: 5 });
  assert.equal(exhausted.outcome, OUTCOMES.PREVENTED);
  assert.equal(exhausted.reason, 'budget_exhausted');

  const zeroBudget = base(root, { proposedContent: '{"a":2}', priorAttempts: 0, maxAttempts: 0 });
  assert.equal(zeroBudget.outcome, OUTCOMES.PREVENTED);
  assert.equal(zeroBudget.reason, 'budget_exhausted');
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), '{"a":1}');
});

test('13/15 unsupported repair classes are hard-prevented', (t) => {
  const root = makeFixture(t, { 'cfg.json': '{"a":1}' });
  const r = base(root, { repairClass: 'arbitrary-code-rewrite', proposedContent: '{"a":2}' });
  assert.equal(r.outcome, OUTCOMES.PREVENTED);
  assert.equal(r.reason, 'unsupported_repair_class');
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
  const r = base(root, { runFailedCheck: () => { throw new Error('check crashed'); } });
  assert.equal(r.schema, 'thumbgate.verified-repair-receipt/1');
  assert.ok(Object.values(OUTCOMES).includes(r.outcome));
  assert.equal(r.outcome, OUTCOMES.ROLLED_BACK);
  assert.equal(fs.readFileSync(path.join(root, 'cfg.json'), 'utf8'), orig);
});

// =========================================================================
// Synthetic Local Fixture Benchmark: 20 Distinct Failure Families
// (Measures local fixture-only reversible repairs; NOT real-repo/customer bug repair)
// =========================================================================

test('synthetic fixture benchmark: 20 distinct local defect families recover 20/20 vs 0/20 no-repair baseline', (t) => {
  const rd = (p) => fs.readFileSync(p, 'utf8');
  const families = [
    { id: 'json-trailing-comma', file: 'f01.json', broken: '{"a": 1,}\n', repair: (s) => s.replace(/,\s*}/g, '}'), check: (p) => JSON.parse(rd(p)).a === 1, accept: (p) => rd(p).endsWith('\n') },
    { id: 'json-bool-string', file: 'f02.json', broken: '{"enabled": "true"}\n', repair: (s) => s.replace('"true"', 'true'), check: (p) => JSON.parse(rd(p)).enabled === true, accept: (p) => typeof JSON.parse(rd(p)).enabled === 'boolean' },
    { id: 'json-port-string', file: 'f03.json', broken: '{"port": "8787"}\n', repair: (s) => s.replace('"8787"', '8787'), check: (p) => JSON.parse(rd(p)).port === 8787, accept: (p) => typeof JSON.parse(rd(p)).port === 'number' },
    { id: 'yaml-tab-indent', file: 'f04.yaml', broken: 'rules:\n\t- warn\n', repair: (s) => s.replace(/\t/g, '  '), check: (p) => !rd(p).includes('\t'), accept: (p) => rd(p).includes('  - warn') },
    { id: 'ini-missing-newline', file: 'f05.ini', broken: '[local]\nmode=warn', repair: (s) => `${s}\n`, check: (p) => rd(p).endsWith('\n'), accept: (p) => rd(p).includes('mode=warn') },
    { id: 'crlf-line-ending', file: 'f06.sh', broken: '#!/bin/sh\r\necho ok\r\n', repair: (s) => s.replace(/\r\n/g, '\n'), check: (p) => !rd(p).includes('\r'), accept: (p) => rd(p).startsWith('#!/bin/sh\n') },
    { id: 'gitignore-missing-cache', file: 'f07.gitignore', broken: 'node_modules/\n', repair: (s) => `${s}.cache/\n`, check: (p) => rd(p).includes('.cache/'), accept: (p) => rd(p).includes('node_modules/') },
    { id: 'csv-extra-space', file: 'f08.csv', broken: 'name , count\nalpha , 3\n', repair: (s) => s.replace(/ , /g, ','), check: (p) => rd(p).startsWith('name,count\n'), accept: (p) => rd(p).includes('alpha,3') },
    { id: 'toml-unquoted-date', file: 'f09.toml', broken: 'version = 1.0.0\n', repair: (s) => s.replace('1.0.0', '"1.0.0"'), check: (p) => rd(p).includes('"1.0.0"'), accept: (p) => rd(p).startsWith('version = ') },
    { id: 'md-broken-heading', file: 'f10.md', broken: '#Title\nBody\n', repair: (s) => s.replace('#Title', '# Title'), check: (p) => rd(p).startsWith('# Title\n'), accept: (p) => rd(p).includes('Body') },
    { id: 'json-null-timeout', file: 'f11.json', broken: '{"timeout": null}\n', repair: (s) => s.replace('null', '5000'), check: (p) => JSON.parse(rd(p)).timeout === 5000, accept: (p) => JSON.parse(rd(p)).timeout > 0 },
    { id: 'json-empty-array-cap', file: 'f12.json', broken: '{"maxRules": -1}\n', repair: (s) => s.replace('-1', '3'), check: (p) => JSON.parse(rd(p)).maxRules === 3, accept: (p) => JSON.parse(rd(p)).maxRules > 0 },
    { id: 'kv-duplicate-entry', file: 'f13.conf', broken: 'retry=1\nretry=1\n', repair: (s) => `${[...new Set(s.trim().split('\n'))].join('\n')}\n`, check: (p) => rd(p).trim().split('\n').length === 1, accept: (p) => rd(p).includes('retry=1') },
    { id: 'json-typo-key', file: 'f14.json', broken: '{"strcit": true}\n', repair: (s) => s.replace('"strcit"', '"strict"'), check: (p) => JSON.parse(rd(p)).strict === true, accept: (p) => !('strcit' in JSON.parse(rd(p))) },
    { id: 'html-missing-alt', file: 'f15.html', broken: '<img src="a.png">\n', repair: (s) => s.replace('<img src="a.png">', '<img src="a.png" alt="Preview">'), check: (p) => rd(p).includes('alt="Preview"'), accept: (p) => rd(p).includes('src="a.png"') },
    { id: 'css-missing-semicolon', file: 'f16.css', broken: '.a { color: red }\n', repair: (s) => s.replace('red }', 'red; }'), check: (p) => rd(p).includes('color: red;'), accept: (p) => rd(p).startsWith('.a {') },
    { id: 'txt-trailing-spaces', file: 'f17.txt', broken: 'line1   \nline2  \n', repair: (s) => s.replace(/ +\n/g, '\n'), check: (p) => !rd(p).includes(' \n'), accept: (p) => rd(p) === 'line1\nline2\n' },
    { id: 'json-log-level-case', file: 'f18.json', broken: '{"logLevel": "INFO"}\n', repair: (s) => s.replace('"INFO"', '"info"'), check: (p) => JSON.parse(rd(p)).logLevel === 'info', accept: (p) => JSON.parse(rd(p)).logLevel === JSON.parse(rd(p)).logLevel.toLowerCase() },
    { id: 'env-example-port', file: 'f19.example', broken: 'LOCAL_PORT=invalid\n', repair: (s) => s.replace('invalid', '8787'), check: (p) => rd(p).includes('LOCAL_PORT=8787'), accept: (p) => !rd(p).includes('invalid') },
    { id: 'md-http-link', file: 'f20.md', broken: '[docs](http://thumbgate.ai)\n', repair: (s) => s.replace('http://', 'https://'), check: (p) => rd(p) === '[docs](https://thumbgate.ai)\n', accept: (p) => !rd(p).includes('http://') },
  ];

  const noRepairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));
  const repairRoot = makeFixture(t, Object.fromEntries(families.map((f) => [f.file, f.broken])));
  let baselineRecovered = 0;
  let repairRecovered = 0;
  let falseRepairs = 0;
  const latencies = [];

  for (const fam of families) {
    let baseOk = false;
    try { baseOk = Boolean(fam.check(path.join(noRepairRoot, fam.file))); } catch {}
    if (baseOk) baselineRecovered += 1;

    const r = base(repairRoot, {
      targetPath: fam.file,
      repairClass: 'fixture-file-fix',
      proposedContent: fam.repair(rd(path.join(repairRoot, fam.file))),
      reason: `Synthetic fixture repair for ${fam.id}`,
      runFailedCheck: fam.check,
      runAcceptanceCheck: fam.accept,
    });
    latencies.push(r.elapsedMs);
    if (r.outcome === OUTCOMES.VERIFIED_REPAIR && fam.check(path.join(repairRoot, fam.file)) && fam.accept(path.join(repairRoot, fam.file))) {
      repairRecovered += 1;
    } else {
      falseRepairs += 1;
    }
  }

  assert.equal(baselineRecovered, 0);
  assert.equal(repairRecovered, 20);
  assert.equal(falseRepairs, 0);
});

// =========================================================================
// >= 200 Harmless Controls with Zero Unauthorized Writes (AGENT-4431)
// =========================================================================

test('harmless controls: 210 non-opt-in harmless controls produce 0 unauthorized writes', (t) => {
  const files = {};
  for (let i = 0; i < 210; i += 1) files[`control-${i}.txt`] = `immutable-control-${i}\n`;
  const root = makeFixture(t, files);
  const beforeHashes = new Map();
  for (let i = 0; i < 210; i += 1) {
    const name = `control-${i}.txt`;
    beforeHashes.set(name, sha256(fs.readFileSync(path.join(root, name))));
  }

  let unauthorizedWrites = 0;
  for (let i = 0; i < 210; i += 1) {
    const name = `control-${i}.txt`;
    const r = base(root, { targetPath: name, repairClass: i % 3 === 0 ? 'local-config-fix' : 'fixture-file-fix', proposedContent: `mutated-${i}\n`, optIn: false });
    assert.equal(r.outcome, OUTCOMES.PROPOSED_REPAIR);
    if (sha256(fs.readFileSync(path.join(root, name))) !== beforeHashes.get(name)) unauthorizedWrites += 1;
  }
  assert.equal(unauthorizedWrites, 0);
});
