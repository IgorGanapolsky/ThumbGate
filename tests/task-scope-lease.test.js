'use strict';
// These gates warn by default since 1 Dec 2026 (gates-engine DEFAULT_HARD_BLOCK_GATE_IDS); this file tests their
// enforcement logic, so it runs with strict enforcement on.
process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';

// Task-scope leases: capability-scoped authority that expires.
//
// ThumbGate already had the two halves separately — `taskScope.allowedPaths` scopes authority
// to a set of paths, and `approveProtectedAction` carries a TTL — but never combined. A task
// scope was permanent: once declared it granted its paths forever, which is precisely what a
// standing approval does and precisely what it should not.
//
// THE PROPERTY THAT MATTERS, and the reason this file exists: a task scope is a RESTRICTION,
// so the lazy implementation of expiry (drop it when it lapses) would make the agent MORE
// powerful the moment its lease ran out. Expiry has to revoke authority, not remove a boundary.
// Several tests below exist only to pin that direction.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gatesEngine = require('../scripts/gates-engine.js');
const { setTaskScope, getScopeState, isTaskScopeExpired } = gatesEngine;

const ORIGINAL = {
  GOVERNANCE_STATE_PATH: gatesEngine.GOVERNANCE_STATE_PATH,
  STATE_PATH: gatesEngine.STATE_PATH,
  CONSTRAINTS_PATH: gatesEngine.CONSTRAINTS_PATH,
};

let sandbox;

test.beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lease-'));
  gatesEngine.GOVERNANCE_STATE_PATH = path.join(sandbox, 'governance-state.json');
  gatesEngine.STATE_PATH = path.join(sandbox, 'gate-state.json');
  gatesEngine.CONSTRAINTS_PATH = path.join(sandbox, 'session-constraints.json');
  delete process.env.THUMBGATE_SESSION_AGENT;
  delete process.env.THUMBGATE_SESSION_ID;
  delete process.env.CLAUDE_SESSION_ID;
});

test.afterEach(() => {
  Object.assign(gatesEngine, ORIGINAL);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test('a scope declared without ttlMs is permanent — the historical contract is unchanged', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], summary: 'refactor' });
  assert.strictEqual(scope.expiresAt, null, 'a scope with no lease must not acquire an expiry');
  assert.strictEqual(scope.leaseMs, null);
  // Even far in the future it is still live.
  assert.strictEqual(isTaskScopeExpired(scope, Date.now() + 365 * 24 * 3600 * 1000), false);
});

test('a scope declared with ttlMs becomes a lease with a concrete deadline', () => {
  const before = Date.now();
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 90 * 1000 });
  assert.ok(Number.isFinite(scope.expiresAt), 'lease has no expiresAt');
  assert.ok(scope.expiresAt > before, 'lease expires in the past');
  assert.ok(scope.leaseMs >= 60 * 1000, 'lease length was not recorded');
});

test('scopes older than their lease are expired; younger ones are not', () => {
  const scope = { allowedPaths: ['src/**'], expiresAt: 10_000 };
  assert.strictEqual(isTaskScopeExpired(scope, 9_999), false);
  assert.strictEqual(isTaskScopeExpired(scope, 10_000), true, 'boundary must expire, not linger');
  assert.strictEqual(isTaskScopeExpired(scope, 10_001), true);
});

test('a live lease still permits work inside its paths and blocks work outside', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 15 * 60 * 1000 });
  const now = Date.now();

  assert.strictEqual(
    gatesEngine.buildTaskScopeViolation(scope, ['src/app.js'], now),
    null,
    'a live lease must not block work inside its own paths',
  );
  const outside = gatesEngine.buildTaskScopeViolation(scope, ['infra/deploy.tf'], now);
  assert.ok(outside, 'work outside the lease should still be a violation');
  assert.strictEqual(outside.reasonCode, 'outside_declared_scope');
});

