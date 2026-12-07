'use strict';
// Commit-linked gate receipts. A prepare-commit-msg hook adds a `Gate-Receipt: <actionId>`
// trailer for each gate receipt that names a staged file and was recorded since the last commit.
// Fail-open: any problem leaves the commit message untouched; a commit is never blocked here.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { readAllReceipts } = require('./action-receipts');

const TRAILER_KEY = 'Gate-Receipt';
const ACTION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_MAX_TRAILERS = 20;
const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: /;

function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

// A receipt target may be absolute or repo-relative. Only paths inside the repo count.
function toRepoRelative(target, repoRoot) {
  if (!target || typeof target !== 'string') return null;
  const abs = path.isAbsolute(target) ? target : path.join(repoRoot, target);
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

// Receipts are read in the order they were written, so the newest ids are at the end.
function selectReceiptsForStagedFiles({
  receipts = [],
  stagedFiles = [],
  repoRoot,
  sinceIso = null,
  maxTrailers = DEFAULT_MAX_TRAILERS,
} = {}) {
  const staged = new Set(stagedFiles.map(toPosix));
  const since = sinceIso ? Date.parse(sinceIso) : null;
  const seen = new Set();
  const ids = [];
  for (const receipt of receipts) {
    if (!receipt || typeof receipt.actionId !== 'string') continue;
    if (!ACTION_ID_PATTERN.test(receipt.actionId)) continue;
    const rel = toRepoRelative(receipt.target, repoRoot);
    if (!rel || !staged.has(rel)) continue;
    if (since !== null) {
      const at = Date.parse(receipt.recordedAt);
      if (!Number.isFinite(at) || at < since) continue;
    }
    if (seen.has(receipt.actionId)) continue;
    seen.add(receipt.actionId);
    ids.push(receipt.actionId);
  }
  return ids.slice(-maxTrailers);
}

function buildTrailerLines(actionIds) {
  return actionIds
    .filter((id) => typeof id === 'string' && ACTION_ID_PATTERN.test(id))
    .map((id) => `${TRAILER_KEY}: ${id}`);
}

// Puts trailers after the message body and before git's commented template.
// Idempotent: a trailer already present is not added twice.
function addTrailers(message, trailerLines) {
  if (!trailerLines.length) return message;
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  const present = new Set(lines.filter((l) => l.startsWith(`${TRAILER_KEY}: `)));
  const fresh = trailerLines.filter((l) => !present.has(l));
  if (!fresh.length) return message;

  const commentAt = lines.findIndex((l) => l.startsWith('#'));
  const bodyEnd = commentAt === -1 ? lines.length : commentAt;
  const body = lines.slice(0, bodyEnd);
  const rest = lines.slice(bodyEnd);
  while (body.length && body[body.length - 1].trim() === '') body.pop();
  if (!body.length || body.every((l) => l.trim() === '')) return message;

  // A trailer block is the last paragraph of the body, and only counts when it is not the subject line.
  let lastBlank = -1;
  body.forEach((l, i) => { if (l.trim() === '') lastBlank = i; });
  const lastParagraph = lastBlank === -1 ? [] : body.slice(lastBlank + 1);
  const joinsTrailerBlock = lastParagraph.length > 0 && lastParagraph.every((l) => TRAILER_LINE.test(l));
  const out = [...body, ...(joinsTrailerBlock ? [] : ['']), ...fresh];
  if (rest.length) {
    out.push('', ...rest);
    return out.join('\n');
  }
  return out.join('\n') + (message.endsWith('\n') ? '\n' : '');
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function stagedFilesIn(repoRoot) {
  const out = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], repoRoot);
  return out.split('\0').filter(Boolean);
}

function lastCommitIso(repoRoot) {
  try {
    return git(['log', '-1', '--format=%cI'], repoRoot).trim() || null;
  } catch {
    return null; // no commits yet
  }
}

function runPrepareCommitMsg(messagePath, options = {}) {
  const repoRoot = options.repoRoot || git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
  const stagedFiles = options.stagedFiles || stagedFilesIn(repoRoot);
  if (!stagedFiles.length) return { changed: false, reason: 'nothing staged' };
  const sinceIso = options.sinceIso !== undefined ? options.sinceIso : lastCommitIso(repoRoot);
  const receipts = options.receipts || readAllReceipts(options.receiptOptions || {});
  const actionIds = selectReceiptsForStagedFiles({
    receipts,
    stagedFiles,
    repoRoot,
    sinceIso,
    maxTrailers: options.maxTrailers || DEFAULT_MAX_TRAILERS,
  });
  if (!actionIds.length) return { changed: false, reason: 'no gate receipts for staged files' };
  const original = fs.readFileSync(messagePath, 'utf8');
  const updated = addTrailers(original, buildTrailerLines(actionIds));
  if (updated === original) return { changed: false, reason: 'unchanged' };
  fs.writeFileSync(messagePath, updated);
  return { changed: true, count: actionIds.length };
}

module.exports = {
  TRAILER_KEY,
  ACTION_ID_PATTERN,
  toRepoRelative,
  selectReceiptsForStagedFiles,
  buildTrailerLines,
  addTrailers,
  runPrepareCommitMsg,
};

if (require.main === module) {
  const [command, messagePath] = process.argv.slice(2);
  if (command === 'prepare' && messagePath) {
    try {
      runPrepareCommitMsg(messagePath);
    } catch (error) {
      process.stderr.write(`commit-gate-receipts: skipped (${error.message})\n`);
    }
  }
  process.exit(0); // fail-open: never block the commit
}
