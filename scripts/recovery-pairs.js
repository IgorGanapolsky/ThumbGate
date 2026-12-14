#!/usr/bin/env node
'use strict';

/**
 * recovery-pairs.js: preference pairs from the agent's own fixes, with no thumbs needed.
 *
 * Idea from Amazon Science, "Toward sample-efficient agentic post-training" (2026-11-30), MURPHY section:
 * when a later revision succeeds, pass that success back to the earlier failed attempt. A shell command
 * that fails and is followed, in the same session, by a revised command that succeeds is a ready-made
 * preference pair: rejected = the failed attempt, chosen = the revision that worked. The environment
 * (the exit code) is the judge, so every recovery is a training signal the person never had to thumb.
 *
 * The SALT idea from the same post (merge equivalent steps across attempts so credit is shared) is
 * applied in summarize(): the same failed -> fixed transition seen in several sessions is counted once
 * per session, and only transitions that recur are offered as lesson candidates.
 *
 * Recording runs on the PostToolUse and PostToolUseFailure Bash hook that is already wired
 * (thumbgate observe-tool-result). It never blocks and never prints. Local only. On by default;
 * THUMBGATE_RECOVERY_PAIRS=off turns it off.
 *
 *   pending  <feedbackDir>/recovery-pending.json   last failures per session (5 per session, 30 sessions)
 *   pairs    <feedbackDir>/recovery-pairs.jsonl    one row per recovered failure
 *
 * Pairing is deliberately strict (precision over recall):
 *   - read-only probes (grep, ls, test ...) never count; their non-zero exit is an answer
 *   - the success must come within 15 minutes of the failure, in the same session
 *   - same program, and either the same subcommand or at least a third of the words in common
 *   - the identical command succeeding later is a retry (flaky or fixed elsewhere), not a pair
 */

const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('./secret-redaction');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_SESSION = 5;
const MAX_SESSIONS = 30;
// Longer commands are skipped, never truncated: a cut command is not a runnable training target.
const MAX_CMD = 4000;
const MIN_JACCARD = 1 / 3;
const BASH_TOOLS = new Set(['Bash', 'Shell', 'bash']);
const PROBE_COMMANDS = new Set(['grep', 'rg', 'egrep', 'fgrep', 'ls', 'cat', 'head', 'tail', 'test', '[', '[[', 'which', 'type', 'diff', 'cmp', 'pgrep', 'find', 'stat', 'true', 'false', 'echo', 'pwd', 'sleep', 'wc']);
// Programs whose second word is a subcommand ("git push", "npm test").
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker', 'kubectl', 'gh', 'pip', 'pip3', 'uv', 'poetry', 'make', 'terraform', 'brew', 'apt', 'apt-get', 'railway', 'vercel', 'fly', 'gcloud', 'aws', 'az', 'helm', 'dotnet', 'mvn', 'gradle', './gradlew', 'swift', 'xcodebuild', 'node', 'python', 'python3', 'deno', 'thumbgate']);

function enabled(env = process.env) {
  const v = String(env.THUMBGATE_RECOVERY_PAIRS || '').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}

/** The attempt without output plumbing, so "npm test 2>&1 | tail -5" and "npm test" are the same attempt. */
function normalizeCommand(command) {
  let c = String(command || '').replace(/\s+/g, ' ').trim();
  c = c.replace(/^(?:cd\s+\S+\s*&&\s*)+/, '');
  c = c.replace(/\s*\|\s*(?:tail|head)(?:\s+-n)?(?:\s+-?\d+)?\s*$/, '');
  c = c.replace(/\s*[12]?>&[12]\s*/g, ' ');
  c = c.replace(/\s*[12]?>\s*\/dev\/null\s*/g, ' ');
  return c.replace(/\s+/g, ' ').trim();
}

/** True when every part of the command (split on && || ; |) is a read-only probe. */
function isProbe(key) {
  const segments = String(key).split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  if (segments.length === 0) return true;
  return segments.every((seg) => PROBE_COMMANDS.has(path.basename(seg.trim().split(' ')[0] || '')));
}

/** The first real command of the attempt: program and subcommand, skipping env assignments. */
function headOf(key) {
  const first = String(key).split(/\s*(?:&&|\|\||;|\|)\s*/)[0] || '';
  const words = first.split(' ').filter((w) => w && !/^[A-Z_][A-Z0-9_]*=/.test(w));
  const program = path.basename(words[0] || '');
  const sub = SUBCOMMAND_PROGRAMS.has(program) ? (words.slice(1).find((w) => !w.startsWith('-')) || '') : '';
  return { program, sub };
}

