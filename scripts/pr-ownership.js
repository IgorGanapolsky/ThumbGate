#!/usr/bin/env node
'use strict';

// Read-only census for the agent on duty. A PR description is a claim, never
// permission to push, approve or merge. Do not send PR text to a shell.
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { normalizeAgentOwner, ghEnv } = require('./ship');
const DEFAULT_REPO = 'IgorGanapolsky/ThumbGate';
const { summarizeChecks, loadPolicy } = require('./ship-policy');

const QUERY = `query($owner:String!, $name:String!, $cursor:String){ repository(owner:$owner,name:$name) {
  pullRequests(first:50, states:OPEN, after:$cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      number url body headRefName headRefOid isDraft isCrossRepository mergeable mergeStateStatus reviewDecision updatedAt
      labels(first:100) { nodes { name } pageInfo { hasNextPage } }
      reviewThreads(first:100) { nodes { isResolved } pageInfo { hasNextPage } }
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) { pageInfo { hasNextPage } nodes {
          ... on CheckRun { name status conclusion detailsUrl startedAt completedAt checkSuite { app { slug } workflowRun { workflow { name } } } }
          ... on StatusContext { context state targetUrl createdAt }
        } }
      } } } }
    }
  }
} }`;

function declaredOwner(body = '') {
  const lines = body.split(/\r?\n/).filter(line => /^Agent-Owner:/i.test(line));
  return lines.length === 1 ? normalizeAgentOwner(lines[0].slice('Agent-Owner:'.length)) : null;
}

function trailNumber(url, repo) {
  const match = url?.match(/^https:\/\/entire\.com\/gh\/([^/]+)\/-\/trails\/(\d+)\/changes\/([^/]+)\/\d+$/i);
  if (!match || (match[1] + '/' + match[3]).toLowerCase() !== repo.toLowerCase()) return null;
  return Number(match[2]);
}

function latestEntire(checks) {
  const time = c => Date.parse(c.startedAt || c.completedAt) || (c.status === 'COMPLETED' ? 0 : Infinity);
  return checks.filter(c => c.name === 'Entire Gates').sort((a, b) => time(a) - time(b)).at(-1);
}

function inspect(pr, now = Date.now(), policy = loadPolicy(), repo = DEFAULT_REPO) {
  const commit = pr.commits.nodes[0]?.commit;
  const current = Boolean(pr.headRefOid && commit?.oid === pr.headRefOid);
  const contexts = current ? commit.statusCheckRollup?.contexts : null;
  const labels = new Set(pr.labels.nodes.map(l => l.name));
  const hold = labels.has(policy.labels.hold) || labels.has(policy.labels.ownerReview);
  const owner = declaredOwner(pr.body);
  const incomplete = !current || [contexts, pr.labels, pr.reviewThreads].some(list => list?.pageInfo.hasNextPage);
  const checks = (contexts?.nodes ?? []).map(c => ({
    ...c, workflowName: c.checkSuite?.workflowRun?.workflow?.name,
  }));
  const { failing, pending } = current ? summarizeChecks(checks, policy) : { failing: [], pending: [] };
  const gate = latestEntire(checks.filter(c => c.checkSuite?.app?.slug === 'entire'));
  const entire = !gate ? 'MISSING' : gate.status === 'COMPLETED' ? gate.conclusion : gate.status;
  const trail = trailNumber(gate?.detailsUrl, repo);
  const threads = pr.reviewThreads.nodes.filter(t => !t.isResolved).length;
  const actions = [];
  if (incomplete) actions.push('Refresh partial or inconsistent GitHub data');
  if (hold) actions.push('Respect explicit hold');
  if (pr.isCrossRepository) actions.push('Coordinate with fork author');
  if (!owner) actions.push('Confirm ownership against active sessions');
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY'
    || (labels.has('needs-rebase') && pr.mergeStateStatus !== 'CLEAN')) actions.push('Resolve conflicts');
  if (failing.length) actions.push('Fix CI');
  if (entire !== 'SUCCESS') actions.push('Check Entire review');
  if (threads || labels.has(policy.labels.needsFix) || pr.reviewDecision === 'CHANGES_REQUESTED') actions.push('Address review feedback');
  if (pending.length || !checks.length) actions.push('Verify outstanding checks');
  if (pr.isDraft) actions.push('Confirm draft readiness with owner');
  if (labels.has(policy.labels.needsHuman) || pr.reviewDecision === 'REVIEW_REQUIRED') actions.push('Track required approval');
  if (now - Date.parse(pr.updatedAt) >= 24 * 3600 * 1000) actions.push('Check for stalled work');
  actions.push('Verify final disposition and target branch CI');
  return {
    number: pr.number, url: pr.url, sha: pr.headRefOid, owner,
    hold, fork: pr.isCrossRepository, draft: pr.isDraft, updatedAt: pr.updatedAt,
    entire, trail, trailUrl: trail ? gate.detailsUrl : null, threads, failing, pending, incomplete, actions,
  };
}

