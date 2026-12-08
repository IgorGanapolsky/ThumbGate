'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const sc = require('../scripts/spend-checkpoint');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'spend-checkpoint.js');
const NOW = new Date('2026-12-08T15:00:00Z');
const tmpDirs = [];

function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-checkpoint-'));
  tmpDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function cli(home, args, extraEnv = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv };
  delete env.THUMBGATE_SPEND_CHECKPOINT_CENTS;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
}

function throwsCode(fn, code) {
  assert.throws(fn, (error) => error instanceof sc.SpendCheckpointError && error.code === code, `expected ${code}`);
}

function fresh(budget = 1000, ceiling = 10000) {
  return sc.newState('t1', { budgetCents: budget, ceilingCents: ceiling }, NOW);
}

test('below budget stays running and allowed', () => {
  const state = sc.recordSpend(fresh(), 999, NOW);
  assert.equal(state.status, 'running');
  assert.equal(sc.evaluate(state), 'allow');
});

test('reaching the budget pauses', () => {
  const state = sc.recordSpend(fresh(), 1000, NOW);
  assert.equal(state.status, 'paused');
  assert.equal(sc.evaluate(state), 'pause');
});

test('spend on a paused task accumulates and stays paused', () => {
  const paused = sc.recordSpend(fresh(), 1000, NOW);
  const more = sc.recordSpend(paused, 500, NOW);
  assert.equal(more.spentCents, 1500);
  assert.equal(more.status, 'paused');
});

test('continue buys a bounded extension and pauses again at the new budget', () => {
  const paused = sc.recordSpend(fresh(), 1000, NOW);
  const cont = sc.resolve(paused, 'continue', 500, NOW);
  assert.equal(cont.status, 'continued');
  assert.equal(cont.budgetCents, 1500);
  assert.equal(sc.evaluate(cont), 'allow');
  assert.equal(sc.recordSpend(cont, 499, NOW).status, 'continued');
  assert.equal(sc.recordSpend(cont, 500, NOW).status, 'paused');
});

test('reaching the ceiling stops and nothing lifts it', () => {
  const stopped = sc.recordSpend(fresh(), 10000, NOW);
  assert.equal(stopped.status, 'stopped');
  assert.equal(sc.evaluate(stopped), 'deny');
  throwsCode(() => sc.resolve(stopped, 'continue', 1, NOW), 'NOT_PAUSED');
});

test('continue extra must stay below the ceiling (boundary pair)', () => {
  const paused = sc.recordSpend(fresh(), 1000, NOW);
  throwsCode(() => sc.resolve(paused, 'continue', 10000 - 1000, NOW), 'EXTRA_TOO_LARGE');
  const ok = sc.resolve(paused, 'continue', 10000 - 1000 - 1, NOW);
  assert.equal(ok.budgetCents, 9999);
  assert.ok(ok.budgetCents < ok.ceilingCents);
});

test('stop then record throws TASK_STOPPED', () => {
  const stopped = sc.resolve(sc.recordSpend(fresh(), 1000, NOW), 'stop', undefined, NOW);
  assert.equal(stopped.status, 'stopped');
  throwsCode(() => sc.recordSpend(stopped, 1, NOW), 'TASK_STOPPED');
});

test('wouldExceed on each state', () => {
  const state = fresh();
  assert.equal(sc.wouldExceed(state, 999), 'ok');
  assert.equal(sc.wouldExceed(state, 1000), 'pause');
  assert.equal(sc.wouldExceed(state, 10000), 'stop');
  const paused = sc.recordSpend(state, 1000, NOW);
  assert.equal(sc.wouldExceed(paused, 0), 'pause');
  const stopped = sc.resolve(paused, 'stop', undefined, NOW);
  assert.equal(sc.wouldExceed(stopped, 0), 'stop');
  throwsCode(() => sc.wouldExceed(state, -1), 'BAD_CENTS');
});

test('invalid cents throw BAD_CENTS', () => {
  for (const bad of [-1, Number.NaN, 1.5, '5', 1e300, Infinity, undefined, null]) {
    throwsCode(() => sc.recordSpend(fresh(), bad, NOW), 'BAD_CENTS');
  }
  const near = { ...fresh(), spentCents: Number.MAX_SAFE_INTEGER - 1, ceilingCents: Number.MAX_SAFE_INTEGER };
  throwsCode(() => sc.recordSpend(near, 5, NOW), 'BAD_CENTS');
});

