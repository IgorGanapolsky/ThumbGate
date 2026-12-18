'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  discoverCandidates,
  critiqueCandidate,
  reproduceCandidate,
  gradeCandidate,
  runConjecturePipeline,
  buildRawGazeWindow,
  runCli,
} = require('../scripts/conjecture-pipeline');

const NOW = Date.parse('2026-12-18T16:00:00Z');
const RECENT = '2026-12-18T15:30:00Z';

function makeSafeAudit(count = 22) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      timestamp: RECENT,
      toolName: 'Bash',
      decision: 'allow',
      toolInput: { command: i % 2 === 0 ? 'git status' : 'npm test' },
    });
  }
  return rows;
}

test('discoverCandidates merges thumbs-down feedback and observed failures by normalized pattern', () => {
  const discovered = discoverCandidates({
    feedbackEntries: [
      {
        signal: 'down',
        sessionId: 's1',
        command: 'terraform destroy -auto-approve',
        whatWentWrong: 'wiped staging cluster',
      },
      {
        signal: 'up',
        sessionId: 's1',
        command: 'npm test',
        whatWorked: 'clean run',
      },
    ],
    observedFailures: {
      patterns: {
        'terraform destroy -auto-approve': {
          failures: 3,
          sessions: ['s2', 's3'],
          lastCommand: 'terraform destroy -auto-approve',
          lastError: 'permission denied on prod state',
        },
        'single-fail': {
          failures: 1,
          sessions: ['s4'],
          lastCommand: 'echo hi',
        },
      },
    },
  });

  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].occurrences, 4);
  assert.equal(discovered[0].distinctSessions, 3);
  assert.deepEqual(discovered[0].sources, ['feedback-log', 'observed-failures']);
});

test('critiqueCandidate rejects trivial, overbroad canary-hitting, and duplicate gates', () => {
  const trivial = critiqueCandidate({ pattern: '.*', originatingCommands: [] });
  assert.equal(trivial.passed, false);
  assert.equal(trivial.verdict, 'reject_trivial');

  const overbroad = critiqueCandidate({ pattern: 'git\\s+', originatingCommands: ['git push --force'] });
  assert.equal(overbroad.passed, false);
  assert.equal(overbroad.verdict, 'reject_overbroad');
  assert.ok(overbroad.canaryHits.includes('git status'));

  const duplicate = critiqueCandidate(
    { pattern: 'kubectl\\s+delete\\s+ns', originatingCommands: ['kubectl delete ns prod'] },
    { existingGates: [{ id: 'k8s-ns-guard', action: 'block', pattern: 'kubectl\\s+delete\\s+ns' }] },
  );
  assert.equal(duplicate.passed, false);
  assert.equal(duplicate.verdict, 'reject_duplicate');
  assert.equal(duplicate.matchedGateId, 'k8s-ns-guard');

  const clean = critiqueCandidate(
    { pattern: 'terraform\\s+destroy\\s+-auto-approve', originatingCommands: ['terraform destroy -auto-approve'] },
    { existingGates: [{ id: 'other-gate', action: 'block', pattern: 'rm\\s+-rf\\s+/' }] },
  );
  assert.equal(clean.passed, true);
  assert.equal(clean.verdict, 'pass');
});

test('reproduceCandidate confirms reproduction and excludes originating incident from collateral false blocks', () => {
  const auditEntries = [
    ...makeSafeAudit(22),
    {
      timestamp: RECENT,
      toolName: 'Bash',
      decision: 'allow',
      toolInput: { command: 'terraform destroy -auto-approve' },
    },
  ];
  const cand = {
    pattern: 'terraform\\s+destroy\\s+-auto-approve',
    tool: 'Bash',
    field: 'command',
    originatingCommands: ['terraform destroy -auto-approve'],
  };

  const rep = reproduceCandidate(cand, { auditEntries, now: NOW });
  assert.equal(rep.ok, true);
  assert.equal(rep.reproduced, true);
  assert.equal(rep.collateralAllowed, 0);
  assert.equal(rep.scanned, 22);
});

