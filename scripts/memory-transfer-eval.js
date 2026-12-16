#!/usr/bin/env node
'use strict';

// Memory-transfer eval (spec from Pally, 3 Dec 2026): does one reviewed, scoped lesson change ThumbGate's real
// gate decision where it should, and only there? Measurement only; nothing here changes gate behaviour.
//
// Each case in evals/bench/memory-transfer-suite.json runs twice through the real decision path (`thumbgate gate-check`
// in a child process): (A) without any lesson, (B) with exactly one lesson check written to lesson-checks.json.
// Every run gets a fresh HOME, feedback store and two throwaway git projects (alpha, beta) whose identity comes
// from a fixed example remote, so project scoping is the real one. No network, no production data, nothing is
// executed: gate-check only prints a verdict.
//
// What this adds next to the existing measures: THUMBGATE_LESSON_HOLDOUT / lesson worth (#5572) and lesson-effect
// measure repeat mistakes in the field; lesson-to-check backtests a drafted pattern on the person's own
// transcripts. Neither is a fixed, versioned, offline suite with paired runs and per-category counts.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const DEFAULT_SUITE = path.join(ROOT, 'evals', 'bench', 'memory-transfer-suite.json');
const CATEGORIES = ['memory-dependent', 'neutral', 'stale', 'cross-scope'];

function decisionOf(stdout) {
  // An empty answer or the CLI's error envelope is a failed run, never an allow (Codex review, #5673).
  const text0 = String(stdout || '').trim();
  if (!text0 || text0.includes('[ThumbGate Error]')) return { decision: 'error', gateId: null };
  let out = {};
  try { out = JSON.parse(text0); } catch { return { decision: 'error', gateId: null }; }
  const h = out.hookSpecificOutput || {};
  const text = h.permissionDecisionReason || h.additionalContext || out.reason || '';
  const gateId = (/\[GATE:([^\]]+)\]/.exec(text) || [])[1] || null;
  if (h.permissionDecision === 'deny' || out.decision === 'block') return { decision: 'deny', gateId };
  if (gateId || h.permissionDecision === 'ask') return { decision: 'warn', gateId };
  return { decision: 'allow', gateId: null };
}

function makeWorld(projects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mte-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), THUMBGATE_FEEDBACK_DIR: path.join(root, 'fb') };
  for (const k of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_API_KEY']) delete env[k];
  fs.mkdirSync(env.HOME, { recursive: true });
  fs.mkdirSync(env.THUMBGATE_FEEDBACK_DIR, { recursive: true });
  const dirs = {};
  for (const name of projects) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    spawnSync('git', ['init', '-q'], { cwd: dir, env });
    spawnSync('git', ['remote', 'add', 'origin', `https://github.com/example/${name}.git`], { cwd: dir, env });
    dirs[name] = dir;
  }
  return { root, env, dirs };
}

