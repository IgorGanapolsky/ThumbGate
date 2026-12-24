#!/usr/bin/env node
'use strict';

/**
 * PR Hygiene & Collision Guardrail
 *
 * Prevents multi-agent PR floods and silent collisions without deadlocking
 * legitimate PRs that drain the queue:
 *   1. Hard-fails duplicate open non-draft release PRs unless the newer PR
 *      explicitly declares `Supersedes #<n>` in its body.
 *   2. Hard-fails 100% code-file overlap duplicates with an older open
 *      non-draft PR unless the PR body explicitly declares `Supersedes #<n>`
 *      or `Stack-On: #<n>`.
 *   3. Warns on partial code-file overlaps so reviewers see merge-conflict
 *      risk before merging.
 *   4. Warns when repo-wide open or ready PR counts exceed WIP ceilings
 *      (or hard-fails when `--strict-wip` is passed for scheduled audits).
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const DEFAULT_MAX_OPEN_PRS = 35;
const DEFAULT_MAX_READY_PRS = 20;
const RELEASE_TITLE_RE = /\b(?:chore\(release\)|release\s*\([^)]+\)\s*:)/i;
const RELEASE_BRANCH_RE = /^(?:release\/|claude\/release-)/i;
const META_PATH_PATTERNS = [
  /(^|\/)package\.json$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /^\.changeset\//,
  /^docs\//,
  /^README\.md$/i,
  /^CHANGELOG\.md$/i,
  /\.md$/i,
];

function isReleasePr(pr = {}) {
  const title = String(pr.title || '');
  const headRef = String(pr.headRefName || '');
  return RELEASE_TITLE_RE.test(title) || RELEASE_BRANCH_RE.test(headRef);
}

function isCodeFile(filePath) {
  const normalized = String(filePath || '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  if (!normalized) return false;
  return !META_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function extractDeclaredReferences(body = '') {
  const refs = new Set();
  const pattern = /\b(?:supersedes|replaces|stack-on|stacked-on|depends-on)\s*:?\s*#(\d+)/gi;
  let match;
  while ((match = pattern.exec(String(body || ''))) !== null) {
    refs.add(Number(match[1]));
  }
  return refs;
}

function isDependabotPr(pr = {}) {
  const login = String(pr.author?.login || pr.user?.login || '').toLowerCase();
  const headRef = String(pr.headRefName || '');
  return login === 'dependabot[bot]'
    || login === 'app/dependabot'
    || login === 'dependabot'
    || headRef.startsWith('dependabot/');
}

function normalizeFileList(files = []) {
  return [...new Set(
    (Array.isArray(files) ? files : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.path || entry?.filename || ''))
      .map((filePath) => String(filePath || '').trim().replaceAll('\\', '/').replace(/^\.\//, ''))
      .filter(Boolean),
  )].sort();
}

function evaluatePrHygiene({
  currentPr,
  openPrs = [],
  maxOpenPrs = DEFAULT_MAX_OPEN_PRS,
  maxReadyPrs = DEFAULT_MAX_READY_PRS,
  strictWip = false,
} = {}) {
  if (!currentPr || !Number.isFinite(Number(currentPr.number))) {
    throw new Error('currentPr with a numeric PR number is required.');
  }
  const prNumber = Number(currentPr.number);
  const allOpen = Array.isArray(openPrs) ? openPrs : [];
  const totalOpenCount = allOpen.length;
  const readyOpenPrs = allOpen.filter((pr) => !pr.isDraft);
  const readyOpenCount = readyOpenPrs.length;

  const errors = [];
  const warnings = [];
  const collisions = [];

  if (isDependabotPr(currentPr)) {
    return {
      ok: true,
      skipped: true,
      skipReason: 'dependabot',
      totalOpenCount,
      readyOpenCount,
      maxOpenPrs,
      maxReadyPrs,
      errors,
      warnings,
      collisions,
    };
  }

  if (totalOpenCount > maxOpenPrs) {
    const msg = `Repo has ${totalOpenCount} open PRs (WIP ceiling: ${maxOpenPrs}). Merge or close stale PRs before opening more.`;
    if (strictWip) errors.push(msg);
    else warnings.push(msg);
  }
  if (readyOpenCount > maxReadyPrs) {
    const msg = `Repo has ${readyOpenCount} ready (non-draft) open PRs (WIP ceiling: ${maxReadyPrs}). Drain ready PRs before piling on new ones.`;
    if (strictWip) errors.push(msg);
    else warnings.push(msg);
  }

  if (currentPr.isDraft) {
    return {
      ok: errors.length === 0,
      skipped: true,
      skipReason: 'draft',
      totalOpenCount,
      readyOpenCount,
      maxOpenPrs,
      maxReadyPrs,
      errors,
      warnings,
      collisions,
    };
  }

  const declaredRefs = extractDeclaredReferences(currentPr.body || '');
  const peers = readyOpenPrs.filter((peer) => Number(peer.number) !== prNumber && !isDependabotPr(peer));

  // 1. Duplicate release PR check
  if (isReleasePr(currentPr)) {
    for (const peer of peers) {
      if (!isReleasePr(peer)) continue;
      if (declaredRefs.has(Number(peer.number))) continue;
      const peerDeclared = extractDeclaredReferences(peer.body || '');
      if (peerDeclared.has(prNumber)) continue;
      const detail = {
        type: 'duplicate_release',
        peerNumber: Number(peer.number),
        peerTitle: peer.title || '',
        sharedFiles: [],
      };
      collisions.push(detail);
      errors.push(
        `Duplicate open release PR collision with #${peer.number} (${peer.title || 'untitled'}). Close the superseded release PR or declare 'Supersedes #${peer.number}' in the PR body.`,
      );
    }
  }

  // 2. Code-file overlap collision check against open ready peers
  const currentCodeFiles = normalizeFileList(currentPr.files).filter(isCodeFile);
  if (currentCodeFiles.length > 0) {
    const currentSet = new Set(currentCodeFiles);
    for (const peer of peers) {
      const peerNum = Number(peer.number);
      if (declaredRefs.has(peerNum)) continue;
      const peerCodeFiles = normalizeFileList(peer.files).filter(isCodeFile);
      if (peerCodeFiles.length === 0) continue;
      const shared = peerCodeFiles.filter((filePath) => currentSet.has(filePath));
      if (shared.length === 0) continue;

      const isFullDuplicate = shared.length === currentCodeFiles.length && peerNum < prNumber;
      const detail = {
        type: isFullDuplicate ? 'full_code_overlap' : 'partial_code_overlap',
        peerNumber: peerNum,
        peerTitle: peer.title || '',
        sharedFiles: shared,
      };
      collisions.push(detail);

      if (isFullDuplicate) {
        errors.push(
          `100% code-file overlap with older open PR #${peerNum} (${shared.join(', ')}). Coordinate with #${peerNum}, close one PR, or declare 'Supersedes #${peerNum}' / 'Stack-On: #${peerNum}' in the PR body.`,
        );
      } else {
        warnings.push(
          `Code-file overlap with open PR #${peerNum} (${shared.slice(0, 5).join(', ')}${shared.length > 5 ? `, +${shared.length - 5} more` : ''}). Expect merge conflicts if both stay open.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    skipped: false,
    skipReason: null,
    totalOpenCount,
    readyOpenCount,
    maxOpenPrs,
    maxReadyPrs,
    errors,
    warnings,
    collisions,
  };
}

function parsePositiveInt(raw, flagName) {
  const value = String(raw ?? '').trim();
  if (!/^\d+$/.test(value) || Number(value) <= 0) {
    throw new Error(`${flagName} requires a positive integer, got '${raw ?? ''}'`);
  }
  return Number(value);
}

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    prNumber: process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null,
    repo: process.env.GITHUB_REPOSITORY || '',
    maxOpenPrs: DEFAULT_MAX_OPEN_PRS,
    maxReadyPrs: DEFAULT_MAX_READY_PRS,
    strictWip: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--strict-wip') {
      options.strictWip = true;
    } else if (arg === '--pr' && argv[i + 1]) {
      options.prNumber = parsePositiveInt(argv[++i], '--pr');
    } else if (arg.startsWith('--pr=')) {
      options.prNumber = parsePositiveInt(arg.slice('--pr='.length), '--pr');
    } else if (arg === '--repo' && argv[i + 1]) {
      options.repo = String(argv[++i]).trim();
    } else if (arg.startsWith('--repo=')) {
      options.repo = arg.slice('--repo='.length).trim();
    } else if (arg === '--max-open-prs' && argv[i + 1]) {
      options.maxOpenPrs = parsePositiveInt(argv[++i], '--max-open-prs');
    } else if (arg.startsWith('--max-open-prs=')) {
      options.maxOpenPrs = parsePositiveInt(arg.slice('--max-open-prs='.length), '--max-open-prs');
    } else if (arg === '--max-ready-prs' && argv[i + 1]) {
      options.maxReadyPrs = parsePositiveInt(argv[++i], '--max-ready-prs');
    } else if (arg.startsWith('--max-ready-prs=')) {
      options.maxReadyPrs = parsePositiveInt(arg.slice('--max-ready-prs='.length), '--max-ready-prs');
    }
  }
  return options;
}

function assertValidRepo(repo) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))) {
    throw new Error(`Invalid repository identifier: '${repo}'`);
  }
}

function runGhJson(args) {
  const out = execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out || 'null');
}

function flattenPaginatedFiles(pages) {
  if (!Array.isArray(pages)) return [];
  const entries = pages.flatMap((page) => (Array.isArray(page) ? page : [page]));
  return entries
    .map((entry) => (typeof entry === 'string' ? entry : entry?.filename || entry?.path || ''))
    .filter(Boolean);
}

function fetchPrFiles(repo, prNumber) {
  const pages = runGhJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files?per_page=100`]);
  return flattenPaginatedFiles(pages);
}

function loadLivePrState(repo, prNumber) {
  assertValidRepo(repo);
  const openPrs = runGhJson([
    'pr', 'list', '-R', repo, '--state', 'open', '--limit', '150',
    '--json', 'number,title,isDraft,headRefName,body,author,createdAt',
  ]) || [];

  let currentPr = openPrs.find((pr) => Number(pr.number) === Number(prNumber));
  if (!currentPr) {
    currentPr = runGhJson([
      'pr', 'view', String(prNumber), '-R', repo,
      '--json', 'number,title,isDraft,headRefName,body,author,createdAt',
    ]);
  }

  if (currentPr && !currentPr.isDraft && !isDependabotPr(currentPr)) {
    currentPr = { ...currentPr, files: fetchPrFiles(repo, currentPr.number) };
    const enrichedPeers = openPrs.map((peer) => {
      if (Number(peer.number) === Number(currentPr.number)) return currentPr;
      if (peer.isDraft || isDependabotPr(peer)) return peer;
      return { ...peer, files: fetchPrFiles(repo, peer.number) };
    });
    return { currentPr, openPrs: enrichedPeers };
  }

  return { currentPr, openPrs };
}

function renderSummaryMarkdown(result, prNumber) {
  const lines = [
    `### PR Hygiene & Collision Guard (PR #${prNumber})`,
    `- **Open PRs:** ${result.totalOpenCount} (ceiling: ${result.maxOpenPrs}) | **Ready PRs:** ${result.readyOpenCount} (ceiling: ${result.maxReadyPrs})`,
    `- **Status:** ${result.ok ? 'PASS' : 'FAIL'}${result.skipped ? ` (skipped: ${result.skipReason})` : ''}`,
  ];
  if (result.errors.length > 0) {
    lines.push('', '**Blocking collisions:**');
    for (const err of result.errors) lines.push(`- ${err}`);
  }
  if (result.warnings.length > 0) {
    lines.push('', '**Warnings:**');
    for (const warn of result.warnings) lines.push(`- ${warn}`);
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const options = parseArgs();
  if (!options.prNumber) {
    throw new Error('PR number is required (--pr <number> or PR_NUMBER env).');
  }
  if (!options.repo) {
    throw new Error('Repository is required (--repo owner/name or GITHUB_REPOSITORY env).');
  }

  const { currentPr, openPrs } = loadLivePrState(options.repo, options.prNumber);
  const result = evaluatePrHygiene({
    currentPr,
    openPrs,
    maxOpenPrs: options.maxOpenPrs,
    maxReadyPrs: options.maxReadyPrs,
    strictWip: options.strictWip,
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderSummaryMarkdown(result, options.prNumber));
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const warn of result.warnings) {
      console.log(`::warning::${warn}`);
    }
    for (const err of result.errors) {
      console.error(`::error::${err}`);
    }
    if (result.ok) {
      console.log(`[pr-hygiene-guard] PASS (open=${result.totalOpenCount}/${result.maxOpenPrs}, ready=${result.readyOpenCount}/${result.maxReadyPrs})`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[pr-hygiene-guard] ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  DEFAULT_MAX_OPEN_PRS,
  DEFAULT_MAX_READY_PRS,
  evaluatePrHygiene,
  extractDeclaredReferences,
  flattenPaginatedFiles,
  isCodeFile,
  isDependabotPr,
  isReleasePr,
  normalizeFileList,
  parseArgs,
  renderSummaryMarkdown,
};
