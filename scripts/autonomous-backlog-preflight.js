#!/usr/bin/env node
'use strict';

/**
 * Deterministic, zero-token preflight for ThumbGate's autonomous zero-backlog
 * steward and daily CTO routines.
 *
 * Inventories all four operational planes in one read-only pass:
 *   1. Open GitHub pull requests (CI status, review threads, Entire findings, duplicates)
 *   2. Open security alerts (CodeQL code-scanning, Dependabot, secret scanning, advisories)
 *   3. Open GitHub issues (distinguishing contributor-open, external-portal, and actionable)
 *   4. Production health (https://thumbgate.ai/health) + macOS LaunchAgent plist sanity
 *
 * When `needsAgent` is false, scheduled routines exit 0 with zero LLM tokens spent.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const DEFAULT_REPO = 'IgorGanapolsky/ThumbGate';
const DEFAULT_HEALTH_URL = 'https://thumbgate.ai/health';
const HOLD_LABELS = new Set(['do-not-merge', 'igor-review']);
const CONTRIBUTOR_ISSUE_LABELS = new Set(['good first issue', 'help wanted']);
const FAIL_CONCLUSIONS = new Set([
  'FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR',
  'failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error',
]);
const PASS_CONCLUSIONS = new Set([
  'SUCCESS', 'NEUTRAL', 'SKIPPED', 'success', 'neutral', 'skipped',
]);

const HOLD_TEXT_RE = /(?:\[\s*HOLD\b|do not merge|parked until|awaits live\b|waiting for a live\b)/i;
const REPLACES_RE = /\b(?:replaces|supersedes)\s+#(\d+)\b/i;
const EXTERNAL_PORTAL_RE = /claude\.ai\/directory\/manage/i;
const EPHEMERAL_PATH_RE = /\/(?:private\/)?tmp\//;
const PLACEHOLDER_WEBHOOK_RE = /https?:\/\/(?:hooks\.slack\.com\/test|example\.com(?:\/|$))/i;

function normalizeLabels(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map((l) => (typeof l === 'string' ? l : (l && l.name) || ''))
    .filter(Boolean);
}

function summarizeChecks(checks = []) {
  const failing = [];
  const pending = [];
  let passing = 0;
  for (const check of Array.isArray(checks) ? checks : []) {
    const name = String(check.name || check.context || 'unknown');
    const state = String(check.conclusion || check.status || check.state || '').trim();
    if (FAIL_CONCLUSIONS.has(state)) {
      failing.push(name);
    } else if (PASS_CONCLUSIONS.has(state)) {
      passing += 1;
    } else {
      pending.push(name);
    }
  }
  return { passing, failing, pending };
}

function extractSupersededTargets(prs = []) {
  const map = new Map();
  for (const pr of prs) {
    const text = `${pr.title || ''}\n${(pr.body || '').slice(0, 600)}`;
    const match = REPLACES_RE.exec(text);
    if (match) {
      const target = Number(match[1]);
      if (Number.isInteger(target) && target > 0 && target !== pr.number) {
        map.set(target, pr.number);
      }
    }
  }
  return map;
}

function classifyPullRequest(pr, {
  checks = [],
  unresolvedThreads = 0,
  entireFindings = [],
  supersededBy = null,
  collectionError = null,
} = {}) {
  const labels = normalizeLabels(pr.labels);
  const labelSet = new Set(labels);
  const checkSummary = summarizeChecks(checks);
  const blockingEntire = (Array.isArray(entireFindings) ? entireFindings : []).filter(
    (f) => f && f.status === 'open' && /^(?:high|medium)$/i.test(String(f.severity || ''))
  );
  const isDirty = pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY' || pr.mergeable_state === 'dirty';
  const isDraft = Boolean(pr.isDraft ?? pr.draft);
  const baseRef = pr.baseRefName || (pr.base && pr.base.ref) || 'main';
  const holdText = `${pr.title || ''}\n${(pr.body || '').slice(0, 500)}`;

  if (collectionError || pr.collectionError) {
    return {
      bucket: 'collection_error',
      actionable: true,
      reason: `Failed closed on collection error: ${collectionError || pr.collectionError}`,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (supersededBy) {
    return {
      bucket: 'duplicate',
      actionable: true,
      reason: `Superseded by #${supersededBy}`,
      supersededBy,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (baseRef && baseRef !== 'main') {
    return {
      bucket: 'stacked_waiting_base',
      actionable: false,
      reason: `Stacked on non-main base branch ${baseRef}`,
      baseRef,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  for (const holdLabel of HOLD_LABELS) {
    if (labelSet.has(holdLabel)) {
      return {
        bucket: 'hold_owner',
        actionable: false,
        reason: `Held by label ${holdLabel}`,
        checkSummary,
        unresolvedThreads,
        blockingEntireCount: blockingEntire.length,
      };
    }
  }

  if (isDraft && HOLD_TEXT_RE.test(holdText)) {
    return {
      bucket: 'hold_owner',
      actionable: false,
      reason: 'Draft PR carries an explicit hold or live-test gate',
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (isDirty) {
    return {
      bucket: 'needs_rebase',
      actionable: true,
      reason: 'Merge conflict with base branch',
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (blockingEntire.length > 0) {
    return {
      bucket: 'needs_entire_fix',
      actionable: true,
      reason: `${blockingEntire.length} open High/Medium Entire finding(s)`,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (unresolvedThreads > 0) {
    return {
      bucket: 'needs_thread_fix',
      actionable: true,
      reason: `${unresolvedThreads} unresolved GitHub review thread(s)`,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  const nonEntireFailing = checkSummary.failing.filter((n) => n !== 'Entire Gates');
  if (nonEntireFailing.length > 0) {
    return {
      bucket: 'needs_ci_fix',
      actionable: true,
      reason: `Failing checks: ${nonEntireFailing.slice(0, 4).join(', ')}`,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (checkSummary.failing.includes('Entire Gates')) {
    return {
      bucket: 'needs_entire_fix',
      actionable: true,
      reason: 'Entire Gates check failed',
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  const nonEntirePending = checkSummary.pending.filter((n) => n !== 'Entire Gates');
  if (isDraft) {
    if (nonEntirePending.length > 0) {
      return {
        bucket: 'pending_ci',
        actionable: false,
        reason: `Draft checks running: ${nonEntirePending.slice(0, 3).join(', ')}`,
        checkSummary,
        unresolvedThreads,
        blockingEntireCount: blockingEntire.length,
      };
    }
    return {
      bucket: 'ready_to_undraft',
      actionable: true,
      reason: 'Draft checks green with 0 open threads and 0 blocking Entire findings',
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  if (checkSummary.pending.length > 0) {
    return {
      bucket: 'pending_ci',
      actionable: false,
      reason: `Checks pending: ${checkSummary.pending.slice(0, 4).join(', ')}`,
      checkSummary,
      unresolvedThreads,
      blockingEntireCount: blockingEntire.length,
    };
  }

  // Note: `needs-igor` alone does NOT block merge per CLAUDE.md / repo-zero-backlog.
  return {
    bucket: 'ready_to_merge',
    actionable: true,
    reason: 'All checks green, conflict-free, 0 unresolved threads, 0 blocking Entire findings',
    checkSummary,
    unresolvedThreads,
    blockingEntireCount: blockingEntire.length,
  };
}

function classifyIssue(issue) {
  const labels = normalizeLabels(issue.labels);
  if (labels.some((l) => CONTRIBUTOR_ISSUE_LABELS.has(l.toLowerCase()))) {
    return { bucket: 'contributor_open', actionable: false, reason: 'Contributor issue kept open' };
  }
  const text = `${issue.title || ''}\n${issue.body || ''}`;
  if (labels.includes('docs-drift') && EXTERNAL_PORTAL_RE.test(text)) {
    return { bucket: 'external_portal', actionable: false, reason: 'Requires external directory portal login' };
  }
  return { bucket: 'actionable', actionable: true, reason: 'Open non-contributor issue' };
}

function auditLaunchAgentPlists(plistEntries = []) {
  const issues = [];
  for (const entry of plistEntries) {
    const file = String(entry.file || '');
    const content = String(entry.content || '');
    if (EPHEMERAL_PATH_RE.test(content)) {
      issues.push({ file, kind: 'ephemeral_tmp_path', message: 'References /tmp or /private/tmp path' });
    }
    if (PLACEHOLDER_WEBHOOK_RE.test(content)) {
      issues.push({ file, kind: 'placeholder_webhook', message: 'References a test/placeholder webhook URL' });
    }
  }
  return issues;
}

function evaluatePreflight(snapshot) {
  const prs = Array.isArray(snapshot.prs) ? snapshot.prs : [];
  const issues = Array.isArray(snapshot.issues) ? snapshot.issues : [];
  const security = snapshot.security || {};
  const prodHealth = snapshot.prodHealth || null;
  const plistIssues = Array.isArray(snapshot.plistIssues) ? snapshot.plistIssues : [];
  const collectionErrors = Array.isArray(snapshot.collectionErrors) ? snapshot.collectionErrors : [];

  const supersededMap = extractSupersededTargets(prs);
  const buckets = {
    ready_to_merge: [],
    ready_to_undraft: [],
    duplicate: [],
    needs_thread_fix: [],
    needs_entire_fix: [],
    needs_ci_fix: [],
    needs_rebase: [],
    collection_error: [],
    stacked_waiting_base: [],
    pending_ci: [],
    hold_owner: [],
  };

  for (const pr of prs) {
    const result = classifyPullRequest(pr, {
      checks: pr.checks || [],
      unresolvedThreads: pr.unresolvedThreads || 0,
      entireFindings: pr.entireFindings || [],
      supersededBy: supersededMap.get(pr.number) || null,
      collectionError: pr.collectionError || null,
    });
    buckets[result.bucket].push({
      number: pr.number,
      title: pr.title,
      head: pr.headRefName || (pr.head && pr.head.ref) || '',
      draft: Boolean(pr.isDraft ?? pr.draft),
      labels: normalizeLabels(pr.labels),
      ...result,
    });
  }

  const issueBuckets = { actionable: [], external_portal: [], contributor_open: [] };
  for (const issue of issues) {
    const res = classifyIssue(issue);
    issueBuckets[res.bucket].push({
      number: issue.number,
      title: issue.title,
      labels: normalizeLabels(issue.labels),
      ...res,
    });
  }

  const openCodeQL = Number(security.codeScanningOpen || 0);
  const openDependabot = Number(security.dependabotOpen || 0);
  const openSecrets = Number(security.secretScanningOpen || 0);
  const actionablePrCount =
    buckets.ready_to_merge.length +
    buckets.ready_to_undraft.length +
    buckets.duplicate.length +
    buckets.needs_thread_fix.length +
    buckets.needs_entire_fix.length +
    buckets.needs_ci_fix.length +
    buckets.needs_rebase.length +
    buckets.collection_error.length;
  const openSecurityAlerts = openCodeQL + openDependabot + openSecrets;
  const prodDegraded = Boolean(prodHealth && (!prodHealth.ok || prodHealth.degraded));

  const needsAgent =
    collectionErrors.length > 0 ||
    actionablePrCount > 0 ||
    openSecurityAlerts > 0 ||
    issueBuckets.actionable.length > 0 ||
    prodDegraded ||
    plistIssues.length > 0;

  return {
    ok: collectionErrors.length === 0,
    checkedAt: snapshot.checkedAt || new Date().toISOString(),
    repo: snapshot.repo || DEFAULT_REPO,
    needsAgent,
    collectionErrors,
    counts: {
      openPrs: prs.length,
      actionablePrs: actionablePrCount,
      heldPrs: buckets.hold_owner.length,
      pendingPrs: buckets.pending_ci.length,
      openIssues: issues.length,
      actionableIssues: issueBuckets.actionable.length,
      openCodeQL,
      openDependabot,
      openSecrets,
      plistIssues: plistIssues.length,
      collectionErrors: collectionErrors.length,
    },
    buckets,
    issueBuckets,
    security: {
      codeScanningOpen: openCodeQL,
      dependabotOpen: openDependabot,
      secretScanningOpen: openSecrets,
      publishedAdvisories: Number(security.publishedAdvisories || 0),
    },
    prodHealth,
    plistIssues,
  };
}

function runCmd(bin, args, { timeoutMs = 20000 } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync(bin, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

function ghJson(args) {
  const res = runCmd('gh', args, { timeoutMs: 25000 });
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function parseEntireFindingListOutput(output) {
  const findings = [];
  for (const rawLine of String(output || '').split('\n')) {
    const line = rawLine.trim();
    const match = /^([0-9A-Z]{10,})\s+(High|Medium|Low)\s+(open|resolved|dismissed)\s+(\S+)\s+(\S+)\s+(.*)$/i.exec(line);
    if (match) {
      findings.push({
        id: match[1],
        severity: match[2],
        status: match[3].toLowerCase(),
        freshness: match[4],
        location: match[5],
        summary: match[6].trim(),
      });
    }
  }
  return findings;
}

function fetchEntireFindings(repo, branch) {
  if (!branch) return [];
  const owner = repo.split('/')[0];
  const res = runCmd('entire', [
    'trail', 'finding', 'list',
    '--project', `gh/${owner}`,
    '--repo', `gh/${repo}`,
    '--branch', branch,
  ], { timeoutMs: 12000 });
  if (!res.ok) return [];
  return parseEntireFindingListOutput(res.stdout);
}

function fetchHealth(url = DEFAULT_HEALTH_URL) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve({
            ok: res.statusCode === 200 && parsed.status === 'ok',
            statusCode: res.statusCode,
            version: parsed.version || null,
            buildSha: parsed.buildSha || null,
            degraded: Boolean(parsed.degraded),
          });
        } catch {
          resolve({ ok: false, statusCode: res.statusCode, error: 'invalid_json' });
        }
      });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

function readThumbGateLaunchAgents() {
  if (process.platform !== 'darwin') return [];
  const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.plist') || !/thumbgate/i.test(name)) continue;
    const full = path.join(dir, name);
    try {
      entries.push({ file: full, content: fs.readFileSync(full, 'utf8') });
    } catch {
      // Ignore unreadable plist
    }
  }
  return entries;
}

function selectLatestCheckRuns(runs = []) {
  const latestByName = new Map();
  for (let idx = 0; idx < runs.length; idx += 1) {
    const r = runs[idx];
    if (!r || !r.name) continue;
    const existing = latestByName.get(r.name);
    if (!existing) {
      latestByName.set(r.name, { run: r, idx });
      continue;
    }
    const curId = Number(r.id);
    const prevId = Number(existing.run.id);
    let isNewer = false;
    if (Number.isFinite(curId) && Number.isFinite(prevId) && curId !== prevId) {
      isNewer = curId > prevId;
    } else if (r.started_at && existing.run.started_at && r.started_at !== existing.run.started_at) {
      isNewer = String(r.started_at) > String(existing.run.started_at);
    } else if (!r.started_at && existing.run.started_at && r.status !== 'completed') {
      // Queued rerun with null started_at is newer than an older completed run when IDs are missing.
      isNewer = true;
    } else {
      isNewer = idx > existing.idx;
    }
    if (isNewer) {
      latestByName.set(r.name, { run: r, idx });
    }
  }
  return [...latestByName.values()].map(({ run }) => ({
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
  }));
}

function paginateReviewThreadCount(fetchPage) {
  let cursor = null;
  let unresolved = 0;
  const seenCursors = new Set();
  for (let pageNum = 0; pageNum < 50; pageNum += 1) {
    const page = fetchPage(cursor);
    const conn = page?.data?.repository?.pullRequest?.reviewThreads;
    if (!conn || !Array.isArray(conn.nodes)) {
      return { ok: false, error: 'review_threads_query_failed' };
    }
    for (const node of conn.nodes) {
      if (node && node.isResolved === false) unresolved += 1;
    }
    const pageInfo = conn.pageInfo;
    if (!pageInfo || !pageInfo.hasNextPage) {
      return { ok: true, count: unresolved };
    }
    if (!pageInfo.endCursor || seenCursors.has(pageInfo.endCursor)) {
      return { ok: false, error: 'review_threads_cursor_cycle' };
    }
    seenCursors.add(pageInfo.endCursor);
    cursor = pageInfo.endCursor;
  }
  return { ok: false, error: 'review_threads_page_limit_exceeded' };
}

function fetchUnresolvedThreadCount(repo, prNumber) {
  const [owner, name] = repo.split('/');
  const query = 'query($o:String!,$r:String!,$n:Int!,$endCursor:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}';
  return paginateReviewThreadCount((endCursor) => {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-F', `o=${owner}`, '-F', `r=${name}`, '-F', `n=${prNumber}`];
    if (endCursor) args.push('-F', `endCursor=${endCursor}`);
    return ghJson(args);
  });
}

function fetchCurrentHeadChecks(repo, sha) {
  if (!sha) return { ok: false, checks: [], error: 'missing_head_sha' };
  const data = ghJson(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]);
  if (!data || !Array.isArray(data.check_runs)) {
    return { ok: false, checks: [], error: 'check_runs_query_failed' };
  }
  return { ok: true, checks: selectLatestCheckRuns(data.check_runs) };
}

async function collectLiveSnapshot({ repo = DEFAULT_REPO, skipEntire = false, skipPlists = false } = {}) {
  const collectionErrors = [];
  const rawPrs = ghJson([
    'pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,title,body,isDraft,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,labels',
  ]);
  if (!Array.isArray(rawPrs)) {
    collectionErrors.push('pr_list_failed');
  }

  const prs = [];
  for (const pr of Array.isArray(rawPrs) ? rawPrs : []) {
    const checkRes = fetchCurrentHeadChecks(repo, pr.headRefOid);
    let prCollectionError = null;
    if (!checkRes.ok) {
      prCollectionError = checkRes.error;
      collectionErrors.push(`pr_${pr.number}_${checkRes.error}`);
    }
    let unresolvedThreads = 0;
    if (!pr.isDraft) {
      const threadRes = fetchUnresolvedThreadCount(repo, pr.number);
      if (!threadRes.ok) {
        prCollectionError = prCollectionError || threadRes.error;
        collectionErrors.push(`pr_${pr.number}_${threadRes.error}`);
      } else {
        unresolvedThreads = threadRes.count;
      }
    }
    const entireFindings = skipEntire ? [] : fetchEntireFindings(repo, pr.headRefName);
    prs.push({ ...pr, checks: checkRes.checks, unresolvedThreads, entireFindings, collectionError: prCollectionError });
  }

  const rawIssues = ghJson([
    'issue', 'list', '--repo', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,title,body,labels',
  ]);
  if (!Array.isArray(rawIssues)) {
    collectionErrors.push('issue_list_failed');
  }

  const codeScanning = ghJson(['api', `repos/${repo}/code-scanning/alerts?state=open&per_page=100`]);
  if (!Array.isArray(codeScanning)) collectionErrors.push('code_scanning_alerts_failed');

  const dependabot = ghJson(['api', `repos/${repo}/dependabot/alerts?state=open&per_page=100`]);
  if (!Array.isArray(dependabot)) collectionErrors.push('dependabot_alerts_failed');

  const secretScanning = ghJson(['api', `repos/${repo}/secret-scanning/alerts?state=open&per_page=100`]);
  if (!Array.isArray(secretScanning)) collectionErrors.push('secret_scanning_alerts_failed');

  const advisories = ghJson(['api', `repos/${repo}/security-advisories`]);

  const prodHealth = await fetchHealth(DEFAULT_HEALTH_URL);
  const plistIssues = skipPlists ? [] : auditLaunchAgentPlists(readThumbGateLaunchAgents());

  return {
    checkedAt: new Date().toISOString(),
    repo,
    collectionErrors,
    prs,
    issues: Array.isArray(rawIssues) ? rawIssues : [],
    security: {
      codeScanningOpen: Array.isArray(codeScanning) ? codeScanning.length : 0,
      dependabotOpen: Array.isArray(dependabot) ? dependabot.length : 0,
      secretScanningOpen: Array.isArray(secretScanning) ? secretScanning.length : 0,
      publishedAdvisories: Array.isArray(advisories) ? advisories.filter((a) => a.state === 'published').length : 0,
    },
    prodHealth,
    plistIssues,
  };
}

function formatMarkdown(report) {
  const c = report.counts;
  const lines = [
    `# ThumbGate Autonomous Backlog Preflight (${report.checkedAt})`,
    `- **Needs agent run:** ${report.needsAgent ? 'YES' : 'NO (0-token clean pass)'}`,
    `- **PRs:** ${c.openPrs} open (${c.actionablePrs} actionable, ${c.pendingPrs} pending CI, ${c.heldPrs} held)`,
    `- **Issues:** ${c.openIssues} open (${c.actionableIssues} actionable)`,
    `- **Security alerts:** CodeQL=${c.openCodeQL}, Dependabot=${c.openDependabot}, SecretScanning=${c.openSecrets}`,
    `- **Prod health:** ${report.prodHealth ? `${report.prodHealth.ok ? 'OK' : 'DEGRADED'} v${report.prodHealth.version || '?'} (${(report.prodHealth.buildSha || '').slice(0, 9)})` : 'unchecked'}`,
    `- **LaunchAgent plist issues:** ${c.plistIssues}`,
    ...(c.collectionErrors ? [`- **Collection errors (fail-closed):** ${report.collectionErrors.join(', ')}`] : []),
  ];
  for (const [bucket, items] of Object.entries(report.buckets)) {
    if (!items.length) continue;
    lines.push('', `## PRs: ${bucket} (${items.length})`);
    for (const item of items) {
      lines.push(`- #${item.number} (${item.head}): ${item.reason} — ${item.title}`);
    }
  }
  if (report.plistIssues.length) {
    lines.push('', '## LaunchAgent Plist Issues');
    for (const p of report.plistIssues) {
      lines.push(`- ${p.file}: ${p.kind} (${p.message})`);
    }
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const skipEntire = args.includes('--skip-entire');
  const skipPlists = args.includes('--skip-plists');
  const repoIdx = args.indexOf('--repo');
  const repo = repoIdx >= 0 && args[repoIdx + 1] ? args[repoIdx + 1] : DEFAULT_REPO;

  const snapshot = await collectLiveSnapshot({ repo, skipEntire, skipPlists });
  const report = evaluatePreflight(snapshot);
  process.stdout.write(asJson ? JSON.stringify(report, null, 2) + '\n' : formatMarkdown(report));
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`preflight error: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  auditLaunchAgentPlists,
  classifyIssue,
  classifyPullRequest,
  evaluatePreflight,
  extractSupersededTargets,
  formatMarkdown,
  paginateReviewThreadCount,
  parseEntireFindingListOutput,
  selectLatestCheckRuns,
  summarizeChecks,
};