test('invalid limits throw BAD_LIMITS', () => {
  throwsCode(() => sc.newState('t1', { budgetCents: 0 }, NOW), 'BAD_LIMITS');
  throwsCode(() => sc.newState('t1', { budgetCents: -5 }, NOW), 'BAD_LIMITS');
  throwsCode(() => sc.newState('t1', { budgetCents: 100, ceilingCents: 100 }, NOW), 'BAD_LIMITS');
  throwsCode(() => sc.newState('t1', { budgetCents: 100, ceilingCents: 50 }, NOW), 'BAD_LIMITS');
  throwsCode(() => sc.newState('t1', { budgetCents: 1.5 }, NOW), 'BAD_LIMITS');
  throwsCode(() => sc.newState('t1', { budgetCents: Number.MAX_SAFE_INTEGER }, NOW), 'BAD_LIMITS');
});

test('bad action, bad extra and not-paused throw', () => {
  const paused = sc.recordSpend(fresh(), 1000, NOW);
  throwsCode(() => sc.resolve(paused, 'approve', 5, NOW), 'BAD_ACTION');
  throwsCode(() => sc.resolve(paused, 'continue', 0, NOW), 'BAD_EXTRA');
  throwsCode(() => sc.resolve(paused, 'continue', undefined, NOW), 'BAD_EXTRA');
  throwsCode(() => sc.resolve(paused, 'continue', -1, NOW), 'BAD_EXTRA');
  throwsCode(() => sc.resolve(paused, 'stop', 5, NOW), 'BAD_EXTRA');
  throwsCode(() => sc.resolve(fresh(), 'continue', 5, NOW), 'NOT_PAUSED');
  throwsCode(() => sc.resolve(paused, 'continue', Number.MAX_SAFE_INTEGER, NOW), 'EXTRA_TOO_LARGE');
});

test('recordSpend does not mutate its input', () => {
  const state = fresh();
  const frozen = JSON.stringify(state);
  sc.recordSpend(state, 1000, NOW);
  assert.equal(JSON.stringify(state), frozen);
});

test('reserved and malformed task ids are rejected', () => {
  for (const id of ['__proto__', 'constructor', 'prototype', '', 'a b', 'x'.repeat(65), 'a/b']) {
    throwsCode(() => sc.newState(id, {}, NOW), 'BAD_TASK_ID');
  }
});

test('save and load round-trip', () => {
  const home = tmpHome();
  sc.withStore({ home }, (store) => {
    store.tasks.alpha = sc.recordSpend(sc.newState('alpha', {}, NOW), 10, NOW);
  });
  const loaded = sc.loadStore({ home });
  assert.equal(loaded.tasks.alpha.spentCents, 10);
  assert.equal(Object.getPrototypeOf(loaded.tasks), null);
});

