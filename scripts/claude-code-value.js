#!/usr/bin/env node
'use strict';

/**
 * claude-code-value.js — measure what Claude Code delivers on this repo.
 *
 * Anthropic's "Understanding the business value of Claude Code" (IDC brief,
 * 2026-12-03) says to decide what to measure before scaling Claude Code and
 * to test the claimed gains against your own numbers. The Claude Code
 * analytics "Value" tab is a Team/Enterprise feature, so this is the free
 * stand-in: it reads merged PRs over GitHub REST (works in cloud sessions,
 * where GraphQL is blocked) and reports measured numbers only.
 *
 *   node scripts/claude-code-value.js              # last 7 days, text
 *   node scripts/claude-code-value.js --days=30 --json
 *
 * A PR counts as Claude-authored when its body carries a Claude Code footer
 * ("Generated with/by [Claude Code]"), a claude.ai/code session or project
 * link, or its branch starts "claude/".
 */

const { execFileSync } = require('node:child_process');

const CLAUDE_BODY = /Generated (?:with|by) \[Claude Code\]|claude\.ai\/code\/(?:session_|project\/)|claude-projects-attribution/i;

function isClaudePr(pr) {
  return CLAUDE_BODY.test(String(pr.body || '')) || /^claude\//.test(String(pr.head?.ref || ''));
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round1(n) {
  return n === null ? null : Math.round(n * 10) / 10;
}

function groupStats(prs) {
  const hours = prs.map((pr) => (Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / 36e5);
  return { merged: prs.length, medianHoursToMerge: round1(median(hours)) };
}

function summarize(pulls, { since, until = new Date() } = {}) {
  const merged = pulls.filter((pr) => {
    if (!pr.merged_at) return false;
    const t = Date.parse(pr.merged_at);
    return t >= since.getTime() && t <= until.getTime();
  });
  const claude = merged.filter(isClaudePr);
  const other = merged.filter((pr) => !isClaudePr(pr));
  const reverts = merged.filter((pr) => /^revert\b/i.test(String(pr.title || '')));
  const humanReview = merged.filter((pr) =>
    (pr.labels || []).some((l) => ['igor-review', 'needs-igor'].includes(l.name))
  );
  return {
    window: { since: since.toISOString(), until: until.toISOString() },
    mergedPrs: merged.length,
    claudeShare: merged.length ? round1((claude.length / merged.length) * 100) : null,
    claude: groupStats(claude),
    other: groupStats(other),
    reverts: reverts.length,
    revertRate: merged.length ? round1((reverts.length / merged.length) * 100) : null,
    labelledForHuman: humanReview.length,
  };
}

function detectRepo() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  const m = url.match(/github\.com[/:]([^/]+\/[^/.]+?)(?:\.git)?$/);
  if (!m) throw new Error(`cannot read owner/repo from origin: ${url}`);
  return m[1];
}

const MAX_PAGES = 20;

// Returns { pulls, complete }. complete is false when the page cap was hit
// before the window boundary, so the report can say it is partial.
function fetchClosedPulls(repo, since) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const raw = execFileSync(
      'gh',
      ['api', `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    const batch = JSON.parse(raw);
    all.push(...batch);
    const last = batch[batch.length - 1];
    if (batch.length < 100 || !last || Date.parse(last.updated_at) < since.getTime()) {
      return { pulls: all, complete: true };
    }
  }
  return { pulls: all, complete: false };
}

function formatText(repo, s) {
  const line = (label, g) =>
    `${label}: ${g.merged} merged, median ${g.medianHoursToMerge ?? 'n/a'} h from open to merge`;
  return [
    `Claude Code value on ${repo} (${s.window.since.slice(0, 10)} to ${s.window.until.slice(0, 10)})`,
    `Merged PRs: ${s.mergedPrs} (Claude-authored share ${s.claudeShare ?? 'n/a'}%)`,
    line('Claude', s.claude),
    line('Other', s.other),
    `Reverts: ${s.reverts} (${s.revertRate ?? 'n/a'}% of merged)`,
    `Labelled for Igor (needs-igor / igor-review): ${s.labelledForHuman}`,
    ...(s.complete === false ? [`PARTIAL: stopped after ${MAX_PAGES * 100} closed PRs; use a shorter --days window.`] : []),
  ].join('\n');
}

function main(argv = process.argv.slice(2)) {
  const daysArg = argv.find((a) => a.startsWith('--days='));
  const days = Math.max(1, Number(daysArg ? daysArg.split('=')[1] : 7) || 7);
  const since = new Date(Date.now() - days * 864e5);
  const repo = detectRepo();
  const { pulls, complete } = fetchClosedPulls(repo, since);
  const summary = { ...summarize(pulls, { since }), complete };
  process.stdout.write(
    argv.includes('--json') ? `${JSON.stringify({ repo, ...summary }, null, 2)}\n` : `${formatText(repo, summary)}\n`
  );
}

module.exports = { isClaudePr, summarize, median };

if (require.main === module) main();
