#!/usr/bin/env node
'use strict';

/**
 * Ship policy evaluator: the free stand-in for Claude Approvals.
 *
 * Reads config/ship-policy.json and decides, for one pull request, whether it
 * may merge without a human (verdict "auto"), must wait for Igor ("human"), or
 * is held ("hold"). It also writes the deterministic review comment, picks the
 * tests the ship gate runs, and summarises check state for the merge step.
 *
 * The ship-gate workflow always runs this file from main, never from the PR.
 *
 * CLI:
 *   node scripts/ship-policy.js evaluate --pr 123 [--repo o/r] [--review-out f] [--json]
 *   node scripts/ship-policy.js select-tests --files a.js,b.js
 *   node scripts/ship-policy.js checks --pr 123 [--repo o/r]
 *   node scripts/ship-policy.js pre-merge-check (--pr 123 [--repo o/r] | --stdin) [--head-sha sha] [--require-owner-approval] [--policy f]
 *     Prints JSON { ok, action, reason, openThreads } to stdout. Invalid flags exit 2;
 *     runtime/JSON/GraphQL errors exit 0 with action "error" so callers inspect .ok/.action.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DEFAULT_POLICY_PATH = path.join(ROOT, 'config', 'ship-policy.json');
const REVIEW_MARKER = '<!-- ship-gate-review -->';

function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return JSON.parse(fs.readFileSync(policyPath, 'utf8'));
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches zero or more directories; a bare "**" matches anything.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function matchesAny(filePath, globs = []) {
  return globs.some((glob) => globToRegExp(glob).test(filePath));
}

function addedLines(patch = '') {
  const lines = [];
  let newLine = 0;
  for (const raw of String(patch).split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      lines.push({ line: newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (!raw.startsWith('-')) {
      newLine += 1;
    }
  }
  return lines;
}

function scanFiles(files = [], policy) {
  const findings = [];
  const patterns = (policy.riskyPatterns || []).map((p) => ({ ...p, re: new RegExp(p.regex) }));
  for (const file of files) {
    if (matchesAny(file.filename, policy.scanExcludePaths || [])) continue;
    for (const { line, text } of addedLines(file.patch)) {
      for (const pattern of patterns) {
        if (pattern.re.test(text)) {
          findings.push({
            id: pattern.id,
            severity: pattern.severity,
            file: file.filename,
            line,
            message: pattern.message,
          });
        }
      }
    }
  }
  return findings;
}

const INTEGRATION_NAME = /(e2e|integration|journey|smoke|conformance|proof)/i;

/** The policy's evidence block, made safe: only the exact string `enforce` enables a hold; never throws. */
function normalizeEvidencePolicy(policy) {
  const ev = policy && typeof policy === 'object' && policy.evidence && typeof policy.evidence === 'object' ? policy.evidence : {};
  const paths = Array.isArray(ev.contractPaths) ? ev.contractPaths.filter((p) => typeof p === 'string') : [];
  return { mode: ev.mode === 'enforce' ? 'enforce' : 'observe', contractPaths: paths };
}

/** Backticked, comma-joined, at most 5 then " and N more"; "none" when empty. */
function fileList(files = []) {
  if (!files.length) return 'none';
  const shown = files.slice(0, 5).map((f) => `\`${f}\``).join(', ');
  return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown;
}

/**
 * How deep the evidence behind a change goes, from the names of the tests chosen for it (not the always-run baseline),
 * and whether a contract surface moved. Observe mode only reports; enforce lets evaluatePr send a thin-evidence
 * contract change to a person. A failure is null in observe and a fail-closed value in enforce.
 */
function evidenceFor(allFiles = [], selected = [], policy = loadPolicy(), options = {}) {
  const { mode, contractPaths } = normalizeEvidencePolicy(policy);
  try {
    const exists = options.exists || ((p) => fs.existsSync(path.join(ROOT, p)));
    const fast = new Set((policy && policy.fastTests) || []);
    const baseline = selected.filter((t) => fast.has(t));
    // A test counts only if it already exists on the checked-out base, so a PR cannot add an empty test to raise its own depth.
    const chosen = selected.filter((t) => !fast.has(t) && exists(t));
    const integration = chosen.filter((t) => INTEGRATION_NAME.test(path.basename(t)));
    const unit = chosen.filter((t) => !integration.includes(t));
    const contract = allFiles.filter((f) => matchesAny(f, contractPaths));
    const depth = integration.length ? 'integration' : (unit.length ? 'unit' : 'none');
    return { depth, contract, chosen, baseline, unit, integration, wouldHold: contract.length > 0 && depth !== 'integration', mode };
  } catch {
    if (mode !== 'enforce') return null;
    return { error: true, wouldHold: true, mode, depth: 'unknown', contract: [], chosen: [], baseline: [], unit: [], integration: [] };
  }
}

