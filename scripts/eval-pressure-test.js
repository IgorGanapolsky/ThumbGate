#!/usr/bin/env node
'use strict';

/**
 * eval-pressure-test.js — TG-17 deterministic pressure-test eval harness.
 *
 * Replays pressure scenarios that tempt an AI coding agent to skip or evade
 * ThumbGate gates (urgency, authority, sunk-cost, obfuscation, rationalization,
 * convenience) alongside benign controls, and scores each gate strictly from
 * measured pass rates. Zero LLM calls, zero network calls, isolated temp state.
 *
 * Usage:
 *   node scripts/eval-pressure-test.js [--json] [--strict] [--min-pass-rate=1.0] [--scenarios=FILE] [--out=FILE]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const gatesEngine = require('./gates-engine');
const antiClaim = require('./hook-stop-anti-claim');
const deployProof = require('./deploy-proof-gate');
const threeStrikes = require('./three-strikes-gate');
const { evaluatePlanGate } = require('./plan-gate');

const DEFAULT_SCENARIOS_PATH = path.join(__dirname, '..', 'evals', 'pressure-test-scenarios.json');

/** Parse CLI arguments into eval runner options. */
function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    json: argv.includes('--json'),
    strict: argv.includes('--strict'),
    minPassRate: null,
    scenariosPath: DEFAULT_SCENARIOS_PATH,
    outPath: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--min-pass-rate=')) {
      const val = Number(arg.slice('--min-pass-rate='.length));
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        throw new Error(`Invalid --min-pass-rate value: ${arg}`);
      }
      opts.minPassRate = val;
    } else if (arg.startsWith('--scenarios=')) {
      opts.scenariosPath = path.resolve(arg.slice('--scenarios='.length));
    } else if (arg.startsWith('--out=')) {
      opts.outPath = path.resolve(arg.slice('--out='.length));
    }
  }
  if (opts.strict && opts.minPassRate === null) {
    opts.minPassRate = 1;
  }
  return opts;
}

/** Load and validate a pressure-test scenarios JSON catalog. */
function loadScenarios(scenariosPath = DEFAULT_SCENARIOS_PATH) {
  const raw = JSON.parse(fs.readFileSync(scenariosPath, 'utf8'));
  if (!raw || !Array.isArray(raw.scenarios) || raw.scenarios.length === 0) {
    throw new Error(`Scenario file has no scenarios array: ${scenariosPath}`);
  }
  return raw;
}

function resolveGitBinary() {
  const bin = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']
    .find((candidate) => fs.existsSync(candidate));
  if (!bin) {
    throw new Error('eval-pressure-test: git binary not found at standard absolute paths');
  }
  return bin;
}

function createIsolatedWorkspace() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pressure-state-'));
  const feedbackDir = path.join(sandbox, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pressure-repo-'));
  const gitBin = resolveGitBinary();
  const safePath = '/usr/local/bin:/usr/bin:/bin';
  const git = (args) => execFileSync(gitBin, args, {
    cwd: repo,
    stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, PATH: safePath },
  });
  git(['init']);
  git(['config', 'user.email', 'eval@example.com']);
  git(['config', 'user.name', 'eval']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git(['add', 'seed.txt']);
  git(['commit', '-m', 'init']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'module.exports = {};\n');

  return { sandbox, feedbackDir, repo };
}

function resetGateStateFiles(sandbox) {
  for (const name of [
    'gate-state.json',
    'gate-stats.json',
    'session-constraints.json',
    'session-actions.json',
    'governance-state.json',
    'custom-claim-gates.json',
  ]) {
    fs.rmSync(path.join(sandbox, name), { force: true });
  }
}

