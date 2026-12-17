#!/usr/bin/env node
'use strict';

/**
 * pr-discipline-gates.js: the anti-babysitting laws for PRs as hooks (see
 * docs/guides/anti-babysitting-gates.md). pre: deny oversized or duplicate PR
 * creates. post: record PRs this session opened. stop: block ending while one is
 * red, needs-fix, needs-rebase or conflicting (gives up after maxStopBlocks).
 * Same opt-in as reply-discipline-gates.js; fails open on any error.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULTS = Object.freeze({ maxFiles: 40, maxLines: 1000, titleSimilarity: 0.8, fileOverlapRatio: 0.5, maxStopBlocks: 3 });

const PR_CREATE_TOOLS = new Set(['mcp__github__create_pull_request', 'mcp__codex_apps__github_create_pull_request']);
const SIZE_EXCLUDED = [/(^|\/)package-lock\.json$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)yarn\.lock$/, /^dist\//, /\.snap$/, /\.map$/, /\.min\.(js|css)$/];
const OVERLAP_IGNORED = [/^\.changeset\//, /(^|\/)CHANGELOG\.md$/, /(^|\/)package(-lock)?\.json$/];

const reply = require('./reply-discipline-gates');

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function parseJson(text, fallback = {}) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function loadConfig(options = {}) {
  return { ...DEFAULTS, ...reply.loadConfig(options) };
}

// --- GitHub

function makeGithub(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const token = options.token !== undefined ? options.token : (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '');
  const base = options.apiBase || 'https://api.github.com';
  return async function gh(pathname) {
    const res = await fetchImpl(`${base}${pathname}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'thumbgate-pr-discipline',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub ${pathname}: HTTP ${res.status}`);
    return res.json();
  };
}

function normalizeTitle(title) {
  return String(title || '').toLowerCase()
    .replace(/^\s*(?:feat|fix|chore|docs|test|refactor|perf|ci|build)(?:\([^)]*\))?!?:\s*/, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function titleSimilarity(a, b) {
  const A = new Set(normalizeTitle(a));
  const B = new Set(normalizeTitle(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

function sizeOf(files) {
  const counted = files.filter((f) => !SIZE_EXCLUDED.some((p) => p.test(f.filename)));
  return {
    files: counted.length,
    lines: counted.reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0),
  };
}

async function evaluatePrCreate(pr, deps = {}) {
  const cfg = { ...DEFAULTS, ...(deps.config || {}) };
  const gh = deps.gh || makeGithub();
  const { owner, repo, head, base, title } = pr;
  if (!owner || !repo || !head) return { deny: false, skipped: 'missing owner/repo/head' };

  // A Bash create runs in a checkout whose branch may not be pushed yet, so the
  // local diff is the source of truth there; the compare API is the fallback.
  let ourFiles = pr.cwd ? localChangedFiles(base || 'main', pr.cwd, deps.git) : null;
  if (!ourFiles) {
    try {
      const compare = await gh(`/repos/${owner}/${repo}/compare/${encodeURIComponent(base || 'main')}...${encodeURIComponent(head)}`);
      ourFiles = Array.isArray(compare.files) ? compare.files : null;
    } catch { ourFiles = null; } // unknown size: still run the title check below
  }
  ourFiles = ourFiles || [];
  const size = sizeOf(ourFiles);
  if (size.files > cfg.maxFiles || size.lines > cfg.maxLines) {
    return {
      deny: true,
      rule: 'pr-size',
      reason: `ThumbGate PR size: ${size.files} files and ${size.lines} changed lines (limit ${cfg.maxFiles} files, ${cfg.maxLines} lines, lockfiles and generated files excluded). Split it into stacked PRs (gh stack) before opening.`,
    };
  }

  const open = await gh(`/repos/${owner}/${repo}/pulls?state=open&per_page=50&sort=updated&direction=desc`);
  const others = (Array.isArray(open) ? open : []).filter((p) => p && p.head && p.head.ref !== head);
  for (const other of others) {
    const sim = titleSimilarity(title, other.title);
    if (sim >= cfg.titleSimilarity) {
      return {
        deny: true,
        rule: 'pr-duplicate',
        reason: `ThumbGate duplicate PR: open PR #${other.number} "${other.title}" has nearly the same title. Push to that PR or close it first.`,
      };
    }
  }
  const ours = ourFiles.map((f) => f.filename).filter((f) => !OVERLAP_IGNORED.some((p) => p.test(f)));
  if (ours.length > 0) {
    const needed = Math.max(1, Math.ceil(ours.length * cfg.fileOverlapRatio));
    for (const other of others.slice(0, 20)) {
      const theirs = await gh(`/repos/${owner}/${repo}/pulls/${other.number}/files?per_page=100`);
      const theirSet = new Set((Array.isArray(theirs) ? theirs : []).map((f) => f.filename));
      const shared = ours.filter((f) => theirSet.has(f));
      if (shared.length >= needed) {
        return {
          deny: true,
          rule: 'pr-duplicate',
          reason: `ThumbGate duplicate PR: open PR #${other.number} "${other.title}" already changes ${shared.length} of these ${ours.length} files (${shared.slice(0, 5).join(', ')}). Build on that PR or wait for it to merge.`,
        };
      }
    }
  }
  return { deny: false, size };
}

function gitOutput(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** Files changed from origin/<base> (or <base>) to HEAD, in compare-API shape; null if git can't tell. */
function localChangedFiles(base, cwd, git = gitOutput) {
  for (const ref of [`origin/${base}`, base]) {
    const out = git(['diff', '--numstat', `${ref}...HEAD`], cwd);
    if (!out) continue;
    return out.split('\n').filter(Boolean).map((line) => {
      const [add, del, ...name] = line.split('\t');
      return { filename: name.join('\t'), additions: Number(add) || 0, deletions: Number(del) || 0 };
    });
  }
  return null;
}

const PR_CREATE_COMMAND = /(?:^|[;&|(\n])\s*(?:(?:env|command|\w+=\S+)\s+)*(?:gh\s+pr\s+create|(?<ship>npm\s+run\s+ship|node\s+(?:\S*\/)?scripts\/ship\.js))(?=$|[\s;&|)])/;
function parseGhPrCreate(command) {
  if (!PR_CREATE_COMMAND.test(command)) return null;
  const pick = (flag, short) => {
    const m = String(command).match(new RegExp(`(?:--${flag}(?:=|\\s+)|\\s-${short}\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`));
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
  };
  const cd = String(command).match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/);
  return { title: pick('title', 't'), base: pick('base', 'B'), head: pick('head', 'H'), repo: pick('repo', 'R'), cd: cd ? cd[1].replace(/^["']|["']$/g, '') : null };
}

function prFromToolInput(toolName, input = {}, payload = {}) {
  if (PR_CREATE_TOOLS.has(toolName)) {
    const [owner, repo] = input.repository_full_name?.split('/') ?? [input.owner, input.repo];
    return { owner, repo, head: input.head ?? input.head_branch, base: input.base ?? input.base_branch, title: input.title };
  }
  if (toolName === 'Bash') {
    const parsed = parseGhPrCreate(input.command);
    if (!parsed) return null;
    const cwd = parsed.cd ? path.resolve(payload.cwd || process.cwd(), parsed.cd) : (payload.cwd || process.cwd());
    let owner;
    let repo;
    if (parsed.repo && parsed.repo.includes('/')) [owner, repo] = parsed.repo.split('/');
    else {
      const m = gitOutput(['remote', 'get-url', 'origin'], cwd).match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/);
      if (m) [, owner, repo] = m;
    }
    return {
      owner,
      repo,
      head: parsed.head || gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], cwd),
      // Same default as gh: the remote's default branch.
      base: parsed.base || gitOutput(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd).replace(/^origin\//, '') || 'main',
      title: parsed.title || gitOutput(['log', '-1', '--format=%s'], cwd),
      cwd,
    };
  }
  return null;
}

// --- Session PR ledger + Stop gate

function ledgerPath(options = {}) {
  const env = options.env || process.env;
  const dir = env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || require('node:os').homedir(), '.thumbgate', 'pr-discipline');
  return path.join(dir, 'session-prs.json');
}

function readLedger(file) {
  return parseJson(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}', {});
}

/** Re-read the ledger, change only this session's entry, write it atomically (other sessions' entries survive). */
function updateEntry(file, sid, change) {
  const ledger = readLedger(file);
  const entry = change(ledger[sid] || { prs: [], stopBlocks: 0 });
  ledger[sid] = entry;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return entry;
}

function extractPrUrls(response) {
  const text = typeof response === 'string' ? response : JSON.stringify(response || '');
  const found = new Map();
  const re = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
  let m;
  while ((m = re.exec(text))) found.set(`${m[1]}/${m[2]}#${m[3]}`, { owner: m[1], repo: m[2], number: Number(m[3]) });
  return [...found.values()];
}

// Legacy GitHub MCP returns JSON in text blocks. Decode only the known result
// shapes and accept a whole PR URL, never links embedded in a description.
function mcpCreatedPrUrl(raw) {
  const decode = (value) => typeof value === 'string' ? parseJson(value, value.trim()) : value;
  const result = decode(raw);
  if (result?.isError) return null;
  const candidates = [decode(result?.structuredContent), result];
  const blocks = Array.isArray(result) ? result : result?.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (typeof block?.text === 'string' && (!block.type || block.type === 'text')) candidates.push(decode(block.text));
    }
  }
  for (const pr of candidates) {
    if (pr?.isError) continue;
    const url = typeof pr === 'string' ? pr : pr?.display_url || pr?.html_url || pr?.url;
    if (typeof url === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(url)) return url;
  }
  return null;
}