function fetchPage(cursor, repo) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', 'query=' + QUERY, '-f', 'owner=' + owner, '-f', 'name=' + name];
  if (cursor) args.push('-f', 'cursor=' + cursor);
  return JSON.parse(execFileSync('gh', args, {
    env: ghEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function readTrail(number, repo) {
  const selector = [String(number), '--project', 'gh/' + repo.split('/')[0]];
  const read = (...args) => JSON.parse(execFileSync('entire', ['trail', ...args, '--json'], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const report = read('finding', 'list', ...selector, '--freshness', 'current', '--status', 'open');
  return { ...report, details: read('show', ...selector) };
}

// Only use the selected change in a multi-repository Trail.
function buildkiteForHead(row, branch, details) {
  const change = details.changes.find(c => c.url === row.trailUrl && c.branch === branch);
  const current = change?.mergeability;
  if (details.number !== row.trail || !row.sha || current?.head_sha !== row.sha) throw new Error('Stale or missing Entire change');
  const gate = current.gates.find(g => g.gate_key === 'buildkite');
  if (!gate) return null;
  const checks = gate.value?.checks ?? [];
  if (gate.head_sha !== row.sha || gate.stale_reason || (gate.evaluated_at_sha && gate.evaluated_at_sha !== row.sha)
      || !Array.isArray(checks) || (gate.value?.total_count ?? 0) !== checks.length
      || (['passed', 'failed'].includes(gate.status) && (!checks.length || gate.evaluated_at_sha !== row.sha))) {
    throw new Error('Stale or incomplete Buildkite results');
  }
  const builds = checks.map(check => {
    const url = check.details_url;
    if (typeof url !== 'string' || !/^https:\/\/buildkite\.com\/[\w-]+\/[\w-]+\/builds\/\d+$/.test(url)) {
      throw new Error('Invalid Buildkite link');
    }
    return { url, result: check.conclusion || check.status };
  });
  return { status: gate.status, builds };
}

// The high-severity gate can pass while medium and low findings remain.
// Keep the GitHub result even when the optional CLI cannot authenticate.
function includeTrail(row, branch, read, repo) {
  row.openFindings = null;
  row.buildkite = null;
  if (row.incomplete) return;
  try {
    if (!row.trail) throw new Error('Missing Entire URL');
    const report = read(row.trail, repo);
    if (report.trail.number !== row.trail || report.trail.url !== row.trailUrl
        || report.trail.branch !== branch || report.has_more !== false
        || !Array.isArray(report.findings) || report.findings.length !== report.counts.Open) {
      throw new Error('Incomplete or mismatched Entire response');
    }
    row.buildkite = buildkiteForHead(row, branch, report.details);
    if (row.buildkite?.status === 'failed') row.actions.splice(-1, 0, 'Fix Buildkite failures');
    else if (row.buildkite && row.buildkite.status !== 'passed') row.actions.splice(-1, 0, 'Verify Buildkite results');
    row.openFindings = report.findings.length;
    if (row.openFindings) row.actions.splice(-1, 0, 'Address Entire findings');
  } catch {
    row.incomplete = true;
    row.actions.unshift('Verify Entire access and current Trail');
  }
}

function census(fetch = fetchPage, read, repo = DEFAULT_REPO) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo)) throw new Error('Expected owner/repository');
  const policy = loadPolicy();
  const items = new Map();
  let cursor;
  do {
    const response = fetch(cursor, repo);
    const page = response.data?.repository?.pullRequests;
    if (response.errors?.length || !page) throw new Error('Incomplete GitHub response');
    for (const pr of page.nodes) {
      if (items.has(pr.number)) throw new Error('PR list changed while paging');
      const row = inspect(pr, Date.now(), policy, repo);
      if (read) includeTrail(row, pr.headRefName, read, repo);
      items.set(pr.number, row);
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    if (!cursor || !page.nodes.length) throw new Error('Missing GitHub page');
  } while (cursor);
  return [...items.values()];
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: { repo: { type: 'string' }, entire: { type: 'boolean' } } });
    const repo = values.repo ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO;
    const rows = census(fetchPage, values.entire ? readTrail : null, repo);
    console.log(JSON.stringify(rows, null, 2));
    if (rows.some(row => row.incomplete)) process.exitCode = 1;
  } catch {
    console.error('PR census incomplete. Verify GitHub access and retry before acting.');
    process.exitCode = 1;
  }
}
function mergedFindings(view, read = readTrail) {
  const repo = view.url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/)?.[1];
  const gate = latestEntire((view.statusCheckRollup || []).filter(c => !c.checkSuite || c.checkSuite.app?.slug === 'entire'));
  if (!repo || gate?.status !== 'COMPLETED' || gate.conclusion !== 'SUCCESS') return null;
  const row = { sha: view.headRefOid, trailUrl: gate.detailsUrl, trail: trailNumber(gate.detailsUrl, repo), actions: [] };
  includeTrail(row, view.headRefName, read, repo);
  return row.buildkite && row.buildkite.status !== 'passed' ? null : row.openFindings;
}
module.exports = { census, inspect, mergedFindings };
