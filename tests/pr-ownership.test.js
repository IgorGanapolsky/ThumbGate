'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { census, inspect, mergedFindings } = require('../scripts/pr-ownership');

const list = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });

const gate = {
  name: 'Entire Gates', checkSuite: { app: { slug: 'entire' } },
  status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-10T10:00:00Z',
  detailsUrl: 'https://entire.com/gh/igorganapolsky/-/trails/2650/changes/ThumbGate/1638',
};

function pr(...gates) {
  const design = { name: 'design-review', status: 'COMPLETED', conclusion: 'SUCCESS',
    checkSuite: { workflowRun: { workflow: { name: 'Design review' } } } };
  return {
    number: 1, body: 'Agent-Owner: codex\nprivate description', headRefOid: 'abc', updatedAt: '2026-12-10T12:00:00Z',
    labels: list(), reviewThreads: list(), isDraft: false, isCrossRepository: false,
    commits: list({ commit: { oid: 'abc', statusCheckRollup: { contexts: list(design, ...gates) } } }),
  };
}

test('passing checks still require review follow-up and proof of delivery', () => {
  const item = pr(gate);
  item.reviewThreads = list({ isResolved: false }, { isResolved: true });
  const row = inspect(item, Date.parse(item.updatedAt));
  assert.deepEqual([row.owner, row.trail, row.threads], ['codex', 2650, 1]);
  assert.deepEqual(row.actions, ['Address review feedback', 'Verify final disposition and target branch CI']);
  assert.ok(!JSON.stringify(row).includes('private description'));
});

test('needs-igor does not mask CI failures, conflicts or in-progress Entire reviews', () => {
  const item = pr({ ...gate, status: 'IN_PROGRESS' }, { context: 'build', state: 'FAILURE' });
  const row = inspect({ ...item, labels: list({ name: 'needs-igor' }), mergeable: 'CONFLICTING', isDraft: true });
  assert.deepEqual([row.hold, row.failing], [false, ['build']]);
  for (const action of ['Resolve conflicts', 'Check Entire review', 'Track required approval', 'Confirm draft readiness with owner']) {
    assert.ok(row.actions.includes(action), action);
  }
});

test('a later ship-gate test cannot hide a failed CI test on the same head', () => {
  const job = (name, conclusion, startedAt) => ({
    name: 'test', checkSuite: { workflowRun: { workflow: { name } } }, status: 'COMPLETED', conclusion, startedAt,
  });
  const ci = job('CI', 'FAILURE', '2026-12-16T05:38:14Z');
  const ship = job('ship-gate', 'SUCCESS', '2026-12-16T05:38:33Z');
  const retry = job('CI', 'SUCCESS', '2026-12-16T05:39:00Z');
  for (const jobs of [[ci, ship], [ship, ci]]) {
    const row = inspect(pr(gate, ...jobs));
    assert.deepEqual(row.failing, ['test']);
    assert.ok(row.actions.includes('Fix CI'));
    assert.deepEqual(inspect(pr(gate, retry, ...jobs)).failing, []);
  }
});

test('missing, skipped or unrelated checks cannot stand in for a successful Entire review', () => {
  for (const item of [pr(), pr({ ...gate, conclusion: 'SKIPPED' }), pr({ ...gate, checkSuite: {} })]) {
    assert.ok(inspect(item).actions.includes('Check Entire review'));
  }
  assert.equal(inspect(pr({ ...gate, status: 'QUEUED', startedAt: null, conclusion: null }, gate)).entire, 'QUEUED');
  const newer = { ...gate, startedAt: '2026-12-11T10:00:00Z', conclusion: 'FAILURE' };
  const completed = { ...newer, startedAt: null, completedAt: newer.startedAt };
  for (const jobs of [[newer, gate], [gate, newer], [completed, gate]]) assert.equal(inspect(pr(...jobs)).entire, 'FAILURE');
  for (const startedAt of [gate.startedAt, undefined]) {
    assert.equal(inspect(pr({ ...gate, startedAt }, { ...newer, startedAt })).entire, 'FAILURE');
  }
});

