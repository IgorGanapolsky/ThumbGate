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

function makeTempDir(prefix = 'tg-tdd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeGitRepo(base, name = 'repo') {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

function baseEnv(stateDir, extra = {}) {
  return {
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
  };
}

test('BUILTIN_PACKS includes tdd-gate with discovery, matchSkillPacks, and validation', () => {
  assert.ok(skillPacks.BUILTIN_PACKS['tdd-gate']);
  const pack = skillPacks.getSkillPack('tdd-gate');
  assert.equal(pack.name, 'tdd-gate');
  assert.equal(pack.gateId, 'tdd-gate');
  assert.ok(pack.rules.length >= 3);

  const list = skillPacks.listSkillPacks();
  const entry = list.find((p) => p.name === 'tdd-gate');
  assert.ok(entry);
  assert.equal(entry.gateId, 'tdd-gate');

  const matched = skillPacks.matchSkillPacks('red before green tdd unit test');
  assert.equal(matched[0].name, 'tdd-gate');

  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { mode: 'invalid' }), RangeError);
  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { cwd: '' }), TypeError);
});

test('installSkillPackRules("tdd-gate") warns without cwd and enables marker with cwd', () => {
  const tmp = makeTempDir();
  const prevContextDir = process.env.THUMBGATE_CONTEXTFS_DIR;
  process.env.THUMBGATE_CONTEXTFS_DIR = path.join(tmp, 'contextfs');
  try {
    const noCwd = skillPacks.installSkillPackRules('tdd-gate');
    assert.equal(noCwd.tddGateEnabled, false);
    assert.match(noCwd.warning, /Pass \{ cwd \}/);

    const repo = makeFakeGitRepo(tmp, 'app');
    const sub = path.join(repo, 'src', 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const withCwd = skillPacks.installSkillPackRules('tdd-gate', { cwd: sub, mode: 'block' });
    assert.equal(withCwd.tddGateEnabled, true);
    assert.equal(withCwd.mode, 'block');
    assert.equal(withCwd.repoRoot, tddGate.canonicalPath(repo));

    const marker = path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json');
    assert.equal(fs.existsSync(marker), true);
    const markerJson = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(markerJson.mode, 'block');
    assert.equal(markerJson.enabled, true);

    const disabled = tddGate.disableTddGate({ cwd: sub });
    assert.equal(disabled.enabled, false);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    if (prevContextDir === undefined) delete process.env.THUMBGATE_CONTEXTFS_DIR;
    else process.env.THUMBGATE_CONTEXTFS_DIR = prevContextDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifyTargetPath distinguishes source, test, non-source, configs, and paths under /tmp/tests/', () => {
  const tmp = makeTempDir('tg-tests-parent-');
  try {
    const parentUnderTests = path.join(tmp, 'tests', 'workspace');
    fs.mkdirSync(path.join(parentUnderTests, '.git'), { recursive: true });
    const repo = parentUnderTests;

    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'src', 'billing.js'), repo), 'source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'src', 'integration', 'stripe.ts'), repo), 'source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'app', 'spec', 'schema.ts'), repo), 'source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'src', 'db.config.ts'), repo), 'source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'docs', 'examples', 'app.js'), repo), 'source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, '.github', 'scripts', 'release.js'), repo), 'source');

    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'jest.config.js'), repo), 'non-source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'packages', 'web', 'vitest.config.ts'), repo), 'non-source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'tests', 'README.md'), repo), 'non-source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'tests', 'fixtures', 'data.json'), repo), 'non-source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'tests', '__snapshots__', 'a.test.snap'), repo), 'non-source');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'notebooks', 'explore.ipynb'), repo), 'non-source');

    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'tests', 'billing.test.js'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'src', '__tests__', 'billing.ts'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'packages', 'api', 'tests', 'helper.ts'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'pkg', 'worker_test.go'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'lib', 'math_test.exs'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'py', 'test_billing.py'), repo), 'test');
    assert.equal(tddGate.classifyTargetPath(path.join(repo, 'src', 'BillingTest.java'), repo), 'test');

    // External path under /tmp/tests/ must not match repo-relative test dir rules
    assert.equal(tddGate.classifyTargetPath(path.join(tmp, 'tests', 'outside_helper.js'), repo), 'source');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveRepoRoot ignores $HOME/.thumbgate and isolates non-git workspaces to cwd', () => {
  const tmp = makeTempDir();
  try {
    const fakeHome = tddGate.canonicalPath(os.homedir());
    const nonGitDir = path.join(tmp, 'plain-proj');
    fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
    assert.equal(
      tddGate.resolveRepoRoot(path.join(nonGitDir, 'src', 'app.js'), nonGitDir),
      tddGate.canonicalPath(nonGitDir),
    );
    // Home check sanity: never resolves to homeDir when marker is missing
    assert.notEqual(tddGate.resolveRepoRoot(path.join(nonGitDir, 'src', 'app.js'), nonGitDir), fakeHome);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isTestRunnerCommand and resolveBashRepoRoot handle quotes, flags, cd chains, and git -C', () => {
  const tmp = makeTempDir();
  try {
    const repoA = makeFakeGitRepo(tmp, 'repo-a');
    const repoB = makeFakeGitRepo(tmp, 'repo-b');

    assert.equal(tddGate.isTestRunnerCommand('node --test tests/a.test.js'), true);
    assert.equal(tddGate.isTestRunnerCommand('NODE_ENV=test npm --prefix ../repo-b test'), true);
    assert.equal(tddGate.isTestRunnerCommand('env -i CI=1 pytest -q'), true);
    assert.equal(tddGate.isTestRunnerCommand('cargo test --workspace'), true);

    assert.equal(tddGate.isTestRunnerCommand('echo "status && npm test"'), false);
    assert.equal(tddGate.isTestRunnerCommand('git commit -m "fix; pytest fails"'), false);
    assert.equal(tddGate.isTestRunnerCommand('grep -E "jest|vitest" package.json'), false);
    assert.equal(tddGate.isTestRunnerCommand('pytest --version'), false);
    assert.equal(tddGate.isTestRunnerCommand('cargo test --no-run'), false);
    assert.equal(tddGate.isTestRunnerCommand('node --test --help'), false);

    assert.equal(
      tddGate.resolveBashRepoRoot(`cd ${repoA} && echo ok && cd ../repo-b && npm test`, tmp),
      tddGate.canonicalPath(repoB),
    );
    assert.equal(
      tddGate.resolveBashRepoRoot(`npm --prefix ${repoB} test`, repoA),
      tddGate.canonicalPath(repoB),
    );
    // git -C must NOT leak into subsequent npm test
    assert.equal(
      tddGate.resolveBashRepoRoot(`git -C ${repoB} status && npm test`, repoA),
      tddGate.canonicalPath(repoA),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluateGateCheck blocks source edits before test, keeps sequence-state clean, and unlocks after test edit', async () => {
  const tmp = makeTempDir();
  const stateDir = path.join(tmp, 'state');
  const repo = makeFakeGitRepo(tmp, 'svc');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });

  try {
    const srcPath = path.join(repo, 'src', 'calc.js');
    const testPath = path.join(repo, 'tests', 'calc.test.js');
    fs.mkdirSync(path.dirname(srcPath), { recursive: true });
    fs.mkdirSync(path.dirname(testPath), { recursive: true });

    const blockedRaw = await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: srcPath, content: 'module.exports = () => 1;\n' },
      cwd: repo,
      session_id: 'sess-tdd-1',
    }, { env, skipBaselineUpsell: true });
    const blocked = JSON.parse(blockedRaw);
    assert.equal(blocked.decision, 'block');
    assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(blocked.reason, /\[GATE:tdd-gate\]/);

    // sequence-state.json must NOT be marked dirty by a blocked edit
    assert.equal(fs.existsSync(path.join(stateDir, 'sequence-state.json')), false);

    // Read on a test file must NEVER unlock source edits
    await gateCore.evaluateGateCheck({
      tool_name: 'Read',
      tool_input: { file_path: testPath },
      cwd: repo,
      session_id: 'sess-tdd-1',
    }, { env, skipBaselineUpsell: true });
    const stillBlocked = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: srcPath, content: 'module.exports = () => 1;\n' },
      cwd: repo,
      session_id: 'sess-tdd-1',
    }, { env, skipBaselineUpsell: true }));
    assert.equal(stillBlocked.decision, 'block');

    // Editing a test file is allowed and unlocks retrying the exact same source edit (no repeat-after-deny trap)
    const testWrite = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: testPath, content: 'test("works", () => {});\n' },
      cwd: repo,
      session_id: 'sess-tdd-1',
    }, { env, skipBaselineUpsell: true }));
    assert.notEqual(testWrite.decision, 'block');

    const unblocked = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: srcPath, content: 'module.exports = () => 1;\n' },
      cwd: repo,
      session_id: 'sess-tdd-1',
    }, { env, skipBaselineUpsell: true }));
    assert.notEqual(unblocked.decision, 'block');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-repo and cross-session isolation plus MultiEdit/apply_patch mixed-file blocking', async () => {
  const tmp = makeTempDir();
  const stateDir = path.join(tmp, 'state');
  const repoA = makeFakeGitRepo(tmp, 'repo-a');
  const repoB = makeFakeGitRepo(tmp, 'repo-b');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });

  try {
    // Unlock repoA in sess-1
    await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repoA, 'tests', 'a.test.js'), content: 'test();\n' },
      cwd: repoA,
      session_id: 'sess-1',
    }, { env, skipBaselineUpsell: true });

    // Same session editing repoB (even from repoA cwd) is blocked
    const crossRepo = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Edit',
      tool_input: { file_path: path.join(repoB, 'src', 'b.js'), old_string: 'a', new_string: 'b' },
      cwd: repoA,
      session_id: 'sess-1',
    }, { env, skipBaselineUpsell: true }));
    assert.equal(crossRepo.decision, 'block');

    // Different session editing repoA is blocked
    const crossSession = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Edit',
      tool_input: { file_path: path.join(repoA, 'src', 'a.js'), old_string: 'a', new_string: 'b' },
      cwd: repoA,
      session_id: 'sess-2',
    }, { env, skipBaselineUpsell: true }));
    assert.equal(crossSession.decision, 'block');

    // Mixed MultiEdit (test + source) in locked repoB is blocked
    const mixedMulti = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'MultiEdit',
      tool_input: {
        edits: [
          { file_path: path.join(repoB, 'tests', 'b.test.js'), old_string: '', new_string: 't' },
          { file_path: path.join(repoB, 'src', 'b.js'), old_string: '', new_string: 's' },
        ],
      },
      cwd: repoB,
      session_id: 'sess-1',
    }, { env, skipBaselineUpsell: true }));
    assert.equal(mixedMulti.decision, 'block');

    // Mixed apply_patch (test + source) in locked repoB is blocked
    const patchBody = [
      '*** Begin Patch',
      '*** Add File: tests/p.test.js',
      '+test("ok", () => {});',
      '*** Add File: src/p.js',
      '+export const x = 1;',
      '*** End Patch',
    ].join('\n');
    const mixedPatch = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'apply_patch',
      tool_input: { patch: patchBody },
      cwd: repoB,
      session_id: 'sess-1',
    }, { env, skipBaselineUpsell: true }));
    assert.equal(mixedPatch.decision, 'block');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PostToolUseFailure unlocks red test assertion failures and rejects startup or chained errors', async () => {
  const tmp = makeTempDir();
  const stateDir = path.join(tmp, 'state');
  const repo = makeFakeGitRepo(tmp, 'red');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });

  try {
    // Shell startup error (exit 127) must NOT unlock
    assert.equal(tddGate.recordTddToolResult({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'pytest' },
      cwd: repo,
      session_id: 'sess-red',
      exitCode: 127,
      stderr: 'zsh: pytest: command not found',
    }, { env }), false);

    // Chained && failure before test runner must NOT unlock
    assert.equal(tddGate.recordTddToolResult({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npm run lint && npm test' },
      cwd: repo,
      session_id: 'sess-red',
      exitCode: 1,
      stderr: 'lint failed',
    }, { env }), false);

    // Legitimate red-test failure (even with ENOENT inside test) MUST unlock
    assert.equal(tddGate.recordTddToolResult({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'bash',
      tool_input: { command: 'node --test tests/new.test.js' },
      cwd: repo,
      session_id: 'sess-red',
      exitCode: 1,
      stderr: 'Error: ENOENT: no such file or directory, open src/new.js',
    }, { env }), true);

    const allowed = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'new.js'), content: 'module.exports = 1;\n' },
      cwd: repo,
      session_id: 'sess-red',
    }, { env, skipBaselineUpsell: true }));
    assert.notEqual(allowed.decision, 'block');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('warn mode, hotfix bypass, inactive default, and self-protection work cleanly', async () => {
  const tmp = makeTempDir();
  const stateDir = path.join(tmp, 'state');
  const repo = makeFakeGitRepo(tmp, 'cfg');

  try {
    // Inactive by default even under strict mode
    const inactive = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' },
      cwd: repo,
      session_id: 'sess-default',
    }, { env: baseEnv(stateDir, { THUMBGATE_STRICT_ENFORCEMENT: '1' }), skipBaselineUpsell: true }));
    assert.notEqual(inactive.decision, 'block');

    // Warn mode warns once without blocking
    const warned = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' },
      cwd: repo,
      session_id: 'sess-warn',
    }, { env: baseEnv(stateDir, { THUMBGATE_TDD_GATE: 'warn' }), skipBaselineUpsell: true }));
    assert.notEqual(warned.decision, 'block');
    assert.match(warned.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);

    // Hotfix bypass skips tdd-gate
    const bypassed = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' },
      cwd: repo,
      session_id: 'sess-hotfix',
    }, { env: baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1', THUMBGATE_HOTFIX_BYPASS: '1' }), skipBaselineUpsell: true }));
    assert.notEqual(bypassed.decision, 'block');

    // Self-protection blocks tampering with .thumbgate/skill-packs/tdd-gate.json, dir wipes, and custom state path
    const customState = path.join(tmp, 'custom-tdd.json');
    const spEnv = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1', THUMBGATE_TDD_STATE_PATH: customState });
    const markerEdit = gatesEngine.runHardFloor({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json'), content: '{"enabled":false}' },
      cwd: repo,
    });
    assert.ok(markerEdit);
    assert.equal(JSON.parse(markerEdit).hookSpecificOutput.permissionDecision, 'deny');

    const dirWipe = gatesEngine.runHardFloor({
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf .thumbgate/skill-packs' },
      cwd: repo,
    });
    assert.ok(dirWipe);
    assert.equal(JSON.parse(dirWipe).hookSpecificOutput.permissionDecision, 'deny');

    const tddDirWipe = gatesEngine.runHardFloor({
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf ~/.thumbgate/tdd-gate' },
      cwd: repo,
    });
    assert.ok(tddDirWipe);
    assert.equal(JSON.parse(tddDirWipe).hookSpecificOutput.permissionDecision, 'deny');

    // Dynamic THUMBGATE_TDD_STATE_PATH protected in isSelfProtectConfigPath + matchSelfProtectHardFloor
    assert.equal(gatesEngine.isSelfProtectConfigPath(customState, spEnv), true);
    const prevPath = process.env.THUMBGATE_TDD_STATE_PATH;
    process.env.THUMBGATE_TDD_STATE_PATH = customState;
    try {
      const customWrite = gatesEngine.runHardFloor({
        tool_name: 'Write',
        tool_input: { file_path: customState, content: '{}' },
        cwd: repo,
      });
      assert.ok(customWrite);
      assert.equal(JSON.parse(customWrite).hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      if (prevPath === undefined) delete process.env.THUMBGATE_TDD_STATE_PATH;
      else process.env.THUMBGATE_TDD_STATE_PATH = prevPath;
    }

    // Simulation governance mode downgrades marker-enabled block to warn
    skillPacks.installSkillPackRules('tdd-gate', { cwd: repo, mode: 'block' });
    const simOut = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'sim.js'), content: '1\n' },
      cwd: repo,
      session_id: 'sess-sim',
    }, { env: baseEnv(stateDir, { THUMBGATE_GOVERNANCE_MODE: 'simulation' }), skipBaselineUpsell: true }));
    assert.notEqual(simOut.decision, 'block');
    assert.match(simOut.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('observeToolResult CLI records Bash test runs end-to-end', async () => {
  const tmp = makeTempDir();
  const stateDir = path.join(tmp, 'state');
  const repo = makeFakeGitRepo(tmp, 'cli-repo');
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const env = baseEnv(stateDir, { THUMBGATE_TDD_GATE: '1' });

  try {
    const res = spawnSync(process.execPath, [cli, 'observe-tool-result'], {
      cwd: repo,
      env,
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'node --test tests/smoke.test.js' },
        cwd: repo,
        session_id: 'sess-cli',
      }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);

    const allowed = JSON.parse(await gateCore.evaluateGateCheck({
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'index.js'), content: 'module.exports = 1;\n' },
      cwd: repo,
      session_id: 'sess-cli',
    }, { env, skipBaselineUpsell: true }));
    assert.notEqual(allowed.decision, 'block');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
