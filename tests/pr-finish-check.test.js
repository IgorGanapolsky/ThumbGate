'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  detectPackagedFileChanges,
  evaluatePrFinishChecks,
  formatFinishReport,
  validateWorkflowYamlFiles,
  validateYamlText,
} = require('../scripts/pr-finish-check');

test('validateYamlText rejects leading double-quoted run scalar with trailing args and accepts quoted forms', () => {
  const broken = [
    'name: Publish',
    'jobs:',
    '  publish:',
    '    steps:',
    '      - name: Validate',
    '        run: "$RUNNER_TEMP/bin/mcp-publisher" validate',
  ].join('\n');
  const bad = validateYamlText(broken, '.github/workflows/mcp-registry-publish.yml');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Line 6/);

  const fixed = broken.replace(
    'run: "$RUNNER_TEMP/bin/mcp-publisher" validate',
    'run: \'"$RUNNER_TEMP/bin/mcp-publisher" validate\'',
  );
  assert.equal(validateYamlText(fixed, '.github/workflows/mcp-registry-publish.yml').ok, true);

  const commented = broken.replace(
    'run: "$RUNNER_TEMP/bin/mcp-publisher" validate',
    'run: "echo hi" # explain this step',
  );
  assert.equal(validateYamlText(commented, '.github/workflows/ok.yml').ok, true);
});

test('validateWorkflowYamlFiles validates changed workflow YAML files on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pr-finish-'));
  try {
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'ok.yml'), 'name: Ok\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n');
    fs.writeFileSync(path.join(wfDir, 'bad.yml'), 'name: Bad\njobs:\n  t:\n    steps:\n      - run: "$TMP/tool" arg\n');
    const okRes = validateWorkflowYamlFiles(['.github/workflows/ok.yml', 'README.md'], dir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.checked, 1);
    const badRes = validateWorkflowYamlFiles(['.github/workflows/bad.yml'], dir);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.failures.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectPackagedFileChanges identifies packaged file changes and receipt presence', () => {
  const pkgFiles = ['bin/', 'scripts/tdd-gate.js', 'server.json'];
  const withoutReceipt = detectPackagedFileChanges(['scripts/tdd-gate.js', 'tests/tdd-gate.test.js'], pkgFiles);
  assert.equal(withoutReceipt.needsReceiptCheck, true);
  assert.equal(withoutReceipt.hasReceiptInDiff, false);
  assert.deepEqual(withoutReceipt.touchedPackagedFiles, ['scripts/tdd-gate.js']);

  const withReceipt = detectPackagedFileChanges(
    ['scripts/tdd-gate.js', 'tests/package-budget/receipts/2026-12-30-tdd.json'],
    pkgFiles,
  );
  assert.equal(withReceipt.needsReceiptCheck, true);
  assert.equal(withReceipt.hasReceiptInDiff, true);

  const nonPackaged = detectPackagedFileChanges(['scripts/pr-finish-gate.js', 'tests/pr-finish-gate.test.js'], pkgFiles);
  assert.equal(nonPackaged.needsReceiptCheck, false);
});

test('evaluatePrFinishChecks aggregates PASS/FAIL deterministically and formats readable output', () => {
  const pass = evaluatePrFinishChecks({
    changedFiles: ['scripts/pr-finish-check.js'],
    pkgFiles: ['bin/'],
    prSizeResult: { ok: true, stdout: 'pr-size ok: 120/1000' },
    workflowYamlResult: { ok: true, checked: 0, failures: [] },
    codeqlResult: { ok: true, stdout: 'codeql-preflight PASS' },
    changesetResult: { ok: true, stdout: 'changeset ok' },
    egmResult: { ok: true, required: false, detail: 'no protected files changed' },
  });
  assert.equal(pass.ok, true);
  assert.match(formatFinishReport(pass), /PR Finish Gate: PASS/);

  const fail = evaluatePrFinishChecks({
    changedFiles: ['scripts/tdd-gate.js'],
    pkgFiles: ['scripts/tdd-gate.js'],
    prSizeResult: { ok: false, stderr: 'pr-size failed: 1004/1000' },
    workflowYamlResult: { ok: true, checked: 0, failures: [] },
    codeqlResult: { ok: true, stdout: 'codeql-preflight PASS' },
    changesetResult: { ok: false, stderr: 'missing changeset' },
    egmResult: { ok: false, required: true, detail: 'missing GO stamp' },
  });
  assert.equal(fail.ok, false);
  const text = formatFinishReport(fail);
  assert.match(text, /\[FAIL\] pr-size/);
  assert.match(text, /\[FAIL\] changeset-check/);
  assert.match(text, /\[WARN\] package-budget-receipt/);
  assert.match(text, /\[FAIL\] design-review/);
});
