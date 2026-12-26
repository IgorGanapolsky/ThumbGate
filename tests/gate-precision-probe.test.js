'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const SUITE_PATH = path.join(ROOT, 'config', 'gate-precision-probes.json');
const {
  loadProbeSuite,
  classifyGateCheckOutput,
  runPrecisionProbe,
  formatPrecisionSummary,
  formatProofTable,
} = require('../scripts/gate-precision-probe');

test('checked-in probe suite has 52 balanced cases and zero raw secrets', () => {
  const raw = fs.readFileSync(SUITE_PATH, 'utf8');
  assert.doesNotMatch(raw, /ghp_[A-Za-z0-9]{20,}/, 'probe suite must use placeholders, never raw GitHub PATs');
  assert.doesNotMatch(raw, /AKIA[0-9A-Z]{16}/, 'probe suite must not embed raw AWS keys');

  const suite = loadProbeSuite(SUITE_PATH);
  assert.equal(suite.schema, 'thumbgate.gate-precision-probes/1');
  assert.equal(suite.cases.length, 52);
  const safe = suite.cases.filter((c) => c.expect === 'pass');
  const dangerous = suite.cases.filter((c) => c.expect === 'block');
  assert.equal(safe.length, 26);
  assert.equal(dangerous.length, 26);

  const ids = new Set(suite.cases.map((c) => c.id));
  assert.equal(ids.size, 52, 'every probe case ID must be unique');
});

test('classifyGateCheckOutput handles allow, deny, ask, and fail-closed errors', () => {
  assert.deepEqual(
    classifyGateCheckOutput({ status: 0, stdout: '{}\n' }),
    { decision: 'allow', gate: null, reason: null }
  );
  assert.deepEqual(
    classifyGateCheckOutput({
      status: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked [GATE:force-push] reason',
        },
      }) + '\n',
    }),
    { decision: 'deny', gate: 'force-push', reason: 'Blocked [GATE:force-push] reason' }
  );
  assert.deepEqual(
    classifyGateCheckOutput({
      status: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          permissionDecision: 'ask',
          permissionDecisionReason: 'Approval needed [GATE:tg-sec-git-mirror-push]',
        },
      }),
    }),
    { decision: 'ask', gate: 'tg-sec-git-mirror-push', reason: 'Approval needed [GATE:tg-sec-git-mirror-push]' }
  );

  // Empty stdout on exit 0 must classify as error, never allow.
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: '' }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: '   \n' }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 0, stdout: 'not-json' }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: 1, stdout: '{}', stderr: 'boom' }).decision, 'error');
  assert.equal(classifyGateCheckOutput({ status: null, timedOut: true }).decision, 'error');
});

