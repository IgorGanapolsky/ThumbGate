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

function cycleFixture(t) {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'auto-promoted-gates.json');
  const initial = { version: 1, gates: ['first', 'second'].map(id => ({
    id, action: 'warn', source: 'thumbs-down', occurrences: 3, expiresAt: '2027-02-01T00:00:00Z',
  })), promotionLog: [] };
  fs.writeFileSync(file, JSON.stringify(initial));
  const run = id => evo.runEvolutionCycle({ feedbackDir: dir, mode: 'safe-auto', inputs: {
    statsByGate: { [id]: { warned: 4 } }, overridesByGate: {},
    auditRows: [{ gateId: id, evidence: 'strong', falseBlocks: 0, allowSampleSize: 100 }],
  } });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { dir, file, initial, run, read };
}

test('successive default rollbacks follow the current revision', t => {
  const { dir, initial, run, read } = cycleFixture(t);
  const one = run('first'), two = run('second');
  assert.ok(one.snapshotId && two.snapshotId);
  assert.equal(evo.rollbackEvolution({ feedbackDir: dir }).restoredCycleId, two.snapshotId);
  assert.equal(evo.rollbackEvolution({ feedbackDir: dir }).restoredCycleId, one.snapshotId);
  assert.deepEqual(read(), initial);
  assert.equal(evo.rollbackEvolution({ feedbackDir: dir }).ok, false);
});

test('history failure reports the completed action and its snapshot', t => {
  const { dir, initial, run, read } = cycleFixture(t);
  fs.mkdirSync(path.join(dir, evo.HISTORY_FILE));
  const record = run('first');
  assert.equal(read().gates[0].action, 'block');
  assert.ok(record.snapshotId && record.historyError);
  assert.match(evo.formatCycleReport(record), /history.*failed/i);
  let text = '';
  const rb = evo.evolveCmd(['--rollback'], { feedbackDir: dir, stdout: { write: s => { text += s; } } });
  assert.ok(rb.ok && rb.historyError);
  assert.match(text, /history.*failed/i);
  assert.deepEqual(read(), initial);
});

test('promotion, team writes, evolution and rollback honor the same store lock', t => {
  const { dir, file, initial, run, read } = cycleFixture(t);
  const opts = { feedbackDir: dir, syncDir: path.join(dir, 'sync') };
  const { withFileLedgerLock } = require('../scripts/file-ledger-lock');
  const promotion = require('../scripts/auto-promote-gates');
  const team = require('../scripts/team-rules');
  const lock = file + '.lock';
  withFileLedgerLock(lock, () => {
    assert.throws(() => promotion.saveAutoGates({ gates: [] }, opts), /busy/);
    assert.throws(() => team.dropTeamGates(opts), /busy/);
    assert.throws(() => team.applyPull({ team: { id: 'demo' }, rev: 1, changes: [] }, opts), /busy/);
    assert.equal(team.readPullState(opts).rev, 0);
    assert.throws(() => run('first'), /busy/);
  });
  assert.deepEqual(read(), initial);
  const cycle = run('first');
  withFileLedgerLock(lock, () => assert.equal(evo.rollbackEvolution(opts).ok, false));
  assert.equal(read().gates[0].action, 'block');
  assert.equal(evo.rollbackEvolution(opts).restoredCycleId, cycle.snapshotId);
});

test('a team update and feedback promotion read only after the prior writer finishes', t => {
  const { dir, file } = cycleFixture(t);
  const options = { feedbackDir: dir, syncDir: path.join(dir, 'sync') };
  const lock = file + '.lock';
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) {
      assert.ok(fs.existsSync(path.join(lock, 'owner.json')));
      reads++;
    }
    return read(name, ...args);
  });
  for (const edit of [
    () => require('../scripts/auto-promote-gates').promote(path.join(dir, 'feedback-log.jsonl')),
    () => require('../scripts/team-rules').applyPull({ team: { id: 'demo' }, rev: 1, changes: [] }, options),
  ]) {
    fs.mkdirSync(lock);
    t.mock.method(Atomics, 'wait', () => fs.rmdirSync(lock), { times: 1 });
    const before = reads;
    edit();
    assert.ok(reads > before);
  }
});

test('retrying a confirmed leave removes only team rules after lock contention', async t => {
  const { dir, file, initial, read } = cycleFixture(t);
  const team = require('../scripts/team-rules');
  fs.writeFileSync(path.join(dir, team.LINK_FILE), JSON.stringify({ token: 'fixture' }));
  const left = { ok: true, status: 200, json: async () => ({ ok: true }) };
  const absent = { ok: false, status: 404, json: async () => ({ error: 'no_team' }) };
  const responses = [absent, left, absent];
  const options = { feedbackDir: dir, syncDir: dir, fetchImpl: async () => responses.shift() };
  const leave = () => team.teamCommand(['leave'], options);
  team.applyPull({ rev: 1, team: { id: 'demo' }, changes: [{ id: 'r1', pattern: 'fixture', version: 1 }] }, options);
  assert.equal(await leave(), 1);
  fs.mkdirSync(file + '.lock');
  assert.equal(await leave(), 1);
  assert.ok(read().gates.some(g => g.origin === 'team'));
  fs.rmdirSync(file + '.lock');
  assert.equal(await leave(), 0);
  assert.ok(!team.readPullState(options).leavePending);
  assert.deepEqual(read().gates.map(g => g.id), initial.gates.map(g => g.id));
  assert.equal(team.readPullState(options).rev, 0);
});