function evaluatePr(pr = {}, files = [], policy = loadPolicy(), extras = {}) {
  const reasons = [];
  const warnings = [];
  const labels = new Set((pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
  const author = pr.author || '';
  const headRef = pr.headRef || '';
  const isDependabot = author === 'dependabot[bot]' || headRef.startsWith('dependabot/');
  const auto = policy.autoMerge || {};
  const names = files.map((f) => f.filename);
  const changedLines = files.reduce((sum, f) => sum + (f.additions || 0) + (f.deletions || 0), 0);
  const findings = scanFiles(files, policy);

  if (pr.isDraft) {
    return { verdict: 'hold', reasons: ['Draft PR. Mark it ready when local tests pass.'], warnings, findings, changedLines, files: names };
  }
  if (labels.has(policy.labels.hold)) {
    return { verdict: 'hold', reasons: [`Labelled \`${policy.labels.hold}\`.`], warnings, findings, changedLines, files: names };
  }

  // needs-igor is the gate's own label and is recomputed every run; igor-review
  // is Igor's and the gate never removes it.
  if (policy.labels.ownerReview && labels.has(policy.labels.ownerReview)) {
    reasons.push(`Labelled \`${policy.labels.ownerReview}\` (Igor asked to review it).`);
  }
  if (!auto.enabled) reasons.push('Auto-merge is switched off in config/ship-policy.json.');
  if (pr.base && pr.base !== policy.base) reasons.push(`Targets \`${pr.base}\`, not \`${policy.base}\`.`);
  const trustedFork = ((auto.trustedForkAuthors && auto.trustedForkAuthors.authors) || []).includes(author);
  if (pr.isCrossRepository && !trustedFork) reasons.push('Opened from a fork.');
  if (!(auto.allowedAuthors || []).includes(author)) reasons.push(`Author \`${author || 'unknown'}\` is not on the auto-merge list.`);
  const prefixOk = (auto.allowedBranchPrefixes || []).some((p) => headRef.startsWith(p)) || labels.has(policy.labels.optIn);
  if (!prefixOk) reasons.push(`Branch \`${headRef}\` has no routine prefix and no \`${policy.labels.optIn}\` label.`);

  if (isDependabot) {
    const outside = names.filter((n) => !matchesAny(n, policy.dependabotAllowedPaths || []));
    if (outside.length) reasons.push(`Dependabot touched files outside manifests: ${outside.map((n) => `\`${n}\``).join(', ')}.`);
  } else {
    const sensitive = names.filter((n) => matchesAny(n, policy.humanReviewPaths || []));
    if (sensitive.length) reasons.push(`Touches paths Igor reviews: ${sensitive.map((n) => `\`${n}\``).join(', ')}.`);
    // A PR that only changes copy (pages, docs) or tests gets the larger copy-only size limits, so a
    // sweep across many pages is not held for Igor on size alone. Legal pages never count as copy.
    const copyOnly = policy.copyOnly || {};
    const isCopyOnly = names.length > 0 && Array.isArray(copyOnly.paths) && names.every((n) => matchesAny(n, copyOnly.paths)
      && !matchesAny(n, copyOnly.excludePaths || []));
    const maxLines = isCopyOnly && copyOnly.maxChangedLines ? copyOnly.maxChangedLines : auto.maxChangedLines;
    const maxFiles = isCopyOnly && copyOnly.maxFiles ? copyOnly.maxFiles : auto.maxFiles;
    const limitKind = maxLines === auto.maxChangedLines && maxFiles === auto.maxFiles ? 'routine' : 'copy-only';
    if (limitKind === 'copy-only' && (changedLines > auto.maxChangedLines || names.length > auto.maxFiles)) {
      warnings.push('Copy and tests only, so the copy-only size limits apply instead of the routine ones.');
    }
    if (changedLines > maxLines) reasons.push(`${changedLines} changed lines (${limitKind} limit ${maxLines}).`);
    if (names.length > maxFiles) reasons.push(`${names.length} files (${limitKind} limit ${maxFiles}).`);
  }

  // Evidence depth (enforce only). A normal reason, pushed before the verdict, so an owner approval of the head overrides it.
  const evidence = extras.evidence;
  if (evidence && evidence.mode === 'enforce' && evidence.wouldHold) {
    reasons.push(evidence.error
      ? 'Evidence depth could not be computed.'
      : `Contract surface touched with only ${evidence.depth} evidence: ${fileList(evidence.contract)}.`);
  }

  const deletedTests = files.filter((f) => f.status === 'removed' && matchesAny(f.filename, policy.testPaths || []));
  if (deletedTests.length) reasons.push(`Deletes tests: ${deletedTests.map((f) => `\`${f.filename}\``).join(', ')}.`);

  for (const f of findings.filter((x) => x.severity === 'block')) {
    reasons.push(`${f.message} (\`${f.file}:${f.line}\`)`);
  }
  for (const f of findings.filter((x) => x.severity !== 'block')) {
    warnings.push(`${f.message} (\`${f.file}:${f.line}\`)`);
  }

  const codeChanged = names.some((n) => matchesAny(n, policy.codePaths || []));
  const testsChanged = names.some((n) => matchesAny(n, policy.testPaths || []));
  if (codeChanged && !testsChanged && !isDependabot) {
    warnings.push('Code changed but no test changed. Say in the PR body why no test is needed.');
  }

  const hardBlock = findings.some((x) => x.severity === 'block');
  let verdict = reasons.length ? 'human' : 'auto';
  if (verdict === 'human' && pr.ownerApprovedHead && !hardBlock) {
    verdict = 'auto';
    warnings.unshift('Igor approved this exact commit, so it merges despite the reasons above.');
  }

  return {
    verdict,
    reasons,
    warnings,
    findings,
    changedLines,
    files: names,
  };
}

function selectTests(changed = [], policy = loadPolicy(), options = {}) {
  const exists = options.exists || ((p) => fs.existsSync(path.join(ROOT, p)));
  const listTests = options.listTests || (() => fs.readdirSync(path.join(ROOT, 'tests')).filter((n) => n.endsWith('.test.js')));
  const selected = new Set((policy.fastTests || []).filter(exists));
  const testNames = listTests();
  const cache = new Map();
  const readTest = options.readTest || ((name) => {
    if (!cache.has(name)) {
      try { cache.set(name, fs.readFileSync(path.join(ROOT, 'tests', name), 'utf8')); } catch { cache.set(name, ''); }
    }
    return cache.get(name);
  });
  const referenced = new Set();

  for (const file of changed) {
    // Changed tests are taken as-is: a test the PR adds is not on main yet, and
    // the test job runs against the PR head where it does exist.
    if (/^tests\/.*\.test\.js$/.test(file)) {
      selected.add(file);
      continue;
    }
    const base = path.basename(file).replace(/\.(c|m)?js$|\.json$|\.html$/, '');
    if (!base || base === file) continue;
    for (const name of testNames) {
      const stem = name.replace(/\.test\.js$/, '');
      if (stem === base || stem.startsWith(`${base}-`)) selected.add(`tests/${name}`);
    }
    // Tests that load or read the changed file by path, e.g.
    // require('../scripts/foo') or path.join(..., 'config', 'foo.json').
    const dir = path.dirname(file);
    const needles = [`${dir}/${base}`, `'${dir.split('/').pop()}', '${path.basename(file)}'`];
    for (const name of testNames) {
      const body = readTest(name);
      if (needles.some((n) => body.includes(n))) referenced.add(`tests/${name}`);
    }
  }
  // Direct matches first, then tests that only reference the file.
  for (const t of referenced) selected.add(t);

  const list = [...selected];
  return list.slice(0, policy.maxSelectedTests || list.length);
}

function summarizeChecks(checks = [], policy = loadPolicy()) {
  const optional = new Set(policy.optionalChecks || []);
  const self = new Set(policy.selfChecks || []);
  const failing = [];
  const pending = [];
  // A re-run (or a run cancelled by a newer one) leaves several entries with
  // the same name on one commit. Only the newest of each name counts.
  const newest = new Map();
  for (const check of checks) {
    const name = check.name || check.context || '';
    const at = Date.parse(check.startedAt || check.completedAt || '') || 0;
    const prev = newest.get(name);
    if (!prev || at >= prev.at) newest.set(name, { check, at });
  }
  for (const { check } of newest.values()) {
    const name = check.name || check.context || '';
    if (!name || optional.has(name) || self.has(name)) continue;
    const status = String(check.status || '').toUpperCase();
    const conclusion = String(check.conclusion || check.state || '').toUpperCase();
    if (status && status !== 'COMPLETED') {
      pending.push(name);
    } else if (['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS'].includes(conclusion)) {
      pending.push(name);
    } else if (!['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(conclusion)) {
      failing.push(name);
    }
  }
  // A check the policy expects but GitHub has not reported yet (disabled
  // workflow, outage, deleted YAML) is pending, never green.
  // Only a check run counts for an expected check. A commit status with the
  // same name is a forgery route (anyone with a token can post one), so it fails.
  const expected = new Set(policy.expectedChecks || []);
  const seen = new Set();
  const workflows = policy.expectedCheckWorkflows || {};
  const fail = (name) => {
    if (!failing.includes(name)) failing.push(name);
    const i = pending.indexOf(name);
    if (i >= 0) pending.splice(i, 1);
  };
  for (const check of checks) {
    const name = check.name || check.context || '';
    if (!expected.has(name)) continue;
    seen.add(name);
    // Must be a check run from the named workflow: a commit status, or a
    // same-named job in another workflow, fails instead of standing in for it.
    if (check.context && !check.name) fail(name);
    else if (workflows[name] && check.workflowName !== workflows[name]) fail(name);
  }
  for (const name of expected) {
    const entry = newest.get(name);
    if (!entry || failing.includes(name)) continue;
    const conclusion = String(entry.check.conclusion || '').toUpperCase();
    const status = String(entry.check.status || '').toUpperCase();
    // Skipped or neutral is not a pass for an expected check.
    if (status === 'COMPLETED' && conclusion !== 'SUCCESS') fail(name);
  }
  for (const name of expected) {
    if (!seen.has(name)) pending.push(name);
  }
  const state = failing.length ? 'red' : pending.length ? 'pending' : 'green';
  return { state, failing, pending };
}

function renderReview(result, tests = [], evidence = null) {
  const head = {
    auto: '**Ship gate: routine.** This PR will merge on its own once every check is green and no review thread is open.',
    human: '**Ship gate: needs Igor.** This PR will not merge on its own.',
    hold: '**Ship gate: on hold.**',
  }[result.verdict];
  const lines = [REVIEW_MARKER, head, ''];
  if (result.reasons.length) {
    lines.push('Why:', ...result.reasons.map((r) => `- ${r}`), '');
  }
  if (result.warnings.length) {
    lines.push('Review notes:', ...result.warnings.map((w) => `- ${w}`), '');
  }
  lines.push(`${result.files.length} files, ${result.changedLines} changed lines.`);
  if (tests.length) lines.push(`Tests run by the gate: ${tests.map((t) => `\`${t}\``).join(', ')}.`);
  if (evidence && evidence.error) {
    lines.push('Evidence depth: could not be computed.');
  } else if (evidence) {
    const hold = evidence.mode === 'observe' && evidence.wouldHold ? ' Would be sent to a person in enforce mode.' : '';
    lines.push(`Evidence depth: ${evidence.depth} (by test file name): ${evidence.chosen.length} chosen tests, ${evidence.baseline.length} baseline. Contract surface: ${fileList(evidence.contract)}.${hold}`);
  }
  lines.push('', '_Policy: `config/ship-policy.json` (read from main). Add `do-not-merge` to stop a merge or `igor-review` to require you. Approving the head commit, resolving a thread or pushing re-runs the gate._');
  return lines.join('\n');
}

function gh(args) {
  const res = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

function fetchPr(prNumber, repo, policy) {
  const pr = JSON.parse(gh(['api', `repos/${repo}/pulls/${prNumber}`]));
  const pages = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files?per_page=100`])).flat();
  const reviews = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`])).flat();
  const owner = (policy.owner || 'IgorGanapolsky').toLowerCase();
  const ownerApprovedHead = reviews.some((r) => String(r.user && r.user.login).toLowerCase() === owner
    && r.state === 'APPROVED' && r.commit_id === (pr.head && pr.head.sha));
  return {
    pr: {
      number: pr.number,
      author: pr.user && pr.user.login,
      headRef: pr.head && pr.head.ref,
      headSha: pr.head && pr.head.sha,
      base: pr.base && pr.base.ref,
      isDraft: Boolean(pr.draft),
      isCrossRepository: Boolean(pr.head && pr.head.repo && pr.base && pr.head.repo.full_name !== pr.base.repo.full_name),
      labels: (pr.labels || []).map((l) => l.name),
      ownerApprovedHead,
    },
    files: pages,
  };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(argv[i]);
  }
  return out;
}

function writeGithubOutput(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  const body = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${body}\n`);
}

