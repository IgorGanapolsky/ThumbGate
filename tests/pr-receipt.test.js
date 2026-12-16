'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReceipt, classify } = require('../scripts/pr-receipt');

test('no selected tests means evidence depth none', () => {
  assert.equal(classify(['docs/a.md'], [], undefined, { exists: () => true }).depth, 'none');
  assert.match(buildReceipt({ changed: ['docs/a.md'], tests: [] }), /Evidence depth: none/);
});

test('unit tests only, on a contract surface, tell the reviewer it is unverified against consumers', () => {
  const out = buildReceipt({ changed: ['config/openapi/openapi.yaml'], tests: ['tests/openapi.test.js'] });
  assert.match(out, /Evidence depth: unit/);
  assert.match(out, /Contract surface touched:\*\* `config\/openapi\/openapi\.yaml`/);
  assert.match(out, /treat this as unverified/);
});

test('an end-to-end test raises depth, and the always-run baseline does not count', () => {
  const tests = ['tests/e2e-product-flows.test.js', 'tests/foo.test.js'];
  assert.equal(classify(['scripts/foo.js'], tests, { fastTests: [], evidence: { contractPaths: [] } }, { exists: () => true }).depth, 'integration');
  const out = buildReceipt({ changed: ['scripts/foo.js'], tests, baseline: ['tests/e2e-product-flows.test.js'] });
  assert.match(out, /Evidence depth: unit/);
  assert.match(out, /1 test file chosen for this diff \(1 unit, 0 integration or end-to-end\), plus 1 always-run baseline/);
});

test('the receipt never claims production or older-version checks', () => {
  assert.match(buildReceipt({ changed: ['a.js'], tests: ['tests/a.test.js'] }), /Not verified by this receipt:\*\* behavior in production, older installed versions/);
});

test('a rerun refreshes only the marked receipt block and leaves a hand-written body alone', () => {
  const { wrapReceipt, refreshReceipt } = require('../scripts/pr-receipt');
  const body = `## What Changed\n\n- x\n\n${wrapReceipt('old receipt')}\n\nShipped.`;
  const next = refreshReceipt(body, 'new receipt');
  assert.match(next, /new receipt/);
  assert.doesNotMatch(next, /old receipt/);
  assert.ok(next.startsWith('## What Changed') && next.endsWith('Shipped.'));
  assert.equal(refreshReceipt('hand written body', 'new receipt'), null);
});

test('adapter docs are not a contract surface, and a tests/e2e directory name does not count as integration', () => {
  assert.match(buildReceipt({ changed: ['adapters/claw/CLAW.md'], tests: [] }), /Contract surface touched: none/);
  assert.match(buildReceipt({ changed: ['adapters/claw/index.js'], tests: [] }), /Contract surface touched:\*\* `adapters\/claw\/index.js`/);
  assert.match(buildReceipt({ changed: ['a.js'], tests: ['tests/e2e/plain.test.js'] }), /Evidence depth: unit/);
});

test('a receipt whose evidence cannot be computed says so instead of throwing', () => {
  const out = buildReceipt({ changed: ['a.js'], tests: ['tests/a.test.js'], exists: () => { throw new Error('boom'); } });
  assert.match(out, /Evidence depth could not be computed here/);
});

test('gate activity: blocks, overrides and the advisory host list reach the receipt, with the log digest', () => {
  const recap = { totals: { blocks: 3, held: 2, overridden: 1, rerunAllowed: 0 }, warnings: 4, lessons: { down: 2 }, oversight: { digest: 'abcdef0123456789ffff' }, since: '2026-12-06T10:00:00.000Z', until: '2026-12-07T18:00:00.000Z' };
  const out = buildReceipt({ changed: ['a.js'], tests: ['tests/a.test.js'], gate: recap });
  assert.match(out, /### ThumbGate activity on this branch/);
  assert.match(out, /Blocks: \*\*3\*\* \(held 2, overridden 1, re-run and allowed 0\); warnings that did not block: 4; thumbs-down lessons captured: 2/);
  assert.match(out, /abcdef0123456789/);
  assert.match(out, /Window: 2026-12-06 10:00 to 2026-12-07 18:00 UTC/);
  assert.match(out, /Work done before that first commit can predate it/);
  assert.doesNotMatch(out, /recomputable/);
  assert.ok(require('../scripts/pr-receipt').branchWindowMs('origin/main') >= 24 * 60 * 60 * 1000, 'the window is never under a day');
  assert.match(out, /Advisory only \(warns, cannot deny\): .*Cline/);
});

test('gate activity: no records says so and never claims nothing was blocked', () => {
  const out = buildReceipt({ changed: ['a.js'], tests: [], gate: { totals: { blocks: 0 }, warnings: 0, lessons: { down: 0 } } });
  assert.match(out, /No ThumbGate records on the machine that built this receipt/);
  assert.match(out, /does not show that nothing was blocked/);
  assert.doesNotMatch(buildReceipt({ changed: ['a.js'], tests: [] }), /ThumbGate activity/);
});

test('advisory hosts come from the product facts and leave out hosts that deny', () => {
  const { advisoryHosts } = require('../scripts/pr-receipt');
  const hosts = advisoryHosts({ runtimes: [{ name: 'A', level: 'Denied and Warning' }, { name: 'B', level: 'Advisory' }, { name: 'C', level: 'Shell commands: Denied. Other tools: Advisory' }] });
  assert.deepEqual(hosts, ['B']);
});
