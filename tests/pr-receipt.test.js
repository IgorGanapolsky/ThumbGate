'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReceipt, classify } = require('../scripts/pr-receipt');

test('no selected tests means evidence depth none', () => {
  assert.equal(classify(['docs/a.md'], [], undefined, { exists: () => true }).depth, 'none');
  assert.match(buildReceipt({ changed: ['docs/a.md'], tests: [] }), /Evidence depth: none/);
});

test('unit tests only, on a contract surface, tell the reviewer it is unverified against consumers', () => {
  const out = buildReceipt({ changed: ['openapi/openapi.yaml'], tests: ['tests/openapi.test.js'] });
  assert.match(out, /Evidence depth: unit/);
  assert.match(out, /Contract surface touched:\*\* `openapi\/openapi.yaml`/);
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
