#!/usr/bin/env node
'use strict';

/**
 * Shift-left Elephant-Goldfish Model (EGM) preflight, 3-round Step-6 circuit-breaker,
 * and stacked-PR base-branch deletion guard.
 *
 * Prevents three recurring multi-agent failure modes before burning Goldfish tokens or CI runs:
 *   1. Missing required design-doc headings (e.g., `Files`), missing protected-file paths,
 *      `pr-size` overflows, CodeQL security smells (`js/regex-injection`, `js/polynomial-redos`),
 *      and unregistered `tests/*.test.js` files (`test-suite-parity`).
 *   2. Endless adversarial Goldfish loops (> 3 consecutive NO-GO rounds without genuinely
 *      narrowing `Non-Goals` / `Accepted Trade-offs`, per `.claude/skills/design-review/SKILL.md` Step 6).
 *   3. Auto-closing stacked child PRs by merging a parent PR with `--delete-branch`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { loadPolicy, areasFor, docCovers, docHash, globToRegExp, stripVerdictBlock } = require('./design-review-gate');
const { evaluatePrSize, parseNumstat, loadGitNumstat, DEFAULT_MAX_LINES } = require('./pr-size-check');
const { scanFilePatchesForSecuritySmells } = require('./pr-hygiene-guard');

const MAX_ROUNDS_PER_STAGE = 3;
const HEADROOM_WARN_LINES = 900;
const VALID_STAGES = new Set(['comprehension', 'adversarial', 'readiness']);

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function extractHeadings(text) {
  return normalizeText(text)
    .split('\n')
    .map((line) => /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line))
    .filter(Boolean)
    .map((m) => m[1].toLowerCase());
}

/**
 * Extracts and hashes the scope-boundary sections (`Non-Goals` / `Accepted Trade-offs`)
 * so the Step-6 circuit-breaker verifies scope was actually narrowed before unlocking Round 4.
 */
function scopeBoundaryHash(docText) {
  const lines = normalizeText(stripVerdictBlock(docText)).split('\n');
  const captured = [];
  let captureLevel = 0;
  let bulletIndent = -1;
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      bulletIndent = -1;
      const level = heading[1].length;
      const title = heading[2];
      const hasNonGoals = /non[-\s]?goals/i.test(title);
      const hasTradeoffs = /accepted\s+trade[-\s]?offs/i.test(title);
      const hasGoalsOnly = /\bgoals\b/i.test(title.replace(/non[-\s]?goals/gi, ''));
      if (hasTradeoffs || (hasNonGoals && !hasGoalsOnly)) {
        captureLevel = level;
        captured.push(line.trim());
      } else if (captureLevel > 0 && level > captureLevel && !hasGoalsOnly) {
        captured.push(line.trim());
      } else {
        captureLevel = 0;
      }
      continue;
    }
    if (captureLevel > 0) {
      captured.push(line.trim());
      continue;
    }
    const scopeBullet = /^(\s*)[-*]\s+\*{0,2}(?:non[-\s]?goals|accepted\s+trade[-\s]?offs)\b/i.exec(line);
    if (scopeBullet) {
      bulletIndent = scopeBullet[1].length;
      captured.push(line.trim());
      continue;
    }
    if (bulletIndent >= 0) {
      if (!line.trim()) continue;
      const indent = (/^(\s*)/.exec(line) || ['', ''])[1].length;
      if (indent > bulletIndent) captured.push(line.trim());
      else bulletIndent = -1;
    }
  }
  return crypto.createHash('sha256').update(captured.join('\n')).digest('hex');
}

function unquoteGitPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  return s;
}

function readQuotedGitToken(line, start) {
  if (line[start] !== '"') return null;
  for (let i = start + 1; i < line.length; i += 1) {
    if (line[i] === '\\') { i += 1; continue; }
    if (line[i] === '"') return i > start + 1 ? { token: line.slice(start, i + 1), end: i + 1 } : null;
  }
  return null;
}

