'use strict';

/**
 * Repo claim-receipt verifier shared by universal-claim-evaluator.js (hard Stop-hook block
 * when a fresh receipt contradicts an asserted claim or THUMBGATE_REQUIRE_CLAIM_RECEIPT=1)
 * and starter-reply-rules.js (reminder when repo completion claims lack same-turn proof).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { stripQuoted } = require('./deploy-proof-gate');

const DEFAULT_RECEIPT_PATH = path.join(os.homedir(), '.local', 'state', 'thumbgate-routines', 'last-claim-receipt.json');
const DEFAULT_RECEIPT_MAX_AGE_MS = 120 * 1000;

const NEGATED_BEFORE = /(?:\b(?:not|never|no|nothing|none|nobody|without|until|before|unless|if|once|when|whether|yet to be|cannot|can't)\b|n['’]t)(?:\s+[^\s,:;—–\-|()]+){0,3}\s*$/i;
const HYPOTHETICAL_BEFORE = /\b(?:will|would|should|could|might|may|must)\s+(?:be\s+|get\s+)?(?:\S+\s+)?$|\bto\s+(?:be|get|become|make|keep|reach|achieve|confirm|verify)\s+$/i;
const INTERROGATIVE_START = /^\s*(?:is|are|was|were|did|do|does|has|have|had|can|could|should|would|will|what|which|who|where|when|why|how|whether)\b/i;
const NEGATED_AFTER = /^\s*(?:(?:[:=—–-]|->)\s*|\s*(?:is|are|was|were|remains?|stays?)\s+)?(?:\*{0,2})(?:false\b|not\s+(?:true|verified|confirmed|merged|passing|active|running|loaded|done|complete|zero|clear)\b|unverified\b|failed\b|failing\b|blocked\b|still\s+open\b|pending\b|in_progress\b)/i;

const CODEQL_ZERO_RE = /\b(?:codeql(?:\s+alerts?)?\s*(?:=|is|are)\s*0|0\s+(?:open\s+)?codeql(?:\s+alerts?)?|zero\s+(?:open\s+)?codeql(?:\s+alerts?)?)\b/gi;
const ZERO_OPEN_PRS_RE = /\b(?:0\s+open\s+prs?|zero\s+open\s+prs?)\b/gi;
const ZERO_BACKLOG_RE = /\b(?:zero\s+(?:pr\s+|repo\s+)?backlog|done\s+merging\s+prs\.\s+ci\s+passing\.\s+system\s+hygiene\s+complete)/gi;
const DURABLE_ROUTINES_RE = /\b(?:durable\s+macos\s+daily\s+routines\s+(?:are\s+)?(?:running|active|loaded)|daily\s+routines\s+(?:are\s+)?(?:running|active|durable))\b/gi;
const LAUNCHAGENTS_LOADED_RE = /\blaunchagents?\s+(?:are\s+)?(?:loaded|installed|running)\b/gi;
const PR_MERGED_MAIN_RE = /\b(?:pr\s*#(\d+)\s+(?:is\s+|was\s+)?merged\s+(?:to|into)\s+main|merged\s+(?:pr\s*)?#(\d+)\s+(?:to|into)\s+main)\b/gi;

function parseGitHubRepoSlug(remoteUrl) {
  const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(String(remoteUrl || '').trim());
  return m ? m[1].toLowerCase() : null;
}

function resolveCurrentRepoSlug(options = {}) {
  if (typeof options.repo === 'string' && options.repo.trim()) {
    return options.repo.trim().toLowerCase();
  }
  if (!options.cwd) return null;
  try {
    const url = execFileSync('git', ['-C', options.cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return parseGitHubRepoSlug(url);
  } catch {
    return null;
  }
}

function stripFalseReceiptTableLines(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^\s*\|[^|\n]+\|\s*(?:\*{0,2})FALSE(?:\*{0,2})\s*\|/i.test(line))
    .join('\n');
}

function isAssertedContext(clean, index, matchLen = 0) {
  const sentenceStart = Math.max(
    clean.lastIndexOf('.', index),
    clean.lastIndexOf('\n', index),
    clean.lastIndexOf('!', index),
    clean.lastIndexOf('?', index),
  ) + 1;
  const before = clean.slice(sentenceStart, index);
  const tailFromMatch = clean.slice(index + matchLen);
  const afterEnd = tailFromMatch.search(/[.!?\n]/);
  const terminator = afterEnd === -1 ? '' : tailFromMatch[afterEnd];
  const after = afterEnd === -1 ? tailFromMatch : tailFromMatch.slice(0, afterEnd);
  const isQuestion = terminator === '?' && (INTERROGATIVE_START.test(before) || /^\s*$/.test(after));
  return !(
    NEGATED_BEFORE.test(before)
    || HYPOTHETICAL_BEFORE.test(before)
    || NEGATED_AFTER.test(after)
    || isQuestion
  );
}

function firstAssertedStatic(clean, globalRe) {
  globalRe.lastIndex = 0;
  let m;
  while ((m = globalRe.exec(clean)) !== null) {
    if (m[0] === '') { globalRe.lastIndex += 1; continue; }
    if (isAssertedContext(clean, m.index, m[0].length)) return m[0];
  }
  return null;
}

function parseRepoCompletionClaims(rawText) {
  const clean = stripQuoted(stripFalseReceiptTableLines(rawText));
  const codeqlZero = firstAssertedStatic(clean, CODEQL_ZERO_RE);
  const zeroOpenPrs = firstAssertedStatic(clean, ZERO_OPEN_PRS_RE);
  const zeroBacklog = firstAssertedStatic(clean, ZERO_BACKLOG_RE);
  const durableRoutines = firstAssertedStatic(clean, DURABLE_ROUTINES_RE);
  const launchAgentsLoaded = firstAssertedStatic(clean, LAUNCHAGENTS_LOADED_RE);
  const prNumbers = new Set();
  PR_MERGED_MAIN_RE.lastIndex = 0;
  let m;
  while ((m = PR_MERGED_MAIN_RE.exec(clean)) !== null) {
    if (!isAssertedContext(clean, m.index, m[0].length)) continue;
    const num = Number(m[1] || m[2]);
    if (Number.isInteger(num) && num > 0) prNumbers.add(num);
  }
  return {
    codeqlZero,
    zeroOpenPrs,
    zeroBacklog,
    durableRoutines,
    launchAgentsLoaded,
    mergedToMainPrs: [...prNumbers],
    hasAny: Boolean(codeqlZero || zeroOpenPrs || zeroBacklog || durableRoutines || launchAgentsLoaded || prNumbers.size > 0),
  };
}

function readFreshClaimReceipt(receiptPath, now = Date.now(), maxAgeMs = DEFAULT_RECEIPT_MAX_AGE_MS, expectedRepo = null, { isDefaultPath = false } = {}) {
  if (!receiptPath) return null;
  const effectiveDefault = isDefaultPath || path.resolve(receiptPath) === path.resolve(DEFAULT_RECEIPT_PATH);
  // Never reuse the global default receipt when the caller's repo cannot be identified.
  if (effectiveDefault && !expectedRepo) return null;
  try {
    if (!fs.existsSync(receiptPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    if (!parsed || typeof parsed.checkedAt !== 'string') return null;
    if (typeof parsed.repo !== 'string' || !parsed.repo.trim()) return null;
    const checkedTs = Date.parse(parsed.checkedAt);
    const startedTs = typeof parsed.startedAt === 'string' ? Date.parse(parsed.startedAt) : checkedTs;
    const ts = Number.isFinite(startedTs) ? Math.min(checkedTs, startedTs) : checkedTs;
    if (!Number.isFinite(ts) || Math.abs(now - ts) > maxAgeMs) return null;
    if (expectedRepo && parsed.repo.trim().toLowerCase() !== String(expectedRepo).trim().toLowerCase()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function resolveReceiptLocation(options = {}, env = process.env) {
  if (options.receiptPath !== undefined) return { path: options.receiptPath, isDefaultPath: false };
  if (env && env.THUMBGATE_CLAIM_RECEIPT_PATH !== undefined) return { path: env.THUMBGATE_CLAIM_RECEIPT_PATH, isDefaultPath: false };
  return { path: DEFAULT_RECEIPT_PATH, isDefaultPath: true };
}

/**
 * Evaluates repo completion claims against a fresh `--claim-receipt` JSON file.
 * Returns universal-claim-evaluator check objects (empty array when nothing contradicts/blocks).
 */