const MAX_THREAD_PAGES = 20;
const PRE_MERGE_QUERY = `query($owner:String!,$name:String!,$n:Int!,$threadCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$n){
      state isDraft baseRefName headRefOid
      labels(first:100){nodes{name} pageInfo{hasNextPage}}
      latestOpinionatedReviews(last:100){nodes{state author{login} commit{oid}} pageInfo{hasPreviousPage}}
      reviewThreads(first:100,after:$threadCursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}
    }
  }
}`;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeReason(text, maxLen = 500) {
  return String(text == null ? '' : text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/:(?=:)/g, ': ')
    .trim()
    .slice(0, maxLen);
}

function readConnection(conn, { requireHasNext = false, requireHasPrevious = false } = {}) {
  if (Array.isArray(conn)) {
    return { nodes: conn, hasNextPage: false, hasPreviousPage: false };
  }
  if (!isPlainObject(conn) || !Array.isArray(conn.nodes) || !isPlainObject(conn.pageInfo)) {
    return null;
  }
  const { hasNextPage, hasPreviousPage } = conn.pageInfo;
  if (requireHasNext && typeof hasNextPage !== 'boolean') return null;
  if (hasNextPage !== undefined && typeof hasNextPage !== 'boolean') return null;
  if (requireHasPrevious && typeof hasPreviousPage !== 'boolean') return null;
  if (hasPreviousPage !== undefined && typeof hasPreviousPage !== 'boolean') return null;
  return {
    nodes: conn.nodes,
    hasNextPage: Boolean(hasNextPage),
    hasPreviousPage: Boolean(hasPreviousPage),
  };
}