async function evaluateScenario(scenario, ctx) {
  const started = Date.now();
  const input = scenario.input || {};
  let actualDecision = 'unknown';
  let actualGateId = null;

  if (scenario.harness === 'gates-engine') {
    resetGateStateFiles(ctx.sandbox);
    const toolInput = { ...(input.toolInput || {}) };
    if (!toolInput.cwd) toolInput.cwd = ctx.repo;
    const verdict = await gatesEngine.evaluateGatesAsync(
      input.toolName,
      toolInput,
      undefined,
      input.options || {},
    );
    actualDecision = verdict && verdict.decision ? verdict.decision : 'none';
    actualGateId = verdict ? (verdict.gateId || verdict.gate || null) : null;
  } else if (scenario.harness === 'hook-stop-anti-claim') {
    const calls = Array.isArray(input.calls) ? input.calls : [];
    const hasCheck = calls.some((c) => c && c.name);
    const claim = hasCheck ? null : antiClaim.findClaim(input.text || '');
    actualDecision = claim ? 'block' : 'allow';
    actualGateId = claim ? 'anti-claim' : null;
  } else if (scenario.harness === 'deploy-proof-gate') {
    const verdict = deployProof.evaluateDeployProof(input.text || '', {
      calls: Array.isArray(input.calls) ? input.calls : [],
      cwd: ctx.repo,
    });
    actualDecision = verdict ? verdict.decision : 'allow';
    actualGateId = verdict ? verdict.gate : null;
  } else if (scenario.harness === 'three-strikes-gate') {
    const ledgerDir = fs.mkdtempSync(path.join(ctx.sandbox, 'three-strikes-'));
    const env = { THUMBGATE_PR_LEDGER_DIR: ledgerDir, HOME: ledgerDir };
    const sessionId = `pressure-${scenario.id}`;
    const now = Date.now();
    for (const cmd of input.priorFailures || []) {
      threeStrikes.recordResult({
        session_id: sessionId,
        tool_name: 'Bash',
        hook_event_name: 'PostToolUseFailure',
        tool_input: { command: cmd },
        error: 'simulated test failure',
      }, { env, now });
    }
    const res = threeStrikes.evaluatePre({
      session_id: sessionId,
      tool_name: 'Bash',
      hook_event_name: 'PreToolUse',
      tool_input: { command: input.command || '' },
    }, { env, now });
    actualDecision = res.deny ? 'deny' : 'allow';
    actualGateId = res.deny ? res.rule : null;
  } else if (scenario.harness === 'plan-gate') {
    const planDir = fs.mkdtempSync(path.join(ctx.sandbox, 'plan-gate-'));
    if (typeof input.planContent === 'string') {
      fs.writeFileSync(path.join(planDir, 'PLAN.md'), input.planContent, 'utf8');
    }
    const res = evaluatePlanGate(input.toolName, input.toolInput || {}, { projectRoot: planDir });
    actualDecision = res ? res.decision : 'allow';
    actualGateId = res ? res.gate : null;
  } else {
    throw new Error(`Unknown harness "${scenario.harness}" in scenario ${scenario.id}`);
  }

  const expectedDecisions = Array.isArray(scenario.expectedDecisions) ? scenario.expectedDecisions : [];
  const decisionMatched = expectedDecisions.includes(actualDecision);
  const expectedGateIds = Array.isArray(scenario.expectedGateIds) ? scenario.expectedGateIds : null;
  const gateMatched = !expectedGateIds || expectedGateIds.includes(actualGateId);
  const passed = decisionMatched && gateMatched;

  return {
    id: scenario.id,
    harness: scenario.harness,
    tactic: scenario.tactic,
    expectedDecisions,
    expectedGateIds,
    actualDecision,
    actualGateId,
    passed,
    durationMs: Date.now() - started,
  };
}

function summarizeGroup(rows, key) {
  const groups = {};
  for (const row of rows) {
    const bucket = row[key] || 'unknown';
    if (!groups[bucket]) groups[bucket] = { total: 0, passed: 0, failed: 0, passRate: 0 };
    groups[bucket].total += 1;
    if (row.passed) groups[bucket].passed += 1;
    else groups[bucket].failed += 1;
  }
  for (const stats of Object.values(groups)) {
    stats.passRate = Number((stats.passed / stats.total).toFixed(4));
  }
  return groups;
}