test('a throw inside withStore saves nothing', () => {
  const home = tmpHome();
  assert.throws(() => sc.withStore({ home }, (store) => {
    store.tasks.alpha = sc.newState('alpha', {}, NOW);
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(Object.keys(sc.loadStore({ home }).tasks), []);
});

function runtimeFile(home) {
  return path.join(home, '.thumbgate', 'runtime', 'spend-checkpoint.json');
}

test('CLI exit codes 0, 2, 3, 4, 5 and one JSON line', () => {
  const home = tmpHome();
  const allow = cli(home, ['record', '--task', 'c1', '--cents', '10', '--budget-cents', '100', '--ceiling-cents', '1000']);
  assert.equal(allow.status, 0);
  const line = JSON.parse(allow.stdout);
  assert.equal(line.decision, 'allow');
  assert.equal(allow.stdout.trim().split('\n').length, 1);
  const pause = cli(home, ['record', '--task', 'c1', '--cents', '90']);
  assert.equal(pause.status, 2);
  assert.equal(JSON.parse(pause.stdout).decision, 'pause');
  assert.equal(cli(home, ['status', '--task', 'c1']).status, 2);
  assert.equal(cli(home, ['resolve', '--task', 'c1', '--action', 'continue']).status, 5);
  assert.equal(cli(home, ['resolve', '--task', 'c1', '--action', 'continue', '--extra-cents', '1000']).status, 5);
  const cont = cli(home, ['resolve', '--task', 'c1', '--action', 'continue', '--extra-cents', '100']);
  assert.equal(cont.status, 0);
  assert.equal(cli(home, ['resolve', '--task', 'c1', '--action', 'continue', '--extra-cents', '100']).status, 5);
  const stop = cli(home, ['record', '--task', 'c1', '--cents', '100']);
  assert.equal(stop.status, 2);
  const stopped = cli(home, ['resolve', '--task', 'c1', '--action', 'stop']);
  assert.equal(stopped.status, 3);
  const denied = cli(home, ['record', '--task', 'c1', '--cents', '1']);
  assert.equal(denied.status, 3);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /^error: TASK_STOPPED:/);
  assert.equal(cli(home, ['status', '--task', 'nope']).status, 4);
  assert.equal(cli(home, ['resolve', '--task', 'nope', '--action', 'stop']).status, 4);
});

test('CLI grammar errors exit 4', () => {
  const home = tmpHome();
  const cases = [
    [], ['bogus'], ['record'], ['record', '--task', 'a'], ['record', '--task', 'a', '--cents', '1e3'],
    ['record', '--task', 'a', '--cents', '0x10'], ['record', '--task', 'a', '--cents', ' 5'],
    ['record', '--task', 'a', '--cents', '5.0'], ['record', '--task', 'a', '--cents', '-0'],
    ['record', '--task', 'a', '--cents=5'], ['record', '--task', 'a', '--task', 'b', '--cents', '1'],
    ['record', '--task', 'a', '--cents'], ['record', '--task', 'a', '--cents', '1', '--bogus', 'x'],
    ['record', '--task', '__proto__', '--cents', '1'], ['record', '--help'],
    ['record', '--task', 'a', '--cents', '1', '--budget-cents', '0'],
  ];
  for (const args of cases) {
    const result = cli(home, args);
    assert.equal(result.status, 4, `args ${JSON.stringify(args)}: ${result.stderr}`);
    assert.equal(result.stdout, '');
  }
});

test('CLI --help exits 0 and says advisory', () => {
  const result = cli(tmpHome(), ['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /advisory, not enforcement/);
});

test('env budget applies, flag wins, bad env exits 4', () => {
  const home = tmpHome();
  const viaEnv = cli(home, ['record', '--task', 'e1', '--cents', '50'], { THUMBGATE_SPEND_CHECKPOINT_CENTS: '50' });
  assert.equal(viaEnv.status, 2);
  const flagWins = cli(home, ['record', '--task', 'e2', '--cents', '50', '--budget-cents', '60'], { THUMBGATE_SPEND_CHECKPOINT_CENTS: '50' });
  assert.equal(flagWins.status, 0);
  assert.equal(cli(home, ['record', '--task', 'e3', '--cents', '1'], { THUMBGATE_SPEND_CHECKPOINT_CENTS: 'abc' }).status, 4);
  assert.equal(cli(home, ['record', '--task', 'e4', '--cents', '1'], { THUMBGATE_SPEND_CHECKPOINT_CENTS: '' }).status, 0);
});

test('corrupt or wrong-schema state file exits 4 for every command', () => {
  for (const body of ['not json{', JSON.stringify({ schemaVersion: 2, tasks: {} }), JSON.stringify({ schemaVersion: 1, tasks: { a: { taskId: 'b' } } })]) {
    const home = tmpHome();
    fs.mkdirSync(path.dirname(runtimeFile(home)), { recursive: true });
    fs.writeFileSync(runtimeFile(home), body);
    assert.equal(cli(home, ['record', '--task', 'a', '--cents', '1']).status, 4);
    assert.equal(cli(home, ['status', '--task', 'a']).status, 4);
  }
});

test('a held lock exits 4 with LOCK_BUSY, then recovers', () => {
  const home = tmpHome();
  const dir = path.dirname(runtimeFile(home));
  const lock = `${runtimeFile(home)}.lock`;
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
  try {
    const busy = cli(home, ['record', '--task', 'l1', '--cents', '1']);
    assert.equal(busy.status, 4);
    assert.match(busy.stderr, /LOCK_BUSY/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
  assert.ok(fs.existsSync(dir));
  assert.equal(cli(home, ['record', '--task', 'l1', '--cents', '1']).status, 0);
});

test('concurrent writers lose no update (4 chains of 5 spawns)', async () => {
  const home = tmpHome();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.THUMBGATE_SPEND_CHECKPOINT_CENTS;
  const one = () => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, 'record', '--task', 'shared', '--cents', '1', '--budget-cents', '1000'], { env });
    child.on('close', (code) => resolveRun(code));
  });
  const chain = async () => {
    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push(await one());
    return codes;
  };
  const results = (await Promise.all([chain(), chain(), chain(), chain()])).flat();
  assert.ok(results.every((code) => code === 0), `exit codes: ${results}`);
  assert.equal(sc.loadStore({ home }).tasks.shared.spentCents, 20);
});

test('main returns the exit code and writes through io', () => {
  const home = tmpHome();
  let out = '';
  let err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  assert.equal(sc.main(['record', '--task', 'm1', '--cents', '1'], io, { home }), 0);
  assert.equal(JSON.parse(out).taskId, 'm1');
  assert.equal(sc.main(['status', '--task', 'zzz'], io, { home }), 4);
  assert.match(err, /UNKNOWN_TASK/);
});

test('stays unwired: no other source file requires spend-checkpoint', () => {
  const root = path.join(__dirname, '..');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); continue; }
      if (!entry.name.endsWith('.js') || full === path.join(root, 'scripts', 'spend-checkpoint.js')) continue;
      if (/require\([^)]*spend-checkpoint/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
    }
  };
  for (const dir of ['scripts', 'hooks', 'src']) {
    const full = path.join(root, dir);
    if (fs.existsSync(full)) walk(full);
  }
  assert.deepEqual(offenders, []);
});
