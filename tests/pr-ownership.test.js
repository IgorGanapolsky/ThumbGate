'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { census, inspect } = require('../scripts/pr-ownership');

function list(...nodes) {
  return { nodes, pageInfo: { hasNextPage: false } };
}

const gate = {
  name: 'Entire Gates', checkSuite: { app: { slug: 'entire' } },
  status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-10T10:00:00Z',
  detailsUrl: 'https://entire.com/gh/igorganapolsky/-/trails/2650/changes/ThumbGate/1638',
};

function pr(...gates) {
  const design = {
    name: 'design-review', checkSuite: { workflowRun: { workflow: { name: 'Design review' } } },
    status: 'COMPLETED', conclusion: 'SUCCESS',
  };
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
  assert.equal(row.owner, 'codex');
  assert.equal(row.trail, 2650);
  assert.equal(row.threads, 1);
  assert.deepEqual(row.actions, ['Address review feedback', 'Verify final disposition and target branch CI']);
  assert.ok(!JSON.stringify(row).includes('private description'));
});

test('needs-igor does not mask CI failures, conflicts or in-progress Entire reviews', () => {
  const item = pr(
    { ...gate, status: 'IN_PROGRESS' },
    { context: 'build', state: 'FAILURE' },
  );
  item.labels = list({ name: 'needs-igor' });
  item.mergeable = 'CONFLICTING';
  item.isDraft = true;
  const row = inspect(item);
  assert.equal(row.hold, false);
  assert.deepEqual(row.failing, ['build']);
  assert.ok(row.actions.includes('Resolve conflicts'));
  assert.ok(row.actions.includes('Check Entire review'));
  assert.ok(row.actions.includes('Track required approval'));
  assert.ok(row.actions.includes('Confirm draft readiness with owner'));
});

test('missing, skipped or unrelated checks cannot stand in for a successful Entire review', () => {
  for (const item of [pr(), pr({ ...gate, conclusion: 'SKIPPED' }), pr({ ...gate, checkSuite: {} })]) {
    assert.ok(inspect(item).actions.includes('Check Entire review'));
  }
  const newer = { ...gate, startedAt: '2026-12-11T10:00:00Z', conclusion: 'FAILURE' };
  assert.equal(inspect(pr(newer, gate)).entire, 'FAILURE');
  assert.equal(inspect(pr(gate, newer)).entire, 'FAILURE');
});

test('owners are declarations only, ambiguous or absent aliases stay unclaimed', () => {
  for (const body of ['', 'Agent-Owner: unclaimed', 'Agent-Owner: x\nAgent-Owner: y', 'Agent-Owner: /tmp/session', 'Agent-Owner: sk-x', 'Agent-Owner: agent-12345678']) {
    const row = inspect({ ...pr(), body, labels: list({ name: 'igor-review' }), isCrossRepository: true },
      Date.parse('2026-12-11T12:00:00Z'));
    assert.equal(row.owner, null);
    assert.ok(row.hold && row.fork);
    assert.ok(row.actions.includes('Check for stalled work'));
  }
});

test('incomplete nested data or a changed head is flagged, absent checks are pending', () => {
  const item = pr(gate);
  item.reviewThreads.pageInfo.hasNextPage = true;
  assert.ok(inspect(item).incomplete);
  item.reviewThreads = list();
  item.commits.nodes[0].commit.statusCheckRollup = null;
  assert.ok(inspect(item).pending.includes('design-review'));
  item.headRefOid = 'def';
  assert.ok(inspect(item).incomplete);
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

test('direct Trail lookup catches low-severity findings on a green gate and refuses false zeroes', () => {
  const fetch = () => ({ data: { repository: { pullRequests: list({ ...pr(gate), headRefName: 'codex/work' }) } } });
  const report = { trail: { number: 2650, branch: 'codex/work' }, findings: [{ severity: 'low' }],
    counts: { Open: 1 }, has_more: false };
  const [row] = census(fetch, () => report);
  assert.equal(row.entire, 'SUCCESS');
  assert.equal(row.openFindings, 1);
  assert.ok(row.actions.includes('Address Entire findings'));
  for (const read of [() => { throw new Error('CLI unavailable'); }, () => ({ ...report, has_more: true }),
    () => ({ ...report, findings: [] }), () => ({ ...report, trail: { number: 2650, branch: 'old' } })]) {
    const [partial] = census(fetch, read);
    assert.equal(partial.openFindings, null);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.entire, 'SUCCESS');
  }
});

test('CLI reads GitHub and Entire, rejects partial results and redacts provider errors', (t) => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pr-ownership-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'providers.cjs');
  fs.writeFileSync(stub, `
    const assert = require('node:assert/strict');
    require('node:child_process').execFileSync = (cmd, args) => {
      if (cmd === 'gh') {
        const page = JSON.parse(process.env.QUEUE_PAGE);
        assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
        assert.ok(args.includes('owner=fixture') && args.includes('name=demo'));
        return JSON.stringify({ data: { repository: { pullRequests: page } } });
      }
      assert.equal(cmd, 'entire');
      assert.equal(args[5], 'gh/fixture');
      assert.deepEqual(args.slice(0, 4), ['trail', 'finding', 'list', '2650']);
      return JSON.stringify({ trail: { number: 2650, branch: 'codex/fixture' },
        counts: { Open: 0 }, has_more: false, findings: [] });
    };
  `);
  const run = (json) => spawnSync(process.execPath, ['--require', stub, require.resolve('../scripts/pr-ownership'), '--entire', '--repo', 'fixture/demo'], {
    encoding: 'utf8', env: { ...process.env, QUEUE_PAGE: json },
  });
  const item = { ...pr({ ...gate, detailsUrl: 'https://entire.com/gh/fixture/-/trails/2650/changes/demo/123' }),
    headRefName: 'codex/fixture' };
  const ok = run(JSON.stringify(list(item)));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout)[0].openFindings, 0);
  assert.equal(run(JSON.stringify(list({ ...item, headRefOid: 'changed' }))).status, 1);
  const failed = run('private-provider-error');
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.doesNotMatch(failed.stderr, /private-provider-error/);
});

test('a Trail URL for another project cannot redirect the CLI to an unrelated review', () => {
  const item = pr({ ...gate, detailsUrl: 'https://entire.com/gh/another/-/trails/2650/changes/ThumbGate/1' });
  assert.equal(inspect(item).trail, null);
  assert.throws(() => census(null, null, '../malformed'), /Expected owner/);
});
