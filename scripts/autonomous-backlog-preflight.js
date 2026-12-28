#!/usr/bin/env node
'use strict';

// Deterministic zero-token preflight for ThumbGate autonomous steward & daily CTO routines.
// Inventories GitHub PRs, Entire findings, security alerts, issues, prod health, and macOS LaunchAgents.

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
const PASS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'success', 'neutral', 'skipped']);
const HOLD_TEXT_RE = /(?:\[\s*HOLD\b|do not merge|parked until|awaits live\b|waiting for a live\b)/i;
const REPLACES_RE = /\b(?:replaces|supersedes)\s+#(\d+)\b/i;
const EXTERNAL_PORTAL_RE = /claude\.ai\/directory\/manage/i;
const EPHEMERAL_PATH_RE = /\/(?:private\/)?tmp\//;
const PLACEHOLDER_WEBHOOK_RE = /https?:\/\/(?:hooks\.slack\.com\/test|example\.com(?:\/|$))/i;

function normalizeLabels(labels) {
  return (Array.isArray(labels) ? labels : []).map((l) => (typeof l === 'string' ? l : (l && l.name) || '')).filter(Boolean);
}

function summarizeChecks(checks = []) {
  const failing = [];
  const pending = [];
  let passing = 0;
  for (const check of Array.isArray(checks) ? checks : []) {
    const name = String(check.name || check.context || 'unknown');
    const state = String(check.conclusion || check.status || check.state || '').trim();
    if (FAIL_CONCLUSIONS.has(state)) failing.push(name);
    else if (PASS_CONCLUSIONS.has(state)) passing += 1;
    else pending.push(name);
  }
  return { passing, failing, pending };
}

function extractSupersededTargets(prs = []) {
  const map = new Map();
  for (const pr of prs) {
    const match = REPLACES_RE.exec(`${pr.title || ''}\n${(pr.body || '').slice(0, 600)}`);
    if (match) {
      const target = Number(match[1]);
      if (Number.isInteger(target) && target > 0 && target !== pr.number) map.set(target, pr.number);
    }
  }
  return map;
}

function classifyPullRequest(pr, {
  checks = [], unresolvedThreads = 0, entireFindings = [], supersededBy = null, collectionError = null,
} = {}) {
  const labelSet = new Set(normalizeLabels(pr.labels));
  const checkSummary = summarizeChecks(checks);
  const blockingEntireCount = (Array.isArray(entireFindings) ? entireFindings : []).filter(
    (f) => f && f.status === 'open' && /^(?:high|medium)$/i.test(String(f.severity || ''))
  ).length;
  const isDirty = pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY' || pr.mergeable_state === 'dirty';
  const isDraft = Boolean(pr.isDraft ?? pr.draft);
  const baseRef = pr.baseRefName || (pr.base && pr.base.ref) || 'main';
  const holdText = `${pr.title || ''}\n${(pr.body || '').slice(0, 500)}`;
  const mk = (bucket, actionable, reason, extra = {}) => ({
    bucket, actionable, reason, checkSummary, unresolvedThreads, blockingEntireCount, ...extra,
  });

  if (collectionError || pr.collectionError) return mk('collection_error', true, `Failed closed on collection error: ${collectionError || pr.collectionError}`);
  if (supersededBy) return mk('duplicate', true, `Superseded by #${supersededBy}`, { supersededBy });
  if (baseRef && baseRef !== 'main') return mk('stacked_waiting_base', false, `Stacked on non-main base branch ${baseRef}`, { baseRef });
  for (const holdLabel of HOLD_LABELS) {
    if (labelSet.has(holdLabel)) return mk('hold_owner', false, `Held by label ${holdLabel}`);
  }
  if (isDraft && HOLD_TEXT_RE.test(holdText)) return mk('hold_owner', false, 'Draft PR carries an explicit hold or live-test gate');
  if (isDirty) return mk('needs_rebase', true, 'Merge conflict with base branch');
  if (blockingEntireCount > 0) return mk('needs_entire_fix', true, `${blockingEntireCount} open High/Medium Entire finding(s)`);
  if (unresolvedThreads > 0) return mk('needs_thread_fix', true, `${unresolvedThreads} unresolved GitHub review thread(s)`);

  const nonEntireFailing = checkSummary.failing.filter((n) => n !== 'Entire Gates');
  if (nonEntireFailing.length > 0) return mk('needs_ci_fix', true, `Failing checks: ${nonEntireFailing.slice(0, 4).join(', ')}`);
  if (checkSummary.failing.includes('Entire Gates')) return mk('needs_entire_fix', true, 'Entire Gates check failed');

  const nonEntirePending = checkSummary.pending.filter((n) => n !== 'Entire Gates');
  if (isDraft) {
    return nonEntirePending.length > 0
      ? mk('pending_ci', false, `Draft checks running: ${nonEntirePending.slice(0, 3).join(', ')}`)
      : mk('ready_to_undraft', true, 'Draft checks green with 0 open threads and 0 blocking Entire findings');
  }
  if (checkSummary.pending.length > 0) return mk('pending_ci', false, `Checks pending: ${checkSummary.pending.slice(0, 4).join(', ')}`);
  const reviewDecision = String(pr.reviewDecision || '').toUpperCase();
  if (reviewDecision === 'CHANGES_REQUESTED') return mk('needs_thread_fix', true, 'Review decision is CHANGES_REQUESTED');
  if (reviewDecision === 'REVIEW_REQUIRED') return mk('hold_owner', false, 'Required human review is still pending (REVIEW_REQUIRED)');
  // `needs-igor` alone does not hold merge per CLAUDE.md / repo-zero-backlog.
  return mk('ready_to_merge', true, 'All checks green, conflict-free, 0 unresolved threads, 0 blocking Entire findings');
}

function classifyIssue(issue) {
  const labels = normalizeLabels(issue.labels);
  if (labels.some((l) => CONTRIBUTOR_ISSUE_LABELS.has(l.toLowerCase()))) {
    return { bucket: 'contributor_open', actionable: false, reason: 'Contributor issue kept open' };
  }
  if (labels.includes('docs-drift') && EXTERNAL_PORTAL_RE.test(`${issue.title || ''}\n${issue.body || ''}`)) {
    return { bucket: 'external_portal', actionable: false, reason: 'Requires external directory portal login' };
  }
  return { bucket: 'actionable', actionable: true, reason: 'Open non-contributor issue' };
}

function auditLaunchAgentPlists(plistEntries = []) {
  const issues = [];
  for (const entry of plistEntries) {
    const file = String(entry.file || '');
    const content = String(entry.content || '');
    if (EPHEMERAL_PATH_RE.test(content)) issues.push({ file, kind: 'ephemeral_tmp_path', message: 'References /tmp or /private/tmp path' });
    if (PLACEHOLDER_WEBHOOK_RE.test(content)) issues.push({ file, kind: 'placeholder_webhook', message: 'References a test/placeholder webhook URL' });
  }
  return issues;
}

function evaluatePreflight(snapshot) {
  const prs = Array.isArray(snapshot.prs) ? snapshot.prs : [];
  const issues = Array.isArray(snapshot.issues) ? snapshot.issues : [];
  const security = snapshot.security || {};
  const prodHealth = snapshot.prodHealth || null;
  const mainCi = snapshot.mainCi || null;
  const plistIssues = Array.isArray(snapshot.plistIssues) ? snapshot.plistIssues : [];
  const collectionErrors = Array.isArray(snapshot.collectionErrors) ? snapshot.collectionErrors : [];

  const supersededMap = extractSupersededTargets(prs);
  const buckets = {
    ready_to_merge: [], ready_to_undraft: [], duplicate: [], needs_thread_fix: [],
    needs_entire_fix: [], needs_ci_fix: [], needs_rebase: [], collection_error: [],
    stacked_waiting_base: [], pending_ci: [], hold_owner: [],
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
      number: pr.number, title: pr.title, head: pr.headRefName || (pr.head && pr.head.ref) || '',
      draft: Boolean(pr.isDraft ?? pr.draft), labels: normalizeLabels(pr.labels), ...result,
    });
  }

  const issueBuckets = { actionable: [], external_portal: [], contributor_open: [] };
  for (const issue of issues) {
    const res = classifyIssue(issue);
    issueBuckets[res.bucket].push({ number: issue.number, title: issue.title, labels: normalizeLabels(issue.labels), ...res });
  }

  const openCodeQL = Number(security.codeScanningOpen || 0);
  const openDependabot = Number(security.dependabotOpen || 0);
  const openSecrets = Number(security.secretScanningOpen || 0);
  const actionablePrCount = ['ready_to_merge', 'ready_to_undraft', 'duplicate', 'needs_thread_fix', 'needs_entire_fix', 'needs_ci_fix', 'needs_rebase', 'collection_error']
    .reduce((sum, key) => sum + buckets[key].length, 0);
  const prodDegraded = Boolean(prodHealth && (!prodHealth.ok || prodHealth.degraded));
  const mainCiFailed = Boolean(mainCi && (!mainCi.ok || (Array.isArray(mainCi.failing) && mainCi.failing.length > 0)));
  const needsAgent = collectionErrors.length > 0 || mainCiFailed || actionablePrCount > 0 || (openCodeQL + openDependabot + openSecrets) > 0 || issueBuckets.actionable.length > 0 || prodDegraded || plistIssues.length > 0;

  return {
    ok: collectionErrors.length === 0 && !mainCiFailed,
    checkedAt: snapshot.checkedAt || new Date().toISOString(),
    repo: snapshot.repo || DEFAULT_REPO,
    needsAgent,
    collectionErrors,
    counts: {
      openPrs: prs.length, actionablePrs: actionablePrCount, heldPrs: buckets.hold_owner.length,
      pendingPrs: buckets.pending_ci.length, openIssues: issues.length, actionableIssues: issueBuckets.actionable.length,
      openCodeQL, openDependabot, openSecrets, plistIssues: plistIssues.length, collectionErrors: collectionErrors.length,
    },
    buckets, issueBuckets,
    security: { codeScanningOpen: openCodeQL, dependabotOpen: openDependabot, secretScanningOpen: openSecrets, publishedAdvisories: Number(security.publishedAdvisories || 0) },
    mainCi, prodHealth, plistIssues,
  };
}

