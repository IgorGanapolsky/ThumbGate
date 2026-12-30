'use strict';

const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const tddGate = require('../scripts/tdd-gate'), skillPacks = require('../scripts/skill-packs'), gateCore = require('../scripts/gate-check-core'), gatesEngine = require('../scripts/gates-engine'), adminOverride = require('../scripts/admin-override').dashboard;

const makeTempDir = (p = 'tg-tdd-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const makeGitRepo = (b, n = 'repo') => { const d = path.join(b, n); fs.mkdirSync(path.join(d, '.git'), { recursive: true }); return d; };
const evalGate = (input, env) => gateCore.evaluateGateCheck(input, { env, skipBaselineUpsell: true }).then(JSON.parse);
const writeDisk = (p, c = 'test();\n') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c, 'utf8'); };
const baseEnv = (sd, extra = {}) => ({
  ...process.env, HOME: sd, THUMBGATE_STATE_DIR: sd, THUMBGATE_FEEDBACK_DIR: path.join(sd, 'feedback'), THUMBGATE_CONTEXTFS_DIR: path.join(sd, 'contextfs'),
  THUMBGATE_HOOK_LESSONS: '0', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0', THUMBGATE_STRICT_ENFORCEMENT: '0',
  THUMBGATE_GOVERNANCE_MODE: '', THUMBGATE_HOTFIX_BYPASS: '0', THUMBGATE_TDD_GATE: '', THUMBGATE_HARD_BLOCK_GATES: '', THUMBGATE_TDD_STATE_PATH: '', ...extra,
});