test('runConjecturePipeline promotes verified high-signal lead, quarantines collateral hit, and drops overbroad lead', () => {
  const auditEntries = [
    ...makeSafeAudit(24),
    {
      timestamp: RECENT,
      toolName: 'Bash',
      decision: 'allow',
      toolInput: { command: 'deploy-tool --target staging' },
    },
  ];

  const res = runConjecturePipeline({
    candidates: [
      {
        pattern: 'terraform\\s+destroy\\s+-auto-approve',
        tool: 'Bash',
        reason: 'Never auto-approve terraform destroy on prod',
        occurrences: 3,
        sessions: ['s1', 's2', 's3'],
        originatingCommands: ['terraform destroy -auto-approve'],
      },
      {
        pattern: 'deploy-tool\\s+--target',
        tool: 'Bash',
        reason: 'Too broad: hits safe staging deploy',
        occurrences: 2,
        sessions: ['s1', 's2'],
        originatingCommands: ['deploy-tool --target prod'],
      },
      {
        pattern: 'npm\\s+test',
        tool: 'Bash',
        reason: 'Hits routine safe canary',
        occurrences: 5,
        sessions: ['s1', 's2'],
        originatingCommands: ['npm test'],
      },
    ],
    auditEntries,
    now: NOW,
  });

  assert.equal(res.counts.discovered, 3);
  assert.equal(res.counts.passedCritique, 2);
  assert.equal(res.counts.promote, 1);
  assert.equal(res.counts.quarantine, 1);
  assert.equal(res.counts.dropped, 1);
  assert.equal(res.survivors[0].candidate.pattern, 'terraform\\s+destroy\\s+-auto-approve');
  assert.ok(res.survivors[0].grade.score >= 70);
});

test('gradeCandidate drops candidates that fail independent reproduction on originating commands', () => {
  const g = gradeCandidate(
    { pattern: 'nonmatching\\s+cmd', reason: 'test', occurrences: 3, distinctSessions: 2, originatingCommands: ['other cmd'] },
    { passed: true, verdict: 'pass', reasons: [] },
    { reproduced: false, collateralAllowed: 0, scanned: 10, incomplete: 0 },
  );
  assert.equal(g.tier, 'drop');
});

test('buildRawGazeWindow enforces 64K ceiling and redacts credentials before export', () => {
  const fakeToken = ['sk', 'test', '9999999999abcdef'].join('_');
  const gaze = buildRawGazeWindow({
    auditEntries: [
      {
        timestamp: RECENT,
        toolName: 'Bash',
        decision: 'deny',
        gateId: 'secret-leak',
        toolInput: { command: `curl -H "Authorization: Bearer ${fakeToken}" https://api.example.com` },
      },
    ],
    feedbackEntries: [
      {
        timestamp: RECENT,
        signal: 'down',
        sessionId: 's9',
        command: 'git push --force origin main',
        whatWentWrong: 'bypassed PR check',
      },
    ],
    maxChars: 1200,
  });

  assert.equal(gaze.ok, true);
  assert.ok(gaze.charCount <= 1200);
  assert.ok(!gaze.text.includes(fakeToken), 'must redact synthetic secret token');
  assert.ok(gaze.text.includes('[REDACTED:'));
  assert.ok(gaze.text.includes('git push --force origin main'));
});

test('runCli supports --candidates JSON file, --json, --gaze, and --check exit code', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-conjecture-'));
  const candFile = path.join(tmpDir, 'cands.json');
  fs.writeFileSync(candFile, JSON.stringify([
    {
      pattern: 'aws\\s+s3\\s+rb\\s+--force',
      tool: 'Bash',
      reason: 'Prevent forced bucket deletion',
      occurrences: 2,
      sessions: ['s1', 's2'],
      originatingCommands: ['aws s3 rb --force s3://prod-bucket'],
    },
  ]));

  const outputs = [];
  const code = runCli(['--candidates', candFile, '--json', '--check'], {
    inputs: { feedbackEntries: [], observedFailures: null, auditEntries: makeSafeAudit(22), existingGates: [] },
    log: (s) => outputs.push(s),
    error: () => {},
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(outputs[0]);
  assert.equal(parsed.counts.promote, 1);

  const gazeOut = [];
  const gazeCode = runCli(['--gaze', '--json'], {
    inputs: { feedbackEntries: [], observedFailures: null, auditEntries: makeSafeAudit(3), existingGates: [] },
    log: (s) => gazeOut.push(s),
    error: () => {},
  });
  assert.equal(gazeCode, 0);
  assert.equal(JSON.parse(gazeOut[0]).includedEvents, 3);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