test('owners are declarations only, ambiguous or absent aliases stay unclaimed', () => {
  for (const body of ['', 'Agent-Owner: unclaimed', 'Agent-Owner: x\nAgent-Owner: y', 'Agent-Owner: /tmp/session', 'Agent-Owner: sk-x', 'Agent-Owner: agent-12345678']) {
    const row = inspect({ ...pr(), body, labels: list({ name: 'igor-review' }), isCrossRepository: true },
      Date.parse('2026-12-11T12:00:00Z'));
    assert.equal(row.owner, null);
    assert.ok(row.hold && row.fork && row.actions.includes('Check for stalled work'));
  }
});

test('incomplete nested data or a changed head is flagged, absent checks are pending', () => {
  const item = pr(gate, { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' });
  assert.ok(inspect({ ...item, reviewThreads: { ...list(), pageInfo: { hasNextPage: true } } }).incomplete);
  assert.ok(inspect({ ...item, commits: list({ commit: { oid: 'abc' } }) }).pending.includes('design-review'));
  assert.ok(inspect({ ...item, headRefOid: 'def', commits: list({ commit: { oid: 'abc' } }) }).incomplete);
  const row = inspect({ ...item, headRefOid: 'def' });
  assert.deepEqual([row.incomplete, row.entire, row.trail, row.trailUrl], [true, 'MISSING', null, null]);
  assert.deepEqual([row.failing, row.pending], [[], []]);
});

test('census fetches the full queue and refuses failed, repeated or partial pages', () => {
  const page = (number, more) => ({ data: { repository: { pullRequests: {
    nodes: [{ ...pr(gate), number }], pageInfo: { hasNextPage: more, endCursor: 'after1' },
  } } } });
  assert.deepEqual(census(cursor => cursor === 'after1' ? page(2, false) : page(1, true)).map(r => r.number), [1, 2]);
  assert.throws(() => census(() => page(1, true)), /changed/);
  assert.throws(() => census(() => ({ errors: [{}], ...page(1, false) })), /Incomplete/);
  assert.throws(() => census(() => ({})), /Incomplete/);
  const partial = page(1, true);
  delete partial.data.repository.pullRequests.pageInfo.endCursor;
  assert.throws(() => census(() => partial), /Missing/);
});

function trailReport(gates = []) {
  const branch = 'codex/work';
  return {
    trail: { number: 2650, branch, url: gate.detailsUrl },
    details: { number: 2650, changes: [{ url: gate.detailsUrl, branch, mergeability: { head_sha: 'abc', gates } }] },
    findings: [{ severity: 'low' }], counts: { Open: 1 }, has_more: false,
  };
}

test('a failed Buildkite trial stays visible alongside a passing pipeline while Entire is pending', () => {
  const item = { ...pr({ ...gate, status: 'IN_PROGRESS' }), headRefName: 'codex/work' };
  const fetch = () => ({ data: { repository: { pullRequests: list(item) } } });
  const checks = ['thumbgate', 'trial'].map((name, i) => ({
    details_url: 'https://buildkite.com/org/' + name + '/builds/3',
    status: 'completed', conclusion: i ? 'failure' : 'success',
  }));
  const failed = { gate_key: 'buildkite', status: 'failed', head_sha: 'abc', evaluated_at_sha: 'abc',
    value: { total_count: 2, checks } };
  const get = (g) => census(fetch, () => trailReport([g]))[0];
  const row = get(failed);
  assert.deepEqual([row.entire, row.buildkite.status, row.incomplete], ['IN_PROGRESS', 'failed', false]);
  assert.deepEqual(row.buildkite.builds, checks.map(c => ({ url: c.details_url, result: c.conclusion })));
  assert.ok(row.actions.includes('Fix Buildkite failures'));
  const passed = get({ ...failed, status: 'passed', value: { total_count: 1, checks: checks.slice(0, 1) } });
  assert.equal(passed.buildkite.status, 'passed');
  assert.ok(!passed.actions.some(a => a.includes('Buildkite')));
  for (const patch of [{ evaluated_at_sha: 'old' }, { head_sha: 'old' }, { stale_reason: 'new head' },
    { status: 'passed', value: { total_count: 0, checks: [] } },
    { value: { total_count: 2, checks: checks.slice(1) } }]) {
    assert.equal(get({ ...failed, ...patch }).incomplete, true);
  }
  const pending = get({ ...failed, status: 'pending', value: { total_count: 0, checks: [] } });
  assert.ok(pending.actions.includes('Verify Buildkite results'));
  const unsafe = { ...checks[0], details_url: 'https://buildkite.com.evil.invalid/org/project/builds/4?private' };
  const invalid = get({ ...failed, value: { total_count: 1, checks: [unsafe] } });
  assert.ok(invalid.incomplete);
  assert.doesNotMatch(JSON.stringify(invalid), /private/);
  const old = trailReport([failed]);
  old.details.changes[0].mergeability.head_sha = 'old';
  assert.equal(census(fetch, () => old)[0].incomplete, true);
});

test('direct Trail lookup catches low-severity findings on a green gate and refuses false zeroes', () => {
  const fetch = () => ({ data: { repository: { pullRequests: list({ ...pr(gate), headRefName: 'codex/work' }) } } });
  const report = trailReport();
  const view = { url: 'https://github.com/IgorGanapolsky/ThumbGate/pull/7', headRefOid: 'abc', headRefName: 'codex/work' };
  const clean = { ...report, findings: [], counts: { Open: 0 } };
  assert.equal(mergedFindings({ ...view, statusCheckRollup: [gate] }, () => clean), 0);
  for (const [conclusion, expected] of [['SUCCESS', 1], ['SKIPPED', null], ['NEUTRAL', null]]) {
    assert.equal(mergedFindings({ ...view, statusCheckRollup: [{ ...gate, conclusion }] }, () => report), expected);
  }
  assert.equal(mergedFindings(view), null);
  assert.equal(mergedFindings({ ...view, headRefOid: 'other', statusCheckRollup: [gate] }, () => clean), null);
  const [row] = census(fetch, () => report);
  assert.ok(row.entire === 'SUCCESS' && row.openFindings === 1 && row.actions.includes('Address Entire findings'));
  for (const read of [() => { throw new Error('CLI unavailable'); }, () => ({ ...report, has_more: true }),
    () => ({ ...report, findings: [] }), () => ({ ...report, trail: { number: 2650, branch: 'old' } })]) {
    const [partial] = census(fetch, read);
    assert.deepEqual([partial.openFindings, partial.incomplete, partial.entire], [null, true, 'SUCCESS']);
  }
});

test('CLI reads GitHub and Entire, rejects partial results and redacts provider errors', (t) => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pr-ownership-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'providers.cjs');
  const repo = 'fixture/demo', url = 'https://entire.com/gh/fixture/-/trails/2650/changes/demo/123';
  const item = { ...pr({ ...gate, detailsUrl: url }), headRefName: 'codex/work' };
  const report = JSON.stringify(trailReport()).replaceAll(gate.detailsUrl, url);
  fs.writeFileSync(stub, `
    const assert = require('node:assert/strict');
    require('node:child_process').execFileSync = (cmd, args, options) => {
      if (cmd === 'gh') {
        assert.equal(options.env.GH_TOKEN, 'fixture');
        assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
        assert.ok(args.includes('owner=fixture') && args.includes('name=demo'));
        return process.env.RESPONSE;
      }
      assert.equal(cmd, 'entire');
      const show = args[1] === 'show';
      const operation = show ? ['show'] : ['finding', 'list'];
      assert.deepEqual(args.slice(0, operation.length + 4), ['trail', ...operation, '2650', '--project', 'gh/fixture']);
      return JSON.stringify(show ? (${report}).details : ${report});
    };
  `);
  const run = RESPONSE => spawnSync(process.execPath, ['--require', stub, require.resolve('../scripts/pr-ownership'), '--entire', '--repo', repo],
    { encoding: 'utf8', env: { GH_PAT: 'fixture', RESPONSE } });
  const page = pr => JSON.stringify({ data: { repository: { pullRequests: list(pr) } } });
  const ok = run(page(item));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout)[0].openFindings, 1);
  assert.equal(run(page({ ...item, headRefOid: 'changed' })).status, 1);
  const failed = run('private-provider-error');
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.doesNotMatch(failed.stderr, /private-provider-error/);
});

test('a Trail URL for another project cannot redirect the CLI to an unrelated review', () => {
  const item = pr({ ...gate, detailsUrl: 'https://entire.com/gh/another/-/trails/2650/changes/ThumbGate/1' });
  assert.equal(inspect(item).trail, null);
  assert.ok(census(() => ({ data: { repository: { pullRequests: list(item) } } }), trailReport)[0].incomplete);
  assert.throws(() => census(null, null, '../malformed'), /Expected owner/);
});