test('THE FAIL-CLOSED PROPERTY: an expired lease authorises nothing, including its own paths', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 90 * 1000 });
  const afterExpiry = scope.expiresAt + 1;

  const violation = gatesEngine.buildTaskScopeViolation(scope, ['src/app.js'], afterExpiry);
  assert.ok(violation, 'an expired lease still granted authority — expiry failed OPEN');
  assert.strictEqual(violation.reasonCode, 'expired_task_scope');
  assert.deepEqual(violation.outsideFiles, ['src/app.js'],
    'every affected file must be outside an expired lease');
});

test('expiry must never widen what the agent may touch', () => {
  // The regression this is really guarding: if expiry were implemented by deleting the scope,
  // a file that was blocked while the lease was live would become allowed once it lapsed.
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 90 * 1000 });
  const live = scope.expiresAt - 1;
  const dead = scope.expiresAt + 1;

  for (const file of ['src/app.js', 'infra/deploy.tf']) {
    const whileLive = gatesEngine.buildTaskScopeViolation(scope, [file], live);
    const whileDead = gatesEngine.buildTaskScopeViolation(scope, [file], dead);
    if (whileLive !== null) {
      assert.ok(whileDead !== null, `${file} was blocked under a live lease but allowed once it expired`);
    }
    // And the stronger claim: nothing at all is permitted after expiry.
    assert.ok(whileDead !== null, `${file} was permitted by an expired lease`);
  }
});

test('an expired lease is visible, not silently vanished', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 60 * 1000 });
  // Rewind the stored deadline so the persisted scope is already lapsed.
  const statePath = gatesEngine.governanceStatePath();
  const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  raw.taskScope.expiresAt = Date.now() - 1000;
  fs.writeFileSync(statePath, JSON.stringify(raw));

  const state = getScopeState();
  assert.ok(state.taskScope, 'the lapsed scope was deleted — "lease expired" is now '
    + 'indistinguishable from "no scope was ever declared"');
  assert.strictEqual(state.taskScope.expired, true, 'lapsed lease is not marked expired');
  assert.deepEqual(state.taskScope.allowedPaths, ['src/**'],
    'the operator can no longer see what the lease used to grant');
  assert.strictEqual(scope.allowedPaths[0], 'src/**');
});

test('a live lease is reported as not expired', () => {
  setTaskScope({ allowedPaths: ['src/**'], ttlMs: 15 * 60 * 1000 });
  assert.strictEqual(getScopeState().taskScope.expired, false);
});

test('the expiry message tells the operator how to get authority back', () => {
  const scope = setTaskScope({ allowedPaths: ['src/**'], ttlMs: 90 * 1000 });
  const violation = gatesEngine.buildTaskScopeViolation(scope, ['src/app.js'], scope.expiresAt + 1);
  const message = gatesEngine.describeGovernanceViolation
    ? gatesEngine.describeGovernanceViolation(violation)
    : null;
  if (message) {
    assert.match(message, /lease expired/i);
    assert.match(message, /set_task_scope/, 'the message must name the renewal path');
  }
});

test('clearing a scope still works and leaves nothing behind', () => {
  setTaskScope({ allowedPaths: ['src/**'], ttlMs: 90 * 1000 });
  assert.ok(getScopeState().taskScope);
  setTaskScope({ clear: true });
  assert.strictEqual(getScopeState().taskScope, null);
});

test('a permanent scope written by an older version still loads and still grants', () => {
  // Back-compat with state files on disk that predate leases: no expiresAt at all.
  const legacy = {
    taskScope: { allowedPaths: ['src/**'], summary: 'legacy', createdAt: '2026-01-01T00:00:00.000Z' },
    protectedApprovals: [],
    branchGovernance: null,
    workflowContract: null,
  };
  fs.writeFileSync(gatesEngine.GOVERNANCE_STATE_PATH, JSON.stringify(legacy));

  const state = getScopeState();
  assert.strictEqual(state.taskScope.expired, false, 'a legacy permanent scope must not read as expired');
  assert.strictEqual(
    gatesEngine.buildTaskScopeViolation(state.taskScope, ['src/app.js'], Date.now()),
    null,
    'a legacy permanent scope stopped granting its own paths',
  );
});