function evaluateRepoClaimReceiptChecks(rawText, options = {}) {
  const env = options.env || process.env;
  if (env && env.THUMBGATE_REPO_CLAIM_GATE === '0') return [];
  const parsed = parseRepoCompletionClaims(rawText);
  if (!parsed.hasAny) return [];

  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_RECEIPT_MAX_AGE_MS;
  const requireReceipt = options.requireReceipt === true || Boolean(env && env.THUMBGATE_REQUIRE_CLAIM_RECEIPT === '1');
  const expectedRepo = resolveCurrentRepoSlug(options);
  const loc = resolveReceiptLocation(options, env);
  const receipt = readFreshClaimReceipt(loc.path, now, maxAgeMs, expectedRepo, { isDefaultPath: loc.isDefaultPath });

  const checks = [];
  if (!receipt) {
    if (!requireReceipt) return [];
    const labels = [
      parsed.codeqlZero ? 'CodeQL=0' : null,
      parsed.zeroOpenPrs ? '0 open PRs' : null,
      parsed.zeroBacklog ? 'zero-backlog/done' : null,
      parsed.durableRoutines ? 'durable daily routines' : null,
      parsed.launchAgentsLoaded ? 'LaunchAgents loaded' : null,
      ...parsed.mergedToMainPrs.map((n) => `PR #${n} merged to main`),
    ].filter(Boolean);
    return [{
      kind: 'repo_claim_receipt',
      subject: 'claim-receipt',
      raw: labels.join(', '),
      expected: 'fresh_claim_receipt',
      actual: null,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed: false,
      status: 'missing_receipt',
      missing: ['fresh_claim_receipt'],
      message: `Asserted repo completion claim (${labels.join(', ')}) without a fresh (<= ${Math.round(maxAgeMs / 1000)}s) --claim-receipt`,
    }];
  }

  if (parsed.codeqlZero) {
    const passed = Boolean(receipt.claims && receipt.claims.codeqlZero === true);
    const actual = receipt.scoreboard ? receipt.scoreboard.codeqlOpen : null;
    checks.push({
      kind: 'repo_claim_receipt',
      subject: 'codeql_zero',
      raw: parsed.codeqlZero,
      expected: 0,
      actual,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : 'mismatch',
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? 'Verified CodeQL=0 via fresh --claim-receipt'
        : `Claimed CodeQL=0, but fresh --claim-receipt reports open=${actual ?? 'unknown'}`,
    });
  }

  if (parsed.zeroOpenPrs) {
    const openPrs = receipt.scoreboard ? receipt.scoreboard.openPrs : null;
    const passed = openPrs === 0;
    checks.push({
      kind: 'repo_claim_receipt',
      subject: 'zero_open_prs',
      raw: parsed.zeroOpenPrs,
      expected: 0,
      actual: openPrs,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : 'mismatch',
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? 'Verified 0 open PRs via fresh --claim-receipt'
        : `Claimed 0 open PRs, but fresh --claim-receipt reports openPrs=${openPrs ?? 'unknown'}`,
    });
  }

  if (parsed.zeroBacklog) {
    const sb = receipt.scoreboard || {};
    const nonContributorIssues = sb.nonContributorIssues !== undefined
      ? sb.nonContributorIssues
      : sb.openIssues;
    const ciGreen = Boolean(receipt.claims && receipt.claims.mainCiTerminalGreen === true);
    const passed = sb.openPrs === 0
      && nonContributorIssues === 0
      && sb.codeqlOpen === 0
      && sb.dependabotOpen === 0
      && sb.secretsOpen === 0
      && ciGreen;
    checks.push({
      kind: 'repo_claim_receipt',
      subject: 'zero_backlog',
      raw: parsed.zeroBacklog,
      expected: 'openPrs=0, nonContributorIssues=0, codeql=0, dependabot=0, secrets=0, mainCiTerminalGreen=true',
      actual: `openPrs=${sb.openPrs ?? 'unknown'}, nonContributorIssues=${nonContributorIssues ?? 'unknown'}, codeql=${sb.codeqlOpen ?? 'unknown'}, dependabot=${sb.dependabotOpen ?? 'unknown'}, secrets=${sb.secretsOpen ?? 'unknown'}, mainCiTerminalGreen=${ciGreen}`,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : 'mismatch',
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? 'Verified zero backlog (0 open PRs, 0 non-contributor issues, 0 security alerts, green main CI) via fresh --claim-receipt'
        : `Claimed zero backlog/session done, but fresh --claim-receipt reports openPrs=${sb.openPrs ?? 'unknown'}, nonContributorIssues=${nonContributorIssues ?? 'unknown'}, codeql=${sb.codeqlOpen ?? 'unknown'}, dependabot=${sb.dependabotOpen ?? 'unknown'}, secrets=${sb.secretsOpen ?? 'unknown'}, mainCiTerminalGreen=${ciGreen}`,
    });
  }

  if (parsed.durableRoutines) {
    const passed = Boolean(receipt.claims && receipt.claims.durableDailyRoutines === true);
    const missingLabels = receipt.routines && Array.isArray(receipt.routines.missingLabels)
      ? receipt.routines.missingLabels
      : [];
    checks.push({
      kind: 'repo_claim_receipt',
      subject: 'durable_routines',
      raw: parsed.durableRoutines,
      expected: true,
      actual: passed,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : 'mismatch',
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? 'Verified durable macOS daily routines via fresh --claim-receipt'
        : `Claimed durable daily routines active, but fresh --claim-receipt reports durableDailyRoutines=false (missing=[${missingLabels.join(', ')}])`,
    });
  }

  if (parsed.launchAgentsLoaded) {
    const req = receipt.routines && Array.isArray(receipt.routines.requiredLabels) ? receipt.routines.requiredLabels : [];
    const loaded = receipt.routines && Array.isArray(receipt.routines.loadedLabels) ? receipt.routines.loadedLabels : [];
    const missing = receipt.routines && Array.isArray(receipt.routines.missingLabels) ? receipt.routines.missingLabels : null;
    const passed = Boolean(req.length > 0 && Array.isArray(missing) && missing.length === 0 && loaded.length >= req.length);
    checks.push({
      kind: 'repo_claim_receipt',
      subject: 'launchagents_loaded',
      raw: parsed.launchAgentsLoaded,
      expected: true,
      actual: passed,
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : 'mismatch',
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? 'Verified required LaunchAgents are loaded via fresh --claim-receipt'
        : `Claimed LaunchAgents are loaded, but fresh --claim-receipt reports loaded=${loaded.length}/${req.length} missing=[${(missing || []).join(', ')}]`,
    });
  }

  for (const prNum of parsed.mergedToMainPrs) {
    const entry = Array.isArray(receipt.prs) ? receipt.prs.find((p) => p && p.number === prNum) : null;
    if (!entry && !requireReceipt) continue;
    const passed = Boolean(entry && entry.mergedToMain === true);
    checks.push({
      kind: 'repo_claim_receipt',
      subject: `pr_${prNum}_merged_to_main`,
      raw: `PR #${prNum} merged to main`,
      expected: true,
      actual: entry ? entry.reason : 'not_in_receipt',
      verifierId: 'claim-receipt',
      verifierKind: 'claim_receipt',
      passed,
      status: passed ? 'verified' : (entry ? 'mismatch' : 'missing_receipt'),
      missing: passed ? [] : ['claim_receipt_match'],
      message: passed
        ? `Verified PR #${prNum} merged to main via fresh --claim-receipt`
        : `Claimed PR #${prNum} merged to main, but fresh --claim-receipt reports ${entry ? entry.reason : 'PR not checked in receipt'}`,
    });
  }

  return checks;
}