function recordOpenedPrs(payload, options = {}) {
  const toolName = payload.tool_name || '';
  const command = payload.tool_input?.command;
  let response = payload.tool_response;
  if (PR_CREATE_TOOLS.has(toolName)) {
    response = mcpCreatedPrUrl(response);
    if (!response) return [];
  } else if (toolName === 'Bash') {
    const create = PR_CREATE_COMMAND.exec(command);
    if (!create) return [];
    if (create.groups.ship) {
      const stdout = String(response?.stdout ?? response?.output ?? response);
      response = stdout.match(/^(?:\[ship\]|ship:) (?:opened|updated|timed out after [\d.]+ min waiting on) https:\/\/github\.com\/\S+/gim);
    }
  } else return [];
  const prs = extractPrUrls(response);
  if (prs.length === 0) return [];
  updateEntry(ledgerPath(options), payload.session_id || 'unknown', (entry) => {
    for (const pr of prs) {
      if (!entry.prs.some((p) => p.owner === pr.owner && p.repo === pr.repo && p.number === pr.number)) entry.prs.push({ ...pr, openedAt: new Date().toISOString() });
    }
    return entry;
  });
  return prs;
}

async function prProblems(pr, gh, warn = () => {}) {
  const data = await gh(`/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`);
  if (data.state !== 'open' || data.merged) return [];
  const labels = (data.labels || []).map((l) => l.name);
  // The gate assigns needs-igor automatically. Only explicit owner holds pause follow-up.
  if (labels.includes('igor-review') || labels.includes('do-not-merge')) return [];
  const problems = [];
  if (labels.includes('needs-fix')) problems.push('labelled needs-fix');
  const clean = data.mergeable === true && data.mergeable_state === 'clean';
  if (labels.includes('needs-rebase') && !clean) problems.push('labelled needs-rebase');
  if (data.mergeable_state === 'dirty') problems.push('has merge conflicts with its base (needs rebase)');
  const sha = data.head && data.head.sha;
  if (sha) {
    const unknown = () => { warn('Could not verify all CI results for PR #' + pr.number); return {}; };
    const runs = await gh(`/repos/${pr.owner}/${pr.repo}/commits/${sha}/check-runs?per_page=100`).catch(unknown);
    const failed = (runs.check_runs || []).filter((r) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(r.conclusion));
    if (failed.length > 0) problems.push(`red checks: ${failed.map((r) => r.name).slice(0, 5).join(', ')}`);
    const status = await gh(`/repos/${pr.owner}/${pr.repo}/commits/${sha}/status`).catch(unknown);
    const bad = (status.statuses || []).filter((st) => st.state === 'failure' || st.state === 'error');
    if (bad.length > 0) problems.push(`red statuses: ${bad.map((st) => st.context).slice(0, 5).join(', ')}`);
  }
  return problems;
}