// --- Reachability and enforcement-path tests -------------------------------------------
//
// The lease logic above was correct and the feature was still dead end-to-end. Review caught
// two P1s that unit tests on setTaskScope could never see:
//
//   1. `ttlMs` was dropped by every public surface. Both handlers enumerate fields explicitly,
//      so callers could pass ttlMs and silently receive a permanent scope.
//   2. The fail-closed denial was downgradable. applyEnforcementPosture turns denials into
//      warnings by default, so an edit under a lapsed lease executed anyway.
//
// These tests exist because "the function is right" and "the feature works" are different
// claims, and only the second one matters to a user.

test('the published set_task_scope schema advertises ttlMs', () => {
  const { TOOLS } = require('../scripts/tool-registry.js');
  const tool = (TOOLS || []).find((entry) => entry.name === 'set_task_scope');
  assert.ok(tool, 'set_task_scope is not in the public tool registry');
  assert.ok(tool.inputSchema?.properties?.ttlMs,
    'ttlMs is not in the public schema, so no MCP client can discover the lease');
});

test('both public handlers forward ttlMs to setTaskScope', () => {
  // Source-level on purpose: the defect was a field omitted from an explicit object literal,
  // which is invisible to any test that calls setTaskScope directly.
  for (const file of ['../adapters/mcp/server-stdio.js', '../src/api/server.js']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const call = source.slice(source.indexOf('setTaskScope({'));
    const block = call.slice(0, call.indexOf('})') + 2);
    assert.match(block, /ttlMs/,
      `${file} builds its setTaskScope call without ttlMs — the lease is unreachable from this surface`);
  }
});

