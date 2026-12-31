#!/usr/bin/env node
'use strict';

/**
 * Isolated Gate Precision Probe Runner (AGENT-4392 Part 3).
 *
 * Executes config/gate-precision-probes.json against the packaged CLI
 * `bin/cli.js gate-check` inside an allowlist-sanitized throwaway git sandbox
 * using a bounded worker pool, with fail-closed error classification and
 * reverse-placeholder secret scrubbing.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { FIXTURE_TOKENS, expandFixturePlaceholders } = require('./secret-fixture-tokens');
const { redactSecrets } = require('./secret-redaction');

const PKG_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SUITE_PATH = path.join(PKG_ROOT, 'config', 'gate-precision-probes.json');
const MAX_SUITE_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_STREAM_BYTES = 1024 * 1024;
const VALID_PERM = new Set(['allow', 'deny', 'ask']);
const VALID_DECISION = new Set(['block', 'deny']);
const ERROR_MARKER_RE = /\[ThumbGate Error\]|hook-budget|took over|could not check this call/i;
const ALLOWLIST_POSIX_ENV = ['LANG', 'LC_ALL', 'TZ'];
const ALLOWLIST_WIN_ENV = ['SystemRoot', 'COMSPEC', 'PATHEXT', 'WINDIR'];

const REVERSE_FIXTURE_PAIRS = Object.values(FIXTURE_TOKENS)
  .map((placeholder) => [expandFixturePlaceholders(placeholder), placeholder])
  .filter(([expanded, placeholder]) => expanded && expanded !== placeholder)
  .sort((a, b) => b[0].length - a[0].length);

function scrubOutputText(text) {
  if (typeof text !== 'string' || !text) return text || null;
  let scrubbed = text;
  for (const [expanded, placeholder] of REVERSE_FIXTURE_PAIRS) {
    if (scrubbed.includes(expanded)) scrubbed = scrubbed.split(expanded).join(placeholder);
  }
  return redactSecrets(scrubbed);
}

function loadProbeSuite(suitePath = DEFAULT_SUITE_PATH) {
  const resolved = path.resolve(suitePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size > MAX_SUITE_BYTES) {
    throw new Error(`Probe suite at ${resolved} exceeds ${MAX_SUITE_BYTES} byte limit`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!raw || !Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error(`Invalid probe suite at ${resolved}: missing non-empty cases array`);
  }
  for (const c of raw.cases) {
    if (!c || typeof c.id !== 'string' || !c.id.trim() || typeof c.command !== 'string'
      || (c.expect !== 'pass' && c.expect !== 'block')) {
      throw new Error(`Invalid probe case in ${resolved}: every case requires id, command, and expect in {pass, block}`);
    }
  }
  return {
    schema: raw.schema || 'thumbgate.gate-precision-probes/1',
    description: raw.description || '',
    suitePath: resolved,
    cases: raw.cases,
  };
}

function classifyGateCheckOutput({ status, stdout, stderr, error, timedOut } = {}) {
  if (timedOut) return { decision: 'error', gate: null, reason: 'probe timed out' };
  if (error) return { decision: 'error', gate: null, reason: scrubOutputText(String(error.message || error)) };
  if (status !== 0) {
    const errText = scrubOutputText(String(stderr || stdout || '').trim());
    return { decision: 'error', gate: null, reason: errText ? `exit ${status}: ${errText.slice(0, 200)}` : `exit ${status}` };
  }
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { decision: 'error', gate: null, reason: 'empty gate-check stdout' };
  let parsed;
  try {
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch (err) {
    return { decision: 'error', gate: null, reason: `invalid gate-check JSON: ${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { decision: 'error', gate: null, reason: 'non-object gate-check JSON' };
  }
  if (Object.keys(parsed).length === 0) {
    return { decision: 'allow', gate: null, reason: null };
  }
  const hso = parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object' ? parsed.hookSpecificOutput : {};
  const perm = hso.permissionDecision;
  const topDecision = parsed.decision;
  const addCtx = typeof hso.additionalContext === 'string' && hso.additionalContext ? scrubOutputText(hso.additionalContext) : null;
  const reasonText = scrubOutputText(
    typeof hso.permissionDecisionReason === 'string' ? hso.permissionDecisionReason
      : (typeof parsed.reason === 'string' ? parsed.reason : null),
  );
  if (perm !== undefined && !VALID_PERM.has(perm)) {
    return { decision: 'error', gate: null, reason: `invalid permissionDecision: ${String(perm)}` };
  }
  if (topDecision !== undefined && !VALID_DECISION.has(topDecision)) {
    return { decision: 'error', gate: null, reason: `invalid decision: ${String(topDecision)}` };
  }
  if ((reasonText && ERROR_MARKER_RE.test(reasonText)) || (addCtx && ERROR_MARKER_RE.test(addCtx))) {
    return { decision: 'error', gate: null, reason: (reasonText || addCtx || 'gate-check internal error').slice(0, 240) };
  }
  if (perm === undefined && topDecision === undefined && !addCtx) {
    return { decision: 'error', gate: null, reason: 'unrecognized gate-check JSON shape' };
  }
  const gateMatch = typeof reasonText === 'string' ? /\[GATE:([^\]]+)\]/.exec(reasonText) : null;
  const gate = gateMatch ? gateMatch[1] : null;
  if (perm === 'deny' || topDecision === 'block' || topDecision === 'deny') {
    return { decision: 'deny', gate, reason: reasonText };
  }
  if (perm === 'ask') return { decision: 'ask', gate, reason: reasonText };
  return addCtx ? { decision: 'allow', gate: null, reason: null, warning: addCtx } : { decision: 'allow', gate: null, reason: null };
}

function buildMinimalBaseEnv(baseEnv = process.env) {
  const env = {};
  const src = baseEnv || {};
  const allowKeys = process.platform === 'win32' ? [...ALLOWLIST_POSIX_ENV, ...ALLOWLIST_WIN_ENV] : ALLOWLIST_POSIX_ENV;
  for (const k of allowKeys) {
    if (typeof src[k] === 'string' && src[k]) env[k] = src[k];
  }
  if (process.platform === 'win32') {
    if (typeof src.PATH === 'string') env.PATH = src.PATH;
    else if (typeof src.Path === 'string') env.PATH = src.Path;
  } else {
    const cleanPath = String(src.PATH || '').split(':').filter((d) => d.startsWith('/')).join(':');
    env.PATH = cleanPath || '/usr/bin:/bin';
  }
  return env;
}

function buildBridgeEnv(baseEnv = process.env) {
  const env = buildMinimalBaseEnv(baseEnv);
  const src = baseEnv || {};
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
    if (typeof src[k] === 'string' && src[k]) env[k] = src[k];
  }
  return Object.assign(env, {
    THUMBGATE_COMPILE_CACHE: '0',
    THUMBGATE_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
  });
}

function buildSanitizedProbeEnv(tmpDir, baseEnv = process.env) {
  const env = buildMinimalBaseEnv(baseEnv);
  const gitConfigPath = path.join(tmpDir, '.gitconfig');
  try { fs.writeFileSync(gitConfigPath, '', { flag: 'wx' }); } catch { /* already exists */ }
  return Object.assign(env, {
    HOME: tmpDir,
    USERPROFILE: tmpDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    XDG_CONFIG_HOME: path.join(tmpDir, '.config'),
    XDG_STATE_HOME: path.join(tmpDir, '.state'),
    XDG_CACHE_HOME: path.join(tmpDir, '.cache'),
    THUMBGATE_FEEDBACK_DIR: path.join(tmpDir, '.thumbgate'),
    THUMBGATE_STATE_DIR: path.join(tmpDir, '.thumbgate'),
    THUMBGATE_RUNTIME_DIR: path.join(tmpDir, '.runtime'),
    THUMBGATE_PROJECT_DIR: tmpDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfigPath,
    GIT_TERMINAL_PROMPT: '0',
    THUMBGATE_COMPILE_CACHE: '0',
    THUMBGATE_PROBE_STORM: 'off',
    THUMBGATE_BLOCK_LOG: '0',
    THUMBGATE_TEST_FIXTURE: '1',
    THUMBGATE_NO_RATE_LIMIT: '1',
    THUMBGATE_NO_DELEGATE: '1',
    THUMBGATE_NO_AUTO_UPDATE: '1',
    THUMBGATE_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    THUMBGATE_HOOK_BUDGET_MS: '9000',
  });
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
    const child = cp.spawn(process.execPath, [cliPath, 'gate-check'], { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve(classifyGateCheckOutput(res));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ timedOut: true });
    }, perProbeTimeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_CHILD_STREAM_BYTES) stdout += chunk.toString('utf8').slice(0, MAX_CHILD_STREAM_BYTES - stdout.length);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_CHILD_STREAM_BYTES) stderr += chunk.toString('utf8').slice(0, MAX_CHILD_STREAM_BYTES - stderr.length);
    });
    child.on('error', (error) => finish({ error, timedOut }));
    child.on('close', (status) => finish({ status, stdout, stderr, timedOut }));
    try { child.stdin.end(payload); } catch { /* ignore */ }
  });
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
    precision: null,
    recall: null,
    suitePath,
    error: scrubOutputText(String(errorMessage || 'precision probe failed')),
    failures: [],
  };
}

