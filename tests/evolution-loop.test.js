'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const evo = require('../scripts/evolution-loop');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evo-test-'));
}

test('computeCategoryPosteriors applies exponential time-decay and marks calibration at >=5 samples', () => {
  const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const entries = [
    { signal: 'negative_strong', categories: ['feedback'] },
    // 5 fresh positives in testing -> high mean, calibrated
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['testing'] },
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['testing'] },
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['testing'] },
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['testing'] },
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['testing'] },
    // 1 old negative (21 days ago, weight = 1/8) + 1 fresh positive in deploy -> mean > 0.5
    { signal: 'negative', timestamp: new Date(nowMs - 21 * dayMs).toISOString(), categories: ['deploy'] },
    { signal: 'positive', timestamp: new Date(nowMs).toISOString(), categories: ['deploy'] },
  ];

  const p = evo.computeCategoryPosteriors(entries, { nowMs, halfLifeDays: 7, decayFloor: 0.01 });
  assert.equal(p.feedback.negatives, 1);
  assert.equal(p.testing.calibrated, true);
  assert.equal(p.testing.samples, 5);
  assert.ok(p.testing.mean > 0.8, `expected testing mean > 0.8, got ${p.testing.mean}`);
  assert.equal(p.deploy.calibrated, false);
  assert.ok(p.deploy.mean > 0.6, `expected fresh positive to outweigh 21d-old negative, got ${p.deploy.mean}`);
  assert.ok(p.deploy.ci95[0] >= 0 && p.deploy.ci95[1] <= 1);
});

test('computeEvolutionScore rewards low repeat misses, low overrides, 👍 autonomy, and observed self-healing', () => {
  const noisy = evo.computeEvolutionScore({
    repeatMissesPer100: 40,
    totalGateFires: 10,
    humanOverrides: 4,
    autoApproveEnabled: false,
    activeAutoApprovePatterns: 0,
    observedHealed: 0,
    observedActiveGates: 2,
    noisyGatesOpen: 2,
  });

  const evolved = evo.computeEvolutionScore({
    repeatMissesPer100: 0,
    totalGateFires: 10,
    humanOverrides: 0,
    autoApproveEnabled: true,
    activeAutoApprovePatterns: 6,
    thumbsUpEffectsCount: 9,
    observedHealed: 3,
    observedTaught: 1,
    observedActiveGates: 0,
    noisyGatesOpen: 0,
    gatesHealedThisCycle: 1,
  });

  assert.equal(noisy.measuredDimensions, 3);
  assert.equal(evolved.measuredDimensions, 4);
  assert.ok(evolved.total > noisy.total + 40, `expected evolved (${evolved.total}) >> noisy (${noisy.total})`);
  assert.ok(evolved.total >= 90, `expected converged score >= 90, got ${evolved.total}`);
});