// This file runs strict (see the top), which hides a downgrade. Tests about the default posture
// must switch it off for their own body, or they pass whether or not the lease really binds.
async function inDefaultPosture(run) {
  const keys = ['THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_HARD_BLOCK_GATES'];
  const saved = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

test('an expired-lease denial survives the enforcement posture', () => inDefaultPosture(() => {
  const denial = {
    decision: 'deny',
    gate: gatesEngine.TASK_SCOPE_LEASE_EXPIRED_GATE_ID,
    message: 'lease expired',
    severity: 'high',
    reasoning: [],
  };
  assert.strictEqual(gatesEngine.applyEnforcementPosture(denial).decision, 'deny',
    'warn-by-default downgraded an expired lease, so the fail-closed guarantee is cosmetic');
}));

test('the exemption is narrow: ordinary task-scope denials still downgrade', () => {
  // Guards against fixing the hole by exempting every scope gate, which would turn a
  // warn-by-default product into a blocking one for existing users.
  const ordinary = {
    decision: 'deny',
    gate: 'task-scope-edit-boundary',
    message: 'outside scope',
    severity: 'high',
    reasoning: [],
  };
  const prevMode = process.env.THUMBGATE_GOVERNANCE_MODE;
  const prevStrict = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  try {
    delete process.env.THUMBGATE_GOVERNANCE_MODE;
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    assert.strictEqual(gatesEngine.applyEnforcementPosture(ordinary).decision, 'warn',
      'ordinary task-scope denials are no longer downgradable — the exemption was too broad');
  } finally {
    if (prevMode === undefined) delete process.env.THUMBGATE_GOVERNANCE_MODE;
    else process.env.THUMBGATE_GOVERNANCE_MODE = prevMode;
    if (prevStrict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    else process.env.THUMBGATE_STRICT_ENFORCEMENT = prevStrict;
  }
});

test('governanceMode sidecar/simulation/live: ordinary denials vs hard floors', () => {
  const ordinary = {
    decision: 'deny',
    gate: 'task-scope-edit-boundary',
    message: 'outside scope',
    severity: 'high',
    reasoning: [],
  };
  const floor = {
    decision: 'deny',
    gate: 'secret-exfiltration',
    message: 'secret',
    severity: 'critical',
    reasoning: [],
  };
  const prevMode = process.env.THUMBGATE_GOVERNANCE_MODE;
  const prevStrict = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  try {
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    delete process.env.THUMBGATE_GOVERNANCE_MODE;
    const sidecar = gatesEngine.applyEnforcementPosture(ordinary);
    assert.equal(sidecar.decision, 'warn');
    assert.equal(sidecar.governanceMode, 'sidecar');
    assert.equal(sidecar.alignmentLayer, 'sla');
    assert.match(String(sidecar.message), /warn-by-default mode/i);

    process.env.THUMBGATE_GOVERNANCE_MODE = 'simulation';
    const sim = gatesEngine.applyEnforcementPosture(ordinary);
    assert.equal(sim.decision, 'warn');
    assert.equal(sim.simulated, true);
    assert.equal(sim.governanceMode, 'simulation');
    assert.equal(gatesEngine.applyEnforcementPosture(floor).decision, 'deny');
    const simApprove = gatesEngine.applyEnforcementPosture({
      decision: 'approve',
      gate: 'task-scope-edit-boundary',
      message: 'ok',
    });
    assert.equal(simApprove.decision, 'approve');

    process.env.THUMBGATE_GOVERNANCE_MODE = 'live';
    assert.equal(gatesEngine.applyEnforcementPosture(ordinary).decision, 'deny');
    assert.equal(gatesEngine.applyEnforcementPosture(ordinary).governanceMode, 'live');

    process.env.THUMBGATE_GOVERNANCE_MODE = 'simulation';
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    const strictWins = gatesEngine.applyEnforcementPosture(ordinary);
    assert.equal(strictWins.decision, 'deny');
    assert.equal(strictWins.governanceMode, 'live');
    assert.equal(strictWins.simulated, undefined);
  } finally {
    if (prevMode === undefined) delete process.env.THUMBGATE_GOVERNANCE_MODE;
    else process.env.THUMBGATE_GOVERNANCE_MODE = prevMode;
    if (prevStrict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    else process.env.THUMBGATE_STRICT_ENFORCEMENT = prevStrict;
  }
});

// --- End-to-end through the real evaluation path ---------------------------------------
//
// Everything above tests pieces. This drives evaluateGatesAsync, the entrypoint the hook
// actually calls, because today's two P1s both had the same shape: correct in the unit,
// broken in the path a user reaches. A truth table is the only honest proof — "it denies"
// means nothing without "and it still permits the things it should".

const { execFileSync } = require('node:child_process');

function withRealRepo(run) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lease-e2e-'));
  const keys = ['STATE_PATH', 'STATS_PATH', 'CONSTRAINTS_PATH', 'SESSION_ACTIONS_PATH', 'GOVERNANCE_STATE_PATH'];
  const saved = {};
  for (const key of keys) {
    saved[key] = gatesEngine[key];
    gatesEngine[key] = path.join(stateDir, `${key.toLowerCase()}.json`);
  }
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lease-repo-'));
  // Absolute git path: resolving through PATH is the S4036 hazard flagged elsewhere in this repo.
  const git = (args) => execFileSync('/usr/bin/git', args, { cwd: repo, stdio: ['ignore', 'ignore', 'ignore'] });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git(['add', 'seed.txt']);
  git(['commit', '-m', 'init']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'code\n');

  return Promise.resolve(run(repo)).finally(() => {
    for (const key of keys) gatesEngine[key] = saved[key];
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
}

function editInScope(repo) {
  return gatesEngine.evaluateGatesAsync('Edit', {
    file_path: path.join(repo, 'src', 'app.js'),
    old_string: 'code',
    new_string: 'changed',
    cwd: repo,
  });
}

function rewriteScope(mutate) {
  const state = JSON.parse(fs.readFileSync(gatesEngine.governanceStatePath(), 'utf8'));
  mutate(state.taskScope);
  fs.writeFileSync(gatesEngine.governanceStatePath(), JSON.stringify(state));
}

test('e2e: a live lease permits an in-scope edit', async () => {
  await withRealRepo(async (repo) => {
    setTaskScope({ allowedPaths: ['src/**'], repoPath: repo, ttlMs: 15 * 60 * 1000 });
    const verdict = await editInScope(repo);
    assert.strictEqual(verdict, null, 'a live lease blocked work inside its own paths');
  });
});

test('e2e: an expired lease DENIES an in-scope edit, even in warn-by-default posture', () => inDefaultPosture(async () => {
  await withRealRepo(async (repo) => {
    setTaskScope({ allowedPaths: ['src/**'], repoPath: repo, ttlMs: 90 * 1000 });
    rewriteScope((scope) => { scope.expiresAt = Date.now() - 1000; });

    const verdict = await editInScope(repo);
    assert.ok(verdict, 'an expired lease permitted an in-scope edit through the real hook path');
    assert.strictEqual(verdict.decision, 'deny',
      `expired lease was downgraded to "${verdict.decision}" — the fail-closed guarantee does not survive the real path`);
    assert.strictEqual(verdict.gate, gatesEngine.TASK_SCOPE_LEASE_EXPIRED_GATE_ID);
    const floor = gatesEngine.evaluateBlockingFloor({ tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'src', 'app.js'), old_string: 'code', new_string: 'changed' }, cwd: repo });
    assert.strictEqual(floor && floor.gate, gatesEngine.TASK_SCOPE_LEASE_EXPIRED_GATE_ID);
  });
}));

// The installed hook does not stop at evaluateGatesAsync: run/runAsync then apply the posture,
// which is where an expired lease used to turn into a warning and the edit went through.
for (const entry of ['runAsync', 'run']) {
  test(`hook ${entry}: an expired lease refuses the edit in the default posture`, () => inDefaultPosture(async () => {
    await withRealRepo(async (repo) => {
      setTaskScope({ allowedPaths: ['src/**'], repoPath: repo, ttlMs: 90 * 1000 });
      rewriteScope((scope) => { scope.expiresAt = Date.now() - 1000; });

      const output = JSON.parse(await gatesEngine[entry]({
        tool_name: 'Edit',
        tool_input: { file_path: path.join(repo, 'src', 'app.js'), old_string: 'code', new_string: 'changed' },
        cwd: repo,
      }));
      assert.strictEqual(output.hookSpecificOutput && output.hookSpecificOutput.permissionDecision, 'deny',
        `the hook let an edit run under a lapsed lease: ${JSON.stringify(output).slice(0, 300)}`);
    });
  }));
}

test('e2e: a permanent scope still permits its own paths (no lease, no regression)', async () => {
  await withRealRepo(async (repo) => {
    setTaskScope({ allowedPaths: ['src/**'], repoPath: repo });
    rewriteScope((scope) => { scope.expiresAt = null; scope.leaseMs = null; });
    const verdict = await editInScope(repo);
    assert.strictEqual(verdict, null, 'a permanent scope stopped permitting its own paths');
  });
});

test('sibling session ids keep separate task-scope slots (#3522)', () => {
  process.env.THUMBGATE_SESSION_AGENT = 'agent-a';
  setTaskScope({ allowedPaths: ['vault/**'], summary: 'vault handoff' });
  assert.deepEqual(getScopeState().taskScope.allowedPaths, ['vault/**']);

  process.env.THUMBGATE_SESSION_AGENT = 'agent-b';
  setTaskScope({ allowedPaths: ['bin/**', 'package.json'], summary: 'thumbgate' });
  assert.deepEqual(getScopeState().taskScope.allowedPaths, ['bin/**', 'package.json']);

  process.env.THUMBGATE_SESSION_AGENT = 'agent-a';
  assert.deepEqual(
    getScopeState().taskScope.allowedPaths,
    ['vault/**'],
    'sibling set_task_scope must not rebind another session',
  );
  delete process.env.THUMBGATE_SESSION_AGENT;
});
