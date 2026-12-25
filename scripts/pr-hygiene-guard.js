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
const DEFAULT_MAX_DRAFT_PRS = 25;
const MAX_PEER_FILE_FETCHES = 30;
const FREEZE_INACTIVE_VALUES = new Set(['', '0', 'false', 'off', 'none', 'no']);
const FREEZE_ALL_VALUES = new Set(['1', 'true', 'on', 'yes', 'all', '*']);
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

function parseMergeFreeze(raw = '') {
  const trimmed = String(raw ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (FREEZE_INACTIVE_VALUES.has(lower)) {
    return { active: false, raw: trimmed, allowlist: new Set() };
  }
  if (FREEZE_ALL_VALUES.has(lower)) {
    return { active: true, raw: trimmed, allowlist: new Set() };
  }
  const allowlist = new Set();
  for (const token of trimmed.split(/[\s,;]+/).filter(Boolean)) {
    const match = /^#?(\d+)$/.exec(token);
    if (match && Number(match[1]) > 0) {
      allowlist.add(Number(match[1]));
    }
  }
  // Unrecognized non-empty strings fail closed (active freeze, empty allowlist).
  return { active: true, raw: trimmed, allowlist };
}

function extractPrNumberFromMergeGroupRef(headRef = '') {
  const match = /(?:^|\/)pr-(\d+)(?:-|$)/i.exec(String(headRef || '').trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function evaluateMergeGroupFreeze({ mergeFreeze = '', headRef = '' } = {}) {
  const freeze = parseMergeFreeze(mergeFreeze);
  if (!freeze.active) {
    return { ok: true, active: false, raw: freeze.raw, prNumber: null, allowlist: [] };
  }
  const prNumber = extractPrNumberFromMergeGroupRef(headRef);
  const allowlist = [...freeze.allowlist].sort((a, b) => a - b);
  const allowed = prNumber !== null && freeze.allowlist.has(prNumber);
  return {
    ok: allowed,
    active: true,
    raw: freeze.raw,
    prNumber,
    allowlist,
    error: allowed
      ? null
      : `Repository merge freeze is active (THUMBGATE_MERGE_FREEZE=${freeze.raw}). Blocking merge_group${prNumber ? ` for PR #${prNumber}` : ''} (allowlist: ${allowlist.length ? allowlist.map((n) => `#${n}`).join(', ') : 'none'}).`,
  };
}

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

function extractAllowedSecuritySmells(body = '') {
  const allowed = new Set();
  const pattern = /\ballow-security-smell\s*:\s*([a-z0-9_/-]+(?:\s*[,;]\s*[a-z0-9_/-]+)*)/gi;
  let match;
  while ((match = pattern.exec(String(body || ''))) !== null) {
    for (const token of match[1].split(/[\s,;]+/).filter(Boolean)) {
      allowed.add(token.toLowerCase());
    }
  }
  return allowed;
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

function charMatchesSimpleClass(ch, classBody) {
  if (!ch || !classBody) return false;
  const negated = classBody.startsWith('^');
  const body = negated ? classBody.slice(1) : classBody;
  let matched = false;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\\' && i + 1 < body.length) {
      const esc = body[i + 1];
      if (esc === 'w' && /[A-Za-z0-9_]/.test(ch)) matched = true;
      else if (esc === 'd' && /[0-9]/.test(ch)) matched = true;
      else if (esc === 's' && /\s/.test(ch)) matched = true;
      else if (ch === esc) matched = true;
      i += 1;
      continue;
    }
    if (i + 2 < body.length && body[i + 1] === '-') {
      if (ch >= body[i] && ch <= body[i + 2]) matched = true;
      i += 2;
      continue;
    }
    if (ch === body[i]) matched = true;
  }
  return negated ? !matched : matched;
}

function hasOverlappingRegexQuantifier(line) {
  const src = String(line || '');
  if (!src.includes('/')) return false;
  // Detect identical overlapping character classes with quantifiers such as [a-z]*o[a-z]* (CodeQL #702/#703).
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '[') continue;
    const close1 = src.indexOf(']', i + 1);
    if (close1 <= i + 1) continue;
    const q1 = src[close1 + 1];
    if (q1 !== '*' && q1 !== '+') continue;
    const class1 = src.slice(i + 1, close1);
    if (class1.includes('[')) continue;
    const nextOpen = src.indexOf('[', close1 + 2);
    if (nextOpen < 0 || nextOpen - (close1 + 2) > 3) continue;
    const sep = src.slice(close1 + 2, nextOpen);
    if (/[\\/\[\]()|^$?{}]/.test(sep)) continue;
    const close2 = src.indexOf(']', nextOpen + 1);
    if (close2 <= nextOpen + 1) continue;
    const q2 = src[close2 + 1];
    if (q2 !== '*' && q2 !== '+') continue;
    const class2 = src.slice(nextOpen + 1, close2);
    if (class1 !== class2) continue;
    if (sep.length === 0 || [...sep].every((ch) => charMatchesSimpleClass(ch, class1))) {
      return true;
    }
  }
  // Detect unambiguous nested quantifiers like (.+)+, ([a-z]+)+, (\w+)* inside a regex literal.
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '(') continue;
    const close = src.indexOf(')', i + 1);
    if (close <= i + 2) continue;
    const outerQ = src[close + 1];
    if (outerQ !== '+' && outerQ !== '*') continue;
    let inner = src.slice(i + 1, close);
    if (inner.startsWith('?:')) inner = inner.slice(2);
    if (/^(?:\.|\\[wWdDsS]|\[[^\[\]\n]+\])[+*]$/.test(inner)) {
      return true;
    }
  }
  return false;
}