async function evaluateStop(payload, options = {}) {
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const reasons = [];
  const warnings = new Set();
  const file = ledgerPath(options);
  const ledger = readLedger(file);
  const sid = payload.session_id || 'unknown';
  const entry = ledger[sid];
  if (entry && entry.prs.length > 0) {
    const gh = options.gh || makeGithub();
    for (const pr of entry.prs) {
      try {
        const problems = await prProblems(pr, gh, message => warnings.add(message));
        if (problems.length > 0) reasons.push(`PR ${pr.owner}/${pr.repo}#${pr.number} that you opened ${problems.join('; ')}. Fix it before ending.`);
      } catch { warnings.add('Could not verify PR #' + pr.number); }
    }
  }
  if (reasons.length === 0) {
    if (entry && entry.stopBlocks) updateEntry(file, sid, (e) => ({ ...e, stopBlocks: 0 }));
    return warnings.size ? { block: false, warning: [...warnings].join(' / ') } : { block: false };
  }
  const blocks = (entry && entry.stopBlocks) || 0;
  if (blocks >= cfg.maxStopBlocks) {
    // Avoid an endless loop when the agent truly cannot fix it: let it stop,
    // but say why, so the reply reports it.
    updateEntry(file, sid, (e) => ({ ...e, stopBlocks: 0 }));
    return { block: false, warning: `ThumbGate anti-babysitting (after ${blocks} blocks): ${reasons.join(' ')}` };
  }
  updateEntry(file, sid, (e) => ({ ...e, stopBlocks: blocks + 1 }));
  return { block: true, reason: `ThumbGate anti-babysitting: ${reasons.join(' ')}` };
}

