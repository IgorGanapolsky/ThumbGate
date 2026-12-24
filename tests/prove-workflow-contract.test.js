const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runWorkflowContractProof } = require('../scripts/prove-workflow-contract');

let proofDir;
let report;

test('workflow contract proof harness setup', () => {
  proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-workflow-contract-proof-'));
  report = runWorkflowContractProof({ proofDir });
});

test('workflow contract proof: zero failures', () => {
  assert.equal(report.summary.failed, 0);
});

test('workflow contract proof: writes report.json', () => {
  assert.ok(fs.existsSync(path.join(proofDir, 'report.json')));
});

test('workflow contract proof: writes report.md', () => {
  assert.ok(fs.existsSync(path.join(proofDir, 'report.md')));
});

test('workflow contract proof: required checks pass', () => {
  const requiredChecks = [
    'workflow.contract.complete',
    'issue.template.complete',
    'pull_request.template.complete',
    'readme.links.contracts',
  ];

  requiredChecks.forEach((name) => {
    const found = report.checks.find((check) => check.name === name);
    assert.ok(found, `missing proof check "${name}"`);
    assert.equal(found.passed, true, `${name} should pass`);
  });
});

test('workflow contract proof: cleanup', () => {
  fs.rmSync(proofDir, { recursive: true, force: true });
});

// ---- negative paths and report content: a proof that cannot fail proves nothing --------------

const { spawnSync } = require('node:child_process');
const { toMarkdown } = require('../scripts/prove-workflow-contract');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('workflow contract proof: a project with no contract files fails every check and says why', () => {
  const emptyRoot = tempDir('tg-contract-empty-');
  try {
    const broken = runWorkflowContractProof({ projectRoot: emptyRoot, writeArtifacts: false });
    assert.equal(broken.summary.passed, 0);
    assert.equal(broken.summary.failed, 4);
    assert.equal(broken.checks.length, 4);
    assert.ok(broken.checks.every((check) => check.passed === false), 'no check may pass on an empty project');
    assert.ok(broken.issues.length > 0, 'failure must list its issues');
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('workflow contract proof: the real project passes with the details a reader needs', () => {
  const passing = runWorkflowContractProof({ writeArtifacts: false });
  assert.deepEqual(passing.summary, { passed: 4, failed: 0 });
  assert.deepEqual(passing.issues, []);
  const byName = Object.fromEntries(passing.checks.map((check) => [check.name, check]));
  assert.ok(byName['workflow.contract.complete'].details.headingsFound.length > 0, 'headings found are reported');
  assert.ok(byName['workflow.contract.complete'].details.proofCommandsFound.length > 0, 'proof commands found are reported');
  assert.ok(byName['issue.template.complete'].details.fieldIdsFound.length > 0, 'issue template fields are reported');
  assert.ok(byName['pull_request.template.complete'].details.sectionsFound.length > 0, 'PR template sections are reported');
});

test('workflow contract proof: writeArtifacts false writes nothing, and the written report matches the returned one', () => {
  const quietDir = path.join(tempDir('tg-contract-quiet-'), 'out');
  const writtenDir = tempDir('tg-contract-written-');
  try {
    runWorkflowContractProof({ proofDir: quietDir, writeArtifacts: false });
    assert.equal(fs.existsSync(quietDir), false, 'nothing is created when artifacts are off');
    const returned = runWorkflowContractProof({ proofDir: writtenDir });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(writtenDir, 'report.json'), 'utf8')), returned);
  } finally {
    fs.rmSync(path.dirname(quietDir), { recursive: true, force: true });
    fs.rmSync(writtenDir, { recursive: true, force: true });
  }
});

test('workflow contract proof: THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR chooses the output folder', () => {
  const envDir = tempDir('tg-contract-env-');
  const previous = process.env.THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR;
  process.env.THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR = envDir;
  try {
    runWorkflowContractProof();
    assert.ok(fs.existsSync(path.join(envDir, 'report.json')));
    assert.ok(fs.existsSync(path.join(envDir, 'report.md')));
  } finally {
    if (previous === undefined) delete process.env.THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR;
    else process.env.THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR = previous;
    fs.rmSync(envDir, { recursive: true, force: true });
  }
});

test('workflow contract proof: the markdown lists summary, files and checks, and issues only on failure', () => {
  const emptyRoot = tempDir('tg-contract-md-');
  try {
    const failing = runWorkflowContractProof({ projectRoot: emptyRoot, writeArtifacts: false });
    const failingMd = toMarkdown(failing);
    assert.match(failingMd, /^# Workflow Contract Proof Report\n/);
    assert.match(failingMd, /Summary: 0 passed, 4 failed/);
    assert.match(failingMd, /## Validated Files/);
    assert.match(failingMd, /- workflow\.contract\.complete: FAIL/);
    assert.match(failingMd, /- readme\.links\.contracts: FAIL/);
    assert.match(failingMd, /## Issues\n\n- /);
    assert.ok(failingMd.endsWith('\n') && !failingMd.endsWith('\n\n'), 'exactly one trailing newline');

    const passingMd = toMarkdown(runWorkflowContractProof({ writeArtifacts: false }));
    assert.match(passingMd, /Summary: 4 passed, 0 failed/);
    assert.match(passingMd, /- pull_request\.template\.complete: PASS/);
    assert.doesNotMatch(passingMd, /## Issues/);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('workflow contract proof: the CLI exits 0 and prints the report when the contract holds', () => {
  const outDir = tempDir('tg-contract-cli-');
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'prove-workflow-contract.js')], {
      env: { ...process.env, THUMBGATE_WORKFLOW_CONTRACT_PROOF_DIR: outDir }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Summary: 4 passed, 0 failed/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