const CODE_EXT_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;
const SECURITY_SMELL_RULES = [
  {
    id: 'js/bad-tag-filter',
    pathFilter: () => true,
    re: /\.replace\(\s*\/[^/\n]*<\/?(?:script|style)\b/i,
    message: 'Regex <script>/<style> stripping triggers CodeQL js/bad-tag-filter; use indexOf/non-regex tag scanning instead.',
  },
  {
    id: 'js/regex-injection',
    pathFilter: (filePath) => /^(?:scripts|src|adapters|bin)\//.test(filePath),
    re: /\bnew\s+RegExp\(\s*(?!['"`\/])/,
    message: 'Dynamic new RegExp(...) from a variable can trigger CodeQL js/regex-injection; prefer literal substring matching or a static RegExp.',
  },
  {
    id: 'js/insufficient-password-hash',
    pathFilter: (filePath) => /^(?:scripts|src|adapters|bin|tests)\//.test(filePath),
    re: /\bcreateHash\(\s*['"](?:sha256|sha1|md5)['"]\s*\)\.update\([^)]*(?:key|token|secret|password|passwd|oauth|session)/i,
    message: 'Fast createHash() on a credential/session variable can trigger CodeQL js/insufficient-password-hash; use crypto.scryptSync with bounded caching (see scripts/owner-admin.js hashSessionToken or src/api/server.js hashDataIdentity).',
  },
  {
    id: 'js/incomplete-url-substring-sanitization',
    pathFilter: () => true,
    re: /\.includes\(\s*['"](?:https?:\/\/)?[a-z0-9.-]+\.(?:googleapis\.com|github\.com|stripe\.com|thumbgate\.ai|npmjs\.org|open-vsx\.org|visualstudio\.com)['"]\s*\)/i,
    message: 'Substring URL check can trigger CodeQL js/incomplete-url-substring-sanitization; compare new URL(u).hostname instead.',
  },
  {
    id: 'js/bad-code-sanitization',
    pathFilter: () => true,
    re: /\b(?:require|import|appendFileSync|writeFileSync|readFileSync|execFileSync|spawnSync)\s*\(\s*\$\{JSON\.stringify\(/,
    message: 'Interpolating JSON.stringify(...) directly into generated JS/code strings triggers CodeQL js/bad-code-sanitization; pass paths via process.env in a static stub instead.',
  },
  {
    id: 'js/polynomial-redos',
    pathFilter: () => true,
    check: hasOverlappingRegexQuantifier,
    message: 'Overlapping or nested regex quantifiers can trigger CodeQL js/polynomial-redos; split into linear character-class and substring checks instead.',
  },
];

function scanFilePatchesForSecuritySmells(fileEntries = []) {
  const findings = [];
  for (const entry of Array.isArray(fileEntries) ? fileEntries : []) {
    const filePath = String(entry?.filename || entry?.path || '').trim().replaceAll('\\', '/');
    const patch = String(entry?.patch || '');
    if (!filePath || !patch || !CODE_EXT_RE.test(filePath)) continue;
    if (filePath === 'scripts/pr-hygiene-guard.js' || filePath === 'tests/pr-hygiene-guard.test.js') continue;
    for (const rawLine of patch.split('\n')) {
      if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;
      const line = rawLine.slice(1);
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      for (const rule of SECURITY_SMELL_RULES) {
        if (!rule.pathFilter(filePath)) continue;
        const matched = typeof rule.check === 'function' ? rule.check(line) : rule.re.test(line);
        if (matched) {
          findings.push({ rule: rule.id, file: filePath, message: rule.message });
        }
      }
    }
  }
  return findings;
}

function evaluatePrHygiene({
  currentPr,
  openPrs = [],
  maxOpenPrs = DEFAULT_MAX_OPEN_PRS,
  maxReadyPrs = DEFAULT_MAX_READY_PRS,
  maxDraftPrs = DEFAULT_MAX_DRAFT_PRS,
  strictWip = false,
  mergeFreeze = '',
} = {}) {
  if (!currentPr || !Number.isFinite(Number(currentPr.number))) {
    throw new Error('currentPr with a numeric PR number is required.');
  }
  const prNumber = Number(currentPr.number);
  const allOpen = Array.isArray(openPrs) ? openPrs : [];
  const totalOpenCount = allOpen.length;
  const readyOpenPrs = allOpen.filter((pr) => !pr.isDraft);
  const readyOpenCount = readyOpenPrs.length;
  const draftOpenCount = totalOpenCount - readyOpenCount;

  const errors = [];
  const warnings = [];
  const collisions = [];
  const freeze = parseMergeFreeze(mergeFreeze);
  const freezeAllowlist = [...freeze.allowlist].sort((a, b) => a - b);
  const freezeAllowed = !freeze.active || Boolean(currentPr.isDraft) || freeze.allowlist.has(prNumber);
  const mergeFreezeState = {
    active: freeze.active,
    raw: freeze.raw,
    allowed: freezeAllowed,
    allowlist: freezeAllowlist,
  };

  if (freeze.active) {
    if (currentPr.isDraft) {
      warnings.push(
        `Repository merge freeze is active (THUMBGATE_MERGE_FREEZE=${freeze.raw}); draft PR #${prNumber} may keep running CI — do not mark ready until lifted.`,
      );
    } else if (!freeze.allowlist.has(prNumber)) {
      const allowedText = freezeAllowlist.length > 0 ? freezeAllowlist.map((n) => `#${n}`).join(', ') : 'none';
      errors.push(
        `Repository merge freeze is active (THUMBGATE_MERGE_FREEZE=${freeze.raw}). Ready PR #${prNumber} is not in the allowlist (${allowedText}). Convert PR #${prNumber} to Draft until the freeze is lifted, or add ${prNumber} to repository variable THUMBGATE_MERGE_FREEZE.`,
      );
    }
  }

  const securityFindings = scanFilePatchesForSecuritySmells(currentPr.fileEntries || currentPr.files || []);

  if (isDependabotPr(currentPr)) {
    const blockedByFreeze = freeze.active && !freezeAllowed;
    return {
      ok: !blockedByFreeze,
      skipped: !blockedByFreeze,
      skipReason: blockedByFreeze ? null : 'dependabot',
      totalOpenCount,
      readyOpenCount,
      draftOpenCount,
      maxOpenPrs,
      maxReadyPrs,
      maxDraftPrs,
      mergeFreeze: mergeFreezeState,
      errors,
      warnings,
      collisions,
      securityFindings: [],
    };
  }

  const allowedSmells = extractAllowedSecuritySmells(currentPr.body || '');
  for (const finding of securityFindings) {
    const text = `[${finding.rule}] ${finding.file}: ${finding.message}`;
    if (allowedSmells.has(finding.rule)) {
      warnings.push(`${text} (waived via Allow-Security-Smell: ${finding.rule})`);
    } else if (currentPr.isDraft) {
      warnings.push(`${text} (will hard-fail when PR is marked Ready)`);
    } else {
      errors.push(`${text} Fix before merging or justify with 'Allow-Security-Smell: ${finding.rule}' in the PR body.`);
    }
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
  if (draftOpenCount > maxDraftPrs) {
    const msg = `Repo has ${draftOpenCount} draft open PRs (draft ceiling: ${maxDraftPrs}). Close superseded or abandoned drafts before opening more.`;
    if (strictWip) errors.push(msg);
    else warnings.push(msg);
  }

  const declaredRefs = extractDeclaredReferences(currentPr.body || '');
  const allPeers = allOpen.filter((peer) => Number(peer.number) !== prNumber && !isDependabotPr(peer));
  const readyPeers = allPeers.filter((peer) => !peer.isDraft);

  // 1. Duplicate release PR check (blocking only between ready PRs)
  if (!currentPr.isDraft && isReleasePr(currentPr)) {
    for (const peer of readyPeers) {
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

  // 2. Code-file overlap check: blocking on 100% overlap with older ready PR (when current is ready);
  //    warning-only for partial overlaps and any collision involving a draft PR.
  const currentCodeFiles = normalizeFileList(currentPr.files).filter(isCodeFile);
  if (currentCodeFiles.length > 0) {
    const currentSet = new Set(currentCodeFiles);
    for (const peer of allPeers) {
      const peerNum = Number(peer.number);
      if (declaredRefs.has(peerNum)) continue;
      const peerCodeFiles = normalizeFileList(peer.files).filter(isCodeFile);
      if (peerCodeFiles.length === 0) continue;
      const shared = peerCodeFiles.filter((filePath) => currentSet.has(filePath));
      if (shared.length === 0) continue;

      const bothReady = !currentPr.isDraft && !peer.isDraft;
      const isFullDuplicate = bothReady && shared.length === currentCodeFiles.length && peerNum < prNumber;
      const detail = {
        type: isFullDuplicate ? 'full_code_overlap' : (bothReady ? 'partial_code_overlap' : 'draft_code_overlap'),
        peerNumber: peerNum,
        peerTitle: peer.title || '',
        peerIsDraft: Boolean(peer.isDraft),
        sharedFiles: shared,
      };
      collisions.push(detail);

      if (isFullDuplicate) {
        errors.push(
          `100% code-file overlap with older open PR #${peerNum} (${shared.join(', ')}). Coordinate with #${peerNum}, close one PR, or declare 'Supersedes #${peerNum}' / 'Stack-On: #${peerNum}' in the PR body.`,
        );
      } else {
        const peerKind = peer.isDraft ? 'draft PR' : 'open PR';
        warnings.push(
          `Code-file overlap with ${peerKind} #${peerNum} (${shared.slice(0, 5).join(', ')}${shared.length > 5 ? `, +${shared.length - 5} more` : ''}). Coordinate or close duplicates to prevent conflicts.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    skipped: Boolean(currentPr.isDraft),
    skipReason: currentPr.isDraft ? 'draft' : null,
    totalOpenCount,
    readyOpenCount,
    draftOpenCount,
    maxOpenPrs,
    maxReadyPrs,
    maxDraftPrs,
    mergeFreeze: mergeFreezeState,
    errors,
    warnings,
    collisions,
    securityFindings,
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
    maxDraftPrs: DEFAULT_MAX_DRAFT_PRS,
    mergeFreeze: process.env.THUMBGATE_MERGE_FREEZE || '',
    mergeGroupRef: process.env.MERGE_GROUP_REF || '',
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
    } else if (arg === '--max-draft-prs' && argv[i + 1]) {
      options.maxDraftPrs = parsePositiveInt(argv[++i], '--max-draft-prs');
    } else if (arg.startsWith('--max-draft-prs=')) {
      options.maxDraftPrs = parsePositiveInt(arg.slice('--max-draft-prs='.length), '--max-draft-prs');
    } else if (arg === '--merge-freeze' && argv[i + 1] !== undefined) {
      options.mergeFreeze = String(argv[++i]).trim();
    } else if (arg.startsWith('--merge-freeze=')) {
      options.mergeFreeze = arg.slice('--merge-freeze='.length).trim();
    } else if (arg === '--merge-group-ref' && argv[i + 1] !== undefined) {
      options.mergeGroupRef = String(argv[++i]).trim();
    } else if (arg.startsWith('--merge-group-ref=')) {
      options.mergeGroupRef = arg.slice('--merge-group-ref='.length).trim();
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

function fetchPrFileEntries(repo, prNumber) {
  const pages = runGhJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files?per_page=100`]);
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) => (Array.isArray(page) ? page : [page])).filter(Boolean);
}

function fetchPrFiles(repo, prNumber) {
  return flattenPaginatedFiles(fetchPrFileEntries(repo, prNumber));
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

  if (currentPr && !isDependabotPr(currentPr)) {
    const fileEntries = fetchPrFileEntries(repo, currentPr.number);
    currentPr = { ...currentPr, files: flattenPaginatedFiles(fileEntries), fileEntries };
    // Enrich all open ready peers first, then newest drafts up to MAX_PEER_FILE_FETCHES to cap API calls.
    const readyPeerNums = new Set(
      openPrs.filter((p) => !p.isDraft && Number(p.number) !== Number(currentPr.number) && !isDependabotPr(p)).map((p) => Number(p.number)),
    );
    const draftBudget = Math.max(0, MAX_PEER_FILE_FETCHES - readyPeerNums.size);
    const draftPeerNums = new Set(
      openPrs
        .filter((p) => p.isDraft && Number(p.number) !== Number(currentPr.number) && !isDependabotPr(p))
        .slice(0, draftBudget)
        .map((p) => Number(p.number)),
    );
    const enrichedPeers = openPrs.map((peer) => {
      const pNum = Number(peer.number);
      if (pNum === Number(currentPr.number)) return currentPr;
      if (readyPeerNums.has(pNum) || draftPeerNums.has(pNum)) {
        return { ...peer, files: fetchPrFiles(repo, pNum) };
      }
      return peer;
    });
    return { currentPr, openPrs: enrichedPeers };
  }

  return { currentPr, openPrs };
}

function renderSummaryMarkdown(result, prNumber) {
  const lines = [
    `### PR Hygiene & Collision Guard (PR #${prNumber})`,
    `- **Open PRs:** ${result.totalOpenCount} (ceiling: ${result.maxOpenPrs}) | **Ready PRs:** ${result.readyOpenCount} (ceiling: ${result.maxReadyPrs}) | **Draft PRs:** ${result.draftOpenCount ?? 0} (ceiling: ${result.maxDraftPrs ?? DEFAULT_MAX_DRAFT_PRS})`,
    `- **Status:** ${result.ok ? 'PASS' : 'FAIL'}${result.skipped ? ` (skipped: ${result.skipReason})` : ''}`,
  ];
  if (result.mergeFreeze?.active) {
    lines.push(`- **Merge freeze:** ACTIVE (\`${result.mergeFreeze.raw}\`) — ${result.mergeFreeze.allowed ? 'ALLOWED' : 'BLOCKED'}`);
  }
  if (result.errors.length > 0) {
    lines.push('', '**Blocking issues:**');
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
  if (options.mergeGroupRef) {
    const mgResult = evaluateMergeGroupFreeze({
      mergeFreeze: options.mergeFreeze,
      headRef: options.mergeGroupRef,
    });
    if (options.json) {
      console.log(JSON.stringify(mgResult, null, 2));
    } else if (!mgResult.ok) {
      console.error(`::error::${mgResult.error}`);
    } else {
      console.log(`[pr-hygiene-guard] merge_group PASS (freeze=${mgResult.active ? mgResult.raw : 'off'})`);
    }
    process.exit(mgResult.ok ? 0 : 1);
  }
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
    maxDraftPrs: options.maxDraftPrs,
    strictWip: options.strictWip,
    mergeFreeze: options.mergeFreeze,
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
  DEFAULT_MAX_DRAFT_PRS,
  evaluateMergeGroupFreeze,
  evaluatePrHygiene,
  extractAllowedSecuritySmells,
  extractDeclaredReferences,
  extractPrNumberFromMergeGroupRef,
  flattenPaginatedFiles,
  hasOverlappingRegexQuantifier,
  isCodeFile,
  isDependabotPr,
  isReleasePr,
  normalizeFileList,
  parseArgs,
  parseMergeFreeze,
  renderSummaryMarkdown,
  scanFilePatchesForSecuritySmells,
};