function runCmd(bin, args, { timeoutMs = 20000 } = {}) {
  try {
    return { ok: true, stdout: execFileSync(bin, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

function ghJson(args) {
  const res = runCmd('gh', args, { timeoutMs: 25000 });
  if (!res.ok) return null;
  try { return JSON.parse(res.stdout); } catch { return null; }
}

function parseEntireFindingListOutput(output) {
  const findings = [];
  for (const rawLine of String(output || '').split('\n')) {
    const match = /^([0-9A-Z]{10,})\s+(High|Medium|Low)\s+(open|resolved|dismissed)\s+(\S+)\s+(\S+)\s+(.*)$/i.exec(rawLine.trim());
    if (match) findings.push({ id: match[1], severity: match[2], status: match[3].toLowerCase(), freshness: match[4], location: match[5], summary: match[6].trim() });
  }
  return findings;
}

function fetchEntireFindings(repo, branch) {
  if (!branch) return { ok: false, findings: [], error: 'missing_branch' };
  const owner = repo.split('/')[0];
  const res = runCmd('entire', ['trail', 'finding', 'list', '--project', `gh/${owner}`, '--repo', `gh/${repo}`, '--branch', branch], { timeoutMs: 12000 });
  if (!res.ok) return { ok: false, findings: [], error: 'entire_findings_query_failed' };
  return { ok: true, findings: parseEntireFindingListOutput(res.stdout) };
}

function fetchHealth(url = DEFAULT_HEALTH_URL) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve({ ok: res.statusCode === 200 && parsed.status === 'ok', statusCode: res.statusCode, version: parsed.version || null, buildSha: parsed.buildSha || null, degraded: Boolean(parsed.degraded) });
        } catch { resolve({ ok: false, statusCode: res.statusCode, error: 'invalid_json' }); }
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
    try { entries.push({ file: full, content: fs.readFileSync(full, 'utf8') }); } catch { /* skip */ }
  }
  return entries;
}

function selectLatestCheckRuns(runs = []) {
  const latestByName = new Map();
  for (let idx = 0; idx < runs.length; idx += 1) {
    const r = runs[idx];
    if (!r || !r.name) continue;
    const existing = latestByName.get(r.name);
    if (!existing) { latestByName.set(r.name, { run: r, idx }); continue; }
    const curId = Number(r.id);
    const prevId = Number(existing.run.id);
    let isNewer = false;
    if (Number.isFinite(curId) && Number.isFinite(prevId) && curId !== prevId) isNewer = curId > prevId;
    else if (r.started_at && existing.run.started_at && r.started_at !== existing.run.started_at) isNewer = String(r.started_at) > String(existing.run.started_at);
    else if (!r.started_at && existing.run.started_at && r.status !== 'completed') isNewer = true;
    else isNewer = idx > existing.idx;
    if (isNewer) latestByName.set(r.name, { run: r, idx });
  }
  return [...latestByName.values()].map(({ run }) => ({ name: run.name, status: run.status, conclusion: run.conclusion }));
}

function paginateReviewThreadCount(fetchPage) {
  let cursor = null;
  let unresolved = 0;
  const seenCursors = new Set();
  for (let pageNum = 0; pageNum < 50; pageNum += 1) {
    const conn = fetchPage(cursor)?.data?.repository?.pullRequest?.reviewThreads;
    if (!conn || !Array.isArray(conn.nodes)) return { ok: false, error: 'review_threads_query_failed' };
    for (const node of conn.nodes) { if (node && node.isResolved === false) unresolved += 1; }
    const pageInfo = conn.pageInfo;
    if (!pageInfo || !pageInfo.hasNextPage) return { ok: true, count: unresolved };
    if (!pageInfo.endCursor || seenCursors.has(pageInfo.endCursor)) return { ok: false, error: 'review_threads_cursor_cycle' };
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

function paginateCheckRuns(fetchPage) {
  const all = [];
  let expectedTotal = null;
  for (let page = 1; page <= 20; page += 1) {
    const data = fetchPage(page);
    if (!data || !Array.isArray(data.check_runs)) return { ok: false, checks: [], error: 'check_runs_query_failed' };
    if (Number.isFinite(Number(data.total_count))) expectedTotal = Number(data.total_count);
    for (const run of data.check_runs) all.push(run);
    if (data.check_runs.length < 100 || (expectedTotal !== null && all.length >= expectedTotal)) {
      if (expectedTotal !== null && all.length < expectedTotal) {
        return { ok: false, checks: [], error: 'check_runs_truncated' };
      }
      return { ok: true, checks: selectLatestCheckRuns(all) };
    }
  }
  return { ok: false, checks: [], error: 'check_runs_page_limit_exceeded' };
}

function fetchCurrentHeadChecks(repo, sha) {
  if (!sha) return { ok: false, checks: [], error: 'missing_head_sha' };
  return paginateCheckRuns((page) => ghJson(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`]));
}

function fetchMainCiState(repo) {
  const ref = ghJson(['api', `repos/${repo}/git/ref/heads/main`]);
  const sha = ref && ref.object && ref.object.sha;
  if (!sha) return { ok: false, sha: null, failing: [], pending: [], error: 'main_ref_query_failed' };
  const checkRes = fetchCurrentHeadChecks(repo, sha);
  if (!checkRes.ok) return { ok: false, sha, failing: [], pending: [], error: checkRes.error };
  const summary = summarizeChecks(checkRes.checks);
  return { ok: summary.failing.length === 0, sha, failing: summary.failing, pending: summary.pending };
}

async function collectLiveSnapshot({ repo = DEFAULT_REPO, skipEntire = false, skipPlists = false } = {}) {
  const collectionErrors = [];
  const rawPrs = ghJson(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,body,isDraft,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,labels']);
  if (!Array.isArray(rawPrs)) collectionErrors.push('pr_list_failed');
  else if (rawPrs.length >= 100) collectionErrors.push('pr_list_possibly_truncated');

  const prs = [];
  for (const pr of Array.isArray(rawPrs) ? rawPrs : []) {
    const checkRes = fetchCurrentHeadChecks(repo, pr.headRefOid);
    let prCollectionError = null;
    if (!checkRes.ok) { prCollectionError = checkRes.error; collectionErrors.push(`pr_${pr.number}_${checkRes.error}`); }
    let unresolvedThreads = 0;
    const threadRes = fetchUnresolvedThreadCount(repo, pr.number);
    if (!threadRes.ok) { prCollectionError = prCollectionError || threadRes.error; collectionErrors.push(`pr_${pr.number}_${threadRes.error}`); }
    else unresolvedThreads = threadRes.count;
    let entireFindings = [];
    if (!skipEntire) {
      const entireRes = fetchEntireFindings(repo, pr.headRefName);
      if (!entireRes.ok) { prCollectionError = prCollectionError || entireRes.error; collectionErrors.push(`pr_${pr.number}_${entireRes.error}`); }
      else entireFindings = entireRes.findings;
    }
    prs.push({ ...pr, checks: checkRes.checks, unresolvedThreads, entireFindings, collectionError: prCollectionError });
  }

  const rawIssues = ghJson(['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,body,labels']);
  if (!Array.isArray(rawIssues)) collectionErrors.push('issue_list_failed');
  else if (rawIssues.length >= 100) collectionErrors.push('issue_list_possibly_truncated');
  const codeScanning = ghJson(['api', `repos/${repo}/code-scanning/alerts?state=open&per_page=100`]);
  if (!Array.isArray(codeScanning)) collectionErrors.push('code_scanning_alerts_failed');
  const dependabot = ghJson(['api', `repos/${repo}/dependabot/alerts?state=open&per_page=100`]);
  if (!Array.isArray(dependabot)) collectionErrors.push('dependabot_alerts_failed');
  const secretScanning = ghJson(['api', `repos/${repo}/secret-scanning/alerts?state=open&per_page=100`]);
  if (!Array.isArray(secretScanning)) collectionErrors.push('secret_scanning_alerts_failed');
  const advisories = ghJson(['api', `repos/${repo}/security-advisories`]);
  const mainCi = fetchMainCiState(repo);
  if (!mainCi.ok && mainCi.error) collectionErrors.push(`main_ci_${mainCi.error}`);

  return {
    checkedAt: new Date().toISOString(), repo, collectionErrors, prs, mainCi,
    issues: Array.isArray(rawIssues) ? rawIssues : [],
    security: {
      codeScanningOpen: Array.isArray(codeScanning) ? codeScanning.length : 0,
      dependabotOpen: Array.isArray(dependabot) ? dependabot.length : 0,
      secretScanningOpen: Array.isArray(secretScanning) ? secretScanning.length : 0,
      publishedAdvisories: Array.isArray(advisories) ? advisories.filter((a) => a.state === 'published').length : 0,
    },
    prodHealth: await fetchHealth(DEFAULT_HEALTH_URL),
    plistIssues: skipPlists ? [] : auditLaunchAgentPlists(readThumbGateLaunchAgents()),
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
    for (const item of items) lines.push(`- #${item.number} (${item.head}): ${item.reason} — ${item.title}`);
  }
  if (report.plistIssues.length) {
    lines.push('', '## LaunchAgent Plist Issues');
    for (const p of report.plistIssues) lines.push(`- ${p.file}: ${p.kind} (${p.message})`);
  }
  return lines.join('\n') + '\n';
}

const DEFAULT_ROUTINE_LABELS = Object.freeze([
  'com.thumbgate.autonomous-steward',
  'com.thumbgate.daily-morning-pulse',
]);

function normalizeRepoPath(filePath) {
  return String(filePath || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * Pure collision detector: given open PRs with their changed file arrays and
 * a list of target files an agent plans to touch, return every overlapping
 * file + owning PR so duplicate PR storms are caught before branching/pushing.
 */
function findFileCollisions(openPrs = [], targetFiles = [], { excludePr = null } = {}) {
  const targets = [...new Set((Array.isArray(targetFiles) ? targetFiles : []).map(normalizeRepoPath).filter(Boolean))];
  const targetSet = new Set(targets);
  const byFile = new Map();
  for (const pr of Array.isArray(openPrs) ? openPrs : []) {
    if (!pr || (excludePr !== null && Number(pr.number) === Number(excludePr))) continue;
    for (const rawFile of Array.isArray(pr.files) ? pr.files : []) {
      const f = normalizeRepoPath(typeof rawFile === 'string' ? rawFile : (rawFile && (rawFile.path || rawFile.filename)));
      if (!f || !targetSet.has(f)) continue;
      if (!byFile.has(f)) byFile.set(f, []);
      byFile.get(f).push({
        number: pr.number,
        head: pr.headRefName || (pr.head && pr.head.ref) || '',
        draft: Boolean(pr.isDraft ?? pr.draft),
        title: String(pr.title || '').slice(0, 90),
      });
    }
  }
  const collisions = [...byFile.entries()].map(([file, prs]) => ({ file, prs }));
  return { hasCollisions: collisions.length > 0, checkedFiles: targets, collisions };
}

/**
 * Detect hot files currently touched by `minPrs` (default 2) or more open PRs.
 */
function findHotFileCollisions(openPrs = [], { minPrs = 2 } = {}) {
  const map = new Map();
  for (const pr of Array.isArray(openPrs) ? openPrs : []) {
    if (!pr) continue;
    const seen = new Set();
    for (const rawFile of Array.isArray(pr.files) ? pr.files : []) {
      const f = normalizeRepoPath(typeof rawFile === 'string' ? rawFile : (rawFile && (rawFile.path || rawFile.filename)));
      if (!f || seen.has(f)) continue;
      seen.add(f);
      if (!map.has(f)) map.set(f, []);
      map.get(f).push({ number: pr.number, head: pr.headRefName || (pr.head && pr.head.ref) || '', draft: Boolean(pr.isDraft ?? pr.draft) });
    }
  }
  return [...map.entries()]
    .filter(([, prs]) => prs.length >= minPrs)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([file, prs]) => ({ file, count: prs.length, prs }));
}

/**
 * Mechanical anti-lying claim verifier (Completion Claim Contract):
 * Produces a deterministic TRUE/FALSE truth ledger from raw GitHub/CI/LaunchAgent
 * observations. A PR only counts as mergedToMain when merged===true AND
 * baseRef==='main' AND isAncestorOfMain===true. Daily routines only count as
 * durable when required LaunchAgent labels are loaded AND today's pulse receipt exists.
 */
function evaluateClaimReceipt({
  checkedAt = new Date().toISOString(),
  repo = DEFAULT_REPO,
  scoreboard = {},
  prs = [],
  mainSha = null,
  mainCi = null,
  launchctlOutput = '',
  pulseLines = [],
  requiredLabels = DEFAULT_ROUTINE_LABELS,
  todayDate = null,
} = {}) {
  const dayPrefix = todayDate || String(checkedAt).slice(0, 10);
  const prResults = (Array.isArray(prs) ? prs : []).map((p) => {
    const mergedToMain = Boolean(p && p.merged === true && p.baseRef === 'main' && p.isAncestorOfMain === true);
    let reason = 'verified merged to main';
    if (!p || p.error) reason = p && p.error ? p.error : 'pr_lookup_failed';
    else if (p.merged !== true) reason = `not merged (state=${p.state || 'unknown'})`;
    else if (p.baseRef !== 'main') reason = `merged into non-main base ${p.baseRef || 'unknown'}, NOT main`;
    else if (p.isAncestorOfMain !== true) reason = 'merge commit is not a verified ancestor of origin/main';
    return {
      number: p ? p.number : null,
      state: p ? (p.state || null) : null,
      merged: Boolean(p && p.merged === true),
      baseRef: p ? (p.baseRef || null) : null,
      mergeCommitSha: p ? (p.mergeCommitSha || null) : null,
      mergedToMain,
      reason,
    };
  });

  const openCodeQL = Number(scoreboard.codeqlOpen ?? 0);
  const openPrs = Number(scoreboard.openPrs ?? 0);
  const readyPrs = Number(scoreboard.readyPrs ?? 0);
  const draftPrs = Number(scoreboard.draftPrs ?? 0);
  const openIssues = Number(scoreboard.openIssues ?? 0);
  const openDependabot = Number(scoreboard.dependabotOpen ?? 0);
  const openSecrets = Number(scoreboard.secretsOpen ?? 0);
  const openAdvisories = Number(scoreboard.advisoriesOpen ?? 0);

  const mainCiTerminalGreen = Boolean(
    mainSha
    && mainCi
    && mainCi.sha === mainSha
    && mainCi.status === 'completed'
    && mainCi.conclusion === 'success'
  );

  const loadedLabels = requiredLabels.filter((label) => String(launchctlOutput || '').includes(label));
  const missingLabels = requiredLabels.filter((label) => !String(launchctlOutput || '').includes(label));
  const hasTodayPulse = (Array.isArray(pulseLines) ? pulseLines : []).some((line) => String(line || '').includes(dayPrefix));
  const durableDailyRoutines = missingLabels.length === 0 && hasTodayPulse;

  return {
    checkedAt,
    repo,
    scoreboardLine: `Issues=${openIssues} | OpenPRs=${openPrs} (ready=${readyPrs}, draft=${draftPrs}) | CodeQL=${openCodeQL} | Dependabot=${openDependabot} | Secrets=${openSecrets} | Advisories=${openAdvisories}`,
    scoreboard: { openIssues, openPrs, readyPrs, draftPrs, codeqlOpen: openCodeQL, dependabotOpen: openDependabot, secretsOpen: openSecrets, advisoriesOpen: openAdvisories },
    mainSha,
    claims: {
      allRequestedPrsMergedToMain: prResults.length > 0 ? prResults.every((r) => r.mergedToMain) : null,
      mainCiTerminalGreen,
      codeqlZero: openCodeQL === 0,
      durableDailyRoutines,
    },
    prs: prResults,
    mainCi: mainCi || null,
    routines: { requiredLabels: [...requiredLabels], loadedLabels, missingLabels, hasTodayPulse, dayPrefix },
  };
}

function formatClaimReceiptMarkdown(receipt) {
  const c = receipt.claims;
  const lines = [
    `SCOREBOARD: ${receipt.scoreboardLine}`,
    `Checked at: ${receipt.checkedAt} | origin/main: ${receipt.mainSha ? receipt.mainSha.slice(0, 9) : 'unknown'}`,
    '',
    '| Claim | Verified | Evidence |',
    '|---|---|---|',
    `| CodeQL alerts = 0 | ${c.codeqlZero ? 'TRUE' : 'FALSE'} | open=${receipt.scoreboard.codeqlOpen} |`,
    `| main ci.yml terminal GREEN on tip | ${c.mainCiTerminalGreen ? 'TRUE' : 'FALSE'} | ${receipt.mainCi ? `sha=${String(receipt.mainCi.sha || '').slice(0, 9)} status=${receipt.mainCi.status} conclusion=${receipt.mainCi.conclusion || 'null'}` : 'missing'} |`,
    `| Durable macOS daily routines running | ${c.durableDailyRoutines ? 'TRUE' : 'FALSE'} | loaded=${receipt.routines.loadedLabels.length}/${receipt.routines.requiredLabels.length} missing=[${receipt.routines.missingLabels.join(', ')}] todayPulse=${receipt.routines.hasTodayPulse} |`,
  ];
  for (const pr of receipt.prs) {
    lines.push(`| PR #${pr.number} merged to main | ${pr.mergedToMain ? 'TRUE' : 'FALSE'} | ${pr.reason}${pr.mergeCommitSha ? ` (${pr.mergeCommitSha.slice(0, 9)})` : ''} |`);
  }
  return lines.join('\n') + '\n';
}

function fetchOpenPrFilesGraphQL(repo) {
  const [owner, name] = repo.split('/');
  const query = 'query($o:String!,$r:String!){repository(owner:$o,name:$r){pullRequests(states:OPEN,first:100){nodes{number title isDraft headRefName files(first:100){nodes{path}}}}}}';
  const data = ghJson(['api', 'graphql', '-f', `query=${query}`, '-F', `o=${owner}`, '-F', `r=${name}`]);
  const nodes = data?.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.map((n) => ({
    number: n.number,
    title: n.title,
    isDraft: n.isDraft,
    headRefName: n.headRefName,
    files: (n.files && Array.isArray(n.files.nodes)) ? n.files.nodes.map((f) => f.path) : [],
  }));
}

function collectClaimReceipt({ repo = DEFAULT_REPO, prNumbers = [], pulsePath = path.join(os.homedir(), '.local', 'state', 'thumbgate-routines', 'daily-pulse.jsonl') } = {}) {
  const rawIssues = ghJson(['api', `repos/${repo}/issues?state=open&per_page=100`]);
  const openIssues = Array.isArray(rawIssues) ? rawIssues.filter((i) => !i.pull_request).length : -1;
  const rawPrs = ghJson(['api', `repos/${repo}/pulls?state=open&per_page=100`]);
  const openPrsList = Array.isArray(rawPrs) ? rawPrs : [];
  const cq = ghJson(['api', `repos/${repo}/code-scanning/alerts?state=open&per_page=100`]);
  const dep = ghJson(['api', `repos/${repo}/dependabot/alerts?state=open&per_page=100`]);
  const sec = ghJson(['api', `repos/${repo}/secret-scanning/alerts?state=open&per_page=100`]);
  const adv = ghJson(['api', `repos/${repo}/security-advisories?per_page=100`]);
  const mainRef = ghJson(['api', `repos/${repo}/git/ref/heads/main`]);
  const mainSha = mainRef && mainRef.object && mainRef.object.sha ? mainRef.object.sha : null;
  const ciRuns = ghJson(['api', `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&per_page=5`]);
  const latestRun = (ciRuns && Array.isArray(ciRuns.workflow_runs) && ciRuns.workflow_runs[0]) || null;

  const prs = prNumbers.map((num) => {
    const p = ghJson(['api', `repos/${repo}/pulls/${num}`]);
    if (!p) return { number: num, error: 'gh_api_failed' };
    const mergeCommitSha = p.merged === true ? (p.merge_commit_sha || null) : null;
    let isAncestorOfMain = false;
    if (p.merged === true && p.base && p.base.ref === 'main' && mergeCommitSha && mainSha) {
      if (mergeCommitSha === mainSha) isAncestorOfMain = true;
      else {
        const cmp = ghJson(['api', `repos/${repo}/compare/${mergeCommitSha}...${mainSha}`]);
        isAncestorOfMain = Boolean(cmp && (cmp.status === 'ahead' || cmp.status === 'identical'));
      }
    }
    return {
      number: num,
      state: p.state,
      merged: Boolean(p.merged),
      baseRef: p.base && p.base.ref ? p.base.ref : null,
      mergeCommitSha,
      isAncestorOfMain,
    };
  });

  const launchctlRes = process.platform === 'darwin' ? runCmd('launchctl', ['list'], { timeoutMs: 5000 }) : { ok: false, stdout: '' };
  let pulseLines = [];
  if (pulsePath && fs.existsSync(pulsePath)) {
    try { pulseLines = fs.readFileSync(pulsePath, 'utf8').split('\n').filter(Boolean); } catch { /* ignore */ }
  }

  return evaluateClaimReceipt({
    repo,
    scoreboard: {
      openIssues,
      openPrs: openPrsList.length,
      readyPrs: openPrsList.filter((p) => !p.draft).length,
      draftPrs: openPrsList.filter((p) => p.draft).length,
      codeqlOpen: Array.isArray(cq) ? cq.length : -1,
      dependabotOpen: Array.isArray(dep) ? dep.length : -1,
      secretsOpen: Array.isArray(sec) ? sec.length : -1,
      advisoriesOpen: Array.isArray(adv) ? adv.filter((a) => ['published', 'triage', 'draft'].includes(a.state)).length : -1,
    },
    prs,
    mainSha,
    mainCi: latestRun ? { id: latestRun.id, sha: latestRun.head_sha, status: latestRun.status, conclusion: latestRun.conclusion } : null,
    launchctlOutput: launchctlRes.ok ? launchctlRes.stdout : '',
    pulseLines,
  });
}

async function main() {
  const args = process.argv.slice(2);
  const repoIdx = args.indexOf('--repo');
  const repo = repoIdx >= 0 && args[repoIdx + 1] ? args[repoIdx + 1] : DEFAULT_REPO;
  const asJson = args.includes('--json');

  if (args.includes('--claim-receipt')) {
    const prsIdx = args.indexOf('--prs');
    const prNumbers = prsIdx >= 0 && args[prsIdx + 1]
      ? args[prsIdx + 1].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const receipt = collectClaimReceipt({ repo, prNumbers });
    process.stdout.write(asJson ? `${JSON.stringify(receipt, null, 2)}\n` : formatClaimReceiptMarkdown(receipt));
    return;
  }

  if (args.includes('--check-collisions')) {
    const colIdx = args.indexOf('--check-collisions');
    const rawTargets = args[colIdx + 1] || '';
    const targetFiles = rawTargets.split(',').map((s) => s.trim()).filter(Boolean);
    const excIdx = args.indexOf('--exclude-pr');
    const excludePr = excIdx >= 0 && args[excIdx + 1] ? Number(args[excIdx + 1]) : null;
    const openPrs = fetchOpenPrFilesGraphQL(repo);
    if (!openPrs) {
      process.stderr.write('collision check failed closed: unable to query open PR files\n');
      process.exitCode = 1;
      return;
    }
    const result = findFileCollisions(openPrs, targetFiles, { excludePr });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (!result.hasCollisions) {
      process.stdout.write(`NO_COLLISIONS (${result.checkedFiles.length} file(s) checked against ${openPrs.length} open PRs)\n`);
    } else {
      for (const c of result.collisions) {
        const owners = c.prs.map((p) => `#${p.number}(${p.head}${p.draft ? ',draft' : ''})`).join(', ');
        process.stdout.write(`COLLISION ${c.file} -> ${owners}\n`);
      }
    }
    if (result.hasCollisions) process.exitCode = 2;
    return;
  }

  if (args.includes('--hot-files')) {
    const openPrs = fetchOpenPrFilesGraphQL(repo);
    if (!openPrs) {
      process.stderr.write('hot-files check failed: unable to query open PR files\n');
      process.exitCode = 1;
      return;
    }
    const hot = findHotFileCollisions(openPrs);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ openPrs: openPrs.length, hotFiles: hot }, null, 2)}\n`);
    } else if (!hot.length) {
      process.stdout.write('no multi-PR file collisions\n');
    } else {
      for (const h of hot.slice(0, 15)) {
        process.stdout.write(`  ${h.file} (${h.count} PRs: ${h.prs.map((p) => `#${p.number}`).join(', ')})\n`);
      }
    }
    return;
  }

  const report = evaluatePreflight(await collectLiveSnapshot({ repo, skipEntire: args.includes('--skip-entire'), skipPlists: args.includes('--skip-plists') }));
  process.stdout.write(asJson ? JSON.stringify(report, null, 2) + '\n' : formatMarkdown(report));
}

if (require.main === module) {
  main().catch((err) => { process.stderr.write(`preflight error: ${err.message}\n`); process.exit(1); });
}

module.exports = {
  auditLaunchAgentPlists, classifyIssue, classifyPullRequest, collectClaimReceipt,
  evaluateClaimReceipt, evaluatePreflight, extractSupersededTargets, findFileCollisions,
  findHotFileCollisions, formatClaimReceiptMarkdown, formatMarkdown, paginateCheckRuns,
  paginateReviewThreadCount, parseEntireFindingListOutput, selectLatestCheckRuns, summarizeChecks,
};