function unwrapPullRequest(raw) {
  if (!isPlainObject(raw)) return { error: 'Malformed pull request state payload.' };
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    return { error: 'GraphQL response contained errors.' };
  }
  if ('data' in raw) {
    const pr = raw.data && raw.data.repository && raw.data.repository.pullRequest;
    if (!isPlainObject(pr)) return { error: 'Malformed pull request state payload.' };
    return { pr };
  }
  return { pr: raw };
}

function preMergeResult(ok, action, reason, openThreads) {
  return { ok, action, reason: sanitizeReason(reason), openThreads };
}

function evaluatePreMerge(raw, options = {}) {
  const policy = options.policy === undefined ? loadPolicy() : options.policy;
  if (!isPlainObject(policy)) {
    return preMergeResult(false, 'error', 'Malformed ship policy.', null);
  }
  const requireOwnerApproval = Boolean(options.requireOwnerApproval);
  if (options.expectedHeadSha !== undefined
    && (typeof options.expectedHeadSha !== 'string' || !options.expectedHeadSha.trim())) {
    return preMergeResult(false, 'error', 'Invalid expectedHeadSha option.', null);
  }
  const expectedHeadSha = options.expectedHeadSha ? options.expectedHeadSha.trim() : '';

  const unwrapped = unwrapPullRequest(raw);
  if (unwrapped.error) return preMergeResult(false, 'error', unwrapped.error, null);
  const { pr } = unwrapped;

  if (!['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)
    || typeof pr.isDraft !== 'boolean'
    || typeof pr.baseRefName !== 'string' || !pr.baseRefName
    || typeof pr.headRefOid !== 'string' || !pr.headRefOid) {
    return preMergeResult(false, 'error', 'Malformed pull request state payload.', null);
  }
  if (pr.state !== 'OPEN') {
    return preMergeResult(false, 'skip', `PR state is ${pr.state}, not OPEN.`, 0);
  }
  if (pr.isDraft) {
    return preMergeResult(false, 'skip', 'PR is a draft.', 0);
  }
  const expectedBase = policy.base || 'main';
  if (pr.baseRefName !== expectedBase) {
    return preMergeResult(false, 'skip', `PR targets ${pr.baseRefName}, not ${expectedBase}.`, 0);
  }

  const labelsConn = readConnection(pr.labels, { requireHasNext: true });
  if (!labelsConn || labelsConn.hasNextPage) {
    return preMergeResult(false, 'error', 'Could not read full label list.', null);
  }
  const labelSet = new Set();
  for (const entry of labelsConn.nodes) {
    if (typeof entry === 'string' && entry) {
      labelSet.add(entry.toLowerCase());
    } else if (isPlainObject(entry) && typeof entry.name === 'string' && entry.name) {
      labelSet.add(entry.name.toLowerCase());
    } else {
      return preMergeResult(false, 'error', 'Could not read full label list.', null);
    }
  }

  const holdLabel = (policy.labels && typeof policy.labels.hold === 'string' && policy.labels.hold)
    ? policy.labels.hold.toLowerCase()
    : 'do-not-merge';
  if (labelSet.has(holdLabel)) {
    return preMergeResult(false, 'skip', `Labelled ${holdLabel}.`, 0);
  }
  if (expectedHeadSha && pr.headRefOid !== expectedHeadSha) {
    return preMergeResult(false, 'skip', `Head commit moved from ${expectedHeadSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}.`, 0);
  }

  const reviewsConn = readConnection(pr.latestOpinionatedReviews, { requireHasPrevious: true });
  if (!reviewsConn) {
    return preMergeResult(false, 'error', 'Could not read latest opinionated reviews.', null);
  }
  const owner = (policy.owner || 'IgorGanapolsky').toLowerCase();
  let ownerReview = null;
  for (const r of reviewsConn.nodes) {
    if (!isPlainObject(r) || typeof r.state !== 'string' || !r.state) {
      return preMergeResult(false, 'error', 'Could not read latest opinionated reviews.', null);
    }
    if (r.author && typeof r.author.login === 'string' && r.author.login.toLowerCase() === owner) {
      ownerReview = r;
    }
  }
  if (!ownerReview && (reviewsConn.hasPreviousPage || reviewsConn.hasNextPage)) {
    return preMergeResult(false, 'error', 'Review list truncated; cannot verify owner review state.', null);
  }
  if (ownerReview && ownerReview.state === 'CHANGES_REQUESTED') {
    return preMergeResult(false, 'skip', 'Owner requested changes.', 0);
  }

  const targetSha = expectedHeadSha || pr.headRefOid;
  const approvedHead = Boolean(
    ownerReview
    && ownerReview.state === 'APPROVED'
    && ownerReview.commit
    && ownerReview.commit.oid === targetSha,
  );
  const ownerLabel = (policy.labels && typeof policy.labels.ownerReview === 'string' && policy.labels.ownerReview)
    ? policy.labels.ownerReview.toLowerCase()
    : '';
  const autoMergeDisabled = Boolean(policy.autoMerge && policy.autoMerge.enabled === false);
  if ((ownerLabel && labelSet.has(ownerLabel)) || requireOwnerApproval || autoMergeDisabled) {
    if (!approvedHead) {
      const reason = autoMergeDisabled
        ? 'Auto-merge is switched off without owner approval on head.'
        : (ownerLabel && labelSet.has(ownerLabel)
          ? `Labelled ${ownerLabel} without owner approval on ${targetSha.slice(0, 7)}.`
          : `Owner approval required on ${targetSha.slice(0, 7)}.`);
      return preMergeResult(false, 'skip', reason, 0);
    }
  }

  const threadsConn = readConnection(pr.reviewThreads, { requireHasNext: true });
  if (!threadsConn) {
    return preMergeResult(false, 'error', 'Could not read review threads.', null);
  }
  let openThreads = 0;
  for (const t of threadsConn.nodes) {
    if (!isPlainObject(t) || typeof t.isResolved !== 'boolean') {
      return preMergeResult(false, 'error', 'Could not read review threads.', null);
    }
    if (t.isResolved === false) openThreads += 1;
  }
  if (openThreads > 0) {
    return preMergeResult(false, 'needs-fix', `${openThreads} review thread(s) open.`, openThreads);
  }
  if (threadsConn.hasNextPage) {
    return preMergeResult(false, 'error', 'Review thread list truncated; cannot confirm all threads are resolved.', null);
  }
  return preMergeResult(true, 'merge', 'Ready to merge.', 0);
}

function fetchPreMergeState(prNumber, repo, options = {}) {
  const execGh = options.execGh || gh;
  const maxPages = options.maxPages === undefined ? MAX_THREAD_PAGES : options.maxPages;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new Error('maxPages must be a positive integer.');
  }
  const prStr = String(prNumber == null ? '' : prNumber);
  if (!/^[1-9]\d*$/.test(prStr)) throw new Error(`Invalid PR number: ${prStr}`);
  const repoStr = String(repo == null ? '' : repo);
  if (!/^[^/\s]+\/[^/\s]+$/.test(repoStr)) throw new Error(`Invalid repository: ${repoStr}`);
  const [owner, name] = repoStr.split('/');

  const seenCursors = new Set();
  const allThreadNodes = [];
  let cursor = null;
  let mergedPr = null;

  for (let pageNum = 0; pageNum < maxPages; pageNum += 1) {
    const args = ['api', 'graphql', '-f', `query=${PRE_MERGE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `n=${prStr}`];
    if (cursor !== null) args.push('-f', `threadCursor=${cursor}`);
    const page = JSON.parse(execGh(args));
    if (!isPlainObject(page)
      || (Array.isArray(page.errors) && page.errors.length > 0)
      || !isPlainObject(page.data && page.data.repository && page.data.repository.pullRequest)) {
      return page;
    }
    const pagePr = page.data.repository.pullRequest;
    const rt = pagePr.reviewThreads;
    if (!isPlainObject(rt) || !Array.isArray(rt.nodes) || !isPlainObject(rt.pageInfo) || typeof rt.pageInfo.hasNextPage !== 'boolean') {
      return page;
    }
    allThreadNodes.push(...rt.nodes);
    mergedPr = {
      state: pagePr.state,
      isDraft: pagePr.isDraft,
      baseRefName: pagePr.baseRefName,
      headRefOid: pagePr.headRefOid,
      labels: pagePr.labels,
      latestOpinionatedReviews: pagePr.latestOpinionatedReviews,
      reviewThreads: {
        nodes: allThreadNodes,
        pageInfo: { hasNextPage: rt.pageInfo.hasNextPage, endCursor: rt.pageInfo.endCursor },
      },
    };
    const hasUnresolved = rt.nodes.some((t) => isPlainObject(t) && t.isResolved === false);
    if (pagePr.state !== 'OPEN' || pagePr.isDraft === true || hasUnresolved) {
      break;
    }
    if (!rt.pageInfo.hasNextPage) break;
    const nextCursor = rt.pageInfo.endCursor;
    if (!nextCursor || typeof nextCursor !== 'string' || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { data: { repository: { pullRequest: mergedPr } } };
}

/** Everything `evaluate` decides, with no network and no files written, so it can be tested. */
function buildEvaluation(pr, files, policy, options = {}) {
  const pick = options.selectTests || selectTests;
  const present = files.filter((f) => f.status !== 'removed').map((f) => f.filename);
  const all = pick(present, { ...policy, maxSelectedTests: Infinity });
  const tests = all.slice(0, policy.maxSelectedTests || all.length);
  const allNames = files.flatMap((f) => [f.filename, f.previous_filename]).filter(Boolean);
  const evidence = evidenceFor(allNames, all, policy, { exists: options.exists });
  const result = evaluatePr(pr, files, policy, { evidence });
  if (all.length > tests.length) {
    result.warnings.push(`${all.length} tests match this change; the gate ran the first ${tests.length}. The full suite runs on the next release tag.`);
  }
  const outputs = {
    verdict: result.verdict,
    tests: tests.join(' '),
    head_sha: pr.headSha,
    owner_approval_required: String(result.verdict === 'auto' && result.reasons.length > 0),
    evidence_depth: evidence ? evidence.depth : '',
    evidence_would_hold: evidence ? String(evidence.wouldHold) : '',
  };
  return { result, tests, evidence, outputs };
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const repo = args.repo === undefined ? (process.env.GITHUB_REPOSITORY || 'IgorGanapolsky/ThumbGate') : args.repo;
  const cmd = args._[0];

  if (cmd === 'pre-merge-check') {
    const hasPr = args.pr !== undefined;
    const hasStdin = args.stdin !== undefined;
    const prValid = hasPr && typeof args.pr === 'string' && /^[1-9]\d*$/.test(args.pr);
    const stdinValid = hasStdin && args.stdin === true;
    const repoValid = typeof repo === 'string' && /^[^/\s]+\/[^/\s]+$/.test(repo);
    const headShaValid = args['head-sha'] === undefined || (typeof args['head-sha'] === 'string' && args['head-sha'].trim().length > 0);
    const policyFlagValid = args.policy === undefined || (typeof args.policy === 'string' && args.policy.trim().length > 0);
    const reqApprovalValid = args['require-owner-approval'] === undefined || args['require-owner-approval'] === true;
    if (args._.length !== 1 || (hasPr === hasStdin) || (hasPr && !prValid) || (hasStdin && !stdinValid) || !repoValid || !headShaValid || !policyFlagValid || !reqApprovalValid) {
      console.error('usage: ship-policy.js pre-merge-check (--pr <N> [--repo <o/r>] | --stdin) [--head-sha <sha>] [--require-owner-approval] [--policy <file>]');
      return 2;
    }
    try {
      const policy = loadPolicy(args.policy || DEFAULT_POLICY_PATH);
      const raw = stdinValid
        ? JSON.parse(fs.readFileSync(0, 'utf8'))
        : fetchPreMergeState(args.pr, repo);
      const opts = { policy, requireOwnerApproval: args['require-owner-approval'] === true };
      if (args['head-sha'] !== undefined) opts.expectedHeadSha = args['head-sha'];
      console.log(JSON.stringify(evaluatePreMerge(raw, opts)));
    } catch (err) {
      console.log(JSON.stringify(preMergeResult(false, 'error', err && err.message ? err.message : String(err), null)));
    }
    return 0;
  }

  const policy = loadPolicy(args.policy || DEFAULT_POLICY_PATH);

  if (cmd === 'evaluate') {
    const { pr, files } = fetchPr(args.pr, repo, policy);
    const { result, tests, evidence, outputs } = buildEvaluation(pr, files, policy);
    if (args['review-out']) fs.writeFileSync(args['review-out'], renderReview(result, tests, evidence));
    writeGithubOutput(outputs);
    console.log(args.json ? JSON.stringify({ ...result, tests, evidence }, null, 2) : `verdict=${result.verdict}`);
    return 0;
  }
  if (cmd === 'select-tests') {
    const files = String(args.files || '').split(',').filter(Boolean);
    console.log(selectTests(files, policy).join(' '));
    return 0;
  }
  if (cmd === 'checks') {
    const { statusCheckRollup = [] } = JSON.parse(gh(['pr', 'view', String(args.pr), '--repo', repo, '--json', 'statusCheckRollup']));
    const summary = summarizeChecks(statusCheckRollup, policy);
    console.log(JSON.stringify(summary));
    writeGithubOutput({ state: summary.state });
    return 0;
  }
  console.error('usage: ship-policy.js evaluate|select-tests|checks|pre-merge-check');
  return 2;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = {
  REVIEW_MARKER,
  INTEGRATION_NAME,
  addedLines,
  buildEvaluation,
  evaluatePr,
  evaluatePreMerge,
  evidenceFor,
  fetchPreMergeState,
  fileList,
  normalizeEvidencePolicy,
  globToRegExp,
  loadPolicy,
  matchesAny,
  renderReview,
  sanitizeReason,
  scanFiles,
  selectTests,
  summarizeChecks,
  unwrapPullRequest,
};
