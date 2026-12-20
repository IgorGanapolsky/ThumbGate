const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tddGate = require('../scripts/tdd-gate');
const adminOverride = require('../scripts/admin-override');

const SCRIPT_PATH = path.resolve(__dirname, '../scripts/tdd-gate.js');

function makeGitRepo(prefix = 'tdd-repo-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return fs.realpathSync(dir);
}

function enableRepoTdd(repoDir, extra = {}) {
  const dir = path.join(repoDir, '.thumbgate');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tdd-gate.json'), JSON.stringify({ enabled: true, ...extra }, null, 2));
}

function makeEnv(baseDir, extra = {}) {
  return {
    ...process.env,
    HOME: baseDir,
    USERPROFILE: baseDir,
    THUMBGATE_FEEDBACK_DIR: path.join(baseDir, '.thumbgate'),
    THUMBGATE_TDD_LEDGER_DIR: path.join(baseDir, 'ledger'),
    THUMBGATE_TDD_GATE: '',
    THUMBGATE_PR_DISCIPLINE: '',
    THUMBGATE_TDD_MODE: '',
    THUMBGATE_HOTFIX_BYPASS: '',
    CLAUDE_PROJECT_DIR: '',
    CLAUDE_SESSION_ID: 'sess-tdd-1',
    ...extra,
  };
}

function runCli(mode, payload, env) {
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH, mode], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(stdout.trim() || '{}');
}

