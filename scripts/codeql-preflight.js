#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SHELL_SPAWN_RE = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:\/bin\/)?(?:sh|bash|zsh|dash)['"]/;
const OVERLAPPING_QUOTE_ESCAPE_RE = /\(\?:\\\\\.\|\[\^["']\]\)[+*]/;
const URL_SUBSTRING_RE = /\.(?:includes|indexOf|startsWith)\s*\(\s*['"]https?:\/\/[^'"]+['"]\s*\)/;
const WEAK_HASH_RE = /createHash\s*\(\s*['"](?:sha256|sha1|md5)['"]\s*\)/;
const OAUTH_CRED_HINT_RE = /(?:OAuthFetch|\b(?:password|passwd|idToken|id_token|accessToken|access_token)\b)/;

function isJsFile(filePath) {
  return /\.(?:[cm]?js|[cm]?ts)$/.test(String(filePath || ''));
}

function scanSource(filePath, content, { includeAdvisory = false } = {}) {
  const findings = [];
  if (!isJsFile(filePath)) return findings;
  const text = String(content || '');
  const lines = text.split(/\r?\n/);
  const hasOauthHint = OAUTH_CRED_HINT_RE.test(text);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    if (SHELL_SPAWN_RE.test(line)) {
      findings.push({
        rule: 'codeql/shell-command-injection',
        severity: 'error',
        file: filePath,
        line: i + 1,
        message: 'Spawning sh/bash/zsh directly triggers CodeQL command-line-injection alerts; invoke the target binary with shell: false.',
      });
    }
    if (OVERLAPPING_QUOTE_ESCAPE_RE.test(line)) {
      findings.push({
        rule: 'codeql/redos-overlapping-escape',
        severity: 'error',
        file: filePath,
        line: i + 1,
        message: 'Quoted escape regex overlaps backslash inside [^"]; exclude backslash ([^"\\\\]) or use a linear character scanner.',
      });
    }
    if (URL_SUBSTRING_RE.test(line)) {
      findings.push({
        rule: 'codeql/incomplete-url-substring-sanitization',
        severity: 'error',
        file: filePath,
        line: i + 1,
        message: 'Substring URL check triggers CodeQL js/incomplete-url-substring-sanitization; parse with new URL() and check protocol + hostname.',
      });
    }
    if (includeAdvisory && hasOauthHint && WEAK_HASH_RE.test(line)) {
      findings.push({
        rule: 'codeql/insufficient-password-hash-advisory',
        severity: 'warning',
        file: filePath,
        line: i + 1,
        message: 'Fast hash in a file referencing OAuth/password data may trigger CodeQL js/insufficient-password-hash; verify whether scryptSync is needed.',
      });
    }
  }
  return findings;
}

function listChangedFiles({ cwd, base, head, staged }) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['diff', '--name-only', '--diff-filter=ACMR', `${base}...${head}`];
  const out = execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function readTargetContent(rel, { cwd, head, staged, explicitFiles }) {
  if (explicitFiles) {
    const abs = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return fs.readFileSync(abs, 'utf8');
  }
  const spec = staged ? `:${rel}` : `${head}:${rel}`;
  try {
    return execFileSync('git', ['show', spec], { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function runPreflight({ cwd = process.cwd(), base = 'origin/main', head = 'HEAD', staged = false, files = null, includeAdvisory = false } = {}) {
  const explicitFiles = Array.isArray(files) && files.length > 0;
  const targets = explicitFiles
    ? files
    : listChangedFiles({ cwd, base, head, staged });
  const findings = [];
  for (const rel of targets) {
    if (!isJsFile(rel)) continue;
    const content = readTargetContent(rel, { cwd, head, staged, explicitFiles });
    if (content === null) continue;
    findings.push(...scanSource(rel, content, { includeAdvisory }));
  }
  const errors = findings.filter((f) => f.severity === 'error');
  return {
    ok: errors.length === 0,
    checkedFiles: targets.filter(isJsFile).length,
    errorCount: errors.length,
    warningCount: findings.length - errors.length,
    findings,
  };
}

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD', staged: false, files: [], json: false, includeAdvisory: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--staged') opts.staged = true;
    else if (arg === '--advisory') opts.includeAdvisory = true;
    else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (arg === '--head' && argv[i + 1]) opts.head = argv[++i];
    else if (arg === '--files' && argv[i + 1]) opts.files.push(...argv[++i].split(',').filter(Boolean));
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const result = runPreflight({
    cwd: process.cwd(),
    base: opts.base,
    head: opts.head,
    staged: opts.staged,
    files: opts.files.length > 0 ? opts.files : null,
    includeAdvisory: opts.includeAdvisory,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(`codeql-preflight PASS (${result.checkedFiles} JS/TS file(s), 0 errors, ${result.warningCount} warning(s)).\n`);
  } else {
    process.stdout.write(`codeql-preflight FAIL (${result.errorCount} error(s) in ${result.checkedFiles} JS/TS file(s)):\n`);
    for (const f of result.findings) {
      process.stdout.write(`- [${f.severity}] ${f.file}:${f.line} ${f.rule}: ${f.message}\n`);
    }
  }
  return result.ok ? 0 : 2;
}

if (require.main === module) process.exit(main());

module.exports = { scanSource, runPreflight, parseArgs, main };
