'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { evaluateAll, formatTable } = require('../scripts/eval-success-criteria.js');

const ROOT = path.resolve(__dirname, '..');

test('multidimensional success criteria suite passes across all 8 dimensions', async () => {
  const report = await evaluateAll();
  assert.equal(report.allPassed, true, `Failed dimensions:\n${formatTable(report)}\n${JSON.stringify(report.dimensions, null, 2)}`);
  assert.equal(report.dimensions.taskFidelity.sealIntact, true);
  assert.equal(report.dimensions.adversarialEdgeCases.fp, 0, 'Zero false positives on benign look-alike edge cases');
  assert.ok(report.dimensions.adversarialEdgeCases.f1 >= 0.95);
  assert.equal(report.dimensions.privacyPreservation.violations.length, 0);
  assert.ok(report.dimensions.latency.warmP50Ms <= 50);
  assert.ok(report.dimensions.latency.patternP95Ms <= 100);
  assert.equal(report.dimensions.costAndCacheHygiene.staticPrefixesClean, true);
  assert.equal(report.dimensions.costAndCacheHygiene.workflowBudgetCapsPresent, true);
  assert.equal(report.dimensions.hallucinationReduction.missing.length, 0);
  assert.equal(report.dimensions.injectionLeakAndOutputDefense.issues.length, 0);
  assert.equal(report.dimensions.consistency.agreementRate, 1);
});

test('claude-code-review workflow wires anthropics/claude-code-action with full Anthropic guardrail suite', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'claude-code-review.yml'), 'utf8');
  assert.match(workflow, /uses:\s+anthropics\/claude-code-action@[a-f0-9]{40}/);
  assert.match(workflow, /^\s+pull_request:/m, 'pull_request trigger must be active');
  assert.match(workflow, /^\s+issue_comment:/m, 'issue_comment trigger must be active for @claude');
  assert.match(workflow, /allow_fork_prs:\s*false/, 'must block untrusted fork PR execution');
  assert.match(workflow, /restrict_untrusted_prs:\s*true/, 'must restrict untrusted PR tool execution');
  assert.match(workflow, /--max-turns\s+\d+/, 'workflow must bound turns for cost/latency control');
  assert.match(workflow, /claude-haiku-5-5/, 'workflow should use fast low-latency model for PR review');
  assert.match(workflow, /eval-success-criteria\.js/, 'workflow should run deterministic $0 criteria before LLM review');
  assert.match(workflow, /<untrusted_content_policy>/, 'workflow prompt must isolate untrusted diff/comment content');
  assert.match(workflow, /<output_format>/, 'workflow prompt must specify deterministic output format');
  assert.match(workflow, /UNKNOWN/, 'workflow prompt must explicitly permit uncertainty to reduce hallucinations');
});

test('deployable claude-code-action ThumbGate template installs thumbgate@thumbgate-marketplace with guardrails', () => {
  const templatePath = path.join(ROOT, 'deploy', 'github-actions', 'claude-code-action-thumbgate.yml');
  const template = fs.readFileSync(templatePath, 'utf8');
  assert.match(template, /anthropics\/claude-code-action@v1/);
  assert.match(template, /plugin_marketplaces:\s*"https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\.git"/);
  assert.match(template, /plugins:\s*"thumbgate@thumbgate-marketplace"/);
  assert.match(template, /--max-turns\s+\d+/);
  assert.match(template, /<untrusted_content_policy>/);
  assert.match(template, /<output_format>/);
  assert.match(template, /UNKNOWN/);
});