function collectBashCommands(calls) {
  return (Array.isArray(calls) ? calls : [])
    .filter((c) => c && String(c.name || '').toLowerCase() === 'bash')
    .map((c) => String((c.input && (c.input.command || c.input.cmd)) || c.summary || ''))
    .filter(Boolean);
}

function commandVerifiedPersistedReceipt(commands) {
  return commands.some((cmd) => /--claim-receipt\b/.test(cmd) && !/--no-write-receipt\b/.test(cmd));
}

function commandVerifiedPrNumber(commands, num) {
  const token = String(num);
  for (const cmd of commands) {
    if (/--claim-receipt\b/.test(cmd) && !/--no-write-receipt\b/.test(cmd)) {
      const prsMatch = /--prs\s+(\d+(?:,\d+)*)(?!\d)/.exec(cmd);
      if (prsMatch && prsMatch[1].split(',').includes(token)) return true;
    }
    const viewMatches = cmd.match(/\bgh\s+pr\s+view\s+(\d+)\b/g) || [];
    if (viewMatches.some((m) => m.endsWith(` ${token}`))) return true;
    const pullMatches = cmd.match(/pulls\/(\d+)(?!\d)/g) || [];
    if (pullMatches.some((m) => m === `pulls/${token}`)) return true;
  }
  return false;
}

