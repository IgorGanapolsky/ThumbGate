'use strict';

// recap — a shareable markdown summary of what ThumbGate did over a window: the blocks it made, which of them
// were false blocks, the lessons captured from thumbs, and the git commit each block happened around.
// `npx thumbgate recap [--since=7d] [--all] [--repo=<dir>] [--json]`
//
// Built for a standup, a PR comment or a handoff. Read-only: it reads the audit trail, the thumbs logs and
// `git log`, and writes nothing. The commit link is a timestamp join (the first commit made after the block, within
// 12 hours), so nothing runs in the PreToolUse hook and no git hook is installed. Everything printed passes through
// the canonical secret redaction first, because commit subjects and command targets can hold credentials.

const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { redactSecrets } = require('./secret-redaction');
const blockReport = require('./block-report');
const sc = require('./proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const LINK_WINDOW_MS = 12 * 60 * 60 * 1000;

function clean(text, max = 120) {
  const one = redactSecrets(String(text == null ? '' : text)).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Commits in the window, oldest first: [{ sha, at, subject }]. Empty when `dir` is not a git repo. */
function readCommits(dir, sinceMs, now = Date.now()) {
  try {
    const out = execFileSync('git', ['log', `--since=${new Date(now - sinceMs).toISOString()}`, '--pretty=format:%H%x1f%aI%x1f%s'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000,
    });
    return out.split('\n').filter(Boolean).map((line) => {
      const [sha, iso, ...rest] = line.split('\x1f');
      return { sha, at: Date.parse(iso), subject: clean(rest.join('\x1f'), 100) };
    }).filter((c) => c.sha && Number.isFinite(c.at)).sort((a, b) => a.at - b.at);
  } catch { return []; }
}

/** The first commit made at or after `atMs`, within the link window; null when none. */
function commitAfter(commits, atMs) {
  for (const c of commits) {
    if (c.at >= atMs) return c.at - atMs <= LINK_WINDOW_MS ? c : null;
  }
  return null;
}

/**
 * Oversight view of the same blocks: how many blocked calls were not retried and allowed within the one-hour outcome window, how many were allowed after a block,
 * and a SHA-256 over the (time, gate, outcome) rows so a reviewer can recompute it from the same audit log.
 * A digest is not a signature: it shows the summary matches those rows, not that the log itself is untampered.
 */
function oversightOf(blocks) {
  const stopped = blocks.filter((b) => b.outcome === 'held').length;
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify(blocks.map((b) => [b.at, b.gateId, b.outcome])))
    .digest('hex');
  return { stoppedBeforeRun: stopped, letThrough: blocks.length - stopped, digest };
}

/** A commit whose subject says it reverts another: `Revert "..."` (git's default) or `revert: ...`. */
function isRevert(subject = '') { return /^revert\b/i.test(String(subject).trim()); }

function buildRecap({ report, thumbs = [], commits = [], projectKey = null, sinceMs, now = Date.now() }) {
  const since = now - sinceMs;
  const windowThumbs = thumbs.filter((t) => t.at >= since && t.at <= now);
  const down = windowThumbs.filter((t) => t.sig === 'down');
  const blocks = (report.blocks || []).map((b) => {
    // Commits come from one repository, so a block from another project (recap --all) is never linked to them.
    const sameProject = !projectKey || !b.project || b.project === projectKey;
    const commit = sameProject ? commitAfter(commits, Date.parse(b.at)) : null;
    return { ...b, target: b.target ? clean(b.target) : null, commit: commit ? { sha: commit.sha, subject: commit.subject } : null };
  });
  const recap = {
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    totals: report.totals,
    routine: report.routine,
    warnings: report.warnings,
    byGate: report.byGate,
    blocks,
    lessons: {
      up: windowThumbs.filter((t) => t.sig === 'up').length,
      down: down.length,
      latestDown: down.slice(-5).reverse().map((t) => clean(t.context || t.reason || t.whatWentWrong || '', 140)),
    },
    oversight: oversightOf(blocks),
    stability: stabilityOf(blocks),
    commits: commits.length,
    reverts: commits.filter((c) => isRevert(c.subject)).length,
    linkedBlocks: blocks.filter((b) => b.commit).length,
  };
  recap.immune = immuneBalance(recap);
  return recap;
}

// Immune balance: an analogy for the same counts the recap already holds, nothing new is measured. A thumbs-down is the
// antigen, a block that held is the response, a false block (overridden or re-run and allowed) is the autoimmune-like
// miss. Thresholds are deliberately plain so a reader can recompute the verdict from the printed numbers.
const OVERBLOCK_MIN_BLOCKS = 5;
const OVERBLOCK_FALSE_PCT = 25;
const WEAK_RESPONSE_MIN_DOWN = 3;

function immuneBalance(r) {
  const t = r.totals || {};
  const blocks = t.blocks || 0;
  const down = (r.lessons && r.lessons.down) || 0;
  const falsePct = t.falseBlockPct == null ? null : t.falseBlockPct;
  let state = 'balanced';
  let note = 'Blocks and thumbs-downs line up, and few blocks were overridden.';
  if (blocks >= OVERBLOCK_MIN_BLOCKS && falsePct != null && falsePct >= OVERBLOCK_FALSE_PCT) {
    state = 'over-blocking';
    note = `${falsePct}% of blocks were overridden or re-run and allowed: loosen or retire the noisy gate (npx thumbgate effect).`;
  } else if (blocks === 0 && down >= WEAK_RESPONSE_MIN_DOWN) {
    state = 'weak-response';
    note = `${down} thumbs-down captured but nothing was blocked in this window: check that the rules are active (npx thumbgate doctor).`;
  } else if (blocks === 0 && down === 0) {
    state = 'no-signal';
    note = 'No blocks and no thumbs-down in this window, so there is nothing to judge yet.';
  }
  return { antigens: down, responses: t.held || 0, falseBlocks: t.falseBlocks || 0, falseBlockPct: falsePct, state, note };
}

// Rule stability: for each gate, its blocks over the last STABILITY_RUNS sessions it fired in. A "session" is a sessionId
// on the audit row (blocks with none are grouped by UTC day). A gate is a session-level miss when any of its blocks in that
// session was overridden or re-run and allowed. Reporting only: nothing here changes what a gate does.
const STABILITY_RUNS = 5;
const STABILITY_MIN_SESSIONS = 3;
const NOISY_MISSES = 2;

function stabilityOf(blocks) {
  const byGate = new Map();
  for (const b of blocks) {
    if (!b.gateId) continue;
    const key = b.sessionId || `day:${String(b.at).slice(0, 10)}`;
    const g = byGate.get(b.gateId) || new Map();
    const s = g.get(key) || { key, lastAt: b.at, blocks: 0, misses: 0 };
    s.blocks += 1;
    if (b.outcome && b.outcome !== 'held') s.misses += 1;
    if (b.at > s.lastAt) s.lastAt = b.at;
    g.set(key, s);
    byGate.set(b.gateId, g);
  }
  const rows = [];
  for (const [gateId, sessions] of byGate) {
    const last = [...sessions.values()].sort((a, c) => (a.lastAt < c.lastAt ? -1 : 1)).slice(-STABILITY_RUNS);
    const missed = last.filter((s) => s.misses > 0).length;
    const runs = last.map((s) => (s.misses > 0 ? 'overridden' : 'held'));
    let verdict = 'stable';
    let why = `held in all ${last.length} of its last sessions`;
    if (missed >= NOISY_MISSES) {
      verdict = 'noisy';
      why = `overridden or re-run and allowed in ${missed} of its last ${last.length} sessions: fix or loosen it before relying on it`;
    } else if (last.length < STABILITY_MIN_SESSIONS) {
      verdict = 'too-early';
      why = `fired in only ${last.length} session${last.length === 1 ? '' : 's'}; needs ${STABILITY_MIN_SESSIONS} to judge`;
    } else if (missed === 1) {
      verdict = 'mostly-stable';
      why = `held in ${last.length - 1} of its last ${last.length} sessions, overridden in 1`;
    }
    rows.push({ gateId, sessions: last.length, runs, missed, verdict, why });
  }
  const order = { noisy: 0, 'mostly-stable': 1, 'too-early': 2, stable: 3 };
  return rows.sort((a, c) => order[a.verdict] - order[c.verdict] || c.sessions - a.sessions || (a.gateId < c.gateId ? -1 : 1));
}

function formatRecapMarkdown(r) {
  const days = Math.max(1, Math.round((Date.parse(r.until) - Date.parse(r.since)) / DAY));
  const t = r.totals;
  const lines = [`# ThumbGate recap, last ${days} day${days === 1 ? '' : 's'}`, ''];
  lines.push(`- Blocks: **${t.blocks}** (held ${t.held}, overridden ${t.overridden}, re-run and allowed ${t.rerunAllowed})`);
  lines.push(`- False blocks: ${t.falseBlocks} of ${t.blocks}${t.falseBlockPct == null ? '' : ` (${t.falseBlockPct}%)`}`);
  if (t.overridden > 0 && t.quickOverrides != null) lines.push(`- Quick overrides: ${t.quickOverrides} of ${t.overridden} overridden blocks were overridden within ${blockReport.QUICK_OVERRIDE_MS / 1000} seconds (median ${t.medianOverrideSeconds} s); likely not read first, but the log does not say who overrode`);
  lines.push(`- Warnings (not blocked): ${r.warnings}`);
  lines.push(`- Thumbs captured: ${r.lessons.down} down, ${r.lessons.up} up`);
  if (r.thumbsUpEffects && r.thumbsUpEffects.total) lines.push(`- What the 👍 changed: ${Object.entries(r.thumbsUpEffects.counts).map(([k, n]) => `${k} ${n}`).join(', ')} (\`npx thumbgate auto-approve effects\`)`);
  lines.push(`- Commits in window: ${r.commits}, ${r.linkedBlocks} of ${t.blocks} blocks linked to one`);
  if (r.oversight) {
    const o = r.oversight;
    lines.push(`- Oversight: **${o.stoppedBeforeRun}** of ${t.blocks} blocked calls were not retried and allowed within an hour (a one-hour observation window, not proof they never ran later); ${o.letThrough} were allowed after a block (override or same-call re-run). Digest \`${o.digest.slice(0, 16)}\` (SHA-256 of the block rows, recomputable from the audit log)`);
  }
  if (r.commits) lines.push(`- Reverts: ${r.reverts || 0} of ${r.commits} commits${r.commits ? ` (${Math.round(((r.reverts || 0) / r.commits) * 100)}%)` : ''}, counted from commit subjects that start with "Revert"`);
  const im = immuneBalance(r);
  lines.push('', '## Immune balance (an analogy over the counts above)', '');
  lines.push(`- Thumbs-down seen (antigens): ${im.antigens}; blocks that held (responses): ${im.responses}; false blocks (autoimmune-like): ${im.falseBlocks}${im.falseBlockPct == null ? '' : ` (${im.falseBlockPct}%)`}`);
  lines.push(`- Read: **${im.state}**. ${im.note}`);
  if (r.byGate.length) {
    lines.push('', '## Blocks by gate', '');
    for (const g of r.byGate.slice(0, 8)) lines.push(`- \`${g.gateId}\`: ${g.blocks} blocks, ${g.falseBlocks} false, ${g.held} held`);
  }
  if (r.stability && r.stability.length) {
    lines.push('', '## Rule stability (last 5 sessions each gate fired in)', '');
    for (const g of r.stability.slice(0, 8)) {
      const dots = g.runs.map((x) => (x === 'held' ? '●' : '○')).join(' ');
      lines.push(`- \`${g.gateId}\` **${g.verdict}** ${dots}: ${g.why}`);
    }
    lines.push('', '● held, ○ overridden or re-run and allowed in that session. Read this before promoting a warn to a hold.');
  }
  const linked = r.blocks.filter((b) => b.commit);
  if (linked.length) {
    lines.push('', '## Blocks and the commit that followed', '');
    for (const b of linked.slice(-10).reverse()) {
      lines.push(`- ${b.at.slice(0, 16).replace('T', ' ')} UTC \`${b.gateId}\` ${b.outcome}: ${b.target || b.toolName || 'tool call'} → \`${b.commit.sha.slice(0, 7)}\` ${b.commit.subject}`);
    }
  }
  if (r.lessons.latestDown.length) {
    lines.push('', '## Newest lessons from thumbs-down', '');
    for (const l of r.lessons.latestDown.filter(Boolean)) lines.push(`- ${l}`);
  }
  lines.push('', '_A block is a deny. False block = overridden, or the same call re-run and allowed within an hour. A block links to the first commit made within 12 hours after it. Generated locally by `npx thumbgate recap`; secrets are redacted._');
  return lines.join('\n');
}

function buildRecapReport({ sinceMs = 7 * DAY, all = false, repo = process.cwd(), now = Date.now(), env = process.env } = {}) {
  const report = blockReport.buildBlockReport({ sinceMs, all, now, env });
  let thumbs = [];
  try { thumbs = sc.loadThumbs(report.stores, { env }); } catch { /* thumbs are optional */ }
  let projectKey = null;
  try { projectKey = require('./project-identity').resolveLocalProject(repo).projectKey || null; } catch { /* link by time only */ }
  const recap = buildRecap({ report, thumbs, commits: readCommits(repo, sinceMs, now), projectKey, sinceMs, now });
  try {
    const effects = require('./thumbs-up-effects');
    recap.thumbsUpEffects = effects.summarize(effects.readEffects({ feedbackDir: require('./feedback-paths').resolveFeedbackDir({ cwd: repo }), sinceMs: now - sinceMs }));
  } catch { /* the 👍 effects line is optional */ }
  return recap;
}

function recapCmd(argv = []) {
  const arg = (name) => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return undefined;
    if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
    const next = argv[argv.indexOf(hit) + 1];
    return next && !next.startsWith('--') ? next : true;
  };
  const sinceText = arg('since');
  const sinceMs = sinceText === undefined ? 7 * DAY : blockReport.parseSince(sinceText);
  if (!sinceMs) {
    process.stderr.write('Usage: npx thumbgate recap [--since=7d] [--all] [--repo=<dir>] [--json]   (--since takes 90m, 12h, 7d or 2w)\n');
    process.exitCode = 1;
    return null;
  }
  const repo = typeof arg('repo') === 'string' ? path.resolve(arg('repo')) : process.cwd();
  const recap = buildRecapReport({ sinceMs, all: Boolean(arg('all')), repo });
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(recap, null, 2)}\n` : `${formatRecapMarkdown(recap)}\n`);
  return recap;
}

module.exports = { stabilityOf, STABILITY_RUNS, immuneBalance, isRevert, LINK_WINDOW_MS, clean, readCommits, commitAfter, buildRecap, formatRecapMarkdown, buildRecapReport, recapCmd };
