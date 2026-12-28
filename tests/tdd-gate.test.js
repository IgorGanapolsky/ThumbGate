'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tddGate = require('../scripts/tdd-gate');
const skillPacks = require('../scripts/skill-packs');
const gateCore = require('../scripts/gate-check-core');
const gatesEngine = require('../scripts/gates-engine');

const makeTempDir = (prefix = 'tg-tdd-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const makeGitRepo = (base, name = 'repo') => {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
};
const baseEnv = (stateDir, extra = {}) => ({
  ...process.env,
  HOME: stateDir,
  THUMBGATE_STATE_DIR: stateDir,
  THUMBGATE_FEEDBACK_DIR: path.join(stateDir, 'feedback'),
  THUMBGATE_CONTEXTFS_DIR: path.join(stateDir, 'contextfs'),
  THUMBGATE_HOOK_LESSONS: '0',
  THUMBGATE_NO_TELEMETRY: '1',
  THUMBGATE_TELEMETRY: '0',
  THUMBGATE_STRICT_ENFORCEMENT: '0',
  THUMBGATE_GOVERNANCE_MODE: '',
  THUMBGATE_HOTFIX_BYPASS: '0',
  THUMBGATE_TDD_GATE: '',
  THUMBGATE_HARD_BLOCK_GATES: '',
  ...extra,
});

test('BUILTIN_PACKS includes tdd-gate with discovery, matchSkillPacks, and validation', () => {
  assert.ok(skillPacks.BUILTIN_PACKS['tdd-gate']);
  const pack = skillPacks.getSkillPack('tdd-gate');
  assert.equal(pack.gateId, 'tdd-gate');
  assert.ok(pack.rules.length >= 3);
  assert.equal(skillPacks.listSkillPacks().find((p) => p.name === 'tdd-gate')?.gateId, 'tdd-gate');
  assert.equal(skillPacks.matchSkillPacks('red before green tdd unit test')[0].name, 'tdd-gate');
  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { mode: 'invalid' }), RangeError);
  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { cwd: '' }), TypeError);
});