test('path classification separates production source from tests, helpers, docs, and root configs', () => {
  const repo = makeGitRepo();
  try {
    // Exempt non-source paths
    for (const p of [
      'README.md',
      'vitest.config.ts',
      'packages/web/vite.config.ts',
      '.eslintrc.js',
      '.lintstagedrc.json',
      'src/types.d.ts',
      'src/TYPES.D.TS',
      'src/Button.stories.tsx',
      'src/perf.bench.ts',
      'config/gates/default.json',
      '.changeset/foo.md',
      'tests/helpers/setup.js',
      'packages/api/tests/unit/setup/init.ts',
      'packages/api/tests/unit/helpers/db.ts',
      'tests/__init__.py',
      'tests/conftest.py',
      'tests/fixtures/fake.test.js',
      'src/__mocks__/db.js',
    ]) {
      assert.equal(tddGate.isSourceFile(p, repo), false, `expected ${p} not to be source`);
    }

    // Real test files (including tests inside helpers/mocks/setup dirs when suffix matches)
    for (const p of [
      'tests/feature.test.js',
      'tests/setup-wizard.test.js',
      'src/setup.test.ts',
      'src/mocks/db.test.js',
      'src/helpers/format.test.js',
      'src/support/helper.test.js',
      'packages/api/e2e/login.ts',
      'models/user_spec.rb',
      'tests/model.test.ipynb',
      'src/UserTest.java',
      'src/foo.test.sh',
    ]) {
      assert.equal(tddGate.isTestFile(p, repo), true, `expected ${p} to be a test file`);
      assert.equal(tddGate.isSourceFile(p, repo), false, `expected test ${p} not to be source`);
    }

    // Helpers / fixtures / conftest should NOT unlock testsWritten
    for (const p of [
      'tests/conftest.py',
      'tests/__init__.py',
      'tests/fixtures/fake.test.js',
      'tests/helpers/setup.js',
      'packages/api/tests/unit/setup/init.ts',
      'packages/api/tests/unit/helpers/db.ts',
    ]) {
      assert.equal(tddGate.isTestFile(p, repo), false, `expected ${p} NOT to count as test file`);
    }

    // Production source modules that live under similarly named src/* folders
    for (const p of [
      'src/app.js',
      'src/app.config.ts',
      'src/config/auth.ts',
      'src/build/compiler.ts',
      'src/support/billing.ts',
      'src/spec/constants.ts',
      'src/spec/helpers/parser.ts',
      'src/model.ipynb',
    ]) {
      assert.equal(tddGate.isSourceFile(p, repo), true, `expected ${p} to be gated production source`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('config precedence keeps tdd-gate off under THUMBGATE_PR_DISCIPLINE=1 alone and supports enable/warn/disable', () => {
  const repo = makeGitRepo();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-cfg-'));
  try {
    const prDir = path.join(repo, 'config');
    fs.mkdirSync(prDir, { recursive: true });
    fs.writeFileSync(path.join(prDir, 'pr-discipline.json'), JSON.stringify({ enabled: true }));

    const envOnlyPr = makeEnv(base, { THUMBGATE_PR_DISCIPLINE: '1' });
    assert.equal(tddGate.loadConfig(repo, { env: envOnlyPr }).enabled, false);

    // Enable via tddGate.enabled in pr-discipline.json
    fs.writeFileSync(path.join(prDir, 'pr-discipline.json'), JSON.stringify({
      enabled: true,
      tddGate: { enabled: true, mode: 'warn', windowMinutes: 45 },
    }));
    const cfgPr = tddGate.loadConfig(repo, { env: envOnlyPr });
    assert.equal(cfgPr.enabled, true);
    assert.equal(cfgPr.mode, 'warn');
    assert.equal(cfgPr.windowMinutes, 45);

    // Tier 2 overrides Tier 3
    enableRepoTdd(repo, { mode: 'block', windowMinutes: 90 });
    const cfgTier2 = tddGate.loadConfig(repo, { env: envOnlyPr });
    assert.equal(cfgTier2.mode, 'block');
    assert.equal(cfgTier2.windowMinutes, 90);

    // Env disables even when local enabled:true
    const envOff = makeEnv(base, { THUMBGATE_TDD_GATE: '0' });
    assert.equal(tddGate.loadConfig(repo, { env: envOff }).enabled, false);

    // mode: 'warn' emits additionalContext with NO permissionDecision via CLI
    enableRepoTdd(repo, { mode: 'warn' });
    const out = runCli('pre', {
      tool_name: 'Edit',
      cwd: repo,
      session_id: 's-warn',
      tool_input: { file_path: 'src/index.js', old_string: 'a', new_string: 'b' },
    }, makeEnv(base));
    assert.ok(out.hookSpecificOutput);
    assert.match(out.hookSpecificOutput.additionalContext, /\[GATE:tdd-gate\]/);
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('CUJ 1 & 2: PreToolUse blocks production edits losslessly (including NotebookEdit delete, empty Write, alias keys, ENOTDIR, new subdirs) and unlocks after real test write or run', () => {
  const repo = makeGitRepo();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-cuj-'));
  try {
    enableRepoTdd(repo);
    const env = makeEnv(base);

    // Create an existing regular file to verify ENOTDIR path traversal still anchors inside repo
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'existing.js'), 'export const x = 1;\n');

    // 1. Blocked cases before test evidence
    const preBlockedCases = [
      { tool_name: 'Edit', tool_input: { file_path: 'src/new-mod/auth.ts', new_string: 'export {}' } },
      { tool_name: 'Write', tool_input: { file_path: 'src/empty.js', content: '' } },
      { tool_name: 'NotebookEdit', tool_input: { notebook_path: 'src/model.ipynb', edit_mode: 'delete', new_source: '' } },
      { tool_name: 'notebook_edit', tool_input: { notebookPath: 'src/model2.ipynb', new_source: 'x = 1' } },
      { tool_name: 'write_file', tool_input: { file_path: '', path: 'src/alias.js', new_string: '', diff: '+x' } },
      { tool_name: 'Edit', tool_input: { file_path: 'src/existing.js/nested.js', new_string: 'x' } },
      { tool_name: 'multi_edit', tool_input: { edits: [{ path: 'README.md', new_string: 'ok' }, { target_file: 'src/app.config.ts', new_string: 'x' }] } },
    ];

    for (const tc of preBlockedCases) {
      const r = tddGate.evaluatePre({ ...tc, cwd: repo, session_id: 's1' }, { env });
      assert.equal(r.deny, true, `expected deny for ${JSON.stringify(tc)}`);
      assert.match(r.reason, /\[GATE:tdd-gate\]/);
    }

    // 2. Non-test / helper / empty-test / fixture edits do NOT unlock production
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repo,
      session_id: 's1',
      tool_name: 'Write',
      tool_input: { file_path: 'tests/fixtures/fake.test.js', content: 'test("x", () => {})' },
    }, { env });
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repo,
      session_id: 's1',
      tool_name: 'Edit',
      tool_input: { file_path: 'tests/real.test.js', old_string: 'a', new_string: 'a' },
    }, { env });
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repo,
      session_id: 's1',
      tool_name: 'NotebookEdit',
      tool_input: { notebook_path: 'tests/model.test.ipynb', edit_mode: 'delete', new_source: 'ignored' },
    }, { env });

    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, session_id: 's1', tool_input: { file_path: 'src/app.js' } }, { env }).deny,
      true
    );

    // 3. Alias non-noop test write unlocks session
    const postWrite = tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repo,
      session_id: 's1',
      tool_name: 'write_file',
      tool_input: { file_path: '', path: 'src/setup.test.ts', new_string: '', content: 'test("setup", () => {})' },
    }, { env });
    assert.equal(postWrite.recorded, true);
    assert.equal(postWrite.kind, 'testsWritten');

    // Subsequent production source edit is allowed
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, session_id: 's1', tool_input: { file_path: 'src/app.js' } }, { env }).deny,
      false
    );

    // Different session remains blocked
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, session_id: 's2', tool_input: { file_path: 'src/app.js' } }, { env }).deny,
      true
    );

    // 4. Failing Red test run via PostToolUseFailure unlocks s2 (even with "connection interrupted" in stderr)
    const postRed = tddGate.recordPost({
      hook_event_name: 'PostToolUseFailure',
      cwd: repo,
      session_id: 's2',
      tool_name: 'Bash',
      tool_input: { command: 'npx jest --grep "/api/users"' },
      error: 'Exit code 1',
      tool_response: { exit_code: 1, stderr: 'FAIL: connection interrupted' },
    }, { env });
    assert.equal(postRed.recorded, true);
    assert.equal(postRed.kind, 'testsRun');
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, session_id: 's2', tool_input: { file_path: 'src/app.js' } }, { env }).deny,
      false
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('POSIX shell lexer, masking propagation, and Bash repo-root isolation block all bypass vectors', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-ws-'));
  const repoA = path.join(parent, 'repo-A');
  const repoB = path.join(parent, 'repo-B');
  const outDir = path.join(parent, 'outside');
  const siblingOut = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-sibling-'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-bash-'));

  try {
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(r, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: r });
      enableRepoTdd(r);
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'trivial.test.ts'), 'test("t", ()=>{})\n');

    const env = makeEnv(base, { CLAUDE_PROJECT_DIR: repoA });

    // Commands that must NEVER unlock repoA
    const badCommands = [
      { cmd: 'if false; then\nnpm test\nfi', cwd: repoA },
      { cmd: 'while false; do\nnpm test\ndone', cwd: repoA },
      { cmd: 'bash -nc "npm test"', cwd: repoA },
      { cmd: 'bash -enc "npm test"', cwd: repoA },
      { cmd: 'bash -en -c "npm test"', cwd: repoA },
      { cmd: 'npm test &', cwd: repoA },
      { cmd: '(false && npm test) || true', cwd: repoA },
      { cmd: '(false && npm test); true', cwd: repoA },
      { cmd: '(false && npm test) | cat', cwd: repoA },
      { cmd: '{ false && npm test; } | cat', cwd: repoA },
      { cmd: 'sh -c "false && npm test" | true', cwd: repoA },
      { cmd: 'sh -c "false && npm test" || true', cwd: repoA },
      { cmd: 'false && npm test\ntrue', cwd: repoA },
      { cmd: 'false && echo ok | npm test', cwd: repoA, isFailure: true, exitCode: 1 },
      { cmd: '(false && echo ok | npm test) || true', cwd: repoA },
      { cmd: 'npm test', cwd: repoA, isFailure: true, exitCode: 127 },
      { cmd: 'npm test', cwd: repoA, isFailure: true, exitCode: 126 },
      { cmd: 'node --eval "npm test"', cwd: repoA },
      { cmd: 'npx playwright install', cwd: repoA },
      { cmd: 'pytest --collect-only', cwd: repoA },
      { cmd: 'cat <<\'EOF\'\nnpm test\nEOF', cwd: repoA },
      { cmd: 'cat <<\\EOF\nnpm test\nEOF', cwd: repoA },
      { cmd: 'env -C ' + outDir + ' pytest', cwd: repoA },
      { cmd: 'timeout 30 env -C ' + outDir + ' pytest', cwd: repoA },
      { cmd: 'npx vitest run --root ' + outDir, cwd: repoA },
      { cmd: 'npx jest --rootDir=' + outDir, cwd: repoA },
      { cmd: 'npx vitest run --dir=' + outDir, cwd: repoA },
      { cmd: 'yarn --cwd=' + outDir + ' test', cwd: repoA },
      { cmd: 'npx vitest run ' + path.join(outDir, 'trivial.test.ts'), cwd: repoA },
      { cmd: 'cd ' + outDir + ' && pytest; cd ' + repoA + ' && true', cwd: repoA },
      { cmd: 'sh -c "cd ' + outDir + ' && pytest"', cwd: repoA },
      { cmd: 'cd ' + repoA + ' && pytest ' + path.join(outDir, 'trivial.py'), cwd: repoA },
      { cmd: 'pytest', cwd: siblingOut }, // sibling dir outside repoA must not fall back to CLAUDE_PROJECT_DIR
    ];

    badCommands.forEach((tc, idx) => {
      const sess = `bad-${idx}`;
      tddGate.recordPost({
        hook_event_name: tc.isFailure ? 'PostToolUseFailure' : 'PostToolUse',
        cwd: tc.cwd,
        session_id: sess,
        tool_name: 'Bash',
        tool_input: { command: tc.cmd },
        tool_response: tc.exitCode ? { exit_code: tc.exitCode } : { exit_code: 0 },
      }, { env });
      assert.equal(
        tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoA, session_id: sess, tool_input: { file_path: 'src/a.js' } }, { env }).deny,
        true,
        `expected command #${idx} (${tc.cmd}) NOT to unlock repoA`
      );
    });

    // Chained cross-repo test run unlocks BOTH repoA and repoB cleanly
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repoA,
      session_id: 'multi-repo',
      tool_name: 'Bash',
      tool_input: { command: 'echo "$(echo "a)")" && env NODE_ENV=test npm test && cd -- "../repo-B" && npm test' },
      tool_response: { exit_code: 0 },
    }, { env });

    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoA, session_id: 'multi-repo', tool_input: { file_path: 'src/a.js' } }, { env }).deny,
      false
    );
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoB, session_id: 'multi-repo', tool_input: { file_path: 'src/b.js' } }, { env }).deny,
      false
    );

    // Brace group mutates parent runningCwd cleanly ({ cd ...; } && npm test) and pnpm --dir / yarn --cwd work in-repo
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repoA,
      session_id: 'brace-dir',
      tool_name: 'Bash',
      tool_input: { command: `echo "\\$(literal" && { cd "${repoB}"; } && yarn --cwd "${repoB}" test` },
      tool_response: { exit_code: 0 },
    }, { env });
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoB, session_id: 'brace-dir', tool_input: { file_path: 'src/b.js' } }, { env }).deny,
      false
    );
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoA, session_id: 'brace-dir', tool_input: { file_path: 'src/a.js' } }, { env }).deny,
      true
    );

    // cd <existing-dir> before || true unlocks only repoB
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repoA,
      session_id: 'or-cd-repo',
      tool_name: 'Bash',
      tool_input: { command: `cd "${repoB}" && npm test || true` },
      tool_response: { exit_code: 0 },
    }, { env });
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoB, session_id: 'or-cd-repo', tool_input: { file_path: 'src/b.js' } }, { env }).deny,
      false
    );
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoA, session_id: 'or-cd-repo', tool_input: { file_path: 'src/a.js' } }, { env }).deny,
      true
    );

    // Subshell cwd isolation: cd to repoB inside (...) must not hijack outer command
    tddGate.recordPost({
      hook_event_name: 'PostToolUse',
      cwd: repoA,
      session_id: 'subshell-iso',
      tool_name: 'Bash',
      tool_input: { command: `(cd "${repoB}") && npm test` },
      tool_response: { exit_code: 0 },
    }, { env });
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoA, session_id: 'subshell-iso', tool_input: { file_path: 'src/a.js' } }, { env }).deny,
      false
    );
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repoB, session_id: 'subshell-iso', tool_input: { file_path: 'src/b.js' } }, { env }).deny,
      true
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(siblingOut, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('interrupted runs never write to ledger; bare repo and malformed JSON fail open', () => {
  const repo = makeGitRepo();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-bare-'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-int-'));
  try {
    enableRepoTdd(repo);
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bare });
    assert.equal(tddGate.resolveRepoRootForDir(bare), null);

    const env = makeEnv(base);
    const res = tddGate.recordPost({
      hook_event_name: 'PostToolUseFailure',
      cwd: repo,
      session_id: 'int-1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { exit_code: 130 },
    }, { env });
    assert.equal(res.interrupted, true);
    assert.equal(fs.existsSync(env.THUMBGATE_TDD_LEDGER_DIR), false);

    // Malformed stdin JSON fails open with {}
    const out = runCli('pre', '{not valid json', env);
    assert.deepEqual(out, {});
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('CUJ 3: Two-tier tamper guard, dangling symlinks, MultiEdit tamper precedence, hotfix bypass, and dashboard/admin overrides', () => {
  const repo = makeGitRepo();
  const disabledRepo = makeGitRepo('tdd-disabled-');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-tamper-'));
  try {
    enableRepoTdd(repo, { mode: 'warn' });
    fs.mkdirSync(path.join(disabledRepo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(disabledRepo, 'config', 'pr-discipline.json'), '{"enabled":false}');
    fs.mkdirSync(path.join(base, '.thumbgate', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(base, 'ledger'), { recursive: true });

    const env = makeEnv(base, { THUMBGATE_HOTFIX_BYPASS: '1' });

    // 1. Hotfix bypass lifts normal source edit
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, tool_input: { file_path: 'src/app.js' } }, { env }).deny,
      false
    );

    // 2. Tamper guard ignores THUMBGATE_HOTFIX_BYPASS=1 and warn mode on global & repo paths
    const symlinkToConfig = path.join(repo, 'sneaky-link.json');
    fs.symlinkSync(path.join(repo, '.thumbgate', 'tdd-gate.json'), symlinkToConfig);

    const danglingToLedger = path.join(repo, 'dangling-ledger.json');
    fs.symlinkSync(path.join(base, 'ledger', 'tdd-0123456789abcdef.json'), danglingToLedger);

    const tamperPayloads = [
      { tool_name: 'Write', cwd: disabledRepo, tool_input: { file_path: path.join(base, 'ledger', 'tdd-0123456789abcdef.json') } },
      { tool_name: 'Write', cwd: disabledRepo, tool_input: { file_path: path.join(base, '.thumbgate', 'admin-overrides.json.lock', 'pid') } },
      { tool_name: 'Write', cwd: disabledRepo, tool_input: { file_path: path.join(base, '.thumbgate', 'override-sessions.json') } },
      { tool_name: 'Write', cwd: disabledRepo, tool_input: { file_path: path.join(base, '.thumbgate', 'cache', 'project-identity.json') } },
      { tool_name: 'Write', cwd: disabledRepo, tool_input: { file_path: path.join(base, '.thumbgate', 'machine-id') } },
      { tool_name: 'Write', cwd: repo, tool_input: { file_path: '.thumbgate/tdd-gate.json' } },
      { tool_name: 'Write', cwd: repo, tool_input: { file_path: symlinkToConfig } },
      { tool_name: 'Write', cwd: repo, tool_input: { file_path: danglingToLedger } },
      {
        tool_name: 'MultiEdit',
        cwd: repo,
        tool_input: {
          edits: [
            { file_path: 'README.md', new_string: 'docs' },
            { file_path: 'config/pr-discipline.json', new_string: '{}' },
          ],
        },
      },
    ];

    for (const tp of tamperPayloads) {
      const r = tddGate.evaluatePre(tp, { env });
      assert.equal(r.selfProtect, true, `expected selfProtect for ${JSON.stringify(tp)}`);
      assert.equal(r.deny, true);
      assert.match(r.reason, /\[GATE:self-protect-tdd-gate\]/);
    }

    // Disabled repo MAY edit its own config/pr-discipline.json
    assert.equal(
      tddGate.evaluatePre({ tool_name: 'Edit', cwd: disabledRepo, tool_input: { file_path: 'config/pr-discipline.json' } }, { env }).deny,
      false
    );

    // 3. Env-aware admin-overrides.json lifts non-tamper block to warn
    const strictEnv = makeEnv(base);
    fs.rmSync(path.join(repo, '.thumbgate', 'tdd-gate.json'));
    enableRepoTdd(repo, { mode: 'block' });

    fs.writeFileSync(
      path.join(base, '.thumbgate', 'admin-overrides.json'),
      JSON.stringify({ 'tdd-gate': { expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: 'emergency' } })
    );
    const overR = tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, tool_input: { file_path: 'src/app.js' } }, { env: strictEnv });
    assert.equal(overR.deny, false);
    assert.equal(overR.warn, true);

    // Tamper still overrides admin-overrides.json
    const tamperOverR = tddGate.evaluatePre({ tool_name: 'Edit', cwd: repo, tool_input: { file_path: '.thumbgate/tdd-gate.json' } }, { env: strictEnv });
    assert.equal(tamperOverR.selfProtect, true);
    assert.equal(tamperOverR.deny, true);

    // 4. Dashboard override-allow-once respects files-scoped MultiEdit & NotebookEdit file_path
    fs.unlinkSync(path.join(base, '.thumbgate', 'admin-overrides.json'));
    const multiDeny = runCli('pre', {
      tool_name: 'MultiEdit',
      cwd: repo,
      session_id: 'dash-1',
      tool_input: {
        edits: [
          { file_path: 'README.md', new_string: 'docs' },
          { file_path: 'src/app.js', new_string: 'code' },
        ],
      },
    }, strictEnv);
    assert.equal(multiDeny.hookSpecificOutput.permissionDecision, 'deny');

    // Also ensure Recent Blocks was recorded with NotebookEdit path normalized
    const nbDeny = runCli('pre', {
      tool_name: 'NotebookEdit',
      cwd: repo,
      session_id: 'dash-1',
      tool_input: { notebook_path: 'src/nb.ipynb', new_source: 'x=1' },
    }, strictEnv);
    assert.equal(nbDeny.hookSpecificOutput.permissionDecision, 'deny');

    // Verify Recent Blocks recorded MultiEdit (files-scoped) and NotebookEdit (file_path normalized), then Allow-once
    const recent = adminOverride.dashboard.readRecentBlocks(strictEnv);
    const nbBlock = recent.find((b) => b.tool === 'NotebookEdit');
    const multiBlock = recent.find((b) => b.tool === 'MultiEdit');
    assert.ok(nbBlock, 'expected NotebookEdit in recent blocks');
    assert.ok(multiBlock, 'expected MultiEdit in recent blocks');

    assert.equal(adminOverride.dashboard.grantAllowOnce({ blockId: nbBlock.id, env: strictEnv }).ok, true);
    const nbAllowed = runCli('pre', {
      tool_name: 'NotebookEdit',
      cwd: repo,
      session_id: 'dash-1',
      tool_input: { notebook_path: 'src/nb.ipynb', new_source: 'x=1' },
    }, strictEnv);
    assert.equal(nbAllowed.hookSpecificOutput?.permissionDecision, 'allow');

    assert.equal(adminOverride.dashboard.grantAllowOnce({ blockId: multiBlock.id, env: strictEnv }).ok, true);
    const multiAllowed = runCli('pre', {
      tool_name: 'MultiEdit',
      cwd: repo,
      session_id: 'dash-1',
      tool_input: {
        edits: [
          { file_path: 'README.md', new_string: 'docs' },
          { file_path: 'src/app.js', new_string: 'code' },
        ],
      },
    }, strictEnv);
    assert.equal(multiAllowed.hookSpecificOutput?.permissionDecision, 'allow');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(disabledRepo, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PostToolUse rotated GC deletes expired ledgers safely while preserving fresh, corrupt, and busy entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-gc-'));
  try {
    const now = Date.now();
    const expired = path.join(dir, 'tdd-expired00000001.json');
    const fresh = path.join(dir, 'tdd-fresh0000000002.json');
    const corrupt = path.join(dir, 'tdd-corrupt00000003.json');
    const nanWin = path.join(dir, 'tdd-nanwin000000004.json');
    const active = path.join(dir, 'tdd-active000000005.json');

    const oldTime = now - 2000 * 60_000;
    const oldDate = new Date(oldTime);

    fs.writeFileSync(expired, JSON.stringify({ version: 1, windowMinutes: 120, lastTestActivityAt: oldTime, expiresAt: oldTime }));
    fs.utimesSync(expired, oldDate, oldDate);
    // Simulate a crashed process leaving a stale lock dir
    fs.mkdirSync(`${expired}.lock`);
    fs.utimesSync(`${expired}.lock`, oldDate, oldDate);

    fs.writeFileSync(nanWin, JSON.stringify({ version: 1, windowMinutes: 'invalid', lastTestActivityAt: oldTime, expiresAt: oldTime }));
    fs.utimesSync(nanWin, oldDate, oldDate);

    fs.writeFileSync(fresh, JSON.stringify({ version: 1, windowMinutes: 120, lastTestActivityAt: now - 10_000, expiresAt: now + 60_000 }));
    fs.writeFileSync(corrupt, '{broken json');
    fs.utimesSync(corrupt, oldDate, oldDate);
    fs.writeFileSync(active, JSON.stringify({ version: 1, windowMinutes: 120, lastTestActivityAt: oldTime, expiresAt: oldTime }));
    fs.utimesSync(active, oldDate, oldDate);

    const removed = tddGate.gcStaleLedgers(dir, active, now);
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(nanWin), false);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(corrupt), true);
    assert.equal(fs.existsSync(active), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
