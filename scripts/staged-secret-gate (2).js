'use strict';

// A `git commit` writes whatever is staged into history for good. The tool-input secret guard only sees the commit
// command text, never the staged files, so a key sitting in a staged file went through (measured 25 Nov 2026,
// tests/commit-secret-and-rm-gates.test.js). This reads the lines the commit would ADD and runs the secret scanner's
// high-confidence provider patterns over them.
//
// Decision: deny, not warn. A key committed once is in every clone and needs rotating, a blocked commit costs one retry
// after unstaging the key, and the secret guard already denies the same key in any other tool input.
// What is read, per commit mode:
//   plain commit          -> the index against HEAD
//   -a / --all            -> the working tree of tracked files against HEAD
//   <paths> (--only)      -> those paths' working tree against HEAD
//   -i <paths>            -> the index (other paths) plus those paths' working tree against HEAD
//   `git add X && git commit` in one command -> also X as it is on disk, since it is staged only after this check runs
// `git -C <dir>` and a preceding `cd <dir>` choose the repository; a `cd` inside a subshell that has closed does not.
// A scan git could not finish (too large, timed out) is reported as incomplete instead of passing silently.
// Left out on purpose: the generic `password = ...` assignment pattern (too many false positives in diffs), removed
// lines, `but commit` (GitButler) and commits made by a script.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { SECRET_PATTERNS } = require('./secret-scanner');

const lineFingerprint = (text) => crypto.createHash('sha256').update(String(text).trim()).digest('hex');

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF_FLAGS = ['-U0', '--no-color', '--text', '--no-ext-diff', '--no-textconv'];
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_STREAM_BYTES = 256 * 1024 * 1024;
const DEFAULT_MIN_TMP_FREE_BYTES = 32 * 1024 * 1024;
const CAPPED_GIT_FLAG = '--capped-git';
const CHUNK_SIZE = 256 * 1024;
const MAX_LINE_WINDOW = 64 * 1024;
const OVERLAP_CHARS = 512;
const MAX_CREDENTIAL_CARRY = 32 * 1024;
const CREDENTIAL_PREFIX_G_RE = /\b(?:eyJ|[sS][kK]-[aA][nN][tT]-|sk-(?:proj-|svcacct-|admin-)?|(?:gh[pousr]|github_pat)_|sk_live_|xox[abprs]-)/g;
const STDERR_MAX_BUFFER = 1 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 500;
const PEM_HEADER_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/;
const MID_SCAN_ERR_RE = /no space left|write failure|disk quota|file too large|i\/o error|enospc|edquot|efbig/i;
const BENIGN_GIT_ERR_RE = /not a git repository|did not match any file|unknown revision|bad revision|ambiguous argument|outside repository/i;
const TEMP_UNAVAILABLE_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR']);
const TEMP_SPACE_CODES = new Set(['ENOSPC', 'EDQUOT']);

// A shell command boundary: start, newline, ; & | ( or { — with any leading whitespace.
const BOUNDARY = String.raw`(?:^|[\n;&|({])\s*`;
const COMMIT_RE = new RegExp(`${BOUNDARY}git((?:\\s+-[cC]\\s+(?:"[^"]*"|'[^']*'|\\S+))*)\\s+commit\\b([^;&|\\n)]*)`, 'g');
const STAGE_RE = new RegExp(`${BOUNDARY}git((?:\\s+-[cC]\\s+(?:"[^"]*"|'[^']*'|\\S+))*)\\s+(?:add|stage)\\b([^;&|\\n)]*)`, 'g');
const CD_RE = new RegExp(`${BOUNDARY}cd\\s+("[^"]*"|'[^']*'|[^\\s;&|)]+)`, 'g');

// Shell word splitting: quotes may sit inside a word (-m"fix config" is one argument), backslash escapes outside '...'.
function tokenize(text) {
  const out = [];
  const s = String(text || '');
  let cur = '';
  let inWord = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (/\s/.test(ch)) { if (inWord) { out.push(cur); cur = ''; inWord = false; } continue; }
    inWord = true;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      cur += end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
      i = end === -1 ? s.length : end;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') { if (s[j] === '\\' && j + 1 < s.length) j += 1; cur += s[j]; j += 1; }
      i = j;
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[i + 1]; i += 1;
    } else {
      cur += ch;
    }
  }
  if (inWord) out.push(cur);
  return out;
}

function resolveDir(base, dir) {
  if (!dir) return base;
  if (dir === '~' || dir.startsWith('~/')) return path.join(os.homedir(), dir.slice(2));
  return path.resolve(base, dir);
}

// True when the text between `from` and `to` closes a subshell/group that was open at `from`.
function leavesScope(text, from, to) {
  let depth = 0;
  for (let i = from; i < to; i += 1) {
    if (text[i] === '(' || text[i] === '{') depth += 1;
    else if (text[i] === ')' || text[i] === '}') { depth -= 1; if (depth < 0) return true; }
  }
  return false;
}

function dirAt(text, index, base) {
  let dir = base;
  CD_RE.lastIndex = 0;
  let c;
  while ((c = CD_RE.exec(text)) && c.index < index) {
    if (leavesScope(text, c.index + c[0].length, index)) continue; // `(cd x && ...); git commit` stays in base
    dir = resolveDir(dir, tokenize(c[1])[0] || '');
  }
  return dir;
}