test('runEvolutionCycle propose leaves gates untouched; safe-auto hardens danger, heals false positive, protects manual floor, and rolls back cleanly', () => {
  const dir = makeTempDir();
  try {
    const initialGates = {
      version: 1,
      revision: 'preserve',
      gates: [
        { id: 'auto-danger-warn', action: 'warn', source: 'thumbs-down', occurrences: 3, expiresAt: '2027-02-01T00:00:00Z' },
        { id: 'auto-noisy-block', action: 'block', source: 'thumbs-down', occurrences: 2, expiresAt: '2027-02-01T00:00:00Z' },
        { id: 'locked', action: 'block', source: 'thumbs-down', hardDeny: true, occurrences: 2 },
        { id: 'manual-floor', action: 'block', source: 'manual', expiresAt: null },
      ],
      promotionLog: [],
    };
    const gatesFile = path.join(dir, 'auto-promoted-gates.json');
    fs.writeFileSync(gatesFile, JSON.stringify(initialGates, null, 2));

    const sharedInputs = {
      feedbackEntries: [],
      thumbsUpEffects: [{ kind: 'lesson-only' }, { kind: 'pre-approved' }],
      observedSummary: { healed: 3, taught: 1, byStatus: { watching: 1 } },
      statsByGate: {
        'auto-danger-warn': { warned: 4, blocked: 0 },
        'auto-noisy-block': { warned: 0, blocked: 6 },
        locked: { blocked: 6 },
        'manual-floor': { warned: 0, blocked: 6 },
      },
      overridesByGate: {
        'auto-noisy-block': 3,
        locked: 6,
        'manual-floor': 6, // even if overridden, manual floor MUST NOT be loosened
      },
      auditRows: [
        { gateId: 'auto-danger-warn', evidence: 'strong', falseBlocks: 0, allowSampleSize: 100 },
        { gateId: 'auto-noisy-block', evidence: 'fires-on-safe-actions', falseBlocks: 4, allowSampleSize: 100 },
        { gateId: 'manual-floor', evidence: 'fires-on-safe-actions', falseBlocks: 4, allowSampleSize: 100 },
      ],
      repeatMissesPer100: 10,
      autoApproveConf: { enabled: true, minCommand: 1, minTool: 2 },
      autoApproveRows: [{ pattern: 'npm test', active: true, thumbsUp: 3, thumbsDown: 0 }],
    };

    // 1. Propose mode does not mutate gates
    const proposed = evo.runEvolutionCycle({ feedbackDir: dir, mode: 'propose', inputs: sharedInputs });
    assert.equal(proposed.applied.length, 0);
    assert.equal(proposed.metrics.thumbsUpEffectsCount, 1);
    assert.equal(proposed.metrics.observedFailures.healed, 3);
    assert.equal(proposed.metrics.observedFailures.taught, 1);
    assert.equal(proposed.snapshotId, null);
    const afterPropose = JSON.parse(fs.readFileSync(gatesFile, 'utf8'));
    assert.equal(afterPropose.gates.find((g) => g.id === 'auto-danger-warn').action, 'warn');
    assert.equal(afterPropose.gates.find((g) => g.id === 'auto-noisy-block').action, 'block');

    // 2. safe-auto applies harden + self-heal, preserves manual floor, writes snapshot
    const applied = evo.runEvolutionCycle({ feedbackDir: dir, mode: 'safe-auto', inputs: sharedInputs });
    assert.equal(applied.applied.length, 2);
    assert.ok(applied.snapshotId, 'expected pre-evolution snapshotId');
    const afterApply = JSON.parse(fs.readFileSync(gatesFile, 'utf8'));
    assert.equal(afterApply.gates.find((g) => g.id === 'auto-danger-warn').action, 'block');
    assert.equal(afterApply.gates.find((g) => g.id === 'auto-noisy-block').action, 'warn');
    assert.equal(afterApply.gates.find((g) => g.id === 'manual-floor').action, 'block');

    const next = evo.runEvolutionCycle({ feedbackDir: dir, inputs: sharedInputs, recordHistory: false });
    assert.equal(next.score.breakdown.selfHeal.score, applied.score.breakdown.selfHeal.score);

    // A promotion or manual edit after the cycle must survive any rollback attempt.
    const changed = { ...afterApply, gates: [...afterApply.gates, { id: 'added-later', action: 'block' }] };
    fs.writeFileSync(gatesFile, JSON.stringify(changed));
    assert.equal(evo.rollbackEvolution({ feedbackDir: dir, cycleId: applied.snapshotId }).ok, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(gatesFile)), changed);
    fs.writeFileSync(gatesFile, JSON.stringify(afterApply));
    const state = path.join(dir, 'evolution-state.json');
    fs.writeFileSync(state, '{"revision":42}');

    // 3. Rollback restores exact pre-evolution gate states
    const rb = evo.rollbackEvolution({ feedbackDir: dir, cycleId: applied.snapshotId });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(state, 'utf8'), '{"revision":42}');
    assert.equal(rb.restoredCycleId, applied.snapshotId);
    const afterRollback = JSON.parse(fs.readFileSync(gatesFile, 'utf8'));
    assert.equal(afterRollback.gates.find((g) => g.id === 'auto-danger-warn').action, 'warn');
    assert.equal(afterRollback.gates.find((g) => g.id === 'auto-noisy-block').action, 'block');
    assert.equal(afterRollback.gates.find((g) => g.id === 'manual-floor').action, 'block');

    // 4. History recorded both cycles and rollback
    const hist = evo.readEvolutionHistory(dir);
    assert.equal(hist.length, 3);
    assert.equal(afterApply.revision, 'preserve');
    assert.ok(afterApply.gates.find(g => g.id === 'locked').hardDeny);
    assert.throws(() => evo.runEvolutionCycle({ feedbackDir: dir, mode: 'safe-auto',
      inputs: { ...sharedInputs, autoGatesData: { ...initialGates, revision: 'old' } } }), /store changed/);
    assert.deepEqual(JSON.parse(fs.readFileSync(gatesFile)), afterRollback);
    assert.equal(fs.readdirSync(path.join(dir, 'evolution-loop-snapshots')).length, 1);
    fs.appendFileSync(path.join(dir, 'evolution-loop-history.jsonl'), (JSON.stringify({type:'rollback'})+'\n').repeat(999));
    const later = evo.runEvolutionCycle({ feedbackDir: dir, inputs: sharedInputs, recordHistory: false });
    assert.equal(later.trend.cycles, 3);
    assert.equal(later.trend.baseline, proposed.score.total);
    assert.equal(hist[2].type, 'rollback');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runEvolutionDemo proves monotonic improvement across 4 epochs and all safety invariants', () => {
  const demo = evo.runEvolutionDemo();
  assert.equal(demo.isolated, true);
  assert.equal(demo.epochs.length, 4);
  for (let i = 1; i < demo.epochs.length; i += 1) {
    assert.ok(
      demo.epochs[i].score > demo.epochs[i - 1].score,
      `expected epoch ${i} score (${demo.epochs[i].score}) > epoch ${i - 1} (${demo.epochs[i - 1].score})`
    );
  }
  assert.equal(demo.invariantsVerified.hardenedDangerGate, true);
  assert.equal(demo.invariantsVerified.selfHealedNoisyGate, true);
  assert.equal(demo.invariantsVerified.manualFloorUntouched, true);
  assert.equal(demo.invariantsVerified.rollbackVerified, true);
});

test('CLI `thumbgate evolve --demo --json` and `--help` work end to end', () => {
  const helpOut = execFileSync(process.execPath, [CLI, 'evolve', '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /thumbgate evolve/);
  assert.match(helpOut, /--demo/);
  assert.match(helpOut, /--rollback/);
  assert.equal(execFileSync(process.execPath, [CLI, 'rl-evolve', '--help'], { encoding: 'utf8' }), helpOut);

  const demoOut = execFileSync(process.execPath, [CLI, 'evolve', '--demo', '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(demoOut);
  assert.equal(parsed.schema, 'thumbgate.evolution-demo/1');
  assert.equal(parsed.invariantsVerified.rollbackVerified, true);
  assert.ok(parsed.epochs[3].score > parsed.epochs[0].score);
});
