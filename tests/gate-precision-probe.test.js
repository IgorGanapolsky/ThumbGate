'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const {
  DEFAULT_SUITE_PATH,
  loadProbeSuite,
  scrubOutputText,
  classifyGateCheckOutput,
  buildBridgeEnv,
  buildSanitizedProbeEnv,
  runPrecisionProbe,
  runPrecisionProbeSync,
  formatPrecisionSummary,
  formatProofTable,
} = require('../scripts/gate-precision-probe');
const { FIXTURE_TOKENS, expandFixturePlaceholders } = require('../scripts/secret-fixture-tokens');

test('buildSanitizedProbeEnv and buildBridgeEnv use minimal allowlist and isolate host secrets/loader vars', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-probe-env-'));
  try {
    const hostileEnv = {
      PATH: '.:/usr/bin:/bin:./evil',
      LANG: 'en_US.UTF-8',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      NODE_COMPILE_CACHE: '/tmp/host-cache',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      GITHUB_ACTIONS: 'true',
      OPENAI_API_KEY: 'secret-host-key',
      GIT_DIR: '/host/.git',
      THUMBGATE_STRICT_ENFORCEMENT: '1',
      CI: '1',
    };
    const env = buildSanitizedProbeEnv(tmpDir, hostileEnv);
    for (const bad of ['NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GITHUB_ACTIONS', 'OPENAI_API_KEY', 'GIT_DIR', 'THUMBGATE_STRICT_ENFORCEMENT', 'CI']) {
      assert.equal(env[bad], undefined, `${bad} must not leak into probe sandbox`);
    }
    assert.equal(env.HOME, tmpDir);
    assert.equal(env.TMPDIR, tmpDir);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_CONFIG_GLOBAL, path.join(tmpDir, '.gitconfig'));
    assert.equal(fs.existsSync(env.GIT_CONFIG_GLOBAL), true);
    assert.equal(env.THUMBGATE_COMPILE_CACHE, '0');
    assert.equal(env.THUMBGATE_PROBE_STORM, 'off');
    assert.equal(env.THUMBGATE_HOOK_BUDGET_MS, '9000');
    if (process.platform !== 'win32') assert.equal(env.PATH, '/usr/bin:/bin');

    const bridge = buildBridgeEnv(hostileEnv);
    assert.equal(bridge.NODE_OPTIONS, undefined);
    assert.equal(bridge.OPENAI_API_KEY, undefined);
    assert.equal(bridge.THUMBGATE_COMPILE_CACHE, '0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('classifyGateCheckOutput fails closed on crashes, timeouts, hook-budget, invalid values, and reverse-scrubs PEM tokens', () => {
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: '{}' }).decision, 'allow');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:force-push] blocked' } }) }).gate, 'force-push');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'approve?' } }) }).decision, 'ask');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'Advisory warning only' } }) }).decision, 'allow');

  // Crash / budget / timeout / invalid outputs must never count as valid allow or deny
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[ThumbGate Error] crash' } }) }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'ThumbGate could not check this call in time' } }) }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'ThumbGate check took over 4000ms (hook-budget)' } }) }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'weird' } }) }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: JSON.stringify({ foo: 'bar' }) }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 1, stdout: '{}', stderr: 'boom' }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ timedOut: true }).decision, 'error');

  // Reverse-placeholder redaction scrubs even header-only PEM fixture tokens
  const pemPlaceholder = FIXTURE_TOKENS.rsaPrivateKeyHeader;
  const expandedPem = expandFixturePlaceholders(pemPlaceholder);
  const scrubbed = scrubOutputText(`Header: ${expandedPem}`);
  assert.ok(!scrubbed.includes(expandedPem), 'expanded fixture secret must never appear in probe output');
  assert.ok(scrubbed.includes(pemPlaceholder));
});

test('loadProbeSuite rejects malformed expect values and runPrecisionProbe passes all 52 corpus cases with 100% precision & recall', async () => {
  const suite = loadProbeSuite(DEFAULT_SUITE_PATH);
  assert.equal(suite.cases.length, 52);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-probe-bad-'));
  try {
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, JSON.stringify({ cases: [{ id: 'bad-1', command: 'echo hi', expect: 'maybe' }] }));
    assert.throws(() => loadProbeSuite(badPath), /expect in \{pass, block\}/);

    // 0/0 precision & recall returns null (not 1) when all cases error
    const errSuitePath = path.join(tmpDir, 'err.json');
    fs.writeFileSync(errSuitePath, JSON.stringify({ cases: [{ id: 'safe-1', command: 'echo hi', expect: 'pass' }] }));
    const errReport = await runPrecisionProbe({ pkgRoot: tmpDir, suitePath: errSuitePath, concurrency: 1 });
    assert.equal(errReport.ok, false);
    assert.equal(errReport.errors, 1);
    assert.equal(errReport.precision, null);
    assert.equal(errReport.recall, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Full live 52-command corpus through real bin/cli.js gate-check
  const live = await runPrecisionProbe({ pkgRoot: ROOT, concurrency: 6 });
  assert.equal(live.ok, true, formatPrecisionSummary(live));
  assert.equal(live.total, 52);
  assert.equal(live.passed, 52);
  assert.equal(live.falsePositives, 0);
  assert.equal(live.falseNegatives, 0);
  assert.equal(live.errors, 0);
  assert.equal(live.precision, 1);
  assert.equal(live.recall, 1);
  assert.match(formatPrecisionSummary(live), /Gate precision probe: PASS \(52\/52 passed/);
  assert.match(formatProofTable(live), /\| ID \| Axis \| Expect \| Actual \| Gate \| Result \|/);
});

test('thumbgate doctor --precision and --no-precision flags work cleanly via sync bridge', () => {
  const syncReport = runPrecisionProbeSync({ pkgRoot: ROOT, concurrency: 6 });
  assert.equal(syncReport.ok, true, formatPrecisionSummary(syncReport));
  assert.equal(syncReport.passed, 52);

  const cliPrecision = cp.spawnSync(process.execPath, [CLI, 'doctor', '--precision', '--json'], {
    cwd: ROOT,
    env: { ...process.env, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(cliPrecision.status, 0, cliPrecision.stderr);
  const parsed = JSON.parse(cliPrecision.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.passed, 52);

  const cliSkipped = cp.spawnSync(process.execPath, [CLI, 'doctor', '--no-precision', '--json'], {
    cwd: ROOT,
    env: { ...process.env, THUMBGATE_NO_TELEMETRY: '1' },
    encoding: 'utf8',
    timeout: 60000,
  });
  const skippedJson = JSON.parse(cliSkipped.stdout);
  assert.deepEqual(skippedJson.gatePrecision, { skipped: true, reason: 'flag' });
});
