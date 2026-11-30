'use strict';

// `thumbgate init` keeps ThumbGate's local state (.thumbgate/: database, logs, install id) out of
// git. 2026-11-30 user report: in a new repo with no .gitignore, those files ended up staged.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const IGNORE_LINE = '.thumbgate/';
const COVERING_LINES = new Set(['.thumbgate', '.thumbgate/', '/.thumbgate', '/.thumbgate/', '.thumbgate/*', '/.thumbgate/*', '.thumbgate/**']);

function isGitWorkTree(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim() === 'true';
  } catch {
    return false;
  }
}

function ensureThumbgateIgnored(dir, { isGitRepo = isGitWorkTree } = {}) {
  const gitignorePath = path.join(dir, '.gitignore');
  const exists = fs.existsSync(gitignorePath);
  if (!exists && !isGitRepo(dir)) return { changed: false, reason: 'not-a-git-repo' };
  const current = exists ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const covered = current.split(/\r?\n/).some((line) => COVERING_LINES.has(line.trim()));
  if (covered) return { changed: false, reason: 'already-ignored' };
  const lead = current ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
  fs.appendFileSync(gitignorePath, `${lead}# ThumbGate local state (database, logs, install id)\n${IGNORE_LINE}\n`);
  return { changed: true, created: !exists, path: gitignorePath };
}

module.exports = { ensureThumbgateIgnored, IGNORE_LINE };