function applyGlobals(dir, globalText) {
  const globals = tokenize(globalText || '');
  let out = dir;
  for (let i = 0; i < globals.length; i += 1) {
    if (globals[i] === '-C' && i + 1 < globals.length) { out = resolveDir(out, globals[i + 1]); i += 1; } else if (globals[i] === '-c') i += 1;
  }
  return out;
}

function commitInvocations(command, cwd) {
  const out = [];
  const text = String(command || '');
  const base = cwd || process.cwd();
  COMMIT_RE.lastIndex = 0;
  let m;
  while ((m = COMMIT_RE.exec(text))) {
    const dir = applyGlobals(dirAt(text, m.index, base), m[1]);
    // `git add X && git commit`: X is staged only after this check runs, so read X from disk too.
    const staged = [];
    STAGE_RE.lastIndex = 0;
    let a;
    while ((a = STAGE_RE.exec(text)) && a.index < m.index) {
      if (leavesScope(text, a.index + a[0].length, m.index)) continue;
      const addDir = applyGlobals(dirAt(text, a.index, base), a[1]);
      if (addDir === dir) staged.push(...tokenize(a[2]));
    }
    out.push({ flags: m[2] || '', dir, staged });
  }
  return out;
}

// Commit options whose value is the next token (when not attached, e.g. -m"msg" or --file=x).
const SHORT_WITH_VALUE = new Set(['m', 'F', 'C', 'c', 't']);
const LONG_WITH_VALUE = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--author', '--date',
  '--cleanup', '--fixup', '--squash', '--template', '--trailer', '--pathspec-from-file']);

function parseCommitFlags(flags) {
  const tokens = tokenize(flags);
  const opts = { all: false, include: false, dryRun: false, pathspecs: [], pathspecFromFile: null, pathspecNul: false };
  let afterDashDash = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (afterDashDash) { opts.pathspecs.push(t); continue; }
    if (t === '--') { afterDashDash = true; continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (name === '--all') opts.all = true;
      else if (name === '--include') opts.include = true;
      else if (name === '--dry-run' || name === '--help') opts.dryRun = true;
      else if (name === '--pathspec-file-nul') opts.pathspecNul = true;
      if (LONG_WITH_VALUE.has(name)) {
        const value = eq === -1 ? tokens[i + 1] : t.slice(eq + 1);
        if (name === '--pathspec-from-file') opts.pathspecFromFile = value == null ? '' : value;
        if (eq === -1) i += 1;
      }
      continue;
    }
    if (t.startsWith('-') && t.length > 1) {
      const cluster = t.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const ch = cluster[j];
        if (ch === 'a') opts.all = true;
        else if (ch === 'i') opts.include = true;
        else if (ch === 'h') opts.dryRun = true;
        if (SHORT_WITH_VALUE.has(ch)) { if (j === cluster.length - 1) i += 1; break; } // rest of cluster is the value
      }
      continue;
    }
    opts.pathspecs.push(t);
  }
  return opts;
}

// #5622 (2 Dec 2026): a clean commit from a worktree under macOS /private/tmp was refused as "scan incomplete". The
// macOS cause was not reproduced (on Linux the same layout scans clean), so this removes the two likely ones and makes
// the next refusal say exactly what happened:
//  - the scan's own git calls turn off git's file-system monitor (a fresh worktree can wait on its daemon) and take
//    no optional locks (GIT_OPTIONAL_LOCKS=0: a read never waits on, or writes, index.lock next to a parallel agent);
//  - one time budget for all git calls of the scan (20 s, THUMBGATE_COMMIT_SCAN_MS up to 50 s) on top of the 10 s per
//    call, so up to six slow calls per commit (and several commits per command) cannot outlast the host's 60 s hook
//    time-out (which would let the commit through); the cap keeps the setting under that time-out too;
//  - every incomplete verdict names its cause: error code or signal, milliseconds, and whether the folder existed.
// A scan that did not finish still refuses: git that could not start counts as not finished, as before.
const SCAN_CONFIG = ['-c', 'core.fsmonitor=false'];
const DEFAULT_SCAN_BUDGET_MS = 20000;
const MAX_SCAN_BUDGET_MS = 50000; // under Claude Code's default 60 s hook time-out
const PER_CALL_MS = 10000; // as before: one git call never runs past Cursor's 10 s hook time-out
let scanDeadline = 0;

function scanBudgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_COMMIT_SCAN_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, MAX_SCAN_BUDGET_MS) : DEFAULT_SCAN_BUDGET_MS;
}

function git(args, dir, { spawn = spawnSync, now = Date.now, deadline = scanDeadline } = {}) {
  const remaining = deadline ? deadline - now() : scanBudgetMs();
  if (remaining <= 0) return { ok: false, incomplete: true, cause: `scan time budget of ${scanBudgetMs() / 1000} s used up`, out: '' };
  const started = now();
  const res = spawn('git', [...SCAN_CONFIG, ...args], {
    cwd: dir, encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: Math.min(remaining, PER_CALL_MS),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C' },
  });
  if (res.error || res.signal) {
    const code = (res.error && res.error.code) || res.signal;
    const ms = now() - started;
    let folder = 'folder exists';
    try { if (dir && !fs.existsSync(dir)) folder = 'folder missing'; } catch { /* unknown */ }
    const what = code === 'ENOBUFS' ? 'over 16 MB of changes' : code === 'ETIMEDOUT' ? 'git ran out of time' : 'git stopped';
    return { ok: false, incomplete: true, cause: `${what}: ${code}, ${ms} ms, git ${args[0]}, ${folder}${dir ? ` (${dir})` : ''}`, out: '' };
  }
  if (res.status !== 0) return { ok: false, incomplete: false, status: res.status, stderr: String(res.stderr || ''), hadOut: Boolean(res.stdout), out: '' };
  return { ok: true, incomplete: false, status: 0, stderr: String(res.stderr || ''), out: res.stdout || '' };
}

