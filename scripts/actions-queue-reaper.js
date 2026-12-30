#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { normalizePr } = require('./pr-drain-triage');

const DEFAULT_REPO = 'IgorGanapolsky/ThumbGate';
const HOLD_LABELS = new Set(['do-not-merge', 'igor-review']);
const HOLD_TITLE_RE = /\b(?:do not merge|awaits live)\b|\bhold\b(?:\s*[:\-]|$)/i;
const ACTIVE_RUN_STATUSES = ['in_progress', 'queued', 'pending', 'waiting', 'requested'];
const ACTIVE_RUN_STATUS_SET = new Set(ACTIVE_RUN_STATUSES);

const PR_QUERY = `
query($owner:String!, $name:String!, $cursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:100, after:$cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title isDraft headRefName baseRefName updatedAt mergeable mergeStateStatus reviewDecision
        labels(first:100) { pageInfo { hasNextPage } nodes { name } }
        commits(last:1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first:100) {
                  pageInfo { hasNextPage }
                  nodes {
                    ... on CheckRun { databaseId name status conclusion startedAt completedAt checkSuite { app { slug } workflowRun { workflow { name } } } }
                    ... on StatusContext { context state createdAt }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first:100) { pageInfo { hasNextPage } nodes { isResolved } }
      }
    }
  }
}
`;

function escapeMdCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function isStrictAncestor(repo, candidateSha, tipSha, exec = execFileSync) {
  if (!candidateSha || !tipSha || candidateSha === tipSha) return false;
  try {
    const status = exec('gh', [
      'api', `repos/${repo}/compare/${candidateSha}...${tipSha}`, '--jq', '.status',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return status === 'ahead';
  } catch {
    return false;
  }
}

function findSupersededMainRuns(runs, mainTipSha, { isAncestor } = {}) {
  const tip = String(mainTipSha || '').trim();
  if (!tip || !Array.isArray(runs)) return [];
  return runs
    .filter((r) => {
      if (!ACTIVE_RUN_STATUS_SET.has(String(r?.status || '').toLowerCase())) return false;
      if (!r?.headSha || r.headSha === tip) return false;
      if (r.isAncestor === false) return false;
      if (typeof isAncestor === 'function' && !isAncestor(r.headSha, tip)) return false;
      return true;
    })
    .map((r) => ({
      id: r.databaseId || r.id,
      headSha: r.headSha,
      sha: String(r.headSha).slice(0, 9),
      status: r.status,
      workflow: r.workflowName || 'CI',
    }));
}

function classifyReadyPrs(rawPrs) {
  const readyWaitingOnEntire = [];
  const threadOnlyBlockers = [];
  const conflictingReady = [];

  for (const raw of rawPrs || []) {
    const pr = raw.commits ? normalizePr(raw) : raw;
    if (pr.isDraft) continue;
    const held = (pr.labels || []).some((l) => HOLD_LABELS.has(l)) || HOLD_TITLE_RE.test(pr.title || '');
    if (held || pr.truncated) continue;
    if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
      conflictingReady.push({ number: pr.number, branch: pr.branch, unresolvedThreads: pr.unresolvedThreads, title: pr.title });
      continue;
    }
    const failed = pr.failed || [];
    if (failed.length > 0) continue;
    const reviewBlocked = pr.reviewDecision === 'REVIEW_REQUIRED'
      || pr.reviewDecision === 'CHANGES_REQUESTED'
      || pr.mergeStateStatus === 'BLOCKED';
    if (reviewBlocked) continue;
    const pendingNonEntire = (pr.pending || []).filter((j) => j.name !== 'Entire Gates');
    const fullCiGreen = (pr.passed || []).includes('CI full suite');
    if (pr.mergeable !== 'MERGEABLE' || !fullCiGreen || pendingNonEntire.length > 0) continue;
    if ((pr.unresolvedThreads || 0) > 0) {
      threadOnlyBlockers.push({ number: pr.number, branch: pr.branch, unresolvedThreads: pr.unresolvedThreads, title: pr.title });
      continue;
    }
    readyWaitingOnEntire.push({
      number: pr.number,
      branch: pr.branch,
      pending: (pr.pending || []).map((j) => j.name),
      title: pr.title,
    });
  }

  return { readyWaitingOnEntire, threadOnlyBlockers, conflictingReady };
}

function fetchActiveMainRuns(repo, exec = execFileSync) {
  const byId = new Map();
  for (const status of ACTIVE_RUN_STATUSES) {
    const raw = exec('gh', [
      'api', '--paginate', '--slurp',
      `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=${status}&per_page=100`,
    ], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const parsed = JSON.parse(raw || '[]');
    const pages = Array.isArray(parsed) ? parsed : [parsed];
    for (const page of pages) {
      for (const r of page?.workflow_runs || []) {
        byId.set(r.id, {
          databaseId: r.id,
          headSha: r.head_sha,
          status: r.status,
          workflowName: r.name || 'CI',
        });
      }
    }
  }
  return [...byId.values()];
}

function fetchLiveState(repo, { exec = execFileSync } = {}) {
  const [owner, name] = repo.split('/');
  const runs = fetchActiveMainRuns(repo, exec);
  const mainTipSha = exec('gh', ['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha'], { encoding: 'utf8' }).trim();
  const rawPrs = [];
  let cursor = null;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${PR_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const out = exec('gh', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const conn = JSON.parse(out)?.data?.repository?.pullRequests;
    rawPrs.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return { mainTipSha, runs, rawPrs };
}

function formatMarkdown(report) {
  const lines = [
    `Actions Queue Reaper (${report.checkedAt}) | main=${String(report.mainTipSha || '').slice(0, 9)} | supersededCi=${report.supersededRuns.length} | readyWaitingOnEntire=${report.readyWaitingOnEntire.length} | threadOnly=${report.threadOnlyBlockers.length} | conflicting=${report.conflictingReady.length}`,
  ];
  if (report.supersededRuns.length > 0) {
    lines.push('', '### Superseded main CI runs', '| Run ID | SHA | Status | Action |', '|---|---|---|---|');
    for (const r of report.supersededRuns) {
      const action = r.cancelled
        ? 'cancelled'
        : (r.error ? `error: ${escapeMdCell(r.error)}` : 'dry-run');
      lines.push(`| ${r.id} | ${escapeMdCell(r.sha)} | ${escapeMdCell(r.status)} | ${action} |`);
    }
  }
  if (report.readyWaitingOnEntire.length > 0) {
    lines.push('', '### Ready PRs (CI full suite green, 0 threads — verify Entire Trail before squash-merge)', '| PR | Branch | Title |', '|---|---|---|');
    for (const p of report.readyWaitingOnEntire) {
      lines.push(`| #${p.number} | ${escapeMdCell(p.branch)} | ${escapeMdCell(p.title.slice(0, 70))} |`);
    }
  }
  if (report.threadOnlyBlockers.length > 0) {
    lines.push('', '### Thread-only ready PRs', '| PR | Threads | Branch | Title |', '|---|---|---|---|');
    for (const p of report.threadOnlyBlockers) {
      lines.push(`| #${p.number} | ${p.unresolvedThreads} | ${escapeMdCell(p.branch)} | ${escapeMdCell(p.title.slice(0, 65))} |`);
    }
  }
  if (report.conflictingReady.length > 0) {
    lines.push('', '### Conflicting ready PRs', '| PR | Threads | Branch | Title |', '|---|---|---|---|');
    for (const p of report.conflictingReady) {
      lines.push(`| #${p.number} | ${p.unresolvedThreads} | ${escapeMdCell(p.branch)} | ${escapeMdCell(p.title.slice(0, 65))} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2), { exec = execFileSync, stdout = process.stdout } = {}) {
  let repo = DEFAULT_REPO;
  let apply = false;
  let json = false;
  let fixture = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') apply = true;
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--repo' && argv[i + 1]) repo = argv[++i];
    else if (argv[i] === '--fixture' && argv[i + 1]) fixture = argv[++i];
  }
  const source = fixture ? JSON.parse(fs.readFileSync(fixture, 'utf8')) : fetchLiveState(repo, { exec });
  const ancestorCache = new Map();
  const isAncestor = fixture
    ? undefined
    : (sha, tip) => {
      if (ancestorCache.has(sha)) return ancestorCache.get(sha);
      const ok = isStrictAncestor(repo, sha, tip, exec);
      ancestorCache.set(sha, ok);
      return ok;
    };
  const supersededRuns = findSupersededMainRuns(source.runs, source.mainTipSha, { isAncestor })
    .map((r) => ({ ...r, cancelled: false }));
  let cancelFailed = false;
  if (apply && !fixture) {
    for (const run of supersededRuns) {
      try {
        exec('gh', ['run', 'cancel', String(run.id), '--repo', repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        run.cancelled = true;
      } catch (err) {
        run.error = String(err?.stderr || err?.message || 'cancel failed').trim().slice(0, 120);
        cancelFailed = true;
      }
    }
  }
  const buckets = classifyReadyPrs(source.rawPrs);
  const report = {
    checkedAt: new Date().toISOString(),
    repo,
    apply,
    mainTipSha: source.mainTipSha || '',
    supersededRuns,
    ...buckets,
  };
  stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdown(report));
  return cancelFailed ? 1 : 0;
}

if (require.main === module) process.exit(main());

module.exports = {
  ACTIVE_RUN_STATUSES,
  isStrictAncestor,
  fetchActiveMainRuns,
  fetchLiveState,
  findSupersededMainRuns,
  classifyReadyPrs,
  escapeMdCell,
  formatMarkdown,
  main,
};