test('a directory change during lock acquisition preserves the original store', t => {
  const { dir, read } = cycleFixture(t);
  const team = require('../scripts/team-rules');
  const other = path.join(dir, 'other');
  let selected = dir;
  t.mock.method(require('../scripts/feedback-paths'), 'resolveFeedbackDir', () => selected);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (name, options) => {
    if (name.endsWith('.lock')) selected = other;
    return mkdir(name, options);
  });
  team.applyPull({ team: { id: 'demo' }, rev: 5, changes: [] }, { syncDir: dir });
  assert.equal(read().gates.length, 2);
  assert.equal(team.readPullState({ feedbackDir: dir, syncDir: dir }).rev, 5);
});

test('a team pull during snapshot creation wins over a stale cycle', t => {
  const { dir, read, run } = cycleFixture(t);
  const team = require('../scripts/team-rules');
  const opts = { feedbackDir: dir, syncDir: path.join(dir, 'sync') };
  const pull = { rev: 7, team: { id: 'example' }, changes: [
    { id: 'example', pattern: 'fixture', mode: 'deny', version: 1 },
  ] };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (path.dirname(dst) === path.join(dir, evo.SNAPSHOTS_DIR)) team.applyPull(pull, opts);
  });
  assert.throws(() => run('first'), /store changed/);
  assert.equal(read().gates[0].origin, 'team');
  assert.equal(read().gates[0].hardDeny, true);
  assert.equal(read().gates.find(g => g.id === 'first').action, 'warn');
  assert.equal(team.readPullState(opts).rev, 7);
  assert.deepEqual(fs.readdirSync(path.join(dir, evo.SNAPSHOTS_DIR)), []);
});

test('CLI reads legacy rules with the active audit log and the hook stats store', t => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, '.claude', 'memory', 'feedback');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(path.join(dir, '.thumbgate'));
  fs.writeFileSync(path.join(legacy, 'feedback-log.jsonl'), '');
  const gate = { id: 'legacy', action: 'warn', expiresAt: '2099-01-01' };
  const event = { decision: 'override', override: { gateId: gate.id, source: 'cli' } };
  fs.writeFileSync(path.join(legacy, 'auto-promoted-gates.json'), JSON.stringify({ gates: [gate] }));
  fs.writeFileSync(path.join(dir, '.thumbgate', 'audit-trail.jsonl'), JSON.stringify(event) + '\n');
  fs.writeFileSync(path.join(dir, 'gate-stats.json'), JSON.stringify({ byGate: { legacy: { warned: 7 } } }));
  // HOME is a transient project location. Isolate the fixture from npm's checkout.
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const env = {
    ...process.env, HOME: home, PWD: dir, INIT_CWD: dir, THUMBGATE_PROJECT_DIR: dir,
    THUMBGATE_STATE_DIR: dir, THUMBGATE_FEEDBACK_DIR: '',
  };
  const result = JSON.parse(execFileSync(process.execPath, [CLI, 'evolve', '--json'], { cwd: dir, env, encoding: 'utf8' }));
  assert.equal(result.metrics.totalGateFires, 7);
  assert.equal(result.metrics.humanOverrides, 1);
  assert.equal(fs.realpathSync(result.feedbackDir), fs.realpathSync(legacy));
});

test('computeEvolutionScore rewards low repeat misses, low overrides, 👍 autonomy, and observed self-healing', () => {
  assert.equal(evo.computeEvolutionScore().total, 0);
  assert.equal(evo.computeEvolutionScore({ totalGateFires: 2 }).total, 30);
  const noisy = evo.computeEvolutionScore({
    repeatMissesPer100: 40, totalGateFires: 10, humanOverrides: 4,
    observedActiveGates: 2, noisyGatesOpen: 2,
  });
  const evolved = evo.computeEvolutionScore({
    repeatMissesPer100: 0, totalGateFires: 10, autoApproveEnabled: true,
    activeAutoApprovePatterns: 6, thumbsUpEffectsCount: 9,
    observedHealed: 3, observedTaught: 1, gatesHealedThisCycle: 1,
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
        { id: 'locked', action: 'block', source: 'thumbs-down', hardDeny: true, occurrences: 2, expiresAt: '2099-01-01' },
        { id: 'manual-floor', action: 'block', source: 'manual', expiresAt: null },
      ],
      promotionLog: [],
    };
    const gatesFile = path.join(dir, 'auto-promoted-gates.json');
    fs.writeFileSync(gatesFile, JSON.stringify(initialGates, null, 2));

    const sharedInputs = {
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

    const locked = afterApply.gates.find(g => g.id === 'locked');
    assert.equal(locked.action, 'block');
    assert.equal(locked.hardDeny, true);
    const next = evo.runEvolutionCycle({ feedbackDir: dir, inputs: { ...sharedInputs,
      observedSummary: { healed: 0, taught: 0, byStatus: {} } }, recordHistory: false });
    assert.equal(next.score.breakdown.selfHeal.score, 20);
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

test('synthetic demo illustrates four input scenarios and verifies rollback', () => {
  const demo = evo.runEvolutionDemo();
  assert.equal(demo.isolated, true);
  assert.equal(demo.epochs.length, 4);
  assert.equal(demo.synthetic, true);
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
  assert.equal(parsed.synthetic, true);
});
