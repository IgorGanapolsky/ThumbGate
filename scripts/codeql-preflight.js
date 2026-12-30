#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SHELL_SPAWN_RE = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:\/bin\/)?(?:sh|bash|zsh|dash)['"]/g;
const OVERLAPPING_QUOTE_ESCAPE_RE = /\(\?:\\\\\.\|\[\^["']\]\)[+*]/g;
const URL_SUBSTRING_RE = /\.(?:includes|indexOf|startsWith)\s*\(\s*['"]https?:\/\/[^'"]+['"]\s*\)/g;
const POLYNOMIAL_TRIM_RE = /\/\^[^/\n|]{1,12}[+*]\|[^/\n\s]{1,12}[+*]\$\/[a-z]{0,6}/g;
const BACKSLASH_INSERT_REPLACE_RE = /\.replace\s*\(\s*\/\\?['"|]\/g\s*,\s*['"]\\\\['"|]['"]\s*\)/g;
const DOUBLES_BACKSLASH_RE = /\.replace(?:All)?\s*\(\s*(?:\/\\\\\/g|['"]\\\\['"])\s*,\s*['"]\\\\\\\\['"]\s*\)/;
const WEAK_HASH_RE = /createHash\s*\(\s*['"](?:sha256|sha1|md5)['"]\s*\)/g;
const OAUTH_CRED_HINT_RE = /(?:OAuthFetch|\b(?:password|passwd|idToken|id_token|accessToken|access_token)\b)/;

const RULES = [
  { rule: 'codeql/shell-command-injection', severity: 'error', re: SHELL_SPAWN_RE, message: 'Spawning sh/bash/zsh directly triggers CodeQL command-line-injection alerts; invoke the target binary with shell: false.' },
  { rule: 'codeql/redos-overlapping-escape', severity: 'error', re: OVERLAPPING_QUOTE_ESCAPE_RE, message: 'Quoted escape regex overlaps backslash inside [^"]; exclude backslash ([^"\\\\]) or use a linear character scanner.' },
  { rule: 'codeql/incomplete-url-substring-sanitization', severity: 'error', re: URL_SUBSTRING_RE, message: 'Substring URL check triggers CodeQL js/incomplete-url-substring-sanitization; parse with new URL() and check protocol + hostname.' },
  { rule: 'codeql/polynomial-redos-trim', severity: 'error', re: POLYNOMIAL_TRIM_RE, message: 'Leading/trailing alternation trim regex triggers CodeQL js/polynomial-redos; use linear start/end pointer trimming.' },
];

function isJsFile(filePath) {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(String(filePath || ''));
}

function stripCommentsPreservingLines(src) {
  let out = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
    } else if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
    } else if (ch === '/' && next === '/' && (i === 0 || /[\s;,)}{[\](]/.test(src[i - 1]))) {
      while (i < src.length && src[i] !== '\n') { out += ' '; i += 1; }
      if (i < src.length) out += '\n';
    } else if (ch === '/' && next === '*' && (i === 0 || src[i - 1] !== '\\')) {
      out += '  ';
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < src.length) { out += '  '; i += 1; }
    } else {
      out += ch;
    }
  }
  return out;
}

function lineAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function extractSameChainPrefix(cleaned, endIdx) {
  let depth = 0;
  let i = endIdx - 1;
  for (; i >= 0; i -= 1) {
    const ch = cleaned[i];
    if (ch === ')' || ch === ']') {
      depth += 1;
    } else if (ch === '(' || ch === '[') {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0) {
      if (ch === ';' || ch === '{' || ch === '}' || ch === ',') break;
      if (ch === '\n') {
        let j = i + 1;
        while (j < endIdx && (cleaned[j] === ' ' || cleaned[j] === '\t' || cleaned[j] === '\r')) j += 1;
        if (cleaned[j] !== '.') break;
      }
    }
  }
  return cleaned.slice(i + 1, endIdx);
}

function scanSource(filePath, content, { includeAdvisory = false } = {}) {
  const findings = [];
  if (!isJsFile(filePath)) return findings;
  const cleaned = stripCommentsPreservingLines(String(content || ''));
  const activeRules = includeAdvisory && OAUTH_CRED_HINT_RE.test(cleaned)
    ? [...RULES, { rule: 'codeql/insufficient-password-hash-advisory', severity: 'warning', re: WEAK_HASH_RE, message: 'Fast hash in a file referencing OAuth/password data may trigger CodeQL js/insufficient-password-hash; verify whether scryptSync is needed.' }]
    : RULES;
  for (const spec of activeRules) {
    spec.re.lastIndex = 0;
    let match;
    while ((match = spec.re.exec(cleaned)) !== null) {
      findings.push({ rule: spec.rule, severity: spec.severity, file: filePath, line: lineAt(cleaned, match.index), message: spec.message });
    }
  }
  BACKSLASH_INSERT_REPLACE_RE.lastIndex = 0;
  let escMatch;
  while ((escMatch = BACKSLASH_INSERT_REPLACE_RE.exec(cleaned)) !== null) {
    const chainBefore = extractSameChainPrefix(cleaned, escMatch.index);
    if (!DOUBLES_BACKSLASH_RE.test(chainBefore)) {
      findings.push({
        rule: 'codeql/incomplete-escape-sanitization',
        severity: 'error',
        file: filePath,
        line: lineAt(cleaned, escMatch.index),
        message: 'Escaping quotes or pipes with backslashes without escaping backslashes first triggers CodeQL js/incomplete-sanitization.',
      });
    }
  }
  return findings;
}

function listChangedFiles({ cwd, base, head, staged }) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...${head}`];
  const out = execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return out.split('\0').filter((s) => s.length > 0);
}

function readTargetContent(rel, { cwd, head, staged, explicitFiles }) {
  if (staged) {
    const gitRel = path.posix.normalize((path.isAbsolute(rel) ? path.relative(cwd, rel) : rel).split(path.sep).join('/'));
    try {
      return { ok: true, content: execFileSync('git', ['show', `:${gitRel}`], { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }) };
    } catch (err) {
      return { ok: false, error: `cannot read staged ${rel}: ${String(err?.stderr || err?.message || 'git show failed').trim().slice(0, 120)}` };
    }
  }
  if (explicitFiles) {
    const abs = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    try {
      if (!fs.statSync(abs).isFile()) return { ok: false, error: `not a regular file: ${rel}` };
      return { ok: true, content: fs.readFileSync(abs, 'utf8') };
    } catch (err) {
      return { ok: false, error: `cannot read ${rel}: ${String(err?.message || 'read failed').slice(0, 120)}` };
    }
  }
  try {
    return { ok: true, content: execFileSync('git', ['show', `${head}:${rel}`], { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }) };
  } catch (err) {
    return { ok: false, error: `cannot read ${head}:${rel}: ${String(err?.stderr || err?.message || 'git show failed').trim().slice(0, 120)}` };
  }
}

function runPreflight({ cwd = process.cwd(), base = 'origin/main', head = 'HEAD', staged = false, files = null, includeAdvisory = false } = {}) {
  const explicitFiles = Array.isArray(files) && files.length > 0;
  const targets = explicitFiles
    ? files
    : listChangedFiles({ cwd, base, head, staged });
  const findings = [];
  let checkedFiles = 0;
  for (const rel of targets) {
    if (!isJsFile(rel)) continue;
    const read = readTargetContent(rel, { cwd, head, staged, explicitFiles });
    if (!read.ok) {
      findings.push({ rule: 'codeql/unreadable-target', severity: 'error', file: rel, line: 1, message: read.error });
      continue;
    }
    checkedFiles += 1;
    findings.push(...scanSource(rel, read.content, { includeAdvisory }));
  }
  const errors = findings.filter((f) => f.severity === 'error');
  return {
    ok: errors.length === 0,
    checkedFiles,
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