test('installSkillPackRules("tdd-gate") warns without cwd and enables/disables marker with cwd', () => {
  const tmp = makeTempDir(), prev = process.env.THUMBGATE_CONTEXTFS_DIR;
  process.env.THUMBGATE_CONTEXTFS_DIR = path.join(tmp, 'contextfs');
  try {
    const noCwd = skillPacks.installSkillPackRules('tdd-gate');
    assert.equal(noCwd.tddGateEnabled, false);
    assert.match(noCwd.warning, /Pass \{ cwd \}/);
    const repo = makeGitRepo(tmp, 'app'), sub = path.join(repo, 'src', 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const withCwd = skillPacks.installSkillPackRules('tdd-gate', { cwd: sub, mode: 'block' });
    assert.equal(withCwd.tddGateEnabled, true);
    assert.equal(withCwd.repoRoot, tddGate.canonicalPath(repo));
    const marker = path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json');
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).mode, 'block');
    assert.equal(tddGate.disableTddGate({ cwd: sub }).enabled, false);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_CONTEXTFS_DIR; else process.env.THUMBGATE_CONTEXTFS_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifyTargetPath distinguishes source, test, non-source, configs, and /tmp/tests/ parent', () => {
  const tmp = makeTempDir('tg-tests-parent-');
  try {
    const repo = path.join(tmp, 'tests', 'workspace');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    for (const rel of ['src/billing.js', 'src/integration/stripe.ts', 'app/spec/schema.ts', 'src/db.config.ts', 'docs/examples/app.js', '.github/scripts/release.js']) {
      assert.equal(tddGate.classifyTargetPath(path.join(repo, rel), repo), 'source', rel);
    }
    for (const rel of ['jest.config.js', 'packages/web/vitest.config.ts', 'tests/README.md', 'tests/fixtures/data.json', 'tests/__snapshots__/a.test.snap', 'notebooks/explore.ipynb']) {
      assert.equal(tddGate.classifyTargetPath(path.join(repo, rel), repo), 'non-source', rel);
    }
    for (const rel of ['tests/billing.test.js', 'src/__tests__/billing.ts', 'packages/api/tests/helper.ts', 'pkg/worker_test.go', 'lib/math_test.exs', 'py/test_billing.py', 'src/BillingTest.java']) {
      assert.equal(tddGate.classifyTargetPath(path.join(repo, rel), repo), 'test', rel);
    }
    assert.equal(tddGate.classifyTargetPath(path.join(tmp, 'tests', 'outside_helper.js'), repo), 'source');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('resolveRepoRoot isolates non-git workspaces and resolves quote-aware Bash test runners', () => {
  const tmp = makeTempDir();
  try {
    const nonGit = path.join(tmp, 'plain-proj');
    fs.mkdirSync(path.join(nonGit, 'src'), { recursive: true });
    assert.equal(tddGate.resolveRepoRoot(path.join(nonGit, 'src', 'app.js'), nonGit), tddGate.canonicalPath(nonGit));
    assert.notEqual(tddGate.resolveRepoRoot(path.join(nonGit, 'src', 'app.js'), nonGit), tddGate.canonicalPath(os.homedir()));

    const repoA = makeGitRepo(tmp, 'repo-a'), repoB = makeGitRepo(tmp, 'repo-b');
    for (const cmd of ['node --test tests/a.test.js', 'NODE_ENV=test npm --prefix ../repo-b test', 'env -i CI=1 pytest -q', 'cargo test --workspace']) {
      assert.equal(tddGate.isTestRunnerCommand(cmd), true, cmd);
    }
    for (const cmd of ['echo "status && npm test"', 'git commit -m "fix; pytest fails"', 'grep -E "jest|vitest" package.json', 'pytest --version', 'cargo test --no-run', 'node --test --help']) {
      assert.equal(tddGate.isTestRunnerCommand(cmd), false, cmd);
    }
    assert.equal(tddGate.resolveBashRepoRoot(`cd ${repoA} && echo ok && cd ../repo-b && npm test`, tmp), tddGate.canonicalPath(repoB));
    assert.equal(tddGate.resolveBashRepoRoot(`npm --prefix ${repoB} test`, repoA), tddGate.canonicalPath(repoB));
    assert.equal(tddGate.resolveBashRepoRoot(`git -C ${repoB} status && npm test`, repoA), tddGate.canonicalPath(repoA));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('evaluateGateCheck blocks source edits before test, keeps sequence-state clean, and unlocks after test edit', async () => {
  const tmp = makeTempDir(), stateDir = path.join(tmp, 'state'), repo = makeGitRepo(tmp, 'svc');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });
  try {
    const srcPath = path.join(repo, 'src', 'calc.js'), testPath = path.join(repo, 'tests', 'calc.test.js');
    fs.mkdirSync(path.dirname(srcPath), { recursive: true });
    fs.mkdirSync(path.dirname(testPath), { recursive: true });

    const blocked = JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: srcPath, content: '1\n' }, cwd: repo, session_id: 'sess-tdd-1' }, { env, skipBaselineUpsell: true }));
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /\[GATE:tdd-gate\]/);
    assert.equal(fs.existsSync(path.join(stateDir, 'sequence-state.json')), false);

    // Read never unlocks source edits
    await gateCore.evaluateGateCheck({ tool_name: 'Read', tool_input: { file_path: testPath }, cwd: repo, session_id: 'sess-tdd-1' }, { env, skipBaselineUpsell: true });
    assert.equal(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: srcPath, content: '1\n' }, cwd: repo, session_id: 'sess-tdd-1' }, { env, skipBaselineUpsell: true })).decision, 'block');

    // Editing a test file allows retrying the exact same source edit (no repeat-after-deny trap)
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: testPath, content: 'test();\n' }, cwd: repo, session_id: 'sess-tdd-1' }, { env, skipBaselineUpsell: true })).decision, 'block');
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: srcPath, content: '1\n' }, cwd: repo, session_id: 'sess-tdd-1' }, { env, skipBaselineUpsell: true })).decision, 'block');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('cross-repo/session isolation plus MultiEdit and apply_patch mixed-file blocking', async () => {
  const tmp = makeTempDir(), stateDir = path.join(tmp, 'state'), repoA = makeGitRepo(tmp, 'repo-a'), repoB = makeGitRepo(tmp, 'repo-b');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });
  try {
    await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repoA, 'tests', 'a.test.js'), content: 't\n' }, cwd: repoA, session_id: 's1' }, { env, skipBaselineUpsell: true });
    assert.equal(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Edit', tool_input: { file_path: path.join(repoB, 'src', 'b.js'), old_string: 'a', new_string: 'b' }, cwd: repoA, session_id: 's1' }, { env, skipBaselineUpsell: true })).decision, 'block');
    assert.equal(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Edit', tool_input: { file_path: path.join(repoA, 'src', 'a.js'), old_string: 'a', new_string: 'b' }, cwd: repoA, session_id: 's2' }, { env, skipBaselineUpsell: true })).decision, 'block');
    assert.equal(JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'MultiEdit', tool_input: { edits: [{ file_path: path.join(repoB, 'tests', 'b.test.js'), old_string: '', new_string: 't' }, { file_path: path.join(repoB, 'src', 'b.js'), old_string: '', new_string: 's' }] },
      cwd: repoB, session_id: 's1',
    }, { env, skipBaselineUpsell: true })).decision, 'block');
    const patch = '*** Begin Patch\n*** Add File: tests/p.test.js\n+t\n*** Add File: src/p.js\n+s\n*** End Patch';
    assert.equal(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'apply_patch', tool_input: { patch }, cwd: repoB, session_id: 's1' }, { env, skipBaselineUpsell: true })).decision, 'block');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('PostToolUseFailure unlocks red test failures, rejects startup/chained errors, and observeToolResult CLI works', async () => {
  const tmp = makeTempDir(), stateDir = path.join(tmp, 'state'), repo = makeGitRepo(tmp, 'red');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' }), cli = path.join(__dirname, '..', 'bin', 'cli.js');
  try {
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'pytest' }, cwd: repo, session_id: 's-red', exitCode: 127, stderr: 'zsh: pytest: command not found' }, { env }), false);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'npm run lint && npm test' }, cwd: repo, session_id: 's-red', exitCode: 1, stderr: 'lint failed' }, { env }), false);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'bash', tool_input: { command: 'node --test tests/new.test.js' }, cwd: repo, session_id: 's-red', exitCode: 1, stderr: 'Error: ENOENT: no such file or directory' }, { env }), true);
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'new.js'), content: '1\n' }, cwd: repo, session_id: 's-red' }, { env, skipBaselineUpsell: true })).decision, 'block');

    const res = spawnSync(process.execPath, [cli, 'observe-tool-result'], {
      cwd: repo, env, encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node --test tests/smoke.test.js' }, cwd: repo, session_id: 's-cli' }),
    });
    assert.equal(res.status, 0);
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'index.js'), content: '1\n' }, cwd: repo, session_id: 's-cli' }, { env, skipBaselineUpsell: true })).decision, 'block');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('warn mode, hotfix bypass, inactive default, simulation downgrade, and self-protection work cleanly', async () => {
  const tmp = makeTempDir(), stateDir = path.join(tmp, 'state'), repo = makeGitRepo(tmp, 'cfg');
  try {
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 's0' }, { env: baseEnv(stateDir, { THUMBGATE_STRICT_ENFORCEMENT: '1' }), skipBaselineUpsell: true })).decision, 'block');
    const warned = JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 'sw' }, { env: baseEnv(stateDir, { THUMBGATE_TDD_GATE: 'warn' }), skipBaselineUpsell: true }));
    assert.notEqual(warned.decision, 'block');
    assert.match(warned.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);
    assert.notEqual(JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 'sh' }, { env: baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1', THUMBGATE_HOTFIX_BYPASS: '1' }), skipBaselineUpsell: true })).decision, 'block');

    const customState = path.join(tmp, 'custom-tdd.json');
    assert.equal(JSON.parse(gatesEngine.runHardFloor({ tool_name: 'Write', tool_input: { file_path: path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json'), content: '{}' }, cwd: repo })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(JSON.parse(gatesEngine.runHardFloor({ tool_name: 'Bash', tool_input: { command: 'rm -rf .thumbgate/skill-packs' }, cwd: repo })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(JSON.parse(gatesEngine.runHardFloor({ tool_name: 'Bash', tool_input: { command: 'rm -rf ~/.thumbgate/tdd-gate' }, cwd: repo })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(gatesEngine.isSelfProtectConfigPath(customState, baseEnv(stateDir, { THUMBGATE_TDD_STATE_PATH: customState })), true);
    const prevPath = process.env.THUMBGATE_TDD_STATE_PATH;
    process.env.THUMBGATE_TDD_STATE_PATH = customState;
    try {
      assert.equal(JSON.parse(gatesEngine.runHardFloor({ tool_name: 'Write', tool_input: { file_path: customState, content: '{}' }, cwd: repo })).hookSpecificOutput.permissionDecision, 'deny');
    } finally { if (prevPath === undefined) delete process.env.THUMBGATE_TDD_STATE_PATH; else process.env.THUMBGATE_TDD_STATE_PATH = prevPath; }

    skillPacks.installSkillPackRules('tdd-gate', { cwd: repo, mode: 'block' });
    const simOut = JSON.parse(await gateCore.evaluateGateCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'sim.js'), content: '1\n' }, cwd: repo, session_id: 'ssim' }, { env: baseEnv(stateDir, { THUMBGATE_GOVERNANCE_MODE: 'simulation' }), skipBaselineUpsell: true }));
    assert.notEqual(simOut.decision, 'block');
    assert.match(simOut.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