/**
 * Starter-rule check (soft reminder) when repo completion claims are made without a fresh
 * confirming receipt OR a specific matching verification command in the same turn.
 */
function evaluateRepoClaimStarterReminder(rawText, calls = [], options = {}) {
  const env = options.env || process.env;
  if (env && env.THUMBGATE_REPO_CLAIM_GATE === '0') return null;
  const parsed = parseRepoCompletionClaims(rawText);
  if (!parsed.hasAny) return null;

  const expectedRepo = resolveCurrentRepoSlug({ ...options, cwd: options.cwd || process.cwd() });
  const loc = resolveReceiptLocation(options, env);
  const receipt = readFreshClaimReceipt(loc.path, options.now ?? Date.now(), options.maxAgeMs ?? DEFAULT_RECEIPT_MAX_AGE_MS, expectedRepo, { isDefaultPath: loc.isDefaultPath });
  const commands = collectBashCommands(calls);
  const cmdText = commands.join('\n');
  const ranReceipt = commandVerifiedPersistedReceipt(commands);
  const gaps = [];

  if (parsed.codeqlZero && !(receipt && receipt.claims && receipt.claims.codeqlZero === true) && !ranReceipt && !/code-scanning\/alerts/i.test(cmdText)) {
    gaps.push('CodeQL=0');
  }
  if (parsed.zeroOpenPrs && !(receipt && receipt.scoreboard && receipt.scoreboard.openPrs === 0) && !ranReceipt && !/\bgh\s+pr\s+list\b/i.test(cmdText)) {
    gaps.push('0 open PRs');
  }
  if (parsed.zeroBacklog) {
    const sb = receipt && receipt.scoreboard ? receipt.scoreboard : {};
    const nonContributorIssues = sb.nonContributorIssues !== undefined
      ? sb.nonContributorIssues
      : sb.openIssues;
    const zeroAll = sb.openPrs === 0 && nonContributorIssues === 0 && sb.codeqlOpen === 0 && sb.dependabotOpen === 0 && sb.secretsOpen === 0 && Boolean(receipt && receipt.claims && receipt.claims.mainCiTerminalGreen === true);
    if (!zeroAll && !ranReceipt) gaps.push('zero-backlog/done');
  }
  if (parsed.durableRoutines && !(receipt && receipt.claims && receipt.claims.durableDailyRoutines === true) && !ranReceipt && !/\blaunchctl\s+list\b/i.test(cmdText)) {
    gaps.push('durable daily routines');
  }
  if (parsed.launchAgentsLoaded) {
    const req = receipt && receipt.routines && Array.isArray(receipt.routines.requiredLabels) ? receipt.routines.requiredLabels : [];
    const loaded = receipt && receipt.routines && Array.isArray(receipt.routines.loadedLabels) ? receipt.routines.loadedLabels : [];
    const missing = receipt && receipt.routines && Array.isArray(receipt.routines.missingLabels) ? receipt.routines.missingLabels : null;
    const agentsLoaded = Boolean(req.length > 0 && Array.isArray(missing) && missing.length === 0 && loaded.length >= req.length);
    if (!agentsLoaded && !ranReceipt && !/\blaunchctl\s+list\b/i.test(cmdText)) gaps.push('LaunchAgents loaded');
  }
  for (const num of parsed.mergedToMainPrs) {
    const verifiedInReceipt = Boolean(receipt && Array.isArray(receipt.prs) && receipt.prs.some((p) => p && p.number === num && p.mergedToMain === true));
    const verifiedInTurn = commandVerifiedPrNumber(commands, num);
    if (!verifiedInReceipt && !verifiedInTurn) gaps.push(`PR #${num} merged to main`);
  }

  if (gaps.length === 0) return null;
  return `Starter rule 4: the reply asserts repo state (${gaps.join(', ')}) without a fresh --claim-receipt or matching live check in this turn. Run autonomous-backlog-preflight.js --claim-receipt and paste the exact TRUE/FALSE ledger.`;
}

module.exports = {
  DEFAULT_RECEIPT_PATH,
  DEFAULT_RECEIPT_MAX_AGE_MS,
  parseGitHubRepoSlug,
  parseRepoCompletionClaims,
  readFreshClaimReceipt,
  resolveCurrentRepoSlug,
  evaluateRepoClaimReceiptChecks,
  evaluateRepoClaimStarterReminder,
};