function baseTree(dir, gitOpts) {
  return git(['rev-parse', '--verify', '-q', 'HEAD'], dir, gitOpts).ok ? 'HEAD' : EMPTY_TREE;
}

function formatSizeCap(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function extractStderrSummary(stderr) {
  const text = String(stderr || '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^(?:fatal|error):/i.test(lines[i])) return lines[i].slice(-120);
  }
  return text.slice(-120);
}

function readPathspecFile(dir, opts) {
  const file = opts.pathspecFromFile;
  if (!file || file === '-') return null; // stdin: cannot be read here
  try {
    const raw = fs.readFileSync(path.resolve(dir, file), 'utf8');
    return raw.split(opts.pathspecNul ? '\0' : /\r?\n/).map((p) => p.trim()).filter(Boolean);
  } catch { return null; }
}

// The `git diff` calls whose added lines this commit would write. Null for a dry run.
function diffArgsFor(flags, dir = process.cwd()) {
  const opts = parseCommitFlags(flags);
  if (opts.dryRun) return null;
  const head = baseTree(dir);
  let paths = opts.pathspecs.slice();
  if (opts.pathspecFromFile !== null) {
    const fromFile = readPathspecFile(dir, opts);
    // Unreadable (or stdin): read every tracked change in the working tree rather than guess the index alone.
    if (!fromFile) return [['diff', head, ...DIFF_FLAGS]];
    paths.push(...fromFile);
  }
  if (paths.length) {
    const worktree = ['diff', head, ...DIFF_FLAGS, '--', ...paths];
    if (!opts.include) return [worktree];
    return [['diff', '--cached', ...DIFF_FLAGS, '--', '.', ...paths.map((p) => `:(exclude)${p}`)], worktree];
  }
  if (opts.all) return [['diff', head, ...DIFF_FLAGS]];
  return [['diff', '--cached', ...DIFF_FLAGS]];
}

// Added lines of a unified diff. `+++ ` is a file header only between hunks: inside a hunk `+++counter;` is the
// added line `++counter;`.
function addedLines(diffText) {
  const lines = [];
  let file = '';
  let inHunk = false;
  for (const line of String(diffText).split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (!inHunk && line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); continue; }
    if (!inHunk && line.startsWith('--- ')) continue;
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && line.startsWith('+')) lines.push({ file, text: line.slice(1) });
  }
  return lines;
}

function isTokenChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45 || code === 46;
}

function computeWindowCarry(lineBuf, onOverflow, hasBefore = false) {
  let i = lineBuf.length - 1;
  while (i >= 0 && isTokenChar(lineBuf.charCodeAt(i))) i -= 1;
  const runStart = i + 1;
  if (lineBuf.length - runStart < OVERLAP_CHARS) return lineBuf.slice(-OVERLAP_CHARS);
  const tail = lineBuf.slice(runStart);
  const lastDot = tail.lastIndexOf('.');
  const prevDot = lastDot > 0 ? tail.lastIndexOf('.', lastDot - 1) : -1;
  const thirdLastDot = prevDot > 0 ? tail.lastIndexOf('.', prevDot - 1) : -1;
  const lastDash = tail.lastIndexOf('-');
  const lastUnder = tail.lastIndexOf('_');
  CREDENTIAL_PREFIX_G_RE.lastIndex = Math.max(0, thirdLastDot + 1);
  let bestCand = -1;
  let keepBefore = 0;
  let m;
  while ((m = CREDENTIAL_PREFIX_G_RE.exec(tail)) !== null) {
    if (hasBefore && runStart === 0 && m.index === 0) continue;
    const p = m[0];
    const after = m.index + p.length;
    const live = p === 'eyJ' ? m.index > thirdLastDot
      : /^sk-(?:ant|proj|svcacct|admin)-$/i.test(p) ? lastDot < after
      : p.startsWith('xox') ? (lastDot < after && lastUnder < after)
      : p === 'github_pat_' ? (lastDot < after && lastDash < after)
      : (lastDot < after && lastDash < after && lastUnder < after);
    if (!live) continue;
    const credLen = tail.length - m.index;
    // `eyJ` is also how base64 of any JSON starts, e.g. an inline source map (`data:application/json;base64,eyJ...`).
    // Only an oversized run right after `base64,` is data; a normal-length JWT there is still carried across windows.
    const dataUriRun = p === 'eyJ' && m.index === 0 && /base64,$/i.test(lineBuf.slice(Math.max(0, runStart - 7), runStart));
    if (dataUriRun && credLen > MAX_CREDENTIAL_CARRY) continue;
    if (credLen > MAX_CREDENTIAL_CARRY) { if (onOverflow) onOverflow(); continue; }
    if (credLen >= OVERLAP_CHARS && bestCand === -1) { bestCand = runStart + m.index; if (dataUriRun) keepBefore = 7; }
  }
  // A carried data-URI run keeps its `base64,` so the next window still knows it is data.
  return bestCand !== -1 ? lineBuf.slice(Math.max(0, bestCand - 1 - keepBefore)) : lineBuf.slice(-OVERLAP_CHARS);
}