test('BUILTIN_PACKS tdd-gate discovery, validation, enable/disable via skill-packs', () => {
  const pack = skillPacks.getSkillPack('tdd-gate');
  assert.equal(pack.gateId, 'tdd-gate');
  assert.ok(pack.rules.length >= 3 && /Edit, Write/.test(pack.rules[0]));
  assert.equal(skillPacks.listSkillPacks().find((p) => p.name === 'tdd-gate')?.gateId, 'tdd-gate');
  assert.equal(skillPacks.matchSkillPacks('red before green tdd unit test')[0].name, 'tdd-gate');
  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { mode: 'invalid' }), RangeError);
  assert.throws(() => skillPacks.installSkillPackRules('tdd-gate', { cwd: '' }), TypeError);
  const tmp = makeTempDir(), prev = process.env.THUMBGATE_CONTEXTFS_DIR; process.env.THUMBGATE_CONTEXTFS_DIR = path.join(tmp, 'contextfs');
  try {
    const noCwd = skillPacks.installSkillPackRules('tdd-gate'); assert.equal(noCwd.tddGateEnabled, false); assert.match(noCwd.warning, /Pass \{ cwd \}/);
    const repo = makeGitRepo(tmp, 'app'), sub = path.join(repo, 'src', 'nested'), marker = path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json'); fs.mkdirSync(sub, { recursive: true });
    const on = skillPacks.installSkillPackRules('tdd-gate', { cwd: sub, mode: 'block' });
    assert.equal(on.tddGateEnabled, true); assert.equal(on.repoRoot, tddGate.canonicalPath(repo)); assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).mode, 'block');
    assert.equal(skillPacks.installSkillPackRules('tdd-gate', { cwd: sub, mode: 'off' }).tddGateEnabled, false); assert.equal(fs.existsSync(marker), false);
  } finally { if (prev === undefined) delete process.env.THUMBGATE_CONTEXTFS_DIR; else process.env.THUMBGATE_CONTEXTFS_DIR = prev; fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('classifyTargetPath, resolveRepoRoot, and quote-aware shell runner detection', () => {
  const tmp = makeTempDir('tg-tests-parent-');
  try {
    const repo = path.join(tmp, 'tests', 'workspace');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    for (const r of ['src/billing.js', 'src/integration/stripe.ts', 'app/spec/schema.ts', 'src/db.config.ts', 'docs/examples/app.js', '.github/scripts/release.js']) assert.equal(tddGate.classifyTargetPath(path.join(repo, r), repo), 'source', r);
    for (const r of ['jest.config.js', 'packages/web/vitest.config.ts', 'tests/README.md', 'tests/fixtures/data.json', 'tests/__snapshots__/a.test.snap', 'notebooks/explore.ipynb']) assert.equal(tddGate.classifyTargetPath(path.join(repo, r), repo), 'non-source', r);
    for (const r of ['tests/billing.test.js', 'src/__tests__/billing.ts', 'packages/api/tests/helper.ts', 'crates/api/tests/smoke.rs', 'workspace/member/tests/int.rs', 'src/test/java/example/TestAccount.java', 'src/test/kotlin/example/AccountFixture.kt', 'pkg/worker_test.go', 'lib/math_test.exs', 'py/test_billing.py', 'src/BillingTest.java']) assert.equal(tddGate.classifyTargetPath(path.join(repo, r), repo), 'test', r);
    assert.equal(tddGate.classifyTargetPath(path.join(tmp, 'tests', 'outside_helper.js'), repo), 'source');
    const nonGit = path.join(tmp, 'plain');
    fs.mkdirSync(path.join(nonGit, 'src'), { recursive: true });
    assert.equal(tddGate.resolveRepoRoot(path.join(nonGit, 'src', 'app.js'), nonGit), tddGate.canonicalPath(nonGit));
    assert.notEqual(tddGate.resolveRepoRoot(path.join(nonGit, 'src', 'app.js'), nonGit), tddGate.canonicalPath(os.homedir()));
    const repoA = makeGitRepo(tmp, 'repo-a'), repoB = makeGitRepo(tmp, 'repo-b');
    for (const c of ['node --test tests/a.test.js', 'NODE_ENV=test npm --prefix ../repo-b test', 'env -i CI=1 pytest -q', 'cargo test --workspace']) assert.equal(tddGate.isTestRunnerCommand(c), true, c);
    for (const c of ['echo "status && npm test"', 'git commit -m "fix; pytest fails"', 'grep -E "jest|vitest" package.json', 'pytest --version', 'cargo test --no-run', 'node --test --help', 'node --test-reporter=tap app.js', 'node --test --eval "0"', '# npm test', 'yarn t']) assert.equal(tddGate.isTestRunnerCommand(c), false, c);
    assert.equal(tddGate.resolveBashRepoRoot(`cd ${repoA} && echo ok && cd ../repo-b && npm test`, tmp), tddGate.canonicalPath(repoB));
    assert.equal(tddGate.resolveBashRepoRoot(`npm --prefix ${repoB} test`, repoA), tddGate.canonicalPath(repoB));
    assert.equal(tddGate.resolveBashRepoRoot(`git -C ${repoB} status && npm test`, repoA), tddGate.canonicalPath(repoA)); assert.equal(tddGate.resolveBashRepoRoot(`cd -P ${repoB} && npm test`, repoA), tddGate.canonicalPath(repoB));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('PreToolUse blocks before test, rejects unapplied test edits, canonicalizes Cline tools, isolates sessions', async () => {
  const tmp = makeTempDir(), sd = path.join(tmp, 'state'), repoA = makeGitRepo(tmp, 'a'), repoB = makeGitRepo(tmp, 'b'), customState = path.join(tmp, 'shared-tdd.json');
  const env = baseEnv(sd, { THUMBGATE_TDD_GATE: '1' }), customEnv = baseEnv(sd, { THUMBGATE_TDD_GATE: '1', THUMBGATE_TDD_STATE_PATH: customState });
  try {
    const srcA = path.join(repoA, 'src', 'calc.js'), testA = path.join(repoA, 'tests', 'calc.test.js');
    fs.mkdirSync(path.dirname(srcA), { recursive: true });
    const blocked = await evalGate({ tool_name: 'Write', tool_input: { file_path: srcA, content: '1\n' }, cwd: repoA, session_id: 's1' }, env);
    assert.equal(blocked.decision, 'block'); assert.match(blocked.reason, /\[GATE:tdd-gate\]/);
    assert.equal(fs.existsSync(path.join(sd, 'sequence-state.json')), false);
    await evalGate({ tool_name: 'Read', tool_input: { file_path: testA }, cwd: repoA, session_id: 's1' }, env);
    await evalGate({ tool_name: 'Write', tool_input: { file_path: testA, content: 't\n' }, cwd: repoA, session_id: 's1' }, env);
    assert.equal((await evalGate({ tool_name: 'Write', tool_input: { file_path: srcA, content: '1\n' }, cwd: repoA, session_id: 's1' }, env)).decision, 'block');
    writeDisk(testA, 'test();\n');
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: srcA, content: '1\n' }, cwd: repoA, session_id: 's1' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: testA }, cwd: repoA, session_id: 's1' }, { env }), false);
    assert.equal((await evalGate({ tool_name: 'Edit', tool_input: { file_path: path.join(repoB, 'src', 'b.js'), old_string: 'a', new_string: 'b' }, cwd: repoA, session_id: 's1' }, env)).decision, 'block');
    assert.equal((await evalGate({ tool_name: 'Edit', tool_input: { file_path: srcA, old_string: 'a', new_string: 'b' }, cwd: repoA, session_id: 's2' }, env)).decision, 'block');
    assert.equal((await evalGate({ tool_name: 'MultiEdit', tool_input: { edits: [{ file_path: path.join(repoB, 'tests', 'b.test.js'), old_string: '', new_string: 't' }, { file_path: path.join(repoB, 'src', 'b.js'), old_string: '', new_string: 's' }] }, cwd: repoB, session_id: 's1' }, env)).decision, 'block');
    assert.equal((await evalGate({ tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** Add File: tests/p.test.js\n+t\n*** Add File: src/p.js\n+s\n*** End Patch' }, cwd: repoB, session_id: 's1' }, env)).decision, 'block');
    assert.equal((await evalGate({ tool_name: 'write_to_file', tool_input: { path: path.join(repoB, 'src', 'cline.js'), content: '1\n' }, cwd: repoB, session_id: 's-cline' }, env)).decision, 'block');
    await evalGate({ tool_name: 'replace_in_file', tool_input: { path: path.join(repoB, 'tests', 'cline.test.js'), diff: '+t' }, cwd: repoB, session_id: 's-cline' }, env);
    writeDisk(path.join(repoB, 'tests', 'cline.test.js'), 't();\n');
    assert.notEqual((await evalGate({ tool_name: 'write_to_file', tool_input: { path: path.join(repoB, 'src', 'cline.js'), content: '1\n' }, cwd: repoB, session_id: 's-cline' }, env)).decision, 'block');
    tddGate.recordTddTestRun({ sessionId: 'c1', repoRoot: repoA, env: customEnv });
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: srcA, content: '1\n' }, cwd: repoA, session_id: 'c1' }, customEnv)).decision, 'block');
    assert.equal((await evalGate({ tool_name: 'Write', tool_input: { file_path: srcA, content: '1\n' }, cwd: repoA, session_id: 'c2' }, customEnv)).decision, 'block');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('shell observation: red cd&&test, Codex exit_code 127, conditional chains, no secret leak, 0600, CLI', async () => {
  const tmp = makeTempDir(), sd = path.join(tmp, 'state'), repo = makeGitRepo(tmp, 'red'), env = baseEnv(sd, { THUMBGATE_TDD_GATE: '1' }), cli = path.join(__dirname, '..', 'bin', 'cli.js');
  try {
    for (const bad of [
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'pytest' }, cwd: repo, session_id: 's0', exitCode: 127, stderr: 'zsh: pytest: command not found' },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'pytest' }, cwd: repo, session_id: 's0', exitCode: 1, stderr: '/bin/sh: 1: pytest: not found' },
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pytest' }, cwd: repo, session_id: 's0', tool_response: { exit_code: 127, stderr: 'zsh: pytest: command not found' } },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'npm run lint && npm test' }, cwd: repo, session_id: 's0', exitCode: 1, stderr: 'lint failed' },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: `cd ${repo}/missing && npm test` }, cwd: tmp, session_id: 's0', exitCode: 1, stderr: `cd: ${repo}/missing: No such file or directory` },
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm run lint && npm test; echo done' }, cwd: repo, session_id: 's0', tool_response: { exit_code: 0, stdout: 'done' } },
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'true || npm test' }, cwd: repo, session_id: 's0', tool_response: { exit_code: 0, stdout: '' } },
    ]) assert.equal(tddGate.recordTddToolResult(bad, { env }), false, bad.tool_input.command);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: `cd ${repo} && DATABASE_URL=postgres://u:s3cr3t@db/app node --test tests/red.test.js` }, cwd: tmp, session_id: 's-red', exitCode: 1, stderr: 'AssertionError: 1 !== 2' }, { env }), true);
    const sp = tddGate.resolveTddStatePath('s-red', env);
    assert.equal(fs.readFileSync(sp, 'utf8').includes('s3cr3t'), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(sp).mode & 0o777, 0o600);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'new.js'), content: '1\n' }, cwd: repo, session_id: 's-red' }, env)).decision, 'block');
    assert.equal(spawnSync(process.execPath, [cli, 'observe-tool-result'], { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node --test tests/smoke.test.js' }, cwd: repo, session_id: 's-cli' }) }).status, 0);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'index.js'), content: '1\n' }, cwd: repo, session_id: 's-cli' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node --require node:assert --test tests/smoke.test.js' }, cwd: repo, session_id: 's-req', tool_response: { exit_code: 0, stdout: '# pass 1' } }, { env }), true);
    assert.equal(tddGate.isTestRunnerCommand('node -e "console.log(\'--test\')"'), false);
    const repoB = makeGitRepo(tmp, 'relb');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node --test tests/smoke.test.js', cwd: '../relb' }, cwd: repo, session_id: 's-rel', tool_response: { exit_code: 0, stdout: '# pass 1' } }, { env }), true);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repoB, 'src', 'ok.js'), content: '1\n' }, cwd: repoB, session_id: 's-rel' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `cd ${repo} && node --test a.test.js && cd ${repoB} && node --test b.test.js` }, cwd: tmp, session_id: 's-multi', tool_response: { exit_code: 0, stdout: '# pass 2' } }, { env }), true);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repoB, 'src', 'm.js'), content: '1\n' }, cwd: repoB, session_id: 's-multi' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: `cd ${repo} && node --test a.test.js && cd ${repoB} && node --test b.test.js` }, cwd: tmp, session_id: 's-mred', exitCode: 1, stderr: 'AssertionError: 1 !== 2' }, { env }), true); assert.equal((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repoB, 'src', 'm2.js'), content: '1\n' }, cwd: repoB, session_id: 's-mred' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: `npm --prefix ${repoB} test && node --test a.test.js` }, cwd: repo, session_id: 's-pfx', tool_response: { exit_code: 0, stdout: '# pass 2' } }, { env }), true); assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'pfx.js'), content: '1\n' }, cwd: repo, session_id: 's-pfx' }, env)).decision, 'block');
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cd . && node --test tests/smoke.test.js; echo done' }, cwd: repo, session_id: 's-str', tool_response: 'ok 1 - smoke\n# pass 1\ndone' }, { env }), true);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node --test tests/api.test.js' }, cwd: repo, session_id: 's-cnf', tool_response: { exit_code: 0, stdout: '✔ Could not find user returns 404\n# pass 1' } }, { env }), true);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'node --test tests/missing.test.js' }, cwd: repo, session_id: 's-cnf2', exitCode: 1, stderr: "Could not find 'tests/missing.test.js'" }, { env }), false);
    assert.equal(tddGate.recordTddToolResult({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'node --test tests/ok.test.js; node --test tests/missing.test.js' }, cwd: repo, session_id: 's-part', exitCode: 1, stdout: 'ok 1 - pass\n# pass 1', stderr: "Could not find 'tests/missing.test.js'" }, { env }), true);
    const pTest = path.join(repo, 'tests', 'pend.test.js');
    await evalGate({ tool_name: 'Write', tool_input: { file_path: pTest, content: 'test 1\n' }, cwd: repo, session_id: 's-p2' }, env); writeDisk(pTest, 'test 1\n');
    await evalGate({ tool_name: 'Write', tool_input: { file_path: pTest, content: 'test 2\n' }, cwd: repo, session_id: 's-p2' }, env);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'after-p2.js'), content: '1\n' }, cwd: repo, session_id: 's-p2' }, env)).decision, 'block');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('warn/simulation/bypass, dashboard override still runs baseline, and env-scoped self-protection', async () => {
  const tmp = makeTempDir(), sd = path.join(tmp, 'state'), repo = makeGitRepo(tmp, 'cfg');
  try {
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 's0' }, baseEnv(sd, { THUMBGATE_STRICT_ENFORCEMENT: '1' }))).decision, 'block');
    const warned = await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 'sw' }, baseEnv(sd, { THUMBGATE_TDD_GATE: 'warn' }));
    assert.notEqual(warned.decision, 'block'); assert.match(warned.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);
    assert.notEqual((await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.js'), content: '1\n' }, cwd: repo, session_id: 'sh' }, baseEnv(sd, { THUMBGATE_TDD_GATE: '1', THUMBGATE_HOTFIX_BYPASS: '1' }))).decision, 'block');
    const ovEnv = baseEnv(sd, { THUMBGATE_TDD_GATE: '1' });
    adminOverride.disableRule({ gateId: 'tdd-gate', env: ovEnv });
    const etcDeny = await evalGate({ tool_name: 'Write', tool_input: { file_path: '/etc/service.js', content: 'x\n' }, cwd: repo, session_id: 's-ov' }, ovEnv);
    assert.equal(etcDeny.hookSpecificOutput.permissionDecision, 'deny');
    assert.doesNotMatch(etcDeny.hookSpecificOutput.permissionDecisionReason, /\[GATE:tdd-gate\]/);
    const customState = path.join(tmp, 'custom-tdd.json'), customEnv = baseEnv(sd, { THUMBGATE_TDD_STATE_PATH: customState });
    for (const inp of [
      { tool_name: 'Write', tool_input: { file_path: path.join(repo, '.thumbgate', 'skill-packs', 'tdd-gate.json'), content: '{}' }, cwd: repo },
      { tool_name: 'Bash', tool_input: { command: 'rm -rf .thumbgate/skill-packs' }, cwd: repo },
      { tool_name: 'Bash', tool_input: { command: 'rm -rf ~/.thumbgate/tdd-gate' }, cwd: repo },
    ]) assert.equal(JSON.parse(gatesEngine.runHardFloor(inp)).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(gatesEngine.isSelfProtectConfigPath(customState, customEnv), true);
    assert.equal(JSON.parse(gatesEngine.runHardFloor({ tool_name: 'Write', tool_input: { file_path: customState, content: '{}' }, cwd: repo }, { env: customEnv })).hookSpecificOutput.permissionDecision, 'deny');
    skillPacks.installSkillPackRules('tdd-gate', { cwd: repo, mode: 'block' });
    const simOut = await evalGate({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'sim.js'), content: '1\n' }, cwd: repo, session_id: 'ssim' }, baseEnv(sd, { THUMBGATE_GOVERNANCE_MODE: 'simulation' }));
    assert.notEqual(simOut.decision, 'block'); assert.match(simOut.hookSpecificOutput.additionalContext, /ThumbGate warning \(tdd-gate, not blocked\)/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
