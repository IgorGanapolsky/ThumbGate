#!/usr/bin/env node
'use strict';

/**
 * autonomous-routine.js
 *
 * One-command autonomous ThumbGate steward sweep:
 *   1. Reaps superseded main CI runs via scripts/actions-queue-reaper.js
 *   2. Collects a fresh verbatim claim receipt via scripts/autonomous-backlog-preflight.js
 *   3. Classifies temporary rescue worktrees (/tmp/tg-wt-fix-<N>) and optionally prunes
 *      clean worktrees whose PRs are already MERGED or CLOSED (fail-closed on dirty trees)
 *   4. Appends an auditable JSONL pulse under ~/.local/state/thumbgate-routines/
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_REPO = 'IgorGanapolsky/ThumbGate';
const DEFAULT_PULSE_PATH = path.join(os.homedir(), '.local', 'state', 'thumbgate-routines', 'autonomous-routine.jsonl');
const RESCUE_WT_RE = /^\/(?:private\/)?tmp\/tg-wt-fix-(\d+)$/;

function parseWorktreePorcelain(text) {
  const entries = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) {
      if (cur && cur.path) entries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur && cur.path) entries.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), branch: null, head: null };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (cur && cur.path) entries.push(cur);
  return entries;
}

function extractRescueWorktreePrNumber(wtPath) {
  const m = RESCUE_WT_RE.exec(String(wtPath || '').trim());
  return m ? Number(m[1]) : null;
}

function classifyRescueWorktrees(worktrees = [], { getPrState, isDirty } = {}) {
  const results = [];
  for (const wt of worktrees) {
    const prNumber = extractRescueWorktreePrNumber(wt.path);
    if (!prNumber) continue;
    const state = typeof getPrState === 'function' ? String(getPrState(prNumber) || 'UNKNOWN').toUpperCase() : 'UNKNOWN';
    const dirty = typeof isDirty === 'function' ? Boolean(isDirty(wt.path)) : true;
    const disposable = (state === 'MERGED' || state === 'CLOSED') && !dirty;
    results.push({
      path: wt.path,
      branch: wt.branch || null,
      prNumber,
      prState: state,
      dirty,
      disposable,
      reason: state === 'OPEN'
        ? 'PR still open'
        : (dirty ? `PR ${state} but worktree has uncommitted changes` : `PR ${state} and clean`),
    });
  }
  return results;
}

function runCmd(bin, args, { cwd = process.cwd(), timeoutMs = 45000 } = {}) {
  try {
    const stdout = execFileSync(bin, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || err.message || '').trim(),
    };
  }
}

function appendPulseRecord(record, pulsePath = DEFAULT_PULSE_PATH) {
  if (!pulsePath) return false;
  try {
    fs.mkdirSync(path.dirname(pulsePath), { recursive: true });
    fs.appendFileSync(pulsePath, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function formatRoutineSummary(summary) {
  const lines = [
    `Autonomous Steward Sweep (${summary.checkedAt})`,
    `- Actions queue reaper: ${summary.reaper.ok ? 'OK' : 'WARN'} (${summary.reaper.summary})`,
    `- Claim receipt: ${summary.receipt.ok ? 'OK' : 'WARN'} (${summary.receipt.scoreboardLine || 'unavailable'})`,
    `- Rescue worktrees: ${summary.worktrees.length} total, ${summary.worktrees.filter((w) => w.disposable).length} disposable, ${summary.pruned.length} pruned`,
  ];
  for (const wt of summary.worktrees) {
    lines.push(`  - ${wt.path} (PR #${wt.prNumber} ${wt.prState}, dirty=${wt.dirty}): ${wt.reason}`);
  }
  return `${lines.join('\n')}\n`;
}

function runRoutine({
  repo = DEFAULT_REPO,
  cwd = process.cwd(),
  dryRun = false,
  pruneWorktrees = false,
  prNumbers = [],
  pulsePath = DEFAULT_PULSE_PATH,
} = {}) {
  const checkedAt = new Date().toISOString();
  const scriptsDir = path.join(cwd, 'scripts');
  const reaperArgs = [path.join(scriptsDir, 'actions-queue-reaper.js'), '--repo', repo];
  if (!dryRun) reaperArgs.push('--apply');
  const reaperRes = runCmd(process.execPath, reaperArgs, { cwd, timeoutMs: 45000 });
  const reaperFirstLine = (reaperRes.stdout || reaperRes.stderr || 'no output').split('\n')[0];

  const receiptArgs = [path.join(scriptsDir, 'autonomous-backlog-preflight.js'), '--claim-receipt', '--repo', repo];
  if (prNumbers.length > 0) receiptArgs.push('--prs', prNumbers.join(','));
  const receiptRes = runCmd(process.execPath, receiptArgs, { cwd, timeoutMs: 90000 });
  const scoreboardLine = (receiptRes.stdout || '').split('\n').find((l) => l.startsWith('SCOREBOARD:')) || '';

  const wtRaw = runCmd('git', ['worktree', 'list', '--porcelain'], { cwd, timeoutMs: 10000 });
  const allWorktrees = wtRaw.ok ? parseWorktreePorcelain(wtRaw.stdout) : [];
  const classified = classifyRescueWorktrees(allWorktrees, {
    getPrState: (num) => {
      const res = runCmd('gh', ['pr', 'view', String(num), '--repo', repo, '--json', 'state', '--jq', '.state'], { cwd, timeoutMs: 10000 });
      return res.ok ? res.stdout.trim() : 'UNKNOWN';
    },
    isDirty: (wtPath) => {
      const res = runCmd('git', ['-C', wtPath, 'status', '--porcelain'], { cwd, timeoutMs: 5000 });
      return !res.ok || Boolean(res.stdout.trim());
    },
  });

  const pruned = [];
  if (pruneWorktrees && !dryRun) {
    for (const wt of classified) {
      if (!wt.disposable) continue;
      const rm = runCmd('git', ['worktree', 'remove', wt.path], { cwd, timeoutMs: 15000 });
      if (rm.ok) pruned.push(wt.path);
    }
  }

  const summary = {
    checkedAt,
    repo,
    dryRun,
    reaper: { ok: reaperRes.ok, summary: reaperFirstLine },
    receipt: { ok: receiptRes.ok && Boolean(scoreboardLine), scoreboardLine },
    worktrees: classified,
    pruned,
  };
  if (pulsePath) appendPulseRecord(summary, pulsePath);
  return { summary, receiptOutput: receiptRes.stdout };
}

function main() {
  const args = process.argv.slice(2);
  const repoIdx = args.indexOf('--repo');
  const prsIdx = args.indexOf('--prs');
  const pulseIdx = args.indexOf('--pulse-path');
  const repo = repoIdx >= 0 && args[repoIdx + 1] ? args[repoIdx + 1] : DEFAULT_REPO;
  const prNumbers = prsIdx >= 0 && args[prsIdx + 1]
    ? args[prsIdx + 1].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const pulsePath = args.includes('--no-pulse')
    ? null
    : (pulseIdx >= 0 && args[pulseIdx + 1] ? args[pulseIdx + 1] : DEFAULT_PULSE_PATH);
  const { summary, receiptOutput } = runRoutine({
    repo,
    cwd: process.cwd(),
    dryRun: args.includes('--dry-run'),
    pruneWorktrees: args.includes('--prune-worktrees'),
    prNumbers,
    pulsePath,
  });
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(formatRoutineSummary(summary));
    if (receiptOutput) process.stdout.write(`\n${receiptOutput}\n`);
  }
}

if (require.main === module) main();

module.exports = {
  appendPulseRecord,
  classifyRescueWorktrees,
  extractRescueWorktreePrNumber,
  formatRoutineSummary,
  parseWorktreePorcelain,
};