function createTrimmedLineHasher() {
  const running = crypto.createHash('sha256');
  let snapshot = null;
  let started = false;
  let pendingHigh = '';
  return {
    update(chunk) {
      let s = pendingHigh + String(chunk || '');
      pendingHigh = '';
      if (!s) return;
      if (!started) { s = s.trimStart(); if (!s) return; started = true; }
      const core = s.trimEnd();
      const trail = s.slice(core.length);
      if (core.length > 0) {
        const last = core.charCodeAt(core.length - 1);
        if (!trail && last >= 0xd800 && last <= 0xdbff) {
          if (core.length > 1) running.update(core.slice(0, -1));
          pendingHigh = core.slice(-1);
          snapshot = running.copy();
        } else { running.update(core); snapshot = running.copy(); if (trail) running.update(trail); }
      } else if (trail) running.update(trail);
    },
    digest() { const target = snapshot || running; if (pendingHigh) { target.update(pendingHigh); pendingHigh = ''; } return target.digest('hex'); },
  };
}

function recordFinding(file, pattern, fp, findings, seen) {
  const key = `${pattern.id}:${file}:${fp}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({ id: pattern.id, label: pattern.label, source: 'staged-commit', path: file, fingerprint: fp, reason: `${pattern.label} staged in ${file}` });
}

function matchLinePatterns(text, hitIds, hits, { hasBefore = false, hasAfter = false } = {}) {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.id === 'generic_assignment' || pattern.id === 'pem_private_key' || hitIds.has(pattern.id)) continue;
    pattern.regex.lastIndex = 0;
    let m;
    while ((m = pattern.regex.exec(text)) !== null) {
      if (m[0] === '') { pattern.regex.lastIndex += 1; continue; }
      const end = m.index + m[0].length;
      if ((hasBefore && m.index === 0) || (hasAfter && end === text.length)) continue;
      hitIds.add(pattern.id);
      hits.push(pattern);
      break;
    }
  }
  if (!hitIds.has('pem_private_key') && PEM_HEADER_RE.test(text)) {
    hitIds.add('pem_private_key');
    hits.push({ id: 'pem_private_key', label: 'Private key block' });
  }
}

function flushLineHits(file, hits, fp, findings, seen) {
  for (const pattern of hits) {
    if (pattern.id === 'pem_private_key') {
      const key = `pem_private_key:${file}`;
      if (!seen.has(key)) { seen.add(key); findings.push({ id: 'pem_private_key', label: 'Private key block', source: 'staged-commit', path: file, reason: `Private key block staged in ${file}` }); }
    } else recordFinding(file, pattern, fp, findings, seen);
  }
}

function matchLineText(file, text, findings, seen, fixedFingerprint = null) {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.id === 'generic_assignment' || pattern.id === 'pem_private_key') continue;
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) recordFinding(file, pattern, fixedFingerprint || lineFingerprint(text), findings, seen);
  }
  if (PEM_HEADER_RE.test(text)) {
    const key = `pem_private_key:${file}`;
    if (!seen.has(key)) { seen.add(key); findings.push({ id: 'pem_private_key', label: 'Private key block', source: 'staged-commit', path: file, reason: `Private key block staged in ${file}` }); }
  }
}

function matchLines(lines) {
  const findings = [];
  const seen = new Set();
  for (const { file, text } of lines) matchLineText(file, text, findings, seen);
  return findings;
}

// Incremental unified-diff scanner bounding per-line regex input to MAX_LINE_WINDOW with OVERLAP_CHARS overlap,
// while computing exact whole-line SHA-256 fingerprints in O(1) memory for >64 KiB lines (secret-allow parity).
function createDiffLineScanner(onAddedLine, { onWindowedLineEnd = null, onTokenOverflow = null } = {}) {
  let file = '';
  let inHunk = false;
  let lineBuf = '';
  let lineState = 'start'; // 'start' | 'added' | 'ignored'
  let lineHasher = null;

  function finalizeLine() {
    if (lineState === 'start') {
      if (lineBuf.startsWith('diff --git ')) inHunk = false;
      else if (!inHunk && lineBuf.startsWith('+++ ')) file = lineBuf.slice(4).replace(/^b\//, '');
      else if (!inHunk && lineBuf.startsWith('--- ')) { /* ignore */ }
      else if (lineBuf.startsWith('@@')) inHunk = true;
      else if (inHunk && lineBuf.startsWith('+')) onAddedLine(file, lineBuf.slice(1), false);
    } else if (lineState === 'added') {
      if (lineBuf.length > 0) onAddedLine(file, lineBuf, true, { hasBefore: true, hasAfter: false });
      if (onWindowedLineEnd && lineHasher) onWindowedLineEnd(file, lineHasher.digest());
    }
    lineBuf = '';
    lineState = 'start';
    lineHasher = null;
  }

  function push(chunkText) {
    const text = String(chunkText || '');
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      const segEnd = nl === -1 ? text.length : nl;
      if (lineState === 'ignored') {
        if (nl === -1) { pos = segEnd; break; }
        lineBuf = '';
        lineState = 'start';
        pos = nl + 1;
        continue;
      }
      while (pos < segEnd && lineBuf.length + (segEnd - pos) > MAX_LINE_WINDOW) {
        const take = MAX_LINE_WINDOW - lineBuf.length;
        const slice = text.slice(pos, pos + take);
        lineBuf += slice;
        pos += take;
        if (lineState === 'start') {
          if (inHunk && lineBuf.startsWith('+')) {
            lineState = 'added';
            const body = lineBuf.slice(1);
            if (onWindowedLineEnd) { lineHasher = createTrimmedLineHasher(); lineHasher.update(body); }
            onAddedLine(file, body, true, { hasBefore: false, hasAfter: true });
            lineBuf = computeWindowCarry(body, onTokenOverflow, false);
          } else {
            if (lineBuf.startsWith('diff --git ')) inHunk = false;
            else if (lineBuf.startsWith('@@')) inHunk = true;
            lineState = 'ignored';
            lineBuf = '';
            break;
          }
        } else if (lineState === 'added') {
          if (lineHasher) lineHasher.update(slice);
          onAddedLine(file, lineBuf, true, { hasBefore: true, hasAfter: true });
          lineBuf = computeWindowCarry(lineBuf, onTokenOverflow, true);
        }
      }
      if (lineState === 'ignored') {
        if (nl === -1) { pos = segEnd; break; }
        lineBuf = '';
        lineState = 'start';
        pos = nl + 1;
        continue;
      }
      if (pos < segEnd) {
        const tailSlice = text.slice(pos, segEnd);
        if (lineState === 'added' && lineHasher) lineHasher.update(tailSlice);
        lineBuf += tailSlice;
      }
      if (nl === -1) { pos = segEnd; break; }
      finalizeLine();
      pos = nl + 1;
    }
  }

  return { push, finish: finalizeLine };
}

function createFindingDiffScanner(findings, seen, causes = null) {
  let pendingHitIds = new Set();
  let pendingHits = [];
  let overflowed = false;
  return createDiffLineScanner(
    (file, text, isWindowed, edges) => (isWindowed ? matchLinePatterns(text, pendingHitIds, pendingHits, edges) : matchLineText(file, text, findings, seen)),
    {
      onWindowedLineEnd: (file, fp) => { if (pendingHits.length) { flushLineHits(file, pendingHits, fp, findings, seen); pendingHitIds = new Set(); pendingHits = []; } },
      onTokenOverflow: () => { if (!overflowed && causes) { overflowed = true; causes.push('credential-shaped token exceeds 32 KB window'); } },
    },
  );
}

function scanDiffFd(fd, { deadline = scanDeadline, now = Date.now, onAddedLine, scanner: customScanner = null } = {}) {
  const causes = [];
  const effectiveDeadline = deadline || (now() + scanBudgetMs());
  const scanner = customScanner || createDiffLineScanner(onAddedLine);
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let offset = 0;
  for (;;) {
    if (now() >= effectiveDeadline) { causes.push(`scan time budget of ${scanBudgetMs() / 1000} s used up`); return { causes }; }
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, buf, 0, buf.length, offset); }
    catch (err) { causes.push(`diff read failed: ${err.code || err.message}`); return { causes }; }
    if (bytesRead === 0) break;
    offset += bytesRead;
    scanner.push(decoder.write(buf.subarray(0, bytesRead)));
  }
  const tail = decoder.end();
  if (tail) scanner.push(tail);
  scanner.finish();
  return { causes };
}

function scanFileStream(absPath, relPath, findings, seen, { deadline = scanDeadline, now = Date.now, maxStreamBytes = MAX_STREAM_BYTES } = {}) {
  const causes = [];
  const effectiveDeadline = deadline || (now() + scanBudgetMs());
  if (now() >= effectiveDeadline) { causes.push(`scan time budget of ${scanBudgetMs() / 1000} s used up`); return { causes }; }
  let lst;
  try { lst = fs.lstatSync(absPath); }
  catch (err) { if (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) return { causes }; causes.push(`could not stat ${path.basename(absPath)}: ${err.code || err.message}`); return { causes }; }
  if (!lst.isFile()) return { causes };
  if (lst.size > maxStreamBytes) { causes.push(`${path.basename(absPath)} is over ${formatSizeCap(maxStreamBytes)}`); return { causes }; }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    try { fd = fs.openSync(absPath, openFlags); }
    catch (err) { if (err && (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ELOOP')) return { causes }; causes.push(`could not open ${path.basename(absPath)}: ${err.code || err.message}`); return { causes }; }
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { causes };
    if (fst.size > maxStreamBytes) { causes.push(`${path.basename(absPath)} is over ${formatSizeCap(maxStreamBytes)}`); return { causes }; }

    const decoder = new StringDecoder('utf8');
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    let offset = 0;
    let lineBuf = '';
    let lineWindowed = false;
    let lineHasher = null;
    let pendingHitIds = new Set();
    let pendingHits = [];
    const flushFileLine = () => {
      if (lineWindowed) {
        if (lineBuf.length > 0) matchLinePatterns(lineBuf, pendingHitIds, pendingHits, { hasBefore: true, hasAfter: false });
        if (pendingHits.length > 0 && lineHasher) flushLineHits(relPath, pendingHits, lineHasher.digest(), findings, seen);
      } else if (lineBuf.length > 0) matchLineText(relPath, lineBuf, findings, seen);
      lineBuf = ''; lineWindowed = false; lineHasher = null; pendingHitIds = new Set(); pendingHits = [];
    };
    let tokenOverflowed = false;
    const onFileOverflow = () => { if (!tokenOverflowed) { tokenOverflowed = true; causes.push('credential-shaped token exceeds 32 KB window'); } };
    const processChunk = (text) => {
      let pos = 0;
      while (pos < text.length) {
        const nl = text.indexOf('\n', pos);
        const segEnd = nl === -1 ? text.length : nl;
        while (pos < segEnd && lineBuf.length + (segEnd - pos) > MAX_LINE_WINDOW) {
          const take = MAX_LINE_WINDOW - lineBuf.length;
          const slice = text.slice(pos, pos + take);
          lineBuf += slice;
          pos += take;
          const hadBefore = lineWindowed;
          if (!lineWindowed) { lineWindowed = true; lineHasher = createTrimmedLineHasher(); lineHasher.update(lineBuf); }
          else lineHasher.update(slice);
          matchLinePatterns(lineBuf, pendingHitIds, pendingHits, { hasBefore: hadBefore, hasAfter: true });
          lineBuf = computeWindowCarry(lineBuf, onFileOverflow, hadBefore);
        }
        if (pos < segEnd) { const tailSlice = text.slice(pos, segEnd); if (lineWindowed && lineHasher) lineHasher.update(tailSlice); lineBuf += tailSlice; }
        if (nl === -1) { pos = segEnd; break; }
        flushFileLine();
        pos = nl + 1;
      }
    };

    for (;;) {
      if (now() >= effectiveDeadline) { causes.push(`scan time budget of ${scanBudgetMs() / 1000} s used up`); return { causes }; }
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maxStreamBytes) { causes.push(`${path.basename(absPath)} is over ${formatSizeCap(maxStreamBytes)}`); return { causes }; }
      processChunk(decoder.write(buf.subarray(0, bytesRead)));
    }
    const tail = decoder.end();
    if (tail) processChunk(tail);
    flushFileLine();
    return { causes };
  } catch (err) {
    causes.push(`could not read ${path.basename(absPath)}: ${err.code || err.message}`);
    return { causes };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function scanDiffArgs(args, dir, {
  spawn = spawnSync,
  now = Date.now,
  deadline = scanDeadline,
  maxStreamBytes = MAX_STREAM_BYTES,
  minTmpFreeBytes = Math.min(maxStreamBytes, DEFAULT_MIN_TMP_FREE_BYTES),
  tmpRoot = os.tmpdir(),
  isRepo = null,
} = {}) {
  const findings = [];
  const seen = new Set();
  const causes = [];
  const remaining = deadline ? deadline - now() : scanBudgetMs();
  if (remaining <= 0) {
    return { findings, causes: [`scan time budget of ${scanBudgetMs() / 1000} s used up`] };
  }
  const effectiveDeadline = deadline || (now() + scanBudgetMs());

  const fallbackInMemory = (fallbackNote) => {
    const res = git(args, dir, { spawn, now, deadline: effectiveDeadline });
    if (res.incomplete) { causes.push(res.cause); if (fallbackNote) causes.push(fallbackNote); }
    else if (!res.ok) {
      const stderr = String(res.stderr || '').trim();
      const summary = extractStderrSummary(stderr);
      if (res.hadOut || MID_SCAN_ERR_RE.test(stderr)) causes.push(`git diff failed mid-scan (exit ${res.status}${summary ? `: ${summary}` : ''})`);
      else if (isRepo !== false && !BENIGN_GIT_ERR_RE.test(stderr)) causes.push(`git diff exited with status ${res.status}${summary ? `: ${summary}` : ''}`);
    }
    if (res.out) {
      if (Buffer.byteLength(res.out, 'utf8') > maxStreamBytes) causes.push(`diff output is over ${formatSizeCap(maxStreamBytes)}`);
      else { const scanner = createFindingDiffScanner(findings, seen, causes); scanner.push(res.out); scanner.finish(); }
    }
    return { findings, causes };
  };

  if (typeof fs.statfsSync === 'function') {
    try {
      const st = fs.statfsSync(tmpRoot);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (Number.isFinite(freeBytes) && freeBytes < minTmpFreeBytes) return fallbackInMemory('not enough temp space for streaming commit scan');
    } catch (err) {
      if (err && TEMP_UNAVAILABLE_CODES.has(err.code)) return fallbackInMemory('unwritable temp directory for streaming commit scan');
    }
  }

  let tmpDir = null;
  let fd = null;
  try {
    try {
      tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'tg-diff-scan-'));
      const tmpFile = path.join(tmpDir, 'diff.out');
      fd = fs.openSync(tmpFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
      if (process.platform !== 'win32') {
        try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
        try { fs.rmdirSync(tmpDir); tmpDir = null; } catch { /* ignore */ }
      }
    } catch (err) {
      if (err && TEMP_SPACE_CODES.has(err.code)) return fallbackInMemory('not enough temp space for streaming commit scan');
      if (err && TEMP_UNAVAILABLE_CODES.has(err.code)) return fallbackInMemory('unwritable temp directory for streaming commit scan');
      return { findings, causes: [`temp file setup failed: ${err.code || err.message}`] };
    }

    const started = now();
    const spawnRemaining = effectiveDeadline - started;
    if (spawnRemaining <= 0) return { findings, causes: [`scan time budget of ${scanBudgetMs() / 1000} s used up`] };
    const spawnEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LC_MESSAGES: 'C', LANGUAGE: 'C' };
    const spawnOpts = { cwd: dir, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', maxBuffer: STDERR_MAX_BUFFER, timeout: Math.min(spawnRemaining, PER_CALL_MS), env: spawnEnv };
    let res;
    if (spawn === spawnSync && process.platform !== 'win32') {
      // git runs under a Node child that stops it at the size cap. No shell: the args come from the checked command.
      const { NODE_OPTIONS, POSIXLY_CORRECT, ...capEnv } = spawnEnv;
      res = spawn(process.execPath, [__filename, CAPPED_GIT_FLAG, String(maxStreamBytes), ...SCAN_CONFIG, ...args], { ...spawnOpts, env: capEnv });
    } else res = spawn('git', [...SCAN_CONFIG, ...args], spawnOpts);

    if (res.signal === 'SIGXFSZ' || res.status === 153) { causes.push(`diff output is over ${formatSizeCap(maxStreamBytes)}`); return { findings, causes }; }
    if (res.error || res.signal) {
      const code = (res.error && res.error.code) || res.signal;
      let folder = 'folder exists';
      try { if (dir && !fs.existsSync(dir)) folder = 'folder missing'; } catch { /* unknown */ }
      const what = code === 'ENOBUFS' ? 'git stderr exceeded 1 MB buffer' : code === 'ETIMEDOUT' ? 'git ran out of time' : 'git stopped';
      causes.push(`${what}: ${code}, ${now() - started} ms, git ${args[0]}, ${folder}${dir ? ` (${dir})` : ''}`);
      return { findings, causes };
    }

    let size = 0;
    try { size = fs.fstatSync(fd).size; } catch (err) { causes.push(`diff stat failed: ${err.code || err.message}`); return { findings, causes }; }
    if (size > maxStreamBytes) { causes.push(`diff output is over ${formatSizeCap(maxStreamBytes)}`); return { findings, causes }; }

    if (res.status !== 0) {
      const stderr = String(res.stderr || '').trim();
      const summary = extractStderrSummary(stderr);
      if (/file too large|efbig/i.test(stderr)) causes.push(`diff output is over ${formatSizeCap(maxStreamBytes)}`);
      else if (size > 0 || MID_SCAN_ERR_RE.test(stderr)) causes.push(`git diff failed mid-scan (exit ${res.status}${summary ? `: ${summary}` : ''})`);
      else if (isRepo === false || BENIGN_GIT_ERR_RE.test(stderr)) return { findings, causes };
      else causes.push(`git diff exited with status ${res.status}${summary ? `: ${summary}` : ''}`);
      return { findings, causes };
    }

    const scanned = scanDiffFd(fd, { deadline: effectiveDeadline, now, scanner: createFindingDiffScanner(findings, seen, causes) });
    causes.push(...scanned.causes);
    return { findings, causes };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

// Findings for files a same-command `git add` will stage, streamed from disk and tracked diffs.
function stagedByCommand(dir, args, root, {
  deadline = scanDeadline,
  now = Date.now,
  maxStreamBytes = MAX_STREAM_BYTES,
  isRepo = null,
} = {}) {
  const findings = [];
  const seen = new Set();
  const causes = [];
  const effectiveDeadline = deadline || (now() + scanBudgetMs());
  const gitOpts = { deadline: effectiveDeadline, now };
  const files = new Set();
  let wholeTree = false;
  let afterDashDash = false;
  for (const a of args) {
    if (!afterDashDash && a === '--') { afterDashDash = true; continue; }
    if (!afterDashDash && a.startsWith('-')) { if (/^-(?:A|u|-all|-update)$/.test(a) || /^-[a-zA-Z]*[Au]/.test(a)) wholeTree = true; continue; }
    const abs = path.resolve(dir, a);
    let lst = null;
    try { lst = fs.lstatSync(abs); } catch { /* pattern or missing */ }
    if (lst && lst.isSymbolicLink()) continue; // git stores symlinks as link target strings, not target contents
    if (lst && lst.isFile()) files.add(abs);
    else wholeTree = true; // a directory, `.`, or a glob
  }
  if (wholeTree) {
    const tracked = scanDiffArgs(['diff', baseTree(dir, gitOpts), ...DIFF_FLAGS], dir, {
      deadline: effectiveDeadline, now, maxStreamBytes, isRepo,
    });
    causes.push(...tracked.causes);
    for (const f of tracked.findings) findings.push(f);
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], dir, gitOpts);
    if (untracked.incomplete) causes.push(untracked.cause);
    const names = untracked.out.split('\0').filter(Boolean);
    if (names.length > MAX_UNTRACKED_FILES) causes.push(`over ${MAX_UNTRACKED_FILES} untracked files`);
    for (const n of names.slice(0, MAX_UNTRACKED_FILES)) files.add(path.resolve(dir, n));
  }
  const realRoot = root ? safeRealpath(root) : null;
  for (const abs of files) {
    if (now() >= effectiveDeadline) {
      causes.push(`scan time budget of ${scanBudgetMs() / 1000} s used up`);
      break;
    }
    const realAbs = safeRealpath(abs);
    const rel = realRoot
      ? path.relative(realRoot, realAbs).split(path.sep).join('/')
      : path.relative(dir, abs).split(path.sep).join('/');
    const res = scanFileStream(abs, rel, findings, seen, { deadline: effectiveDeadline, now, maxStreamBytes });
    causes.push(...res.causes);
  }
  return { findings, causes };
}

// Returns a scan result in the shape the secret guard already handles, or null.
// Every cause is named. Advice by cause: missing folder -> literal path; temp space -> TMPDIR; size -> smaller parts; other -> retry.
function incompleteReason(causes) {
  const all = [...new Set(causes)].join('; ');
  const isFolderMissing = (c) => /folder missing/.test(c);
  const isTempSpace = (c) => /temp space|no space left|disk quota|enospc|edquot|unwritable temp/i.test(c);
  const isSizeLimit = (c) => /\bover \d+\s*[KM]B\b|untracked files|file too large|efbig/i.test(c);
  const advice = [];
  if (causes.some(isFolderMissing)) advice.push('give the commit its folder as a literal path that exists now (`cd /full/path && git commit`), or create the folder in an earlier tool call');
  if (causes.some(isTempSpace)) advice.push('free space in the temp directory or set `TMPDIR` to a writable location with more space');
  if (causes.some(isSizeLimit)) advice.push('commit it in smaller parts');
  if (causes.some((c) => !(isFolderMissing(c) || isTempSpace(c) || isSizeLimit(c)))) advice.push('retry it, and if it repeats, run `git status` in that folder to see why git is slow there');
  return `the commit could not be fully scanned for secrets (${all}); ${advice.join('; ')}`;
}

function scanStagedForCommit(toolName, toolInput, cwd) {
  if (String(toolName || '').toLowerCase() !== 'bash') return null;
  const command = toolInput && (toolInput.command || toolInput.cmd);
  if (typeof command !== 'string' || !/\bgit\b[\s\S]*\bcommit\b/.test(command)) return null;
  const invocations = commitInvocations(command, cwd);
  if (!invocations.length) return null;
  scanDeadline = Date.now() + scanBudgetMs();
  try { return scanInvocations(invocations, command); } finally { scanDeadline = 0; }
}

function scanInvocations(invocations, command) {
  const findings = [];
  const seenFindings = new Set();
  const causes = [];
  // A lone commit into a folder that does not exist fails by itself; a chained command could create it first.
  const lone = !/[;&|\n`]|\$\(/.test(command);
  for (const { flags, dir, staged } of invocations) {
    // A folder the shell expands ($VAR, ~user, a glob, braces) is not the literal path, so a literal-missing path
    // proves nothing there: keep scanning it, which refuses as incomplete.
    if (lone && dir && !/[$~*?[{]/.test(dir) && !fs.existsSync(dir)) continue;
    const diffs = diffArgsFor(flags, dir);
    if (!diffs) continue;
    let root = null;
    // Same as secret-allow's repoRootFor, but inside the scan's time budget.
    const top = git(['rev-parse', '--show-toplevel'], dir);
    if (top.incomplete) causes.push(top.cause);
    if (top.ok && top.out.trim()) root = top.out.trim();
    const isRepo = top.ok ? true : top.incomplete ? null : false;
    const rawFindings = [];
    for (const args of diffs) {
      const res = scanDiffArgs(args, dir, { isRepo });
      causes.push(...res.causes);
      rawFindings.push(...res.findings);
    }
    if (staged.length) {
      const extra = stagedByCommand(dir, staged, root, { isRepo });
      causes.push(...extra.causes);
      rawFindings.push(...extra.findings);
    }
    // Lines an owner marked safe with `thumbgate unblock secret-path <file>` (exact line hashes, never private keys),
    // checked only against this commit's own repository.
    for (const f of rawFindings) {
      let allowed = false;
      try { allowed = Boolean(root) && require('./secret-allow').isAllowed(root, f); } catch { allowed = false; }
      if (allowed) continue;
      const key = `${root || dir}:${f.id}:${f.path}:${f.fingerprint || ''}`;
      if (seenFindings.has(key)) continue;
      seenFindings.add(key);
      findings.push(f);
    }
  }
  if (causes.length) {
    findings.push({ id: 'staged_scan_incomplete', label: 'Commit scan incomplete', source: 'staged-commit', path: null,
      reason: incompleteReason(causes) });
  }
  if (!findings.length) return null;
  return { detected: true, provider: 'staged-commit', toolName: 'Bash', findings, commandHash: null, fileHashes: [] };
}

// Child-process side of scanDiffArgs: copy git's stdout to ours, at most `cap` bytes. Exit 153 means over the cap.
function runCappedGit(cap, args) {
  const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let written = 0;
  const stop = (code) => { child.kill('SIGKILL'); process.exit(code); };
  process.on('SIGTERM', () => stop(1)); // the parent's time limit: do not leave git running
  child.stdout.on('data', (chunk) => {
    written += chunk.length;
    if (written > cap) stop(153);
    try { fs.writeFileSync(1, chunk); } catch (err) { process.stderr.write(`error: could not write diff: ${err.code}\n`); stop(1); }
  });
  child.on('error', (err) => { process.stderr.write(`error: could not start git: ${err.code}\n`); process.exit(1); });
  child.on('close', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code; });
}

if (require.main === module && process.argv[2] === CAPPED_GIT_FLAG) runCappedGit(Number(process.argv[3]), process.argv.slice(4));

module.exports = { git, incompleteReason, scanBudgetMs, scanStagedForCommit, matchLines, commitInvocations, diffArgsFor, parseCommitFlags, addedLines, tokenize, scanDiffArgs, createDiffLineScanner, scanFileStream, MAX_STREAM_BYTES };
