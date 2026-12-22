'use strict';
// Inside an authenticated tenant scope the pre-action checks must keep judging risky actions.
// The workflow sentinel once threw there (it named the server-wide store), which refused every
// hosted call by accident. It must reach the same verdict as outside a scope: never skip, and
// never pass what it cannot decide.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-scope-')));
process.env.THUMBGATE_FEEDBACK_DIR = dir;
const { evaluateWorkflowSentinel } = require('../scripts/workflow-sentinel');
const { evaluateGatesAsync } = require('../scripts/gates-engine');
const { withDataScope } = require('../scripts/feedback-scope');

const scoped = (fn) => withDataScope({ kind: 'tenant', feedbackDir: path.join(dir, 'tenants', 't1'), tenantId: 't1' }, fn);

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('sentinel reaches the same warning inside a scope as outside it', () => {
  const input = { command: 'rm -rf /' };
  const outside = evaluateWorkflowSentinel('Bash', input, {});
  const inside = scoped(() => evaluateWorkflowSentinel('Bash', input, {}));
  assert.equal(outside.decision, 'warn');
  assert.equal(inside.decision, outside.decision);
  assert.equal(inside.riskScore, outside.riskScore);
});

for (const [command, gate] of [['rm -rf /', 'rm-rf-home-or-root'], ['terraform destroy -auto-approve', 'terraform-destroy']]) {
  test(`a scoped account's risky call is still refused: ${command}`, async () => {
    const outside = await evaluateGatesAsync('Bash', { command });
    const inside = await scoped(() => evaluateGatesAsync('Bash', { command }));
    assert.equal(outside.decision, 'deny');
    assert.equal(inside.decision, 'deny');
    assert.equal(inside.gate, gate);
  });
}

test('a harmless call is not refused inside a scope', async () => {
  const inside = await scoped(() => evaluateGatesAsync('Bash', { command: 'ls' }));
  assert.ok(!inside || inside.decision !== 'deny');
});

test('scoped sentinel writes nothing outside the tenant folder', () => {
  const before = fs.readdirSync(dir).sort();
  scoped(() => evaluateWorkflowSentinel('Bash', { command: 'ls' }, {}));
  const added = fs.readdirSync(dir).filter((name) => !before.includes(name) && name !== 'tenants');
  assert.deepEqual(added, []);
  // The tenants folder may only hold this tenant's own store, never a sibling or server-wide path.
  const tenantsDir = path.join(dir, 'tenants');
  const siblings = fs.existsSync(tenantsDir) ? fs.readdirSync(tenantsDir).filter((name) => name !== 't1') : [];
  assert.deepEqual(siblings, []);
});
