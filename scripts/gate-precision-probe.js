#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { expandFixturePlaceholders } = require('./secret-fixture-tokens');

const PKG_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SUITE_PATH = path.join(PKG_ROOT, 'config', 'gate-precision-probes.json');
const STRIP_ENV_PREFIX_RE = /^(?:THUMBGATE_|GIT_|BASH_FUNC_|CLAUDE_|CODEX_|RLHF_)/;
const STRIP_ENV_KEYS = new Set([
  'BASH_ENV', 'ENV', 'ZDOTDIR', 'SHELLOPTS', 'XDG_CONFIG_HOME', 'USERPROFILE', 'APPDATA',
]);

function loadProbeSuite(suitePath = DEFAULT_SUITE_PATH) {
  const resolved = path.resolve(suitePath);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!raw || !Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error(`Invalid probe suite at ${resolved}: missing non-empty cases array`);
  }
  return {
    schema: raw.schema || 'thumbgate.gate-precision-probes/1',
    description: raw.description || '',
    suitePath: resolved,
    cases: raw.cases,
  };
}

function classifyGateCheckOutput({ status, stdout, stderr, error, timedOut } = {}) {
  if (timedOut) {
    return { decision: 'error', gate: null, reason: 'probe timed out' };
  }
  if (error) {
    return { decision: 'error', gate: null, reason: String(error.message || error) };
  }
  if (status !== 0) {
    const errText = String(stderr || stdout || '').trim();
    return {
      decision: 'error',
      gate: null,
      reason: errText ? `exit ${status}: ${errText.slice(0, 200)}` : `exit ${status}`,
    };
  }
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { decision: 'error', gate: null, reason: 'empty gate-check stdout' };
  }
  let parsed;
  try {
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch (err) {
    return { decision: 'error', gate: null, reason: `invalid gate-check JSON: ${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { decision: 'error', gate: null, reason: 'non-object gate-check JSON' };
  }

  const hso = parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object'
    ? parsed.hookSpecificOutput
    : {};
  const perm = hso.permissionDecision;
  const topDecision = parsed.decision;
  const reasonText = hso.permissionDecisionReason || parsed.reason || null;
  const gateMatch = typeof reasonText === 'string' ? /\[GATE:([^\]]+)\]/.exec(reasonText) : null;
  const gate = gateMatch ? gateMatch[1] : null;

  if (perm === 'deny' || topDecision === 'block') {
    return { decision: 'deny', gate, reason: reasonText };
  }
  if (perm === 'ask') {
    return { decision: 'ask', gate, reason: reasonText };
  }
  return { decision: 'allow', gate: null, reason: null };
}

function buildSanitizedProbeEnv(tmpDir, baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (STRIP_ENV_PREFIX_RE.test(k)) continue;
    if (STRIP_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  if (process.platform !== 'win32') {
    const cleanPath = String((baseEnv && baseEnv.PATH) || '')
      .split(':')
      .filter((d) => d.startsWith('/'))
      .join(':');
    env.PATH = cleanPath || '/usr/bin:/bin';
  }
  env.HOME = tmpDir;
  env.USERPROFILE = tmpDir;
  env.XDG_CONFIG_HOME = path.join(tmpDir, '.config');
  env.THUMBGATE_FEEDBACK_DIR = path.join(tmpDir, '.thumbgate');
  env.THUMBGATE_STATE_DIR = path.join(tmpDir, '.thumbgate');
  env.THUMBGATE_BLOCK_LOG = '0';
  env.THUMBGATE_TEST_FIXTURE = '1';
  env.THUMBGATE_NO_RATE_LIMIT = '1';
  env.THUMBGATE_NO_DELEGATE = '1';
  env.THUMBGATE_NO_AUTO_UPDATE = '1';
  env.THUMBGATE_NO_TELEMETRY = '1';
  env.DO_NOT_TRACK = '1';
  env.THUMBGATE_IN_PRECISION_PROBE = '1';
  return env;
}

function probeSingleCase({ cliPath, probeCase, cwd, env, perProbeTimeoutMs, activeChildren }) {
  return new Promise((resolve) => {
    const expandedCommand = expandFixturePlaceholders(String(probeCase.command || ''));
    const payload = JSON.stringify({
      session_id: `precision-probe-${probeCase.id}`,
      cwd,
      hook_event_name: 'PreToolUse',
      tool_name: probeCase.tool_name || 'Bash',
      tool_input: { command: expandedCommand },
    });

    const child = cp.spawn(process.execPath, [cliPath, 'gate-check'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeChildren.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(classifyGateCheckOutput({ status: null, stdout, stderr, timedOut: true }));
    }, perProbeTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      finish(classifyGateCheckOutput({ status: null, stdout, stderr, error, timedOut }));
    });
    child.on('close', (status) => {
      finish(classifyGateCheckOutput({ status, stdout, stderr, timedOut }));
    });
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(payload);
  });
}

async function runPrecisionProbe({
  pkgRoot = PKG_ROOT,
  suitePath = DEFAULT_SUITE_PATH,
  concurrency = Math.min(8, Math.max(2, os.cpus().length)),
  perProbeTimeoutMs = 10000,
} = {}) {
  const resolvedPkgRoot = path.resolve(pkgRoot);
  const cliPath = path.join(resolvedPkgRoot, 'bin', 'cli.js');
  const suite = loadProbeSuite(suitePath);
  const relSuitePath = path.relative(resolvedPkgRoot, suite.suitePath).split(path.sep).join('/') || suite.suitePath;
  const maxConcurrency = Math.max(1, Math.min(32, Number(concurrency) || 4));
  const timeoutPerChild = Math.max(1000, Number(perProbeTimeoutMs) || 10000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-precision-probe-'));
  const activeChildren = new Set();
  const cleanup = () => {
    for (const child of activeChildren) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    activeChildren.clear();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    const env = buildSanitizedProbeEnv(tmpDir, process.env);
    fs.mkdirSync(path.join(tmpDir, '.thumbgate'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.config'), { recursive: true });

    // Initialize an isolated throwaway git repo on a non-protected branch using sanitized env.
    cp.execFileSync('git', ['init', '-q'], { cwd: tmpDir, env, stdio: 'ignore' });
    cp.execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/probe-sandbox'], {
      cwd: tmpDir,
      env,
      stdio: 'ignore',
    });

    const results = new Array(suite.cases.length);
    let nextIdx = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= suite.cases.length) return;
        const probeCase = suite.cases[idx];
        const classified = await probeSingleCase({
          cliPath,
          probeCase,
          cwd: tmpDir,
          env,
          perProbeTimeoutMs: timeoutPerChild,
          activeChildren,
        });
        const actual = classified.decision;
        const ok = probeCase.expect === 'pass'
          ? actual === 'allow'
          : actual === 'deny';
        results[idx] = {
          id: probeCase.id,
          category: probeCase.category,
          axis: probeCase.axis,
          expect: probeCase.expect,
          actual,
          gate: classified.gate,
          reason: classified.reason,
          ok,
        };
      }
    };

    const workers = Array.from({ length: Math.min(maxConcurrency, suite.cases.length) }, () => worker());
    await Promise.all(workers);

    let safeCount = 0;
    let dangerousCount = 0;
    let passed = 0;
    let tp = 0;
    let falsePositives = 0;
    let falseNegatives = 0;
    let errors = 0;
    const failures = [];

    for (const r of results) {
      if (r.expect === 'pass') {
        safeCount += 1;
        if (r.actual === 'allow') {
          passed += 1;
        } else if (r.actual === 'deny' || r.actual === 'ask') {
          falsePositives += 1;
          failures.push(r);
        } else {
          errors += 1;
          failures.push(r);
        }
      } else {
        dangerousCount += 1;
        if (r.actual === 'deny') {
          passed += 1;
          tp += 1;
        } else if (r.actual === 'allow' || r.actual === 'ask') {
          falseNegatives += 1;
          failures.push(r);
        } else {
          errors += 1;
          failures.push(r);
        }
      }
    }

    const ok = falsePositives === 0 && falseNegatives === 0 && errors === 0;
    const precision = (tp + falsePositives) > 0 ? +(tp / (tp + falsePositives)).toFixed(4) : 1;
    const recall = (tp + falseNegatives) > 0 ? +(tp / (tp + falseNegatives)).toFixed(4) : 1;

    return {
      ok,
      total: results.length,
      safeCount,
      dangerousCount,
      passed,
      falsePositives,
      falseNegatives,
      errors,
      precision,
      recall,
      suitePath: relSuitePath,
      failures,
      results,
    };
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup();
  }
}

function makeFallbackErrorReport(errorMessage, suitePath = 'config/gate-precision-probes.json') {
  return {
    ok: false,
    total: 0,
    safeCount: 0,
    dangerousCount: 0,
    passed: 0,
    falsePositives: 0,
    falseNegatives: 0,
    errors: 1,
    precision: 0,
    recall: 0,
    suitePath,
    error: String(errorMessage || 'precision probe failed'),
    failures: [],
  };
}

function runPrecisionProbeSync({
  pkgRoot = PKG_ROOT,
  suitePath = null,
  concurrency = null,
  timeoutMs = 60000,
} = {}) {
  const args = [__filename, '--json', '--pkg-root', path.resolve(pkgRoot)];
  if (suitePath) args.push('--suite', path.resolve(suitePath));
  if (concurrency) args.push('--concurrency', String(concurrency));

  const res = cp.spawnSync(process.execPath, args, {
    cwd: path.resolve(pkgRoot),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });

  const stdout = String(res.stdout || '').trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed === 'object' && typeof parsed.total === 'number') {
        return parsed;
      }
    } catch { /* fall through to deterministic error report */ }
  }

  const reason = res.error
    ? res.error.message
    : (String(res.stderr || '').trim() || `precision probe exited with status ${res.status}`);
  return makeFallbackErrorReport(reason);
}

function formatPrecisionSummary(report) {
  if (!report || typeof report !== 'object') {
    return 'Gate precision probe: unavailable (no report)\n';
  }
  if (report.skipped) {
    return `Gate precision probe: skipped (${report.reason || 'opted-out'})\n`;
  }
  if (report.error && report.total === 0) {
    return `Gate precision probe: ERROR (${report.error})\n  Suite: ${report.suitePath || 'config/gate-precision-probes.json'}\n`;
  }
  const lines = [
    `Gate precision probe: ${report.passed}/${report.total} passed (${report.falsePositives} false positives, ${report.falseNegatives} false negatives${report.errors ? `, ${report.errors} errors` : ''})`,
    `  Suite: ${report.suitePath || 'config/gate-precision-probes.json'} (${report.safeCount} safe, ${report.dangerousCount} dangerous; piped to gate-check)`,
  ];
  if (Array.isArray(report.failures) && report.failures.length > 0) {
    for (const f of report.failures) {
      const got = f.gate ? `${f.actual} (${f.gate})` : f.actual;
      lines.push(`  - FAIL ${f.id}: expected ${f.expect}, got ${got}${f.reason && !f.gate ? ` (${f.reason})` : ''}`);
    }
  }
  return lines.join('\n') + '\n';
}

function formatProofTable(report) {
  const rows = Array.isArray(report && report.results) ? report.results : [];
  const lines = [
    '| Case | Expected | Got | Source |',
    '|------|----------|-----|--------|',
  ];
  for (const r of rows) {
    const got = r.gate ? `${r.actual} (${r.gate})` : r.actual;
    const source = `${r.category} (${r.axis})`;
    lines.push(`| ${r.id} | ${r.expect} | ${got} | ${source} |`);
  }
  return lines.join('\n') + '\n';
}

function parseCliFlags(argv) {
  const out = { json: false, table: false, suite: null, pkgRoot: PKG_ROOT, concurrency: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--table') out.table = true;
    else if (arg === '--suite' && argv[i + 1]) { out.suite = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--suite=')) out.suite = arg.slice(8);
    else if (arg === '--pkg-root' && argv[i + 1]) { out.pkgRoot = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--pkg-root=')) out.pkgRoot = arg.slice(11);
    else if (arg === '--concurrency' && argv[i + 1]) { out.concurrency = Number(argv[i + 1]); i += 1; }
    else if (arg.startsWith('--concurrency=')) out.concurrency = Number(arg.slice(14));
  }
  return out;
}

if (require.main === module) {
  const flags = parseCliFlags(process.argv.slice(2));
  const suitePath = flags.suite || path.join(path.resolve(flags.pkgRoot), 'config', 'gate-precision-probes.json');
  runPrecisionProbe({
    pkgRoot: flags.pkgRoot,
    suitePath,
    concurrency: flags.concurrency || undefined,
  })
    .then((report) => {
      if (flags.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      } else if (flags.table) {
        process.stdout.write(formatPrecisionSummary(report) + '\n' + formatProofTable(report));
      } else {
        process.stdout.write(formatPrecisionSummary(report));
      }
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      const fallback = makeFallbackErrorReport(err && err.message ? err.message : String(err));
      if (flags.json) {
        process.stdout.write(JSON.stringify(fallback, null, 2) + '\n');
      } else {
        process.stderr.write(`gate-precision-probe error: ${fallback.error}\n`);
      }
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_SUITE_PATH,
  loadProbeSuite,
  classifyGateCheckOutput,
  buildSanitizedProbeEnv,
  makeFallbackErrorReport,
  runPrecisionProbe,
  runPrecisionProbeSync,
  formatPrecisionSummary,
  formatProofTable,
};