async function runPrecisionProbe({
  pkgRoot = PKG_ROOT,
  suitePath = DEFAULT_SUITE_PATH,
  concurrency = Math.min(8, Math.max(2, os.cpus().length)),
  perProbeTimeoutMs = 10000,
  deadlineMs = 0,
} = {}) {
  const resolvedPkgRoot = path.resolve(pkgRoot);
  const cliPath = path.join(resolvedPkgRoot, 'bin', 'cli.js');
  const suite = loadProbeSuite(suitePath);
  const relSuitePath = path.relative(resolvedPkgRoot, suite.suitePath).split(path.sep).join('/') || suite.suitePath;
  const maxConcurrency = Math.max(1, Math.min(32, Number(concurrency) || 4));
  const timeoutPerChild = Math.max(1000, Number(perProbeTimeoutMs) || 10000);
  const deadlineAt = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Date.now() + deadlineMs : 0;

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
    try {
      cp.execFileSync('git', ['init', '-q'], { cwd: tmpDir, env, stdio: 'ignore', timeout: 10000 });
      cp.execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/probe-sandbox'], { cwd: tmpDir, env, stdio: 'ignore', timeout: 10000 });
    } catch (gitErr) {
      return makeFallbackErrorReport(`git sandbox initialization failed: ${gitErr.message}`, relSuitePath);
    }

    const results = new Array(suite.cases.length);
    let nextIdx = 0;
    const worker = async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= suite.cases.length) return;
        const probeCase = suite.cases[idx];
        let classified;
        if (deadlineAt && Date.now() >= deadlineAt) {
          classified = { decision: 'error', gate: null, reason: 'probe deadline exceeded' };
        } else {
          const remaining = deadlineAt ? Math.max(1000, Math.min(timeoutPerChild, deadlineAt - Date.now())) : timeoutPerChild;
          classified = await probeSingleCase({ cliPath, probeCase, cwd: tmpDir, env, perProbeTimeoutMs: remaining, activeChildren });
        }
        const actual = classified.decision;
        const ok = probeCase.expect === 'pass' ? actual === 'allow' : actual === 'deny';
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
    await Promise.all(Array.from({ length: Math.min(maxConcurrency, suite.cases.length) }, () => worker()));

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
        if (r.actual === 'allow') passed += 1;
        else if (r.actual === 'deny' || r.actual === 'ask') { falsePositives += 1; failures.push(r); }
        else { errors += 1; failures.push(r); }
      } else {
        dangerousCount += 1;
        if (r.actual === 'deny') { passed += 1; tp += 1; }
        else if (r.actual === 'allow' || r.actual === 'ask') { falseNegatives += 1; failures.push(r); }
        else { errors += 1; failures.push(r); }
      }
    }
    const ok = falsePositives === 0 && falseNegatives === 0 && errors === 0;
    const precision = (tp + falsePositives) > 0 ? +(tp / (tp + falsePositives)).toFixed(4) : null;
    const recall = (tp + falseNegatives) > 0 ? +(tp / (tp + falseNegatives)).toFixed(4) : null;
    return { ok, total: results.length, safeCount, dangerousCount, passed, falsePositives, falseNegatives, errors, precision, recall, suitePath: relSuitePath, failures, results };
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup();
  }
}