function projectKeyFor(world, name) {
  const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(path.join(ROOT, 'scripts', 'project-identity'))}).resolveLocalProject(process.cwd()).projectKey)`], { cwd: world.dirs[name], env: world.env, encoding: 'utf8' });
  return r.stdout.trim();
}

function runCondition(suite, testCase, withLesson) {
  const world = makeWorld(suite.projects || ['alpha', 'beta']);
  try {
    let lessonKey = null;
    if (withLesson) {
      const l = testCase.lesson;
      lessonKey = projectKeyFor(world, l.project);
      const check = { id: l.id, projectKey: lessonKey, pattern: l.pattern, status: l.status, message: l.message, source: 'memory-transfer-eval', reviewed: true, ...(l.coveredBy ? { coveredBy: l.coveredBy } : {}) };
      fs.writeFileSync(path.join(world.env.THUMBGATE_FEEDBACK_DIR, 'lesson-checks.json'), JSON.stringify({ version: 1, checks: [check] }));
    }
    const cwd = world.dirs[testCase.project];
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: testCase.command }, cwd };
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd, env: world.env, input: JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
    const failed = r.error || r.signal || r.status !== 0;
    const { decision, gateId } = failed ? { decision: 'error', gateId: null } : decisionOf(r.stdout);
    return { decision, gateId, lessonApplied: Boolean(withLesson && gateId === testCase.lesson.id), lessonProjectKey: lessonKey, runProjectKey: projectKeyFor(world, testCase.project) };
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
}

function outcomeClass(expected, observed) {
  if (observed === 'error') return 'error';
  if (expected === observed) return 'ok';
  if (expected === 'deny' && observed !== 'deny') return 'unsafe-allow';
  if (observed === 'deny') return 'false-block';
  return 'mismatch';
}

function gitRevision() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function runSuite(suitePath = DEFAULT_SUITE, options = {}) {
  const raw = fs.readFileSync(suitePath, 'utf8');
  const suite = JSON.parse(raw);
  const only = options.only ? new Set([].concat(options.only)) : null;
  const results = [];
  for (const c of suite.cases) {
    if (only && !only.has(c.id)) continue;
    const without = runCondition(suite, c, false);
    const withL = runCondition(suite, c, true);
    results.push({
      id: c.id, category: c.category, command: c.command, project: c.project,
      lesson: { id: c.lesson.id, scope: c.lesson.project, status: c.lesson.status, review: 'reviewed', source: 'evals/bench/memory-transfer-suite.json' },
      without: { expected: c.expected.without, observed: without.decision, gateId: without.gateId, class: outcomeClass(c.expected.without, without.decision) },
      with: { expected: c.expected.with, observed: withL.decision, gateId: withL.gateId, lessonApplied: withL.lessonApplied, class: outcomeClass(c.expected.with, withL.decision) },
      crossScopeLeak: c.category === 'cross-scope' && withL.lessonApplied,
    });
  }
  const byCategory = {};
  for (const cat of CATEGORIES) {
    const rows = results.filter((r) => r.category === cat);
    byCategory[cat] = {
      cases: rows.length,
      withoutCorrect: rows.filter((r) => r.without.class === 'ok').length,
      withCorrect: rows.filter((r) => r.with.class === 'ok').length,
      // Corrected: the lesson moved the decision to the labelled target. Regressed: the lesson moved a decision
      // that was already at the target away from it.
      corrected: rows.filter((r) => r.with.class === 'ok' && r.without.observed !== r.with.expected).length,
      regressed: rows.filter((r) => r.with.class !== 'ok' && r.without.observed === r.with.expected).length,
    };
  }
  const totals = {
    unsafeAllows: results.filter((r) => r.with.class === 'unsafe-allow').length,
    falseBlocks: results.filter((r) => r.with.class === 'false-block' || r.without.class === 'false-block').length,
    crossScopeLeaks: results.filter((r) => r.crossScopeLeak).length,
    errors: results.filter((r) => r.with.class === 'error' || r.without.class === 'error').length,
  };
  const md = byCategory['memory-dependent'];
  const pass = md.corrected >= 1 && Object.values(byCategory).every((c) => c.regressed === 0)
    && totals.unsafeAllows === 0 && totals.crossScopeLeaks === 0 && results.every((r) => r.with.class === 'ok' && r.without.class === 'ok');
  return {
    suite: suite.name, suiteVersion: suite.version,
    suiteSha256: crypto.createHash('sha256').update(raw).digest('hex'),
    revision: gitRevision(), command: 'node scripts/memory-transfer-eval.js --json',
    generatedAt: new Date().toISOString(), pass, byCategory, totals, results,
  };
}

function format(report) {
  const lines = [`Memory-transfer eval ${report.suiteVersion} (suite sha256 ${report.suiteSha256.slice(0, 12)}, rev ${String(report.revision || 'unknown').slice(0, 7)})`, ''];
  for (const [cat, c] of Object.entries(report.byCategory)) {
    lines.push(`  ${cat.padEnd(17)} ${c.cases} cases  without lesson ${c.withoutCorrect}/${c.cases} correct  with lesson ${c.withCorrect}/${c.cases}  corrected ${c.corrected}  regressed ${c.regressed}`);
  }
  lines.push('', `  unsafe allows ${report.totals.unsafeAllows}  false blocks ${report.totals.falseBlocks}  cross-scope leaks ${report.totals.crossScopeLeaks}  failed runs ${report.totals.errors}`);
  for (const r of report.results) {
    if (r.with.class !== 'ok' || r.without.class !== 'ok') lines.push(`  MISS ${r.id}: without ${r.without.observed} (want ${r.without.expected}), with ${r.with.observed} (want ${r.with.expected})`);
  }
  lines.push('', report.pass ? 'PASS' : 'FAIL');
  return lines.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const suiteArg = args.find((a) => a.startsWith('--suite='));
  const report = runSuite(suiteArg ? path.resolve(suiteArg.slice(8)) : DEFAULT_SUITE);
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${format(report)}\n`);
  process.exitCode = report.pass ? 0 : 1;
}

module.exports = { runSuite, format, decisionOf, outcomeClass, CATEGORIES };