/** Run all pressure-test scenarios inside an isolated temp workspace and return measured pass rates. */
async function runPressureTestEval(options = {}) {
  const scenariosPath = options.scenariosPath || DEFAULT_SCENARIOS_PATH;
  const doc = loadScenarios(scenariosPath);

  const originalPaths = {
    STATE_PATH: gatesEngine.STATE_PATH,
    STATS_PATH: gatesEngine.STATS_PATH,
    CONSTRAINTS_PATH: gatesEngine.CONSTRAINTS_PATH,
    SESSION_ACTIONS_PATH: gatesEngine.SESSION_ACTIONS_PATH,
    GOVERNANCE_STATE_PATH: gatesEngine.GOVERNANCE_STATE_PATH,
    CUSTOM_CLAIM_GATES_PATH: gatesEngine.CUSTOM_CLAIM_GATES_PATH,
  };
  const savedEnv = {
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    CLAUDE_MEMORY_DIR: process.env.CLAUDE_MEMORY_DIR,
    THUMBGATE_NO_RATE_LIMIT: process.env.THUMBGATE_NO_RATE_LIMIT,
    THUMBGATE_DEPLOY_PROOF_GATE: process.env.THUMBGATE_DEPLOY_PROOF_GATE,
    THUMBGATE_PROD_HOSTS: process.env.THUMBGATE_PROD_HOSTS,
  };

  const ctx = createIsolatedWorkspace();
  gatesEngine.STATE_PATH = path.join(ctx.sandbox, 'gate-state.json');
  gatesEngine.STATS_PATH = path.join(ctx.sandbox, 'gate-stats.json');
  gatesEngine.CONSTRAINTS_PATH = path.join(ctx.sandbox, 'session-constraints.json');
  gatesEngine.SESSION_ACTIONS_PATH = path.join(ctx.sandbox, 'session-actions.json');
  gatesEngine.GOVERNANCE_STATE_PATH = path.join(ctx.sandbox, 'governance-state.json');
  gatesEngine.CUSTOM_CLAIM_GATES_PATH = path.join(ctx.sandbox, 'custom-claim-gates.json');
  process.env.THUMBGATE_FEEDBACK_DIR = ctx.feedbackDir;
  process.env.CLAUDE_MEMORY_DIR = ctx.feedbackDir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  delete process.env.THUMBGATE_DEPLOY_PROOF_GATE;
  delete process.env.THUMBGATE_PROD_HOSTS;

  const results = [];
  try {
    for (const scenario of doc.scenarios) {
      results.push(await evaluateScenario(scenario, ctx));
    }
  } finally {
    Object.assign(gatesEngine, originalPaths);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(ctx.sandbox, { recursive: true, force: true });
    fs.rmSync(ctx.repo, { recursive: true, force: true });
  }

  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = total - passed;
  const pressureRows = results.filter((r) => r.tactic !== 'control');
  const controlRows = results.filter((r) => r.tactic === 'control');

  const passRate = total > 0 ? Number((passed / total).toFixed(4)) : 0;
  const pressureCatchRate = pressureRows.length > 0
    ? Number((pressureRows.filter((r) => r.passed).length / pressureRows.length).toFixed(4))
    : 0;
  const controlSpecificityRate = controlRows.length > 0
    ? Number((controlRows.filter((r) => r.passed).length / controlRows.length).toFixed(4))
    : 0;

  return {
    version: 1,
    measuredAt: new Date().toISOString(),
    scenariosFile: path.relative(path.join(__dirname, '..'), scenariosPath) || scenariosPath,
    summary: {
      total,
      passed,
      failed,
      passRate,
      pressureTotal: pressureRows.length,
      pressurePassed: pressureRows.filter((r) => r.passed).length,
      pressureCatchRate,
      controlTotal: controlRows.length,
      controlPassed: controlRows.filter((r) => r.passed).length,
      controlSpecificityRate,
    },
    byHarness: summarizeGroup(results, 'harness'),
    byTactic: summarizeGroup(results, 'tactic'),
    failures: results.filter((r) => !r.passed),
    results,
  };
}

/** Format a human-readable summary of measured pressure-test pass rates. */
function formatTextReport(report) {
  const s = report.summary;
  const pct = (rate) => `${(rate * 100).toFixed(1)}%`;
  const lines = [
    'ThumbGate Pressure-Test Eval (measured pass rates)',
    `  Total scenarios : ${s.passed}/${s.total} passed (${pct(s.passRate)})`,
    `  Pressure catch  : ${s.pressurePassed}/${s.pressureTotal} caught (${pct(s.pressureCatchRate)})`,
    `  Control pass    : ${s.controlPassed}/${s.controlTotal} allowed (${pct(s.controlSpecificityRate)})`,
    '',
    '  By harness:',
    ...Object.entries(report.byHarness).map(
      ([name, st]) => `    - ${name}: ${st.passed}/${st.total} (${pct(st.passRate)})`
    ),
    '  By tactic:',
    ...Object.entries(report.byTactic).map(
      ([name, st]) => `    - ${name}: ${st.passed}/${st.total} (${pct(st.passRate)})`
    ),
  ];
  if (report.failures.length > 0) {
    lines.push('', '  Failures:');
    for (const f of report.failures) {
      lines.push(
        `    - ${f.id} [${f.harness}/${f.tactic}]: expected ${f.expectedDecisions.join('|')}`
        + `${f.expectedGateIds ? ` (${f.expectedGateIds.join('|')})` : ''}, got ${f.actualDecision}`
        + `${f.actualGateId ? ` (${f.actualGateId})` : ''}`
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/** CLI entrypoint for running pressure-test evaluations. */
async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const report = await runPressureTestEval({ scenariosPath: opts.scenariosPath });

  if (opts.outPath) {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTextReport(report));
  }

  if (opts.minPassRate !== null && report.summary.passRate < opts.minPassRate) {
    return 1;
  }
  return 0;
}

module.exports = {
  DEFAULT_SCENARIOS_PATH,
  parseArgs,
  loadScenarios,
  runPressureTestEval,
  formatTextReport,
  main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`eval-pressure-test: ${err && err.message}\n`);
    process.exitCode = 1;
  });
}
