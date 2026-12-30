#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const DEFAULT_REPO = 'IgorGanapolsky/ThumbGate';
const HOLD_LABELS = new Set(['do-not-merge', 'igor-review']);
const HOLD_TITLE_RE = /\b(?:do not merge|awaits live)\b|\bhold\b(?:\s*[:\-]|$)/i;
const IDLE_DRAFT_MS = 2 * 60 * 60 * 1000;
const STALE_CONFLICT_MS = 5 * 24 * 60 * 60 * 1000;
const HUNG_JOB_MS = 45 * 60 * 1000;

const PR_GRAPHQL = `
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
              oid committedDate messageBody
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

function contextTimestamp(ctx) {
  const ts = Date.parse(ctx.completedAt || ctx.startedAt || ctx.createdAt || '');
  return Number.isFinite(ts) ? ts : 0;
}

const ACTIVE_CHECK_STATUSES = new Set(['IN_PROGRESS', 'QUEUED', 'WAITING', 'PENDING', 'REQUESTED']);

function isPendingContext(ctx) {
  if (Object.prototype.hasOwnProperty.call(ctx, 'status')) return ACTIVE_CHECK_STATUSES.has(ctx.status);
  return ctx.state === 'PENDING' || ctx.state === 'EXPECTED';
}

function isNewerContext(candidate, existing) {
  if (Number.isFinite(candidate.databaseId) && Number.isFinite(existing.databaseId)) {
    return candidate.databaseId >= existing.databaseId;
  }
  const candTs = contextTimestamp(candidate);
  const prevTs = contextTimestamp(existing);
  if (candTs === 0 && isPendingContext(candidate)) return true;
  if (prevTs === 0 && isPendingContext(existing)) return false;
  return candTs >= prevTs;
}

function contextKey(ctx) {
  if (Object.prototype.hasOwnProperty.call(ctx, 'status')) {
    const wf = ctx?.checkSuite?.workflowRun?.workflow?.name || '';
    const app = ctx?.checkSuite?.app?.slug || '';
    return `check:${wf}:${app}:${ctx.name || ''}`;
  }
  return `status:${ctx.context || ''}`;
}

function normalizePr(raw) {
  const commit = raw?.commits?.nodes?.[0]?.commit || {};
  const ctxConn = commit?.statusCheckRollup?.contexts || {};
  const contexts = ctxConn.nodes || [];
  const labelConn = raw?.labels || {};
  const labels = (labelConn.nodes || []).map((l) => l.name);
  const threadConn = raw?.reviewThreads || {};
  const threads = threadConn.nodes || [];
  const truncated = Boolean(labelConn?.pageInfo?.hasNextPage || ctxConn?.pageInfo?.hasNextPage || threadConn?.pageInfo?.hasNextPage);
  const latestByKey = new Map();
  for (const ctx of contexts) {
    const name = ctx.name || ctx.context || '';
    if (!name) continue;
    const key = contextKey(ctx);
    const prev = latestByKey.get(key);
    if (!prev || isNewerContext(ctx, prev)) latestByKey.set(key, ctx);
  }
  const failed = [];
  const pending = [];
  const passed = [];
  for (const ctx of latestByKey.values()) {
    const isCheckRun = Object.prototype.hasOwnProperty.call(ctx, 'status');
    const name = ctx.name || ctx.context || '';
    if (isCheckRun) {
      if (ACTIVE_CHECK_STATUSES.has(ctx.status)) {
        pending.push({ name, startedAt: ctx.startedAt || null, isCheckRun: true });
      } else if (ctx.conclusion === 'SUCCESS') {
        passed.push(name);
      } else if (ctx.conclusion === 'SKIPPED' || ctx.conclusion === 'NEUTRAL') {
        continue;
      } else {
        failed.push(`${name}:${ctx.conclusion || 'UNKNOWN'}`);
      }
    } else if (ctx.state === 'SUCCESS') {
      passed.push(name);
    } else if (ctx.state === 'PENDING' || ctx.state === 'EXPECTED') {
      pending.push({ name, startedAt: ctx.createdAt || null, isCheckRun: false });
    } else {
      failed.push(`${name}:${ctx.state || 'ERROR'}`);
    }
  }
  return {
    number: raw.number,
    title: String(raw.title || ''),
    isDraft: Boolean(raw.isDraft),
    branch: String(raw.headRefName || ''),
    base: String(raw.baseRefName || 'main'),
    updatedAt: raw.updatedAt || null,
    mergeable: String(raw.mergeable || 'UNKNOWN'),
    mergeStateStatus: String(raw.mergeStateStatus || 'UNKNOWN'),
    reviewDecision: String(raw.reviewDecision || ''),
    labels,
    truncated,
    unresolvedThreads: threads.filter((t) => !t.isResolved).length,
    failed,
    pending,
    passed,
  };
}

function classifyPr(pr, nowMs = Date.now()) {
  const updatedMs = pr.updatedAt ? Date.parse(pr.updatedAt) : NaN;
  const idleMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
  const hasHoldLabel = pr.labels.some((l) => HOLD_LABELS.has(l));
  const hasHoldTitle = HOLD_TITLE_RE.test(pr.title);
  if (hasHoldLabel || hasHoldTitle) {
    return { bucket: 'HELD', reason: hasHoldLabel ? 'hold label set' : 'title holds merge' };
  }
  if (pr.truncated) {
    return { bucket: 'NEEDS_CHECK', reason: 'truncated labels, reviewThreads, or check contexts; paginate before acting' };
  }

  const hungJobs = pr.pending.filter((job) => {
    if (job.isCheckRun === false || job.name === 'Entire Gates' || !job.startedAt) return false;
    const started = Date.parse(job.startedAt);
    return Number.isFinite(started) && (nowMs - started) >= HUNG_JOB_MS;
  });
  if (hungJobs.length > 0) {
    return { bucket: 'HUNG_CI_RESCUE', reason: `hung job(s): ${hungJobs.map((j) => j.name).join(', ')}` };
  }

  const conflicting = pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY';
  if (conflicting && idleMs >= STALE_CONFLICT_MS) {
    return { bucket: 'STALE_5D', reason: `conflicting and idle ${Math.floor(idleMs / 86400000)}d` };
  }
  if (conflicting) {
    return { bucket: 'NEEDS_REBASE', reason: 'merge conflicts with base' };
  }

  const activePending = pr.isDraft ? pr.pending.filter((j) => j.name !== 'Entire Gates') : pr.pending;
  const fullCiGreen = pr.passed.includes('CI full suite');
  const requiredGreen = fullCiGreen || pr.passed.includes('CI suite (tests, proofs, evals)');
  if (pr.failed.length > 0 || pr.unresolvedThreads > 0) {
    const parts = [];
    if (pr.failed.length > 0) parts.push(`failed=[${pr.failed.join(', ')}]`);
    if (pr.unresolvedThreads > 0) parts.push(`threads=${pr.unresolvedThreads}`);
    return { bucket: 'NEEDS_FIX', reason: parts.join(' ') };
  }
  if (activePending.length > 0) {
    return { bucket: 'CI_RUNNING', reason: `waiting on ${activePending.map((j) => j.name).join(', ')}` };
  }
  const reviewBlocked = pr.reviewDecision === 'REVIEW_REQUIRED'
    || pr.reviewDecision === 'CHANGES_REQUESTED'
    || pr.mergeStateStatus === 'BLOCKED';
  if (reviewBlocked) {
    return { bucket: 'REVIEW_BLOCKED', reason: `reviewDecision=${pr.reviewDecision || 'NONE'} mergeStateStatus=${pr.mergeStateStatus}` };
  }
  if (!pr.isDraft && pr.mergeable === 'MERGEABLE' && fullCiGreen) {
    return { bucket: 'MERGE_READY', reason: 'CI full suite green, 0 threads, mergeable' };
  }
  if (pr.isDraft && pr.mergeable === 'MERGEABLE' && fullCiGreen && idleMs >= IDLE_DRAFT_MS) {
    return { bucket: 'GREEN_IDLE_DRAFT', reason: `green draft idle ${Math.floor(idleMs / 3600000)}h` };
  }
  if (pr.isDraft && requiredGreen) {
    return { bucket: 'ACTIVE_DRAFT', reason: 'recent draft or waiting on full suite' };
  }
  return { bucket: 'NEEDS_CHECK', reason: `mergeable=${pr.mergeable} fullCi=${fullCiGreen}` };
}

function triagePrs(rawPrs, { nowMs = Date.now(), openCodeql = [], codeqlStatus = 'ok', codeqlError = null } = {}) {
  const items = rawPrs.map((raw) => {
    const pr = raw.commits ? normalizePr(raw) : raw;
    const { bucket, reason } = classifyPr(pr, nowMs);
    return { number: pr.number, bucket, reason, branch: pr.branch, base: pr.base, isDraft: pr.isDraft, title: pr.title };
  });
  const counts = {};
  for (const item of items) counts[item.bucket] = (counts[item.bucket] || 0) + 1;
  return {
    checkedAt: new Date(nowMs).toISOString(),
    totalOpenPrs: items.length,
    codeqlStatus,
    codeqlError,
    openCodeqlCount: codeqlStatus === 'ok' ? openCodeql.length : null,
    openCodeql: codeqlStatus === 'ok' ? openCodeql : [],
    counts,
    items,
  };
}

function fetchLive(repo) {
  const [owner, name] = repo.split('/');
  const rawPrs = [];
  let cursor = null;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${PR_GRAPHQL}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const prOut = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const conn = JSON.parse(prOut)?.data?.repository?.pullRequests;
    rawPrs.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  let openCodeql = [];
  let codeqlStatus = 'ok';
  let codeqlError = null;
  try {
    const cqOut = execFileSync('gh', ['api', '--paginate', '--slurp', `repos/${repo}/code-scanning/alerts?state=open&per_page=100`], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const cqPages = JSON.parse(cqOut);
    const cqAlerts = Array.isArray(cqPages) ? cqPages.flat() : [];
    openCodeql = cqAlerts.map((a) => ({
      number: a.number,
      rule: a.rule?.id || '',
      severity: a.rule?.security_severity_level || a.rule?.severity || '',
      path: a.most_recent_instance?.location?.path || '',
      line: a.most_recent_instance?.location?.start_line || 0,
    }));
  } catch (err) {
    codeqlStatus = 'unavailable';
    codeqlError = String(err?.stderr || err?.message || 'code-scanning lookup failed').trim().slice(0, 160);
  }
  return { rawPrs, openCodeql, codeqlStatus, codeqlError };
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function formatMarkdown(report) {
  const cqLabel = report.codeqlStatus === 'ok'
    ? String(report.openCodeqlCount)
    : `UNAVAILABLE (${report.codeqlError || 'lookup failed'})`;
  const lines = [
    `PR Drain Triage (${report.checkedAt}) — OpenPRs=${report.totalOpenPrs} | OpenCodeQL=${cqLabel}`,
    '',
    '| Bucket | Count |',
    '|---|---|',
  ];
  for (const [bucket, count] of Object.entries(report.counts).sort()) {
    lines.push(`| ${bucket} | ${count} |`);
  }
  const actionable = report.items.filter((i) => ['MERGE_READY', 'GREEN_IDLE_DRAFT', 'HUNG_CI_RESCUE', 'STALE_5D'].includes(i.bucket));
  if (actionable.length > 0) {
    lines.push('', '| PR | Bucket | Reason | Title |', '|---|---|---|---|');
    for (const i of actionable) {
      lines.push(`| #${i.number} | ${i.bucket} | ${escapeMdCell(i.reason)} | ${escapeMdCell(i.title.slice(0, 70))} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  let repo = DEFAULT_REPO;
  let json = false;
  let fixture = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') json = true;
    else if (argv[i] === '--repo' && argv[i + 1]) repo = argv[++i];
    else if (argv[i] === '--fixture' && argv[i + 1]) fixture = argv[++i];
  }
  const source = fixture ? JSON.parse(fs.readFileSync(fixture, 'utf8')) : fetchLive(repo);
  const report = triagePrs(source.rawPrs || [], {
    openCodeql: source.openCodeql || [],
    codeqlStatus: source.codeqlStatus || 'ok',
    codeqlError: source.codeqlError || null,
  });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdown(report));
  return report.codeqlStatus === 'ok' ? 0 : 1;
}

if (require.main === module) process.exit(main());

module.exports = { normalizePr, classifyPr, triagePrs, formatMarkdown, main };