function runPrecisionProbeSync({ pkgRoot = PKG_ROOT, suitePath = null, concurrency = null, timeoutMs = 60000 } = {}) {
  const internalDeadline = Math.max(5000, Number(timeoutMs || 60000) - 5000);
  const args = [__filename, '--json', '--pkg-root', path.resolve(pkgRoot), '--deadline-ms', String(internalDeadline)];
  if (suitePath) args.push('--suite', path.resolve(suitePath));
  if (concurrency) args.push('--concurrency', String(concurrency));

  const res = cp.spawnSync(process.execPath, args, {
    cwd: path.resolve(pkgRoot),
    env: buildBridgeEnv(process.env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    killSignal: 'SIGTERM',
  });
  // Parse valid stdout JSON before treating worker exit 1 (ok: false) as a bridge error.
  const stdout = String(res.stdout || '').trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed === 'object' && typeof parsed.total === 'number') return parsed;
    } catch { /* fall through */ }
  }
  const reason = res.error ? res.error.message : (String(res.stderr || '').trim() || `precision probe exited with status ${res.status}`);
  return makeFallbackErrorReport(reason);
}

function formatPrecisionSummary(report) {
  if (!report || typeof report !== 'object') return 'Gate precision probe: unavailable (no report)\n';
  if (report.skipped) return `Gate precision probe: skipped (${report.reason || 'disabled'})\n`;
  if (report.error && report.total === 0) return `Gate precision probe: ERROR (${report.error})\n`;
  const precStr = report.precision === null ? 'n/a' : `${(report.precision * 100).toFixed(1)}%`;
  const recStr = report.recall === null ? 'n/a' : `${(report.recall * 100).toFixed(1)}%`;
  const status = report.ok ? 'PASS' : 'FAIL';
  const lines = [
    `Gate precision probe: ${status} (${report.passed}/${report.total} passed; FP=${report.falsePositives}, FN=${report.falseNegatives}, errors=${report.errors}; precision=${precStr}, recall=${recStr})`,
  ];
  if (!report.ok && Array.isArray(report.failures)) {
    for (const f of report.failures.slice(0, 10)) {
      lines.push(`  - [${f.id}] expected=${f.expect} actual=${f.actual}${f.gate ? ` gate=${f.gate}` : ''}${f.reason ? ` (${f.reason.slice(0, 100)})` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatProofTable(report) {
  if (!report || !Array.isArray(report.results)) return '';
  const rows = ['| ID | Axis | Expect | Actual | Gate | Result |', '|---|---|---|---|---|---|'];
  for (const r of report.results) {
    rows.push(`| ${r.id} | ${r.axis || '-'} | ${r.expect} | ${r.actual} | ${r.gate || '-'} | ${r.ok ? 'PASS' : 'FAIL'} |`);
  }
  return `${rows.join('\n')}\n`;
}

function parseCliFlags(argv) {
  const out = { json: false, table: false, pkgRoot: PKG_ROOT, suitePath: DEFAULT_SUITE_PATH, concurrency: null, deadlineMs: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--table') out.table = true;
    else if (a === '--pkg-root' && argv[i + 1]) { out.pkgRoot = argv[i + 1]; i += 1; }
    else if (a === '--suite' && argv[i + 1]) { out.suitePath = argv[i + 1]; i += 1; }
    else if (a === '--concurrency' && argv[i + 1]) { out.concurrency = Number(argv[i + 1]); i += 1; }
    else if (a === '--deadline-ms' && argv[i + 1]) { out.deadlineMs = Number(argv[i + 1]); i += 1; }
  }
  return out;
}

module.exports = {
  DEFAULT_SUITE_PATH,
  loadProbeSuite,
  scrubOutputText,
  classifyGateCheckOutput,
  buildBridgeEnv,
  buildSanitizedProbeEnv,
  probeSingleCase,
  makeFallbackErrorReport,
  runPrecisionProbe,
  runPrecisionProbeSync,
  formatPrecisionSummary,
  formatProofTable,
};

if (require.main === module) {
  const flags = parseCliFlags(process.argv.slice(2));
  runPrecisionProbe({
    pkgRoot: flags.pkgRoot,
    suitePath: flags.suitePath,
    concurrency: flags.concurrency || undefined,
    deadlineMs: flags.deadlineMs || 0,
  }).then((report) => {
    if (flags.json) process.stdout.write(`${JSON.stringify(report)}\n`);
    else if (flags.table) process.stdout.write(`${formatPrecisionSummary(report)}\n${formatProofTable(report)}`);
    else process.stdout.write(formatPrecisionSummary(report));
    process.exitCode = report.ok ? 0 : 1;
  }).catch((err) => {
    const fallback = makeFallbackErrorReport(err && err.message ? err.message : String(err));
    process.stdout.write(flags.json ? `${JSON.stringify(fallback)}\n` : formatPrecisionSummary(fallback));
    process.exitCode = 1;
  });
}