function parseDiffGitHeader(line) {
  const raw = String(line || '');
  if (raw.startsWith('diff --git "')) {
    const first = readQuotedGitToken(raw, 'diff --git '.length);
    if (first && raw[first.end] === ' ') {
      const second = readQuotedGitToken(raw, first.end + 1);
      if (second && second.end === raw.length) {
        return {
          a: unquoteGitPath(first.token).replace(/^a\//, ''),
          b: unquoteGitPath(second.token).replace(/^b\//, ''),
        };
      }
    }
  }
  const plain = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
  return plain ? { a: plain[1], b: plain[2] } : null;
}

/** Splits `git diff -U0` output into `{ filename, patch }` entries for `scanFilePatchesForSecuritySmells`. */
function parseUnifiedDiffPatches(diffText) {
  const entries = [];
  let current = null;
  for (const line of normalizeText(diffText).split('\n')) {
    const header = parseDiffGitHeader(line);
    if (header) {
      if (current) entries.push(current);
      current = { filename: header.b, patchLines: [] };
      continue;
    }
    if (current) current.patchLines.push(line);
  }
  if (current) entries.push(current);
  return entries.map((e) => ({ filename: e.filename, patch: e.patchLines.join('\n') }));
}

function collectReachableTestCommands(scripts, scriptName = 'test', seen = new Set()) {
  if (!scripts || typeof scripts !== 'object' || seen.has(scriptName)) return '';
  seen.add(scriptName);
  const cmd = String(scripts[scriptName] || '');
  const nested = [];
  const runRe = /npm run ([a-z0-9:-]+)/gi;
  let m;
  while ((m = runRe.exec(cmd)) !== null) {
    nested.push(collectReachableTestCommands(scripts, m[1], seen));
  }
  return [cmd, ...nested].join(' ');
}

function findUnregisteredTests(changedTestPaths = [], packageJsonText = '') {
  const missing = [];
  const raw = String(packageJsonText || '');
  let patterns = null;
  try {
    const pkg = JSON.parse(raw);
    if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
      const reachable = pkg.scripts.test
        ? collectReachableTestCommands(pkg.scripts, 'test')
        : Object.values(pkg.scripts).join(' ');
      patterns = reachable.match(/tests\/[^\s'"]+\.test\.js/g) || [];
    }
  } catch {
    patterns = null;
  }
  for (const rel of changedTestPaths) {
    const normalized = String(rel || '').replaceAll('\\', '/').trim();
    if (!/^tests\/.+\.test\.js$/.test(normalized)) continue;
    if (patterns !== null) {
      const matched = patterns.some((pat) => (pat.includes('*') || pat.includes('?') ? globToRegExp(pat).test(normalized) : pat === normalized));
      if (!matched) missing.push(normalized);
    } else if (!raw.includes(normalized)) {
      missing.push(normalized);
    }
  }
  return missing;
}

function findDeletedPathsInDiff(diffText) {
  const deleted = new Set();
  let currentPath = null;
  for (const line of normalizeText(diffText).split('\n')) {
    const header = parseDiffGitHeader(line);
    if (header) {
      currentPath = header.a;
      continue;
    }
    if (currentPath && (line.startsWith('deleted file mode ') || line === '+++ /dev/null')) {
      deleted.add(currentPath);
    }
  }
  return deleted;
}

/**
 * Pure shift-left preflight evaluator. Checks doc headings, protected-file coverage,
 * PR line budget, CodeQL security smells, and `tests/*.test.js` package.json parity.
 */
function evaluateEgmPreflight({
  docPath = null,
  docText = null,
  policy,
  numstatText = '',
  protectedNumstatText = null,
  diffText = '',
  deletedPaths = [],
  packageJsonText = '',
  maxLines = DEFAULT_MAX_LINES,
} = {}) {
  const errors = [];
  const warnings = [];
  const entries = parseNumstat(numstatText);
  const size = evaluatePrSize(entries, { maxLines });
  if (!size.ok) errors.push(`pr-size: ${size.remediation}`);
  else if (size.totalChangedLines > HEADROOM_WARN_LINES) {
    warnings.push(`pr-size headroom low: ${size.totalChangedLines}/${size.maxLines} lines (leave ~60 lines for Goldfish reviews + stamp).`);
  }

  const deletedSet = findDeletedPathsInDiff(diffText);
  for (const d of Array.isArray(deletedPaths) ? deletedPaths : []) {
    if (d) deletedSet.add(String(d).replaceAll('\\', '/').trim());
  }

  // Mirror scripts/design-review-gate.js: inspect --no-renames numstat (when supplied)
  // and aggregate changed lines across ALL protected files before applying `policy.minChangedLines`,
  // while honoring zeroThreshold paths immediately.
  const protectedSourceEntries = protectedNumstatText != null
    ? String(protectedNumstatText).split('\n').filter(Boolean).map((line) => {
      const [add, del, ...rest] = line.split('\t');
      const n = (v) => (v === '-' ? 0 : Number(v) || 0);
      return { path: rest.join('\t'), additions: n(add), deletions: n(del) };
    })
    : entries;

  const candidateProtected = [];
  const candidateSeen = new Set();
  let protectedChangedLines = 0;
  let hasZeroThreshold = false;
  const zeroGlobs = (policy && policy.zeroThreshold && policy.zeroThreshold.paths) || [];
  for (const e of protectedSourceEntries) {
    const p = e.path;
    const changedLines = Number(e.additions || 0) + Number(e.deletions || 0);
    if (policy && areasFor(p, policy).length > 0) {
      if (!candidateSeen.has(p)) {
        candidateSeen.add(p);
        candidateProtected.push(p);
      }
      protectedChangedLines += changedLines;
      if (zeroGlobs.some((g) => globToRegExp(g).test(p))) hasZeroThreshold = true;
    }
  }
  const changedTests = [];
  const testSeen = new Set();
  for (const e of protectedSourceEntries) {
    const p = e.path;
    if (/^tests\/.+\.test\.js$/.test(p) && !deletedSet.has(p) && !testSeen.has(p)) {
      testSeen.add(p);
      changedTests.push(p);
    }
  }
  const protectedFiles = (hasZeroThreshold || protectedChangedLines >= ((policy && policy.minChangedLines) || 0))
    ? candidateProtected
    : [];

  const patches = parseUnifiedDiffPatches(diffText);
  const securitySmells = scanFilePatchesForSecuritySmells(patches);
  for (const smell of securitySmells) {
    errors.push(`[${smell.rule}] ${smell.file}: ${smell.message}`);
  }

  const unregisteredTests = findUnregisteredTests(changedTests, packageJsonText);
  for (const t of unregisteredTests) {
    errors.push(`test-suite-parity: ${t} is not registered in package.json test scripts.`);
  }

  if (docPath) {
    const docRoot = (policy && policy.docRoot) || 'docs/designs/';
    if (!docPath.startsWith(docRoot) || docPath.split('/').includes('..')) {
      errors.push(`design-doc: ${docPath} must live under ${docRoot}.`);
    }
    if (docText == null) {
      errors.push(`design-doc: ${docPath} does not exist.`);
    } else {
      const heads = extractHeadings(docText);
      for (const section of (policy && policy.requiredSections) || []) {
        if (!heads.some((h) => section.headings.some((word) => h.includes(word)))) {
          errors.push(`design-doc: missing "${section.id}" heading (## or ### containing: ${section.headings.join(', ')}).`);
        }
      }
      const stripped = stripVerdictBlock(docText);
      for (const pf of protectedFiles) {
        if (!docCovers(stripped, pf)) {
          errors.push(`design-doc: does not mention protected file "${pf}" by exact path.`);
        }
      }
    }
  } else if (protectedFiles.length > 0) {
    warnings.push(`protected files changed (${protectedFiles.join(', ')}) — pass --doc docs/designs/<slug>.md to verify headings and file coverage before Goldfish Round 1.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    size,
    protectedFiles,
    securitySmells,
    unregisteredTests,
    docSha256: docText != null ? docHash(docText) : null,
    scopeHash: docText != null ? scopeBoundaryHash(docText) : null,
  };
}

/**
 * Mechanical Step-6 circuit-breaker for EGM Goldfish review loops.
 * Blocks Round 4+ after `maxRounds` consecutive NO-GO verdicts in the same stage
 * until scope is narrowed (verified by a changed `Non-Goals`/`Accepted Trade-offs` hash).
 */
function evaluateRoundCircuitBreaker(state, {
  stage,
  currentScopeHash = null,
  narrowedReason = null,
  maxRounds = MAX_ROUNDS_PER_STAGE,
} = {}) {
  if (!VALID_STAGES.has(stage)) {
    return { allowed: false, consecutiveNoGo: 0, maxRounds, reason: `Unknown EGM stage "${stage}" (expected comprehension, adversarial, or readiness).` };
  }
  const rounds = Array.isArray(state && state.stages && state.stages[stage]) ? state.stages[stage] : [];
  let consecutiveNoGo = 0;
  let lastNoGoScopeHash = null;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const r = rounds[i];
    if (!r || r.type === 'scope_narrowed' || String(r.verdict || '').toUpperCase() === 'GO') break;
    if (String(r.verdict || '').toUpperCase() === 'NO-GO') {
      consecutiveNoGo += 1;
      // Strictly use the latest NO-GO round's scope baseline so a null latest round cannot fall back to an older hash.
      if (consecutiveNoGo === 1) lastNoGoScopeHash = r.scopeHash || null;
    }
  }

  if (consecutiveNoGo < maxRounds) {
    return {
      allowed: true,
      consecutiveNoGo,
      nextRound: consecutiveNoGo + 1,
      maxRounds,
      reason: `Round ${consecutiveNoGo + 1}/${maxRounds} permitted for ${stage}.`,
    };
  }

  if (narrowedReason && String(narrowedReason).trim().length >= 8) {
    if (!currentScopeHash) {
      return {
        allowed: false,
        consecutiveNoGo,
        maxRounds,
        reason: `Step-6 circuit-breaker tripped for ${stage} (${consecutiveNoGo}/${maxRounds} NO-GO): --doc is required to verify scope narrowing.`,
      };
    }
    if (!lastNoGoScopeHash) {
      return {
        allowed: false,
        consecutiveNoGo,
        maxRounds,
        reason: `Step-6 circuit-breaker tripped for ${stage}: no prior scope baseline hash was recorded on the NO-GO rounds; pass --doc when recording rounds or escalate instead of unlocking without a baseline.`,
      };
    }
    if (currentScopeHash === lastNoGoScopeHash) {
      return {
        allowed: false,
        consecutiveNoGo,
        maxRounds,
        reason: `Step-6 circuit-breaker tripped for ${stage}: --narrowed-scope supplied, but Non-Goals / Accepted Trade-offs hash is unchanged since Round ${maxRounds}. Narrow the design doc first.`,
      };
    }
    return {
      allowed: true,
      unlockedByNarrowing: true,
      consecutiveNoGo,
      nextRound: 1,
      maxRounds,
      reason: `Scope narrowing verified (${String(narrowedReason).trim()}); resetting ${stage} round budget to 1/${maxRounds}.`,
    };
  }

  return {
    allowed: false,
    consecutiveNoGo,
    maxRounds,
    reason: `Step-6 circuit-breaker tripped: ${stage} hit ${consecutiveNoGo}/${maxRounds} consecutive NO-GO rounds. Do NOT loop another patch — narrow Non-Goals/Accepted Trade-offs and unlock with --narrowed-scope "<what was cut>", or escalate.`,
  };
}

function roundStatePath(slug, stateDir) {
  const safe = String(slug || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(stateDir, `${safe}.json`);
}

function loadRoundState(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, state: { stages: {} } };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.stages !== undefined && (typeof parsed.stages !== 'object' || parsed.stages === null || Array.isArray(parsed.stages)))) {
      return { ok: false, error: `Persisted round history "${filePath}" has invalid structure; refusing to reset circuit-breaker.` };
    }
    return { ok: true, state: { stages: {}, ...parsed } };
  } catch (err) {
    return { ok: false, error: `Persisted round history "${filePath}" is unreadable or corrupted (${err.message}); refusing to reset circuit-breaker.` };
  }
}

function withRoundStateLock(filePath, fn) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockFile = `${filePath}.lock`;
  let fd = null;
  const deadline = Date.now() + 2000;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 30000) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch { /* lock released concurrently */ }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring round-state lock "${lockFile}"`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  }
}

function saveRoundState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
}

/**
 * Stacked-PR guard: refuses `--delete-branch` when any open PR targets `<branch>` as its base,
 * preventing GitHub from automatically closing dependent stacked child PRs.
 */
function findDependentStackedPrs(openPrs = [], branchName = '') {
  const target = String(branchName || '').trim();
  if (!target) return { safeToDelete: false, branch: '', dependents: [], reason: 'Branch name is required.' };
  const dependents = (Array.isArray(openPrs) ? openPrs : [])
    .filter((pr) => pr && String(pr.baseRefName || (pr.base && pr.base.ref) || '').trim() === target)
    .map((pr) => ({
      number: pr.number,
      headRefName: pr.headRefName || (pr.head && pr.head.ref) || '',
      title: pr.title || '',
      isDraft: Boolean(pr.isDraft ?? pr.draft),
    }));
  if (dependents.length === 0) {
    return { safeToDelete: true, branch: target, dependents: [], reason: `No open stacked PRs target "${target}".` };
  }
  const refs = dependents.map((d) => `#${d.number}(${d.headRefName})`).join(', ');
  return {
    safeToDelete: false,
    branch: target,
    dependents,
    reason: `Refusing --delete-branch on "${target}": ${dependents.length} open stacked PR(s) target it (${refs}). Retarget them to main first or merge without --delete-branch.`,
  };
}

function argVal(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : null;
}

function runCli(argv = process.argv.slice(2), deps = {}) {
  const root = path.resolve(argVal(argv, '--root') || process.cwd());
  const asJson = argv.includes('--json');
  const execFn = deps.execFn || execFileSync;

  if (argv.includes('--check-delete-branch')) {
    const deleteBranch = argVal(argv, '--check-delete-branch');
    if (!deleteBranch) {
      const msg = 'egm-preflight: --check-delete-branch requires a non-empty branch name.';
      if (asJson) console.log(JSON.stringify({ safeToDelete: false, branch: '', dependents: [], reason: msg }, null, 2));
      else console.error(msg);
      return 2;
    }
    const repo = argVal(argv, '--repo') || 'IgorGanapolsky/ThumbGate';
    let openPrs = deps.openPrs;
    if (!Array.isArray(openPrs)) {
      try {
        const out = execFn('gh', ['pr', 'list', '--repo', repo, '--state', 'open', '--base', deleteBranch, '--limit', '100', '--json', 'number,title,headRefName,baseRefName,isDraft'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
        openPrs = JSON.parse(out);
      } catch (err) {
        const msg = `stacked-pr guard failed closed: unable to list open PRs (${err.message})`;
        if (asJson) console.log(JSON.stringify({ safeToDelete: false, branch: deleteBranch, dependents: [], reason: msg }, null, 2));
        else console.error(msg);
        return 2;
      }
    }
    const res = findDependentStackedPrs(openPrs, deleteBranch);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else (res.safeToDelete ? console.log(res.reason) : console.error(res.reason));
    return res.safeToDelete ? 0 : 2;
  }

  const docPath = argVal(argv, '--doc');
  const docAbs = docPath ? path.resolve(root, docPath) : null;
  const docText = docAbs && fs.existsSync(docAbs) ? fs.readFileSync(docAbs, 'utf8') : null;
  const slug = argVal(argv, '--slug') || (docPath ? path.basename(docPath, '.md') : null);
  const stateDir = path.resolve(argVal(argv, '--state-dir') || path.join(root, '.thumbgate', 'egm-rounds'));

  if (argv.includes('--record-round') || argv.includes('--check-round')) {
    const stage = argVal(argv, '--stage') || 'adversarial';
    if (!VALID_STAGES.has(stage)) {
      const msg = `egm-preflight: unknown --stage "${stage}" (expected comprehension, adversarial, or readiness).`;
      if (asJson) console.log(JSON.stringify({ allowed: false, error: msg }, null, 2));
      else console.error(msg);
      return 2;
    }
    if (!slug) {
      console.error('egm-preflight: --doc <path> or --slug <name> is required for round tracking.');
      return 2;
    }
    const stateFile = roundStatePath(slug, stateDir);
    const currentScopeHash = docText != null ? scopeBoundaryHash(docText) : null;
    const narrowedReason = argVal(argv, '--narrowed-scope');
    return withRoundStateLock(stateFile, () => {
      const loaded = loadRoundState(stateFile);
      if (!loaded.ok) {
        if (asJson) console.log(JSON.stringify({ allowed: false, error: loaded.error }, null, 2));
        else console.error(`egm-preflight: ${loaded.error}`);
        return 2;
      }
      const state = loaded.state;
      if (argv.includes('--check-round')) {
        const gate = evaluateRoundCircuitBreaker(state, { stage, currentScopeHash, narrowedReason });
        if (gate.unlockedByNarrowing) {
          state.stages[stage] = [...(state.stages[stage] || []), { type: 'scope_narrowed', at: new Date().toISOString(), reason: narrowedReason, scopeHash: currentScopeHash }];
          saveRoundState(stateFile, state);
        }
        if (asJson) console.log(JSON.stringify(gate, null, 2));
        else (gate.allowed ? console.log(gate.reason) : console.error(gate.reason));
        return gate.allowed ? 0 : 2;
      }
      const verdict = String(argVal(argv, '--verdict') || '').toUpperCase();
      const blockers = Number(argVal(argv, '--blockers') || 0);
      if (verdict !== 'GO' && verdict !== 'NO-GO') {
        console.error('egm-preflight: --verdict must be GO or NO-GO.');
        return 2;
      }
      state.stages[stage] = [...(state.stages[stage] || []), {
        at: new Date().toISOString(),
        verdict,
        blockers: Number.isFinite(blockers) ? blockers : 0,
        docSha256: docText != null ? docHash(docText) : null,
        scopeHash: currentScopeHash,
      }];
      saveRoundState(stateFile, state);
      const gate = evaluateRoundCircuitBreaker(state, { stage, currentScopeHash });
      if (asJson) console.log(JSON.stringify({ recorded: true, stage, verdict, gate }, null, 2));
      else console.log(`Recorded ${stage} ${verdict} (${gate.reason})`);
      return 0;
    });
  }

  const base = argVal(argv, '--base') || 'origin/main';
  const head = argVal(argv, '--head') || 'HEAD';
  const maxLines = Number(argVal(argv, '--max-lines')) || DEFAULT_MAX_LINES;
  const policy = loadPolicy(path.join(root, 'config', 'design-review-policy.json'));
  const numstatText = typeof deps.loadNumstat === 'function'
    ? deps.loadNumstat(base, head)
    : loadGitNumstat(base, head, (bin, args, opts) => execFn(bin, args, { ...opts, cwd: root, maxBuffer: 16 * 1024 * 1024 }));
  const protectedNumstatText = typeof deps.loadProtectedNumstat === 'function'
    ? deps.loadProtectedNumstat(base, head)
    : execFn('git', ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-renames', `${base}...${head}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const diffText = typeof deps.loadDiff === 'function'
    ? deps.loadDiff(base, head)
    : execFn('git', ['-c', 'core.quotepath=false', 'diff', '-U0', `${base}...${head}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const deletedPaths = typeof deps.loadDeletedPaths === 'function'
    ? deps.loadDeletedPaths(base, head)
    : String(execFn('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', '--diff-filter=D', `${base}...${head}`], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }) || '')
      .split('\n').map((s) => s.trim()).filter(Boolean);
  let packageJsonText = '';
  if (typeof deps.loadPackageJson === 'function') {
    packageJsonText = deps.loadPackageJson(head);
  } else {
    try {
      packageJsonText = String(execFn('git', ['show', `${head}:package.json`], { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }) || '');
    } catch {
      const pkgPath = path.join(root, 'package.json');
      packageJsonText = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf8') : '';
    }
  }

  const result = evaluateEgmPreflight({ docPath, docText, policy, numstatText, protectedNumstatText, diffText, deletedPaths, packageJsonText, maxLines });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const w of result.warnings) console.warn(`WARN: ${w}`);
    for (const e of result.errors) console.error(`FAIL: ${e}`);
    if (result.ok) {
      console.log(`egm-preflight PASS (${result.size.totalChangedLines}/${result.size.maxLines} lines, ${result.protectedFiles.length} protected file(s), 0 smells, 0 unregistered tests).`);
    }
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runCli();
}

module.exports = {
  HEADROOM_WARN_LINES,
  MAX_ROUNDS_PER_STAGE,
  evaluateEgmPreflight,
  evaluateRoundCircuitBreaker,
  extractHeadings,
  findDependentStackedPrs,
  findUnregisteredTests,
  parseUnifiedDiffPatches,
  runCli,
  scopeBoundaryHash,
};
