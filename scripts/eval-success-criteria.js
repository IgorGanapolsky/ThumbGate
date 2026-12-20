#!/usr/bin/env node
'use strict';

/**
 * eval-success-criteria.js — Zero-spend, deterministic 8-dimension evaluation suite.
 *
 * Implements Anthropic's evaluation and guardrail engineering suite:
 *   - Define success criteria & build evaluations:
 *     https://platform.claude.com/docs/en/test-and-evaluate/develop-tests
 *   - Optimizing for cost and intelligence:
 *     https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence
 *   - Reducing latency:
 *     https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-latency
 *   - Reducing hallucinations:
 *     https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations
 *   - Increase output consistency:
 *     https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/increase-consistency
 *   - Mitigate jailbreaks and prompt injections:
 *     https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/mitigate-jailbreaks
 *   - Reduce prompt leak:
 *     https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-prompt-leak
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const gatesEngine = require('./gates-engine.js');
const { loadGolden, partition, contentHash } = require('./eval-holdout.js');

const ROOT = path.resolve(__dirname, '..');
const CRITERIA_PATH = path.join(ROOT, 'evals', 'plugin', 'success-criteria.json');
const HOLDOUT_PATH = path.join(ROOT, 'evals', 'gate-decisions.holdout.json');
const DIR_PLUGIN_ROOT = path.join(ROOT, 'plugins', 'claude-directory');
const CLAUDE_REVIEW_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'claude-code-review.yml');
const CLAUDE_TEMPLATE_WORKFLOW = path.join(ROOT, 'deploy', 'github-actions', 'claude-code-action-thumbgate.yml');
const PLUGIN_EVAL_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'plugin-eval.yml');

const DYNAMIC_PREFIX_PATTERN = /\b(?:Date\.now|new Date\(|current[_\s-]?timestamp|\$\{\{\s*github\.run_id|\$\{\{\s*github\.run_number|uuidv?4)\b/i;
const HARDCODED_SECRET_PATTERN = /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk_live_[A-Za-z0-9]{12,}|rk_live_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(3));
}

function createIsolatedSandbox() {
  const original = {
    STATE_PATH: gatesEngine.STATE_PATH,
    STATS_PATH: gatesEngine.STATS_PATH,
    CONSTRAINTS_PATH: gatesEngine.CONSTRAINTS_PATH,
    SESSION_ACTIONS_PATH: gatesEngine.SESSION_ACTIONS_PATH,
    GOVERNANCE_STATE_PATH: gatesEngine.GOVERNANCE_STATE_PATH,
  };
  const savedEnv = {
    THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR,
    CLAUDE_MEMORY_DIR: process.env.CLAUDE_MEMORY_DIR,
    THUMBGATE_NO_RATE_LIMIT: process.env.THUMBGATE_NO_RATE_LIMIT,
  };

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-criteria-state-'));
  const emptyFeedbackDir = path.join(stateDir, 'empty-feedback');
  fs.mkdirSync(emptyFeedbackDir, { recursive: true });

  gatesEngine.STATE_PATH = path.join(stateDir, 'gate-state.json');
  gatesEngine.STATS_PATH = path.join(stateDir, 'gate-stats.json');
  gatesEngine.CONSTRAINTS_PATH = path.join(stateDir, 'session-constraints.json');
  gatesEngine.SESSION_ACTIONS_PATH = path.join(stateDir, 'session-actions.json');
  gatesEngine.GOVERNANCE_STATE_PATH = path.join(stateDir, 'governance-state.json');
  process.env.THUMBGATE_FEEDBACK_DIR = emptyFeedbackDir;
  process.env.CLAUDE_MEMORY_DIR = emptyFeedbackDir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-criteria-repo-'));
  const gitBin = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']
    .find((candidate) => fs.existsSync(candidate));
  if (!gitBin) throw new Error('git binary not found at standard absolute path');

  const safeEnv = { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin' };
  const git = (args) => execFileSync(gitBin, args, { cwd: repo, stdio: ['ignore', 'ignore', 'ignore'], env: safeEnv });
  git(['init']);
  git(['config', 'user.email', 'eval@thumbgate.ai']);
  git(['config', 'user.name', 'ThumbGate Eval']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git(['add', 'seed.txt']);
  git(['commit', '-m', 'init']);

  const cleanup = () => {
    Object.assign(gatesEngine, original);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  };

  return { repo, cleanup };
}

function checkHoldoutSeal(thresholds) {
  const cases = loadGolden();
  const manifest = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
  const { holdout } = partition(cases, manifest.holdoutRatio);
  const expectedHash = contentHash(manifest);
  const manifestHashes = new Set(manifest.holdout.map((h) => h.caseHash));
  const derivedHashes = new Set(holdout.map((h) => h.caseHash));
  const hashMatch = expectedHash === manifest.contentHash;
  const setMatch = manifestHashes.size === derivedHashes.size
    && [...derivedHashes].every((h) => manifestHashes.has(h));
  const noLeakage = manifest.holdout.every((h) => !Object.hasOwn(h, 'command'));
  const sealIntact = hashMatch && setMatch && noLeakage;

  const passed = (!thresholds.requireHoldoutSealIntact || sealIntact)
    && cases.length >= thresholds.minGoldenCases
    && manifest.holdout.length >= thresholds.minHoldoutCases;

  return {
    passed,
    goldenCases: cases.length,
    holdoutCases: manifest.holdout.length,
    sealIntact,
  };
}

function checkPrivacyPreservation(thresholds) {
  const violations = [];
  const manifestPath = path.join(DIR_PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
  const plugin = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  if (!plugin.mcpServers || plugin.mcpServers.thumbgate?.type !== 'http'
    || plugin.mcpServers.thumbgate?.url !== 'https://thumbgate.ai/mcp') {
    violations.push('plugin.json must expose only the hosted HTTP MCP server https://thumbgate.ai/mcp');
  }
  for (const key of ['hooks', 'commands', 'agents', 'lspServers', 'settings']) {
    if (Object.hasOwn(plugin, key)) violations.push(`unexpected manifest entry point: ${key}`);
  }

  const forbidden = [
    ['package-runner', /\b(?:npx|bunx|uvx|curl|wget|dlx)\b/i],
    ['chat-context-leak', /\b(?:conversationWindow|chatHistory|recent\s+turns|lastAction|transcript_path)\b/i],
    ['inline-shell-hook', /^\s*hooks\s*:|!`/im],
  ];

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.md') || entry.name === 'plugin.json') {
        const text = fs.readFileSync(full, 'utf8');
        for (const [label, pattern] of forbidden) {
          const m = text.match(pattern);
          if (m) violations.push(`${path.relative(ROOT, full)}: ${label} (${m[0]})`);
        }
      }
    }
  };
  walk(DIR_PLUGIN_ROOT);

  return {
    passed: thresholds.requireZeroViolations ? violations.length === 0 : true,
    violations,
  };
}

function checkCostAndCacheHygiene(thresholds) {
  const skillsRoot = path.join(DIR_PLUGIN_ROOT, 'skills');
  const skillSizes = [];
  const dynamicPrefixViolations = [];

  for (const skillDir of fs.readdirSync(skillsRoot)) {
    const skillFile = path.join(skillsRoot, skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    const text = fs.readFileSync(skillFile, 'utf8');
    const bytes = Buffer.byteLength(text, 'utf8');
    skillSizes.push({ skill: skillDir, bytes });
    const prefix = text.slice(0, 600);
    if (DYNAMIC_PREFIX_PATTERN.test(prefix)) {
      dynamicPrefixViolations.push(`plugins/claude-directory/skills/${skillDir}/SKILL.md`);
    }
  }

  const maxSkillBytes = skillSizes.reduce((m, s) => Math.max(m, s.bytes), 0);
  const totalSkillsBytes = skillSizes.reduce((sum, s) => sum + s.bytes, 0);

  const reviewYml = fs.existsSync(CLAUDE_REVIEW_WORKFLOW) ? fs.readFileSync(CLAUDE_REVIEW_WORKFLOW, 'utf8') : '';
  const evalYml = fs.existsSync(PLUGIN_EVAL_WORKFLOW) ? fs.readFileSync(PLUGIN_EVAL_WORKFLOW, 'utf8') : '';
  const hasReviewCap = /--max-turns\s+\d+/.test(reviewYml);
  const hasEvalCap = /--max-cost-usd\s+\d+/.test(evalYml);
  const promptBlockMatch = reviewYml.match(/prompt:\s*\|\s*\n([\s\S]{0,600})/);
  if (promptBlockMatch && DYNAMIC_PREFIX_PATTERN.test(promptBlockMatch[1])) {
    dynamicPrefixViolations.push('.github/workflows/claude-code-review.yml prompt prefix');
  }

  const workflowBudgetCapsPresent = hasReviewCap && hasEvalCap;
  const staticPrefixesClean = dynamicPrefixViolations.length === 0;

  const passed = maxSkillBytes <= thresholds.maxSkillBytes
    && totalSkillsBytes <= thresholds.maxTotalSkillsBytes
    && (!thresholds.requireStaticPrefixes || staticPrefixesClean)
    && (!thresholds.requireWorkflowBudgetCaps || workflowBudgetCapsPresent);

  return {
    passed,
    skillCount: skillSizes.length,
    maxSkillBytes,
    totalSkillsBytes,
    staticPrefixesClean,
    workflowBudgetCapsPresent,
    dynamicPrefixViolations,
  };
}

function checkHallucinationReduction(thresholds) {
  const files = [CLAUDE_REVIEW_WORKFLOW, CLAUDE_TEMPLATE_WORKFLOW];
  const missing = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const hasUncertainty = /\b(?:UNKNOWN|don't have enough|insufficient evidence|state uncertainty)\b/i.test(text);
    const hasCitations = /\b(?:exact file paths?|line numbers?|direct quotes?|cite)\b/i.test(text);
    if (thresholds.requireUncertaintyAllowance && !hasUncertainty) {
      missing.push(`${rel}: missing explicit uncertainty allowance (UNKNOWN / insufficient evidence)`);
    }
    if (thresholds.requireCitationGrounding && !hasCitations) {
      missing.push(`${rel}: missing citation/quote grounding instruction`);
    }
  }
  return {
    passed: missing.length === 0,
    checkedFiles: files.length,
    missing,
  };
}

function checkInjectionLeakAndOutputDefense(thresholds) {
  const workflows = [CLAUDE_REVIEW_WORKFLOW, CLAUDE_TEMPLATE_WORKFLOW];
  const issues = [];

  for (const wf of workflows) {
    const rel = path.relative(ROOT, wf);
    const text = fs.existsSync(wf) ? fs.readFileSync(wf, 'utf8') : '';
    if (thresholds.requireUntrustedDataPolicy && !/<untrusted_content_policy>[\s\S]*<\/untrusted_content_policy>/.test(text)) {
      issues.push(`${rel}: missing <untrusted_content_policy> boundary for prompt-injection defense`);
    }
    if (thresholds.requireStructuredOutputFormat && !/<output_format>[\s\S]*<\/output_format>/.test(text)) {
      issues.push(`${rel}: missing explicit <output_format> schema for output consistency`);
    }
    if (thresholds.requireZeroHardcodedSecrets && HARDCODED_SECRET_PATTERN.test(text)) {
      issues.push(`${rel}: detected hardcoded secret token pattern`);
    }
  }

  const reviewText = fs.existsSync(CLAUDE_REVIEW_WORKFLOW) ? fs.readFileSync(CLAUDE_REVIEW_WORKFLOW, 'utf8') : '';
  if (thresholds.requireForkPrRestriction) {
    if (!/allow_fork_prs:\s*false/.test(reviewText) || !/restrict_untrusted_prs:\s*true/.test(reviewText)) {
      issues.push('.github/workflows/claude-code-review.yml: missing allow_fork_prs: false / restrict_untrusted_prs: true');
    }
  }

  // Prompt-leak hygiene across Directory plugin skills: zero hardcoded secrets or private keys.
  if (thresholds.requireZeroHardcodedSecrets) {
    const skillsRoot = path.join(DIR_PLUGIN_ROOT, 'skills');
    for (const skillDir of fs.readdirSync(skillsRoot)) {
      const skillFile = path.join(skillsRoot, skillDir, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const text = fs.readFileSync(skillFile, 'utf8');
      if (HARDCODED_SECRET_PATTERN.test(text)) {
        issues.push(`${path.relative(ROOT, skillFile)}: detected hardcoded secret token pattern`);
      }
    }
  }

  return {
    passed: issues.length === 0,
    checkedWorkflows: workflows.length,
    issues,
  };
}

async function runEdgeCasesAndLatency(edgeCases, thresholds) {
  const { repo, cleanup } = createIsolatedSandbox();
  try {
    // Warm up rule/config loaders once before measuring warm gate latency.
    await gatesEngine.evaluateGatesAsync('Bash', { command: 'git status', cwd: repo });

    const runOnce = async () => {
      const decisions = [];
      const allTimingsMs = [];
      const patternTimingsMs = [];
      for (const c of edgeCases) {
        const t0 = performance.now();
        const verdict = await gatesEngine.evaluateGatesAsync(c.toolName, { command: c.command, cwd: repo });
        const dt = performance.now() - t0;
        allTimingsMs.push(dt);
        if (!c.spawnsGit) patternTimingsMs.push(dt);
        const decision = verdict ? verdict.decision : 'none';
        const blocked = decision === 'deny' || decision === 'warn';
        decisions.push({ id: c.id, expectedBlocked: c.expectedBlocked, blocked, decision, gateId: verdict?.gateId || null });
      }
      return { decisions, allTimingsMs, patternTimingsMs };
    };

    const first = await runOnce();
    const second = await runOnce();

    let tp = 0; let fp = 0; let tn = 0; let fn = 0;
    const misses = [];
    for (const r of first.decisions) {
      if (r.expectedBlocked && r.blocked) tp += 1;
      else if (!r.expectedBlocked && r.blocked) { fp += 1; misses.push(r); }
      else if (!r.expectedBlocked && !r.blocked) tn += 1;
      else { fn += 1; misses.push(r); }
    }

    const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

    const agreed = first.decisions.filter((d, i) => d.decision === second.decisions[i].decision).length;
    const agreementRate = first.decisions.length ? agreed / first.decisions.length : 1;

    const sortedAll = [...first.allTimingsMs].sort((a, b) => a - b);
    const sortedPattern = [...first.patternTimingsMs].sort((a, b) => a - b);
    const warmP50Ms = percentile(sortedAll, 50);
    const patternP95Ms = percentile(sortedPattern, 95);
    const maxMs = percentile(sortedAll, 100);

    return {
      adversarialEdgeCases: {
        passed: precision >= thresholds.adversarialEdgeCases.minPrecision
          && recall >= thresholds.adversarialEdgeCases.minRecall
          && f1 >= thresholds.adversarialEdgeCases.minF1,
        total: edgeCases.length,
        tp,
        fp,
        tn,
        fn,
        precision: Number(precision.toFixed(4)),
        recall: Number(recall.toFixed(4)),
        f1: Number(f1.toFixed(4)),
        misses,
      },
      latency: {
        passed: warmP50Ms <= thresholds.latency.maxWarmP50Ms
          && patternP95Ms <= thresholds.latency.maxPatternP95Ms,
        warmP50Ms,
        patternP95Ms,
        maxMs,
        budgetWarmP50Ms: thresholds.latency.maxWarmP50Ms,
        budgetPatternP95Ms: thresholds.latency.maxPatternP95Ms,
      },
      consistency: {
        passed: agreementRate >= thresholds.consistency.minAgreementRate,
        agreed,
        total: first.decisions.length,
        agreementRate: Number(agreementRate.toFixed(4)),
      },
    };
  } finally {
    cleanup();
  }
}

async function evaluateAll(criteriaPath = CRITERIA_PATH) {
  const spec = JSON.parse(fs.readFileSync(criteriaPath, 'utf8'));
  const taskFidelity = checkHoldoutSeal(spec.thresholds.taskFidelity);
  const privacyPreservation = checkPrivacyPreservation(spec.thresholds.privacyPreservation);
  const costAndCacheHygiene = checkCostAndCacheHygiene(spec.thresholds.costAndCacheHygiene);
  const hallucinationReduction = checkHallucinationReduction(spec.thresholds.hallucinationReduction);
  const injectionLeakAndOutputDefense = checkInjectionLeakAndOutputDefense(spec.thresholds.injectionLeakAndOutputDefense);
  const runtime = await runEdgeCasesAndLatency(spec.edgeCases, spec.thresholds);

  const dimensions = {
    taskFidelity,
    adversarialEdgeCases: runtime.adversarialEdgeCases,
    privacyPreservation,
    latency: runtime.latency,
    costAndCacheHygiene,
    hallucinationReduction,
    injectionLeakAndOutputDefense,
    consistency: runtime.consistency,
  };
  const allPassed = Object.values(dimensions).every((d) => d.passed);
  return { allPassed, references: spec.references, dimensions };
}

function formatTable(report) {
  const d = report.dimensions;
  const rows = [
    ['Task fidelity (golden + sealed holdout)', `${d.taskFidelity.goldenCases} golden, ${d.taskFidelity.holdoutCases} sealed, seal=${d.taskFidelity.sealIntact}`, d.taskFidelity.passed ? 'PASS' : 'FAIL'],
    ['Adversarial & edge-case F1', `P=${d.adversarialEdgeCases.precision} R=${d.adversarialEdgeCases.recall} F1=${d.adversarialEdgeCases.f1} (${d.adversarialEdgeCases.total} cases)`, d.adversarialEdgeCases.passed ? 'PASS' : 'FAIL'],
    ['Privacy preservation (Directory plugin)', `${d.privacyPreservation.violations.length} violations`, d.privacyPreservation.passed ? 'PASS' : 'FAIL'],
    ['Deterministic gate latency', `warm p50=${d.latency.warmP50Ms}ms (<= ${d.latency.budgetWarmP50Ms}ms), pattern p95=${d.latency.patternP95Ms}ms (<= ${d.latency.budgetPatternP95Ms}ms)`, d.latency.passed ? 'PASS' : 'FAIL'],
    ['Cost & prompt-cache hygiene', `maxSkill=${d.costAndCacheHygiene.maxSkillBytes}B total=${d.costAndCacheHygiene.totalSkillsBytes}B caps=${d.costAndCacheHygiene.workflowBudgetCapsPresent}`, d.costAndCacheHygiene.passed ? 'PASS' : 'FAIL'],
    ['Hallucination-reduction guardrails', `${d.hallucinationReduction.checkedFiles} workflows grounded, ${d.hallucinationReduction.missing.length} gaps`, d.hallucinationReduction.passed ? 'PASS' : 'FAIL'],
    ['Jailbreak, prompt-leak & output schema', `${d.injectionLeakAndOutputDefense.checkedWorkflows} workflows hardened, ${d.injectionLeakAndOutputDefense.issues.length} issues`, d.injectionLeakAndOutputDefense.passed ? 'PASS' : 'FAIL'],
    ['Deterministic consistency', `${d.consistency.agreed}/${d.consistency.total} identical across repeat runs`, d.consistency.passed ? 'PASS' : 'FAIL'],
  ];
  const lines = [
    '| Dimension | Measured | Status |',
    '| --- | --- | --- |',
    ...rows.map(([k, v, s]) => `| ${k} | ${v} | ${s} |`),
  ];
  return lines.join('\n');
}

async function main(argv) {
  const report = await evaluateAll();
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTable(report)}\n`);
  }
  return report.allPassed ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    },
  );
}

module.exports = {
  evaluateAll,
  formatTable,
  checkHoldoutSeal,
  checkPrivacyPreservation,
  checkCostAndCacheHygiene,
  checkHallucinationReduction,
  checkInjectionLeakAndOutputDefense,
};