function tokens(key) {
  return new Set(String(key).toLowerCase().split(/[\s=:/,'"]+/).filter((t) => t.length > 1));
}

function jaccard(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** Is `fixed` a revision of `failedKey` (same program, and same subcommand or enough shared words)? */
function isRevision(failedKey, fixedKey) {
  const f = headOf(failedKey);
  const s = headOf(fixedKey);
  if (!f.program || f.program !== s.program) return { related: false, similarity: 0 };
  const similarity = Math.round(jaccard(failedKey, fixedKey) * 100) / 100;
  const sameSub = Boolean(f.sub) && f.sub === s.sub;
  return { related: sameSub || similarity >= MIN_JACCARD, similarity, sameSubcommand: sameSub };
}

function commandOf(payload = {}) {
  const input = payload.tool_input || {};
  return typeof input.command === 'string' ? input.command : '';
}

/** null when the outcome is unknown (an interrupted call, a response with no exit code). */
function didFail(payload = {}) {
  const name = String(payload.hook_event_name || payload.hookEventName || '');
  if (name === 'PostToolUseFailure') return true;
  if (typeof payload.error === 'string' && payload.error.trim()) return true;
  const r = payload.tool_response;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    if (r.interrupted === true) return null;
    for (const k of ['exit_code', 'exitCode', 'returnCode', 'code']) {
      if (typeof r[k] === 'number') return r[k] !== 0;
    }
  }
  return name === 'PostToolUse' ? false : null;
}

function errorSnippet(payload = {}) {
  const r = payload.tool_response;
  const text = (typeof payload.error === 'string' && payload.error)
    || (r && typeof r === 'object' && (r.stderr || r.stdout))
    || (typeof r === 'string' ? r : '');
  // Redact before cutting: a cut can drop the closing delimiter a secret pattern needs.
  const redactedLines = redactSecrets(String(text || '')).split('\n').map((l) => l.trim()).filter(Boolean);
  return (redactedLines.slice(-1)[0] || '').slice(0, 200);
}

/** The person's last plain message before the fix, from the hook's transcript (read only when a pair forms). */
function lastUserPrompt(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  let text = '';
  try {
    const stat = fs.statSync(transcriptPath);
    const size = Math.min(stat.size, 512 * 1024);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, stat.size - size);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const msg = row && (row.message || row);
    if (!msg || (row.type !== 'user' && msg.role !== 'user')) continue;
    const content = msg.content;
    let out = '';
    if (typeof content === 'string') out = content;
    else if (Array.isArray(content)) {
      // A tool result is also a "user" row; only a real typed message counts.
      if (content.some((c) => c && c.type === 'tool_result')) continue;
      out = content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
    }
    out = out.trim();
    if (out && !out.startsWith('<')) return redactSecrets(out).slice(0, 2000);
  }
  return '';
}

function paths(feedbackDir) {
  return {
    pending: path.join(feedbackDir, 'recovery-pending.json'),
    pairs: path.join(feedbackDir, 'recovery-pairs.jsonl'),
  };
}

function readPending(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function writePending(file, pending) {
  // Keep only the most recently active sessions.
  const ids = Object.keys(pending).sort((a, b) => lastAt(pending[b]) - lastAt(pending[a]));
  const kept = {};
  for (const id of ids.slice(0, MAX_SESSIONS)) if (pending[id].length) kept[id] = pending[id];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(kept)}\n`);
  fs.renameSync(tmp, file);
}

function lastAt(list) {
  return Array.isArray(list) && list.length ? Number(list[list.length - 1].at) || 0 : 0;
}

/**
 * Record one Bash outcome. Returns { recorded: 'failure' | 'pair' | 'retry' | null, pair? }.
 * options: { feedbackDir (required), now, env }
 */
function observe(payload = {}, options = {}) {
  const env = options.env || process.env;
  if (!enabled(env) || !options.feedbackDir) return { recorded: null };
  if (!BASH_TOOLS.has(payload.tool_name || '')) return { recorded: null };
  // Redacted first: the key is stored too, and tokens must never reach the pairs file.
  const raw = redactSecrets(commandOf(payload));
  const key = normalizeCommand(raw);
  if (!key || isProbe(key) || raw.length > MAX_CMD) return { recorded: null };
  const fail = didFail(payload);
  if (fail === null) return { recorded: null };
  const now = options.now || Date.now();
  const sid = String(payload.session_id || 'unknown');
  const files = paths(options.feedbackDir);

  if (fail) {
    const pending = readPending(files.pending);
    const list = (pending[sid] || []).filter((f) => now - Number(f.at || 0) <= WINDOW_MS && f.key !== key);
    list.push({ key, command: raw, error: errorSnippet(payload), at: now, cwd: payload.cwd || '' });
    pending[sid] = list.slice(-MAX_PER_SESSION);
    writePending(files.pending, pending);
    return { recorded: 'failure' };
  }

  // Success. Most Bash calls end here: no pending file, or nothing pending for this session.
  if (!fs.existsSync(files.pending)) return { recorded: null };
  const pending = readPending(files.pending);
  const list = (pending[sid] || []).filter((f) => now - Number(f.at || 0) <= WINDOW_MS);
  if (!list.length) {
    if (pending[sid]) { delete pending[sid]; writePending(files.pending, pending); }
    return { recorded: null };
  }
  const sameIdx = list.findIndex((f) => f.key === key);
  if (sameIdx !== -1) {
    // The identical command now passes: a retry or a fix made by another step. No pair, just clear it.
    list.splice(sameIdx, 1);
    pending[sid] = list;
    writePending(files.pending, pending);
    return { recorded: 'retry' };
  }
  let best = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rel = isRevision(list[i].key, key);
    if (rel.related) { best = { index: i, rel }; break; }
  }
  if (!best) return { recorded: null };
  const failed = list[best.index];
  list.splice(best.index, 1);
  pending[sid] = list;
  writePending(files.pending, pending);
  const pair = {
    id: `rp_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date(now).toISOString(),
    sessionId: sid,
    prompt: lastUserPrompt(payload.transcript_path),
    rejected: failed.command,
    chosen: raw,
    rejectedKey: failed.key,
    chosenKey: key,
    error: failed.error,
    gapSeconds: Math.round((now - Number(failed.at)) / 1000),
    similarity: best.rel.similarity,
    sameSubcommand: Boolean(best.rel.sameSubcommand),
    program: headOf(key).program,
    cwd: payload.cwd || failed.cwd || '',
    source: 'environment_recovery',
  };
  fs.mkdirSync(path.dirname(files.pairs), { recursive: true });
  fs.appendFileSync(files.pairs, `${JSON.stringify(pair)}\n`);
  return { recorded: 'pair', pair };
}

function readPairs(feedbackDir) {
  let text = '';
  try { text = fs.readFileSync(paths(feedbackDir).pairs, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/**
 * DPO rows ({ prompt, chosen, rejected, metadata }) from recovery pairs. A pair with no recorded prompt
 * is skipped with a reason, never padded. The error text goes into the prompt: it is what the agent saw
 * before it revised the command.
 */
function toDpoRows(pairs) {
  const rows = [];
  const skippedByReason = {};
  for (const p of pairs) {
    if (!p.prompt) { skippedByReason.no_prompt_recorded = (skippedByReason.no_prompt_recorded || 0) + 1; continue; }
    if (!p.rejected || !p.chosen || p.rejected === p.chosen) { skippedByReason.no_distinct_actions = (skippedByReason.no_distinct_actions || 0) + 1; continue; }
    rows.push({
      prompt: `user: ${p.prompt}`,
      chosen: p.chosen,
      rejected: p.rejected,
      metadata: {
        recoveryPairId: p.id,
        chosenSource: 'environment_recovery',
        rejectedSource: 'failed_command',
        error: p.error,
        gapSeconds: p.gapSeconds,
        similarity: p.similarity,
        edit: editSpan(p.rejected, p.chosen),
      },
    });
  }
  return { rows, skippedByReason };
}

/**
 * Projected-distillation idea from the same post: train on the small edit near the agent's own attempt,
 * not a distant reference. For a pair this is the word span that changed between rejected and chosen,
 * plus how big the change is (editRatio, 0 = identical, 1 = nothing shared). nearMiss marks a small edit.
 */
function editSpan(rejected, chosen) {
  const a = String(rejected || '').split(/\s+/).filter(Boolean);
  const b = String(chosen || '').split(/\s+/).filter(Boolean);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
  const removed = a.slice(pre, a.length - suf).join(' ');
  const added = b.slice(pre, b.length - suf).join(' ');
  const longest = Math.max(a.length, b.length) || 1;
  const editRatio = Math.round((Math.max(a.length, b.length) - pre - suf) / longest * 100) / 100;
  return { removed: removed.slice(0, 200), added: added.slice(0, 200), editRatio, nearMiss: editRatio <= 0.5 };
}

/**
 * SALT-style merge: the same failed -> fixed transition in several sessions is one step with shared
 * credit. Counted once per session so one session's loop can't inflate it. Transitions seen in
 * minSessions+ sessions are lesson candidates ("when X fails, Y worked").
 */
function summarize(pairs, { minSessions = 2, top = 10 } = {}) {
  const groups = new Map();
  for (const p of pairs) {
    const k = `${p.rejectedKey}\u0000${p.chosenKey}`;
    const g = groups.get(k) || { rejected: p.rejectedKey, chosen: p.chosenKey, sessions: new Set(), count: 0, lastError: '', lastAt: '' };
    g.sessions.add(p.sessionId);
    g.count += 1;
    g.lastError = p.error || g.lastError;
    g.lastAt = p.timestamp || g.lastAt;
    groups.set(k, g);
  }
  const transitions = [...groups.values()]
    .map((g) => ({ rejected: g.rejected, chosen: g.chosen, sessions: g.sessions.size, count: g.count, lastError: g.lastError, lastAt: g.lastAt }))
    .sort((x, y) => y.sessions - x.sessions || y.count - x.count);
  const candidates = transitions.filter((t) => t.sessions >= minSessions).slice(0, top).map((t) => ({
    ...t,
    lesson: `When \`${t.rejected.slice(0, 120)}\` fails${t.lastError ? ` (${t.lastError.slice(0, 80)})` : ''}, \`${t.chosen.slice(0, 120)}\` worked in ${t.sessions} sessions.`,
  }));
  const sessions = new Set(pairs.map((p) => p.sessionId));
  const withPrompt = pairs.filter((p) => p.prompt).length;
  return { pairs: pairs.length, sessions: sessions.size, withPrompt, distinctTransitions: transitions.length, candidates, recent: transitions.slice(0, top) };
}

function formatSummary(s) {
  const out = [];
  out.push('ThumbGate recovery pairs (failed command, then a revised command that worked, same session)');
  out.push(`  Pairs: ${s.pairs} from ${s.sessions} session(s); ${s.withPrompt} carry the person's prompt (usable for DPO)`);
  out.push(`  Distinct fixes: ${s.distinctTransitions}`);
  if (!s.pairs) {
    out.push('  None yet. They are recorded automatically from Bash results; THUMBGATE_RECOVERY_PAIRS=off turns recording off.');
    return out.join('\n');
  }
  if (s.candidates.length) {
    out.push('  Fixes that recur across sessions (lesson candidates):');
    for (const c of s.candidates) out.push(`    - ${c.lesson}`);
  } else {
    out.push('  No fix has recurred in 2+ sessions yet, so there are no lesson candidates.');
  }
  out.push('  Most common fixes:');
  for (const t of s.recent.slice(0, 5)) out.push(`    ${t.sessions}x  ${t.rejected.slice(0, 70)}  ->  ${t.chosen.slice(0, 70)}`);
  out.push('  Export for training: thumbgate export-dpo --include-recovery');
  return out.join('\n');
}

function runCli(argv = process.argv.slice(2), options = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const feedbackDir = options.feedbackDir || resolveFeedbackDir();
  const pairs = readPairs(feedbackDir);
  const summary = summarize(pairs);
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else if (argv.includes('--dpo')) {
    const { rows } = toDpoRows(pairs);
    process.stdout.write(rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  } else process.stdout.write(`${formatSummary(summary)}\n`);
  return summary;
}

module.exports = {
  WINDOW_MS,
  enabled,
  normalizeCommand,
  isProbe,
  headOf,
  isRevision,
  didFail,
  lastUserPrompt,
  observe,
  readPairs,
  toDpoRows,
  editSpan,
  summarize,
  formatSummary,
  runCli,
  paths,
};

if (require.main === module) runCli();