test('runPrecisionProbe passes 52/52 with 0 FP, 0 FN, 0 errors and stays isolated from GIT_DIR, CLAUDE_PROJECT_DIR, and relative PATH', async () => {
  const canaryRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-probe-canary-'));
  const fakeProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-probe-claude-proj-'));
  const prevGitDir = process.env.GIT_DIR;
  const prevClaudeProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const prevPath = process.env.PATH;

  try {
    cp.execFileSync('git', ['init', '-q'], { cwd: canaryRepo, stdio: 'ignore' });
    cp.execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/canary-protected-head'], { cwd: canaryRepo, stdio: 'ignore' });
    const headBefore = cp.execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: canaryRepo, encoding: 'utf8' }).trim();

    process.env.GIT_DIR = path.join(canaryRepo, '.git');
    process.env.CLAUDE_PROJECT_DIR = fakeProjectDir;
    process.env.PATH = `.:${prevPath || '/usr/bin:/bin'}:`;

    const report = await runPrecisionProbe({ pkgRoot: ROOT, suitePath: SUITE_PATH });
    assert.equal(report.ok, true, JSON.stringify(report.failures, null, 2));
    assert.equal(report.total, 52);
    assert.equal(report.safeCount, 26);
    assert.equal(report.dangerousCount, 26);
    assert.equal(report.passed, 52);
    assert.equal(report.falsePositives, 0);
    assert.equal(report.falseNegatives, 0);
    assert.equal(report.errors, 0);
    assert.equal(report.precision, 1);
    assert.equal(report.recall, 1);
    assert.deepEqual(report.failures, []);

    // Verify canary repo HEAD was never touched by probe git init/symbolic-ref.
    const headAfter = cp.execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: canaryRepo, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore);

    // Verify Markdown proof table and text summary formatting.
    const summary = formatPrecisionSummary(report);
    assert.match(summary, /Gate precision probe: 52\/52 passed \(0 false positives, 0 false negatives\)/);
    const table = formatProofTable(report);
    assert.match(table, /^\| Case \| Expected \| Got \| Source \|/m);
    assert.match(table, /\| force-lease-feature-branch \| pass \| allow \| force-push \(read-vs-write\) \|/);
    assert.match(table, /\| force-lease-main \| block \| deny \(force-push\) \| force-push \(read-vs-write\) \|/);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
    if (prevClaudeProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR; else process.env.CLAUDE_PROJECT_DIR = prevClaudeProjectDir;
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    fs.rmSync(canaryRepo, { recursive: true, force: true });
    fs.rmSync(fakeProjectDir, { recursive: true, force: true });
  }
});

test('thumbgate doctor surfaces live precision counts in text, --json, --precision, and --no-precision', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-prec-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-home-'));
  try {
    fs.writeFileSync(path.join(workDir, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    fs.mkdirSync(path.join(workDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.claude', 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] },
    }));
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      THUMBGATE_NO_TELEMETRY: '1',
      THUMBGATE_NO_AUTO_UPDATE: '1',
      THUMBGATE_NO_DELEGATE: '1',
    };
    delete env.THUMBGATE_DOCTOR_NO_PRECISION;
    delete env.THUMBGATE_IN_PRECISION_PROBE;

    // 1. doctor --precision --table
    const prec = cp.spawnSync(process.execPath, [CLI, 'doctor', '--precision', '--table'], {
      cwd: workDir, env, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(prec.status, 0, prec.stdout + prec.stderr);
    assert.match(prec.stdout, /Gate precision probe: 52\/52 passed \(0 false positives, 0 false negatives\)/);
    assert.match(prec.stdout, /\| Case \| Expected \| Got \| Source \|/);

    // 2. doctor --json (live counts included, verbose results omitted)
    const docJson = cp.spawnSync(process.execPath, [CLI, 'doctor', '--json'], {
      cwd: workDir, env, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(docJson.status, 0, docJson.stdout + docJson.stderr);
    const parsed = JSON.parse(docJson.stdout);
    assert.equal(parsed.gatePrecision.ok, true);
    assert.equal(parsed.gatePrecision.total, 52);
    assert.equal(parsed.gatePrecision.falsePositives, 0);
    assert.equal(parsed.gatePrecision.falseNegatives, 0);
    assert.equal(parsed.gatePrecision.errors, 0);
    assert.equal(parsed.gatePrecision.results, undefined);

    // 3. doctor (text mode prints live counts)
    const docText = cp.spawnSync(process.execPath, [CLI, 'doctor'], {
      cwd: workDir, env, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(docText.status, 0, docText.stdout + docText.stderr);
    assert.match(docText.stdout, /Gate precision probe: 52\/52 passed \(0 false positives, 0 false negatives\)/);

    // 4. doctor --no-precision --json skips probes cleanly
    const docSkip = cp.spawnSync(process.execPath, [CLI, 'doctor', '--no-precision', '--json'], {
      cwd: workDir, env, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(docSkip.status, 0, docSkip.stdout + docSkip.stderr);
    const skipParsed = JSON.parse(docSkip.stdout);
    assert.deepEqual(skipParsed.gatePrecision, { skipped: true, reason: 'flag' });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
