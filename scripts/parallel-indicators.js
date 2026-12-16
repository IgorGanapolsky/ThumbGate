#!/usr/bin/env node
'use strict';
/**
 * Parallel-sessions indicators (Claude Academy "Parallel sessions and subagents").
 *
 * Leading: concurrent streams in flight (git worktrees + branches with commits in the window).
 * Lagging: changes merged per week alongside the rework rate, from main's git history
 * (squash-merge commits end in "(#N)"). Rework = a revert, or a fix-style change that
 * touches a file another merged change touched within REWORK_HOURS before it.
 *
 * Usage: node scripts/parallel-indicators.js [--weeks=4] [--rework-hours=72] [--json]
 * Read-only: only runs git log, git worktree list and git branch.
 */
const { execFileSync } = require('node:child_process');

const REWORK_HOURS = 72;
// Squash-merge subjects end in "(#N)", optionally followed by CI annotations such as [skip ci].
const SQUASH_RE = /\(#\d+\)(\s*\[[^\]]*\])*\s*$/;
const FIX_RE = /^(revert\b|fix\b|\[tg[^\]]*\]\s*fix\b|hotfix\b)/i;

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function parseArgs(argv) {
  const out = { weeks: 4, reworkHours: REWORK_HOURS, json: false };
  for (const a of argv) {
    if (a === '--json') out.json = true;
    else if (a.startsWith('--weeks=')) out.weeks = Math.max(1, Number(a.slice(8)) || 4);
    else if (a.startsWith('--rework-hours=')) out.reworkHours = Math.max(1, Number(a.slice(15)) || REWORK_HOURS);
  }
  return out;
}

function mergedChanges(weeks, ref, reworkHours = REWORK_HOURS) {
  const lookbackDays = Math.ceil(weeks * 7 + reworkHours / 24) + 1;
  const raw = git(['log', ref, `--since=${lookbackDays}.days`, '--first-parent', '--name-only', '--format=@@%H|%ct|%s']);
  const changes = [];
  for (const block of raw.split('@@').slice(1)) {
    const lines = block.split('\n');
    const [sha, ts, ...subj] = lines[0].split('|');
    const subject = subj.join('|');
    if (!SQUASH_RE.test(subject)) continue;
    changes.push({ sha, ts: Number(ts) * 1000, subject, files: lines.slice(1).filter(Boolean) });
  }
  return changes.sort((a, b) => a.ts - b.ts);
}

function weekKey(ts) {
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

function weeklyReport(changes, weeks, reworkHours) {
  const cutoff = Date.now() - weeks * 7 * 86400000;
  const windowMs = reworkHours * 3600000;
  const rows = new Map();
  changes.forEach((c, i) => {
    if (c.ts < cutoff) return;
    const row = rows.get(weekKey(c.ts)) || { week: weekKey(c.ts), merged: 0, reverts: 0, reworked: 0 };
    row.merged += 1;
    const isRevert = /^revert\b/i.test(c.subject);
    let overlaps = false;
    if (!isRevert && FIX_RE.test(c.subject)) {
      const mine = new Set(c.files);
      overlaps = changes.slice(0, i).some((p) => c.ts - p.ts <= windowMs && p.files.some((f) => mine.has(f)));
    }
    if (isRevert) row.reverts += 1;
    if (isRevert || overlaps) row.reworked += 1;
    rows.set(row.week, row);
  });
  return [...rows.values()].sort((a, b) => a.week.localeCompare(b.week)).map((r) => ({
    ...r, reworkRatePct: r.merged ? Math.round((r.reworked / r.merged) * 1000) / 10 : 0,
  }));
}

function concurrentStreams(weeks) {
  const worktrees = git(['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;
  const since = `${weeks * 7}.days`;
  const branches = git(['for-each-ref', '--format=%(refname:short)|%(committerdate:unix)', 'refs/heads', 'refs/remotes/origin'])
    .split('\n').filter(Boolean)
    .map((l) => l.split('|'))
    .filter(([name, ts]) => !/(^|\/)(main|HEAD)$/.test(name) && Number(ts) * 1000 >= Date.now() - weeks * 7 * 86400000)
    .map(([name]) => name.replace(/^origin\//, ''));
  return { worktrees, activeBranches: [...new Set(branches)].length, window: since };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const ref = (() => { try { git(['rev-parse', '--verify', 'origin/main']); return 'origin/main'; } catch { return 'HEAD'; } })();
  const weekly = weeklyReport(mergedChanges(args.weeks, ref, args.reworkHours), args.weeks, args.reworkHours);
  const leading = concurrentStreams(args.weeks);
  const total = weekly.reduce((s, r) => s + r.merged, 0);
  const reworked = weekly.reduce((s, r) => s + r.reworked, 0);
  const summary = {
    ref, weeks: args.weeks, reworkWindowHours: args.reworkHours,
    leading: { ...leading, note: 'Session counts come from the OpenTelemetry export; branches and worktrees are the repo-side proxy.' },
    lagging: { weekly, totalMerged: total, totalReworked: reworked, reworkRatePct: total ? Math.round((reworked / total) * 1000) / 10 : 0 },
    reading: 'Raise concurrent streams only while the rework rate holds flat or falls.',
  };
  if (args.json) { process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); return; }
  process.stdout.write(`Parallel-sessions indicators (${ref}, last ${args.weeks} weeks)\n`);
  process.stdout.write(`Leading: ${leading.worktrees} worktree(s), ${leading.activeBranches} branch(es) active in window\n`);
  process.stdout.write('Lagging: week        merged  reworked  rework%\n');
  for (const r of weekly) process.stdout.write(`         ${r.week}  ${String(r.merged).padStart(6)}  ${String(r.reworked).padStart(8)}  ${String(r.reworkRatePct).padStart(6)}\n`);
  process.stdout.write(`Total: ${total} merged, ${reworked} reworked (${summary.lagging.reworkRatePct}%)\n${summary.reading}\n`);
}

if (require.main === module) main();
module.exports = { weeklyReport, weekKey, mergedChanges, SQUASH_RE };
