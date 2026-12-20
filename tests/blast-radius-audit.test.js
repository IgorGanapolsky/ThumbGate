'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { scan, executiveReport, riskTier } = require('../scripts/blast-radius-audit');
const { parsePolicy, compile, HARNESSES } = require('../scripts/policy-compiler');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-'));
  fs.writeFileSync(path.join(root,'CLAUDE.md'), 'be careful');
  fs.writeFileSync(path.join(root,'.env'), 'SECRET=never-read-this');
  fs.mkdirSync(path.join(root,'infra'));
  fs.writeFileSync(path.join(root,'infra','run.sh'), 'terraform destroy -auto-approve');
  fs.writeFileSync(path.join(root,'.mcp.json'), '{}');
  fs.mkdirSync(path.join(root,'.claude'));
  return root;
}
test('audit finds blast radius, tiers HIGH, never leaks secret contents', () => {
  const r = scan(fixture());
  assert.ok(r.counts.HIGH >= 2);
  assert.ok(r.harnesses.includes('Claude Code'));
  assert.strictEqual(r.hasGate, false);
  const report = executiveReport(r);
  assert.ok(report.includes('mandatory-human-gate'));
  assert.ok(!report.includes('never-read-this'));
});
test('risk rubric tiers', () => {
  assert.strictEqual(riskTier({kind:'credential-path'}), 'HIGH');
  assert.strictEqual(riskTier({kind:'mcp-server'}), 'MEDIUM');
  assert.strictEqual(riskTier({kind:'agent-config'}), 'LOW');
});
test('thumbgate.yaml compiles identically across harnesses incl Grok Build', () => {
  const p = parsePolicy('org: acme\ndeny:\n  - terraform destroy\nsensitive_paths:\n  - infra/prod\napprovers:\n  - platform-lead\n');
  const out = compile(p);
  assert.deepStrictEqual(out.map(o=>o.harness), HARNESSES);
  assert.ok(out.every(o => o.rules.length === 2 && o.hook === 'PreToolUse'));
});
test('unknown policy key fails closed', () => {
  assert.throws(() => parsePolicy('org: acme\nallow_all: true\n'), /fail closed/);
});