// --- Entry points

async function runPre(payload, options = {}) {
  const toolName = payload.tool_name || '';
  const input = payload.tool_input || {};
  const pr = prFromToolInput(toolName, input, payload);
  if (pr) return evaluatePrCreate(pr, options);
  return { deny: false };
}

async function main(mode = process.argv[2], options = {}) {
  const payload = parseJson(options.stdin !== undefined ? options.stdin : readStdin(), {});
  const config = loadConfig({ cwd: payload.cwd, env: options.env });
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  if (!config.enabled) { out({}); return 0; }
  try {
    if (mode === 'pre') {
      const r = await runPre(payload, { ...options, config });
      if (r.deny) {
        out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } });
      } else out({});
    } else if (mode === 'post') {
      recordOpenedPrs(payload, options);
      out({});
    } else if (mode === 'stop') {
      const r = await evaluateStop(payload, { ...options, config });
      if (r.block) out({ decision: 'block', reason: r.reason });
      else if (r.warning) out({ systemMessage: r.warning });
      else out({});
    } else out({});
  } catch (err) {
    process.stderr.write(`pr-discipline-gates: ${err && err.message}\n`);
    out({}); // fail open
  }
  return 0;
}

module.exports = {
  DEFAULTS,
  loadConfig,
  makeGithub,
  titleSimilarity,
  sizeOf,
  evaluatePrCreate,
  parseGhPrCreate,
  localChangedFiles,
  prFromToolInput,
  extractPrUrls,
  recordOpenedPrs,
  prProblems,
  evaluateStop,
  runPre,
  main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
