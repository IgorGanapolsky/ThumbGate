#!/usr/bin/env node
/**
 * ThumbGate (local-first)
 *
 * Pipeline:
 *   thumbs up/down -> resolve action -> validate memory -> append logs
 *   -> compute analytics -> generate prevention rules
 */

const crypto = require('node:crypto');
const { tenantDataScope, assertScopedDataPath } = require('./feedback-scope');
const fs = require('fs');
const path = require('path');
const { loadOptionalModule } = require('./private-core-boundary');
const {
  resolveFeedbackAction,
  prepareForStorage,
  parseTimestamp,
  normalizeFeedbackStrength,
  GENERIC_TAGS,
} = require('./feedback-schema');
const {
  buildClarificationMessage,
  detectFeedbackSignal,
  isGenericFeedbackText,
  normalizeFeedbackText,
  scoreFeedbackReward,
} = require('./feedback-quality');
const {
  buildRubricEvaluation,
} = require('./rubric-engine');
const { recordAction, attributeFeedback } = require('./feedback-attribution');
const {
  distillFeedbackHistory,
} = loadOptionalModule('./feedback-history-distiller', () => ({
  distillFeedbackHistory: () => ({
    inferredFields: {},
    conversationWindow: [],
    source: 'public-shell-fallback',
  }),
}));
const {
  extractFilePaths: extractConversationPaths,
  extractErrors: extractConversationErrors,
  normalizeConversationWindow,
} = require('./conversation-context');
const {
  diagnoseFailure,
  aggregateFailureDiagnostics,
} = require('./failure-diagnostics');
const { getEffectiveSetting } = require('./evolution-state');
const { ensureDir, readTextTail } = require('./fs-utils');
const { redactSecrets, redactSecretKeysDeep } = require('./secret-redaction');
const {
  buildFeedbackPathsFromDir,
  getFeedbackPaths: resolveFeedbackPaths,
} = require('./feedback-paths');
const {
  reflect,
} = loadOptionalModule('./reflector-agent', () => ({
  reflect: () => null,
}));

const AUDIT_TRAIL_TAG = 'audit-trail';
const FEEDBACK_EVENT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
// Two deliveries of the SAME typed thumbs event (live hook plus Claude history
// sync) carry event timestamps seconds apart. A typed "thumbs down" that
// arrives later than this is a new prompt and must count, even when the text
// and session match. (22 Nov 2026: repeats 2 and 4 minutes after the first were
// swallowed as duplicates and the status-bar counter stayed at 1.)
const FEEDBACK_EVENT_REPEAT_GAP_MS = 30 * 1000;
const FEEDBACK_EVENT_CLAIM_STALE_MS = 60 * 1000;
const FEEDBACK_EVENT_CLAIM_WAIT_MS = 15 * 1000;
const FEEDBACK_EVENT_CLAIM_POLL_MS = 25;

function normalizeReviewOrigin(value) {
  const origin = String(value || '').trim().toLowerCase();
  return ['human', 'automated', 'imported', 'agent_relayed'].includes(origin) ? origin : 'unverified';
}

function isSelfHarnessOptimizerEnabled(env = process.env) {
  return /^(?:1|true)$/i.test(String(env.THUMBGATE_SELF_HARNESS_OPTIMIZER || '').trim());
}

/**
 * Anonymous fire-and-forget CLI feedback telemetry.
 *
 * Pings the hosted /v1/telemetry/ping endpoint exactly once per successful
 * local feedback capture so the dashboard can measure CLI-side lesson volume.
 *
 * Hard contract (do NOT widen without explicit approval):
 *   - ONE event type: `feedback_captured`
 *   - Payload: { installId, signal: 'up'|'down', tier, ts } only.
 *     No context strings, tags, file paths, or content of any kind.
 *   - Opt-out: THUMBGATE_DISABLE_TELEMETRY=1 (or 'true') short-circuits
 *     immediately. Legacy THUMBGATE_NO_TELEMETRY=1 / DO_NOT_TRACK=1 are
 *     also honored for parity with cli-telemetry.js.
 *   - Fire-and-forget: NEVER await this call. Errors are swallowed.
 *   - 2-second timeout via AbortSignal.timeout.
 */
function emitAnonymousFeedbackPing(signal) {
  if (tenantDataScope()) return;
  try {
    const env = process.env || {};
    if (
      env.THUMBGATE_DISABLE_TELEMETRY === '1' ||
      env.THUMBGATE_DISABLE_TELEMETRY === 'true' ||
      require('./cli-telemetry').telemetryOff(env)
    ) {
      return;
    }

    let normalizedSignal = null;
    if (signal === 'positive') normalizedSignal = 'up';
    if (signal === 'negative') normalizedSignal = 'down';
    if (!normalizedSignal) return;

    // Reuse the canonical installId from cli-telemetry.js (persisted at
    // ~/.thumbgate/install-id). Falls back to a fresh UUID if that module
    // is unavailable — better to ship an event we can dedup on the server
    // than to drop the ping entirely.
    let installId = null;
    try {
      const { getInstallId } = require('./cli-telemetry');
      installId = getInstallId();
    } catch {
      installId = null;
    }
    if (!installId) {
      installId = crypto.randomUUID();
    }

    let tier = 'free';
    try {
      const { getStatuslineMeta } = require('./statusline-meta');
      const meta = getStatuslineMeta({ env });
      const rawTier = String(meta?.tier || 'free').toLowerCase();
      if (rawTier === 'pro' || rawTier === 'enterprise' || rawTier === 'free') {
        tier = rawTier;
      }
    } catch {
      tier = 'free';
    }

    const base = env.THUMBGATE_PUBLIC_APP_ORIGIN
      || env.THUMBGATE_API_URL
      || 'https://thumbgate-production.up.railway.app';

    const body = JSON.stringify({
      eventType: 'feedback_captured',
      clientType: 'cli',
      installId,
      signal: normalizedSignal,
      tier,
      ts: new Date().toISOString(),
    });

    // Fire-and-forget. No await. AbortSignal.timeout enforces the 2s cap.
    if (typeof fetch !== 'function' || typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
      return;
    }
    let appOrigin = String(base);
    while (appOrigin.endsWith('/')) appOrigin = appOrigin.slice(0, -1);
    void fetch(`${appOrigin}/v1/telemetry/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
  } catch {
    return;
  }
}

function isAuditTrailEntry(entry = {}) {
  return Array.isArray(entry.tags) && entry.tags.includes(AUDIT_TRAIL_TAG);
}

// Lesson DB — SQLite+FTS5 backing store (dual-write alongside JSONL)
const lessonConnections = new Map();
function getLessonDB(options = {}) {
  const scope = tenantDataScope();
  const desiredPath = scope
    ? assertScopedDataPath(path.join(getFeedbackPaths(options).FEEDBACK_DIR, 'lessons.sqlite'))
    : path.resolve(options.feedbackDir ? path.join(options.feedbackDir, 'lessons.sqlite') : process.env.LESSON_DB_PATH || path.join(getFeedbackPaths(options).FEEDBACK_DIR, 'lessons.sqlite'));
  // Tenant connections are request-owned and closed by their callers. Local
  // explicit account roots retain the bounded per-path connection cache.
  if (scope) {
    try { return require('./lesson-db').initDB(desiredPath); } catch { return null; }
  }
  if (lessonConnections.has(desiredPath)) return lessonConnections.get(desiredPath);
  try {
    const db = require('./lesson-db').initDB(desiredPath);
    if (lessonConnections.size >= 32) {
      const oldest = lessonConnections.keys().next().value;
      lessonConnections.get(oldest).close();
      lessonConnections.delete(oldest);
    }
    lessonConnections.set(desiredPath, db);
    return db;
  } catch { return null; }
}

// ML sequence tracking constants (ML-03)
const SEQUENCE_WINDOW = 10;
const DOMAIN_CATEGORIES = [
  'testing', 'security', 'performance', 'ui-components', 'api-integration',
  'git-workflow', 'documentation', 'debugging', 'architecture', 'data-modeling',
  'behavioral',
];

const HOME = process.env.HOME || process.env.USERPROFILE || '';
const pendingBackgroundSideEffects = new Set();

function loadReflectorAgentModule() {
  const modulePath = path.resolve(__dirname, 'reflector-agent.js');
  if (!fs.existsSync(modulePath)) return null;
  return require(modulePath);
}

/**
 * Update the statusline cache with latest lesson info after feedback capture.
 * The statusline.sh script reads this cache to display lesson context in Claude Code's status bar.
 */
function updateStatuslineWithLesson({ accepted, signal, memoryId, feedbackId, lesson, turnCount }) {
  try {
    const cachePath = path.join(getFeedbackPaths().FEEDBACK_DIR, 'statusline_cache.json');
    let cache = {};
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch { /* cache may not exist yet */ }

    if (accepted) {
      const icon = signal === 'positive' ? '\u2705' : '\u274C';
      const summary = (lesson || '').slice(0, 80).replace(/\n/g, ' ');
      cache.last_lesson = {
        icon,
        memoryId: memoryId || null,
        feedbackId: feedbackId || null,
        signal: signal || null,
        summary,
        turnCount: turnCount || 0,
        timestamp: Math.floor(Date.now() / 1000),
      };
    } else {
      cache.last_lesson = {
        icon: '\u26A0\uFE0F',
        memoryId: null,
        feedbackId: feedbackId || null,
        signal: signal || null,
        summary: 'Feedback needs detail \u2014 describe what worked/failed',
        turnCount: 0,
        timestamp: Math.floor(Date.now() / 1000),
      };
    }
    cache.updated_at = String(Math.floor(Date.now() / 1000));
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache));
    try {
      const { refreshStatuslineCache } = require('./hook-thumbgate-cache-updater');
      // Human-only: the status bar shows the owner's own thumbs, not agent captures.
      refreshStatuslineCache(humanCountedStats(analyzeFeedback(undefined, { humanOnly: true })), cachePath);
    } catch {
      /* keep lesson refresh best-effort */
    }
  } catch { /* statusline update is best-effort */ }
}

/**
 * Re-count the status-bar thumbs after a capture that was logged but not
 * promoted (lifecycle block, schema failure). The signal is in the feedback
 * log, so the counter must include it; without this the cache kept its old
 * counts until the next accepted capture.
 */
function humanCountedStats(stats) {
  // The one counter: the thumb totals come from computeHumanCounts, never from the log tally in analyzeFeedback.
  const { applyHumanCounts } = require('./statusline-human-counts');
  return applyHumanCounts(stats, { cwd: process.cwd() });
}

function refreshStatuslineCounts() {
  try {
    const cachePath = path.join(getFeedbackPaths().FEEDBACK_DIR, 'statusline_cache.json');
    const { refreshStatuslineCache } = require('./hook-thumbgate-cache-updater');
    refreshStatuslineCache(humanCountedStats(analyzeFeedback(undefined, { humanOnly: true })), cachePath);
  } catch {
    /* statusline refresh is best-effort */
  }
}

function getFeedbackPaths(options = {}) {
  return resolveFeedbackPaths(options);
}

function getContextFsModule() {
  try {
    return require('./contextfs');
  } catch {
    return null;
  }
}

function getVectorStoreModule() {
  // Prefer filesystem search (no embeddings, no LanceDB binary dependency).
  // Falls back to vector-store.js if filesystem-search.js is missing.
  try {
    return require('./filesystem-search');
  } catch {
    try {
      return require('./vector-store');
    } catch {
      return null;
    }
  }
}

function getRiskScorerModule() {
  try {
    return require('./risk-scorer');
  } catch {
    return null;
  }
}

function getSelfAuditModule() {
  try {
    return require('./rlaif-self-audit');
  } catch (_) {
    return null;
  }
}

function getDelegationRuntimeModule() {
  try {
    const modulePath = path.resolve(__dirname, 'delegation-runtime.js');
    if (!fs.existsSync(modulePath)) return null;
    return require(modulePath);
  } catch {
    return null;
  }
}

function getMemoryFirewallModule() {
  try {
    return require('./memory-firewall');
  } catch {
    return null;
  }
}


const RECENT_THUMBS_CAP = 200;
const THUMB_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const THUMB_PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g;

// Private terms: names of an employer, client, colleague or internal system that must never
// reach a committed file. They live ONLY on the operator's machine (never in this repo):
// THUMBGATE_PRIVATE_TERMS (comma-separated) and ~/.thumbgate/private-terms.txt (one per line,
// '#' comments). A thumb that mentions one is dropped whole: redacting a word would still
// publish the rest of a sentence about that work.
function loadPrivateTerms() {
  const terms = [];
  const add = (raw) => {
    const term = String(raw || '').trim();
    if (!term || term.startsWith('#')) return;
    // Any run of whitespace inside a term matches any run in the text, because
    // scrubThumbSentence() later collapses "Acme\nCorp" into "Acme Corp".
    const escaped = term.split(/\s+/)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    try { terms.push(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i')); } catch { /* skip */ }
  };
  (process.env.THUMBGATE_PRIVATE_TERMS || '').split(',').forEach(add);
  try {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const file = process.env.THUMBGATE_PRIVATE_TERMS_FILE
      || (home ? path.join(home, '.thumbgate', 'private-terms.txt') : '');
    if (file && fs.existsSync(file)) fs.readFileSync(file, 'utf8').split('\n').forEach(add);
  } catch { /* an unreadable terms file must not break capture */ }
  return terms;
}

function recentThumbsOutputPath() {
  const scope = tenantDataScope();
  if (scope) return assertScopedDataPath(path.join(scope.feedbackDir, 'RECENT-THUMBS.md'));
  const override = process.env.THUMBGATE_RECENT_THUMBS_PATH;
  if (override) return override;
  if (process.env.THUMBGATE_RECENT_THUMBS_DISABLE === '1') return null;
  if (process.env.NODE_TEST_CONTEXT) return null;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return null;
  return path.join(home, '.thumbgate', 'RECENT-THUMBS.md');
}

// An agent may not run these ThumbGate commands (tg-sec-agent-self-unblock refuses them), so saved lessons must never
// direct an agent to run them.
const SELF_UNBLOCK_HEAD_RE = /\b(?:(?:npx(?:\s+-y|\s+--yes)?\s+)?thumbgate(?:@[\w.-]+)?|node\s+(?:"\/?(?:[^"`\n\r/]{1,64}\/){0,16}bin\/cli\.js"|'\/?(?:[^'`\n\r/]{1,64}\/){0,16}bin\/cli\.js'|\/?(?:[^\s`"'|;&/]{1,64}\/){0,16}bin\/cli\.js))\s+(unblock|approve|override|allow|disable|off|uninstall|pause|bypass|break-glass|secret-allow|secret-approve|trust|hook-auto-capture|cursor-prompt|kiro-capture|mcp-pin|mcp-approve|holds\s+(?:release|off)|auto-approve\s+on|hooks\s+(?:remove|uninstall|off|disable)|rules\s+(?:delete|remove|rm|disable)|gates\s+(?:delete|remove|rm|disable|off))\b/gi;
const LONG_NODE_CLI_RE = /^node\s+(?:"\/?(?:[^"`\n\r/]{1,64}\/){0,16}bin\/cli\.js"|'\/?(?:[^'`\n\r/]{1,64}\/){0,16}bin\/cli\.js'|\/?(?:[^\s`"'|;&/]{1,64}\/){0,16}bin\/cli\.js)/i;
const TAIL_STOP_CHARS = new Set(['`', ';', ',', ')', '|', '&', '\n', '\r', ' ', '\t']);
const PROSE_WORDS = new Set([
  'to', 'and', 'or', 'then', 'for', 'if', 'when', 'so', 'the', 'again', 'first', 'now',
  'before', 'after', 'with', 'in', 'on', 'it', 'myself', 'yourself', 'instead', 'next', 'later', 'because', 'until',
]);
const TARGET_TAKING_SUBS = new Set(['unblock', 'approve', 'override', 'allow', 'secret-allow', 'secret-approve', 'trust', 'mcp-approve']);
const VALUE_TAKING_FLAGS = new Set(['--reason', '--ttl', '--dir', '--gate', '--id', '--scope', '--file', '--server', '--tool', '--session', '--scope-key', '--trust', '-f', '-m']);
const SCRUBBED_PREFIX = '[a person-only ThumbGate command: ';
const SCRUBBED_SUFFIX = '; an agent cannot run it, so say which step is blocked and wait]';

/** Strictly linear-time O(L) scanner for command-tail tokens (eliminates CodeQL js/polynomial-redos). */
function nextTailToken(text, pos) {
  const len = text.length;
  let i = pos;
  while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1;
  if (i === pos || i >= len) return null;

  const tokStart = i;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        if (text[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) break;
      i = j;
      continue;
    }
    if (ch === "'") {
      const closeIdx = text.indexOf("'", i + 1);
      if (closeIdx === -1) break;
      i = closeIdx + 1;
      continue;
    }
    if (TAIL_STOP_CHARS.has(ch) || ch.trim() === '') break;
    i += 1;
  }

  if (i === tokStart) return null;
  let tokEnd = i;
  if (text[tokEnd - 1] !== '"' && text[tokEnd - 1] !== "'") {
    while (tokEnd > tokStart && text[tokEnd - 1] === '.') tokEnd -= 1;
  }
  if (tokEnd <= tokStart) return null;
  return { tok: text.slice(tokStart, tokEnd), end: tokEnd };
}

function scanCommandTail(text, start, subcommand) {
  let pos = start;
  let positionals = 0;
  const tokens = [];
  const maxPositionals = TARGET_TAKING_SUBS.has(subcommand) ? 1 : 0;
  while (pos < text.length) {
    const next = nextTailToken(text, pos);
    if (!next) break;
    const lower = next.tok.toLowerCase();
    if (next.tok.startsWith('-')) {
      tokens.push(next.tok);
      pos = next.end;
      if (!next.tok.includes('=') && VALUE_TAKING_FLAGS.has(lower)) {
        const val = nextTailToken(text, pos);
        if (val && !val.tok.startsWith('-')) { tokens.push(val.tok); pos = val.end; }
      }
      continue;
    }
    if (PROSE_WORDS.has(lower)) break;
    if (subcommand === 'unblock' && (lower === 'help' || lower === 'list' || lower === 'status')) {
      tokens.push(next.tok);
      pos = next.end;
      continue;
    }
    if (positionals < maxPositionals) { positionals += 1; tokens.push(next.tok); pos = next.end; continue; }
    break;
  }
  return { end: pos, tokens };
}

function isReadOnlyCommandMatch(rawSub, subcommand, tokens, fullCmd) {
  if (subcommand === 'uninstall') return tokens.includes('--dry-run');
  if (subcommand === 'mcp-pin') return tokens.includes('--check');
  if (subcommand !== 'unblock') return false;
  return require('./security-baseline').isReadOnlyUnblock([rawSub, ...tokens], fullCmd);
}

function formatPersonOnlyCmd(fullCmd) {
  const trimmed = fullCmd.trim();
  if (trimmed.length <= 60) return trimmed;
  const shortened = trimmed.replace(LONG_NODE_CLI_RE, (m) => (m.length > 19 ? 'node .../bin/cli.js' : m));
  return shortened.slice(0, 60);
}

/** Rewrite lesson text that sends an agent to a command only the person may run, preserving trailing advice. */
function scrubSelfUnblockAdvice(text) {
  const value = String(text || '');
  if (!value) return value;
  let out = '';
  let cursor = 0;
  SELF_UNBLOCK_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = SELF_UNBLOCK_HEAD_RE.exec(value))) {
    const start = m.index;
    if (start < cursor) continue;
    let searchFrom = cursor;
    let insideMarker = false;
    while (true) {
      const markerAt = value.indexOf(SCRUBBED_PREFIX, searchFrom);
      if (markerAt === -1 || markerAt >= start) break;
      const suffixAt = value.indexOf(SCRUBBED_SUFFIX, markerAt + SCRUBBED_PREFIX.length);
      if (suffixAt === -1) break;
      const spanEnd = suffixAt + SCRUBBED_SUFFIX.length;
      if (start < spanEnd) {
        out += value.slice(cursor, spanEnd);
        cursor = spanEnd;
        SELF_UNBLOCK_HEAD_RE.lastIndex = spanEnd;
        insideMarker = true;
        break;
      }
      searchFrom = spanEnd;
    }
    if (insideMarker) continue;
    const headEnd = start + m[0].length;
    const rawSub = m[1].split(/\s+/)[0];
    const subcommand = rawSub.toLowerCase();
    const { end: cmdEnd, tokens } = scanCommandTail(value, headEnd, subcommand);
    const fullCmd = value.slice(start, cmdEnd);
    out += value.slice(cursor, start);
    out += isReadOnlyCommandMatch(rawSub, subcommand, tokens, fullCmd)
      ? fullCmd
      : `${SCRUBBED_PREFIX}${formatPersonOnlyCmd(fullCmd)}${SCRUBBED_SUFFIX}`;
    cursor = cmdEnd;
    SELF_UNBLOCK_HEAD_RE.lastIndex = cmdEnd;
  }
  return out + value.slice(cursor);
}

function scrubThumbSentence(text) {
  let out = redactSecrets(String(text || ''));
  if (typeof out !== 'string') out = String(text || '');
  out = out.replace(THUMB_EMAIL_RE, '[REDACTED:email]');
  out = out.replace(THUMB_PHONE_RE, '[REDACTED:phone]');
  out = out.replace(/\s+/g, ' ').trim();
  if (!out) return '';
  const match = out.match(/^.*?[.!?](?:\s|$)/);
  const sentence = (match ? match[0] : out).trim();
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function formatThumbWhen(timestamp) {
  const date = new Date(timestamp || 0);
  if (Number.isNaN(date.getTime())) return 'time unknown';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  const hour = String(Number(get('hour')));
  const period = get('dayPeriod').toUpperCase();
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')} ${period}`;
}

function thumbWord(signal) {
  const normalized = normalizeSignal(signal);
  if (normalized === 'negative') return 'down';
  if (normalized === 'positive') return 'up';
  return null;
}

function mentionsPrivateTerm(record, terms) {
  if (!terms.length) return false;
  // Check each field on its own so a term never matches across two fields.
  const fields = [record.whatWentWrong, record.context, record.whatWorked, record.whatToChange]
    .filter(Boolean).map(String);
  return fields.some((text) => terms.some((re) => re.test(text)));
}

function renderRecentThumbLine(record, privateTerms = loadPrivateTerms()) {
  if (!record || typeof record !== 'object') return null;
  const word = thumbWord(record.signal);
  if (!word) return null;
  if (mentionsPrivateTerm(record, privateTerms)) return null;
  const wrong = scrubThumbSentence(record.whatWentWrong || record.context || record.whatWorked || '');
  if (!wrong) return null;
  const claim = scrubThumbSentence(record.whatToChange || '') || 'No corrected claim was recorded.';
  return `- ${formatThumbWhen(record.timestamp)}, ${word}: ${wrong} Corrected claim: ${claim}`;
}

function renderRecentThumbs(records) {
  const ranked = (Array.isArray(records) ? records : [])
    .map((record, index) => ({ record, index, at: Date.parse(record && record.timestamp) || 0 }))
    .sort((a, b) => (b.at - a.at) || (b.index - a.index));
  const lines = [];
  const seen = new Set();
  const privateTerms = loadPrivateTerms();
  for (const item of ranked) {
    const line = renderRecentThumbLine(item.record, privateTerms);
    if (!line) continue;
    const id = item.record && item.record.id ? String(item.record.id) : '';
    if ((id && seen.has(`id:${id}`)) || seen.has(line)) continue;
    if (id) seen.add(`id:${id}`);
    seen.add(line);
    lines.push(line);
    if (lines.length >= RECENT_THUMBS_CAP) break;
  }
  const header = '# Recent thumbs\n\nNewest first. One sentence each, with the claim it corrected.\n\n';
  return `${header}${lines.join('\n') || '- No thumbs recorded.'}\n`;
}

function syncRecentThumbsFromLog(logPath) {
  try {
    const outPath = recentThumbsOutputPath();
    if (!outPath || !logPath) return false;
    const text = renderRecentThumbs(readJSONL(logPath));
    ensureDir(path.dirname(outPath));
    if (fs.existsSync(outPath) && fs.readFileSync(outPath, 'utf8') === text) return false;
    fs.writeFileSync(outPath, text);
    return true;
  } catch {
    return false;
  }
}

function appendJSONL(filePath, record) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
  try {
    const expected = getFeedbackPaths().FEEDBACK_LOG_PATH;
    if (path.resolve(String(filePath)) === path.resolve(expected)) {
      syncRecentThumbsFromLog(filePath);
    }
  } catch {
    /* a thumb export must not fail the capture that just landed */
  }
}

function normalizeAnalysisShape(analysis = {}) {
  const total = Number.isFinite(analysis.total) ? analysis.total : 0;
  const totalPositive = Number.isFinite(analysis.totalPositive)
    ? analysis.totalPositive
    : Number.isFinite(analysis.positive) ? analysis.positive : 0;
  const totalNegative = Number.isFinite(analysis.totalNegative)
    ? analysis.totalNegative
    : Number.isFinite(analysis.negative) ? analysis.negative : Math.max(0, total - totalPositive);
  const approvalRate = Number.isFinite(analysis.approvalRate)
    ? analysis.approvalRate
    : Number.isFinite(analysis.positiveRate)
      ? Number((analysis.positiveRate / 100).toFixed(3))
      : total > 0 ? Number((totalPositive / total).toFixed(3)) : 0;
  const recentRate = Number.isFinite(analysis.recentRate) ? analysis.recentRate : approvalRate;

  return {
    total,
    totalPositive,
    totalNegative,
    approvalRate,
    recentRate,
    windows: analysis.windows || {
      '7d': { total: 0, positive: 0, rate: 0 },
      '30d': { total: 0, positive: 0, rate: 0 },
      lifetime: { total, positive: totalPositive, rate: approvalRate },
    },
    trend: analysis.trend || 'stable',
    trendBasis: analysis.trendBasis || null,
    origin: analysis.origin || null,
    skills: analysis.skills || {},
    tags: analysis.tags || {},
    rubric: {
      samples: 0,
      blockedPromotions: 0,
      failingCriteria: {},
      ...(analysis.rubric || {}),
    },
    diagnostics: analysis.diagnostics || {
      totalDiagnosed: 0,
      categories: [],
      criticalFailureSteps: [],
      repeatedViolations: [],
    },
    delegation: analysis.delegation || null,
    boostedRisk: analysis.boostedRisk || null,
    recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations : [],
    actionableRemediations: Array.isArray(analysis.actionableRemediations) ? analysis.actionableRemediations : [],
    source: analysis.source,
    byDomain: Array.isArray(analysis.byDomain) ? analysis.byDomain : [],
    byImportance: Array.isArray(analysis.byImportance) ? analysis.byImportance : [],
    recentLessons: Array.isArray(analysis.recentLessons) ? analysis.recentLessons : [],
    sessionCount: Number.isFinite(analysis.sessionCount) ? analysis.sessionCount : 0,
    rawTotal: analysis.rawTotal ?? total,
    excludedTotal: analysis.excludedTotal ?? 0,
    guessedThumbs: analysis.guessedThumbs ?? 0,
  };
}

/**
 * Check if a memory from the same feedback event already exists (retry/race dedup).
 * Only blocks true duplicates (same sourceFeedbackId). Different feedback events
 * that produce identical content are allowed — they represent real repeated signal.
 */
function findDuplicateMemory(memoryLogPath, newRecord) {
  const feedbackId = newRecord.sourceFeedbackId;
  if (!feedbackId) return null;

  const existing = readJSONL(memoryLogPath, { maxLines: 0 });
  for (let i = existing.length - 1; i >= 0; i--) {
    if (existing[i].sourceFeedbackId === feedbackId && require('./project-identity').matchesProject(existing[i], require('./project-identity').projectForRecord(newRecord).projectKey)) return existing[i];
  }
  return null;
}

function toStoredDiagnosis(diagnosis) {
  if (!diagnosis || diagnosis.diagnosed === false || !diagnosis.rootCauseCategory) {
    return null;
  }
  return {
    rootCauseCategory: diagnosis.rootCauseCategory,
    criticalFailureStep: diagnosis.criticalFailureStep,
    violations: Array.isArray(diagnosis.violations) ? diagnosis.violations : [],
    evidence: Array.isArray(diagnosis.evidence) ? diagnosis.evidence : [],
  };
}

function appendRejectionLedger(feedbackEvent, reason, options = {}) {
  const { REJECTION_LEDGER_PATH } = getFeedbackPaths(options);
  appendJSONL(REJECTION_LEDGER_PATH, {
    id: feedbackEvent.id,
    signal: feedbackEvent.signal,
    context: feedbackEvent.context || '',
    reason,
    tags: feedbackEvent.tags || [],
    revivalCondition: feedbackEvent.signal === 'negative'
      ? 'Re-submit with whatWentWrong and whatToChange fields populated'
      : 'Re-submit with whatWorked field and at least one domain-specific tag',
    timestamp: feedbackEvent.timestamp || new Date().toISOString(),
  });
}

function listEnforcementMatrix() {
  const paths = getFeedbackPaths();
  const feedbackEntries = readJSONL(paths.FEEDBACK_LOG_PATH);
  const memoryEntries = readJSONL(paths.MEMORY_LOG_PATH);
  const rejections = readJSONL(paths.REJECTION_LEDGER_PATH);

  let autoGates = { gates: [], promotionLog: [] };
  try {
    const apg = require('./auto-promote-gates');
    autoGates = apg.loadAutoGates();
  } catch { /* auto-promote-gates not available */ }

  const totalFeedback = feedbackEntries.length;
  const promoted = memoryEntries.length;
  const rejected = rejections.length;

  const reasonCounts = {};
  for (const r of rejections) {
    const key = r.reason || 'unknown';
    reasonCounts[key] = (reasonCounts[key] || 0) + 1;
  }
  const topRejections = Object.entries(reasonCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));

  return {
    pipeline: {
      totalFeedback,
      promoted,
      rejected,
      promotionRate: totalFeedback > 0 ? Math.round((promoted / totalFeedback) * 100) : 0,
    },
    gates: {
      active: autoGates.gates.length,
      blocking: autoGates.gates.filter((g) => g.action === 'block').length,
      warning: autoGates.gates.filter((g) => g.action === 'warn').length,
      rules: autoGates.gates.map((g) => ({
        id: g.id, action: g.action, pattern: g.pattern,
        occurrences: g.occurrences, promotedAt: g.promotedAt,
      })),
    },
    rejectionLedger: {
      total: rejected,
      topReasons: topRejections,
      recentRejections: rejections.slice(-5).reverse(),
    },
  };
}

function appendDiagnosticRecord(params = {}, options = {}) {
  const { DIAGNOSTIC_LOG_PATH } = getFeedbackPaths(options);
  const storedDiagnosis = toStoredDiagnosis(params.diagnosis);
  if (!storedDiagnosis) {
    return null;
  }

  const record = {
    ...require('./project-identity').projectForRecord(params),
    id: `diag_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    source: params.source || 'system',
    step: params.step || storedDiagnosis.criticalFailureStep || null,
    context: params.context || '',
    metadata: params.metadata && typeof params.metadata === 'object' ? params.metadata : {},
    diagnosis: storedDiagnosis,
    timestamp: params.timestamp || new Date().toISOString(),
  };
  appendJSONL(DIAGNOSTIC_LOG_PATH, record);
  try {
    const { trainAndPersistInterventionPolicy } = require('./intervention-policy');
    trainAndPersistInterventionPolicy(getFeedbackPaths(options).FEEDBACK_DIR);
  } catch { /* non-critical */ }
  return record;
}

function buildMemoryFirewallViolations(decision = {}) {
  const findingViolations = Array.isArray(decision.findings)
    ? decision.findings.map((finding) => ({
        constraintId: `security:${finding.id || 'credential_leak'}`,
        description: finding.reason || finding.label || 'Blocked by memory-ingress firewall',
        metadata: {
          label: finding.label || finding.id || null,
          line: finding.line || null,
          source: finding.source || null,
        },
      }))
    : [];

  if (findingViolations.length > 0) {
    return findingViolations;
  }

  return (decision.threatIndicators || []).map((indicator) => ({
    constraintId: `security:${indicator}`,
    description: `Blocked by memory-ingress firewall (${indicator})`,
    metadata: {
      provider: decision.provider || null,
      mode: decision.mode || null,
    },
  }));
}

function maybeBlockMemoryIngress({ feedbackEvent, memoryRecord = null, summary, now, options = {} }) {
  const memoryFirewall = getMemoryFirewallModule();
  if (!memoryFirewall || typeof memoryFirewall.evaluateMemoryIngress !== 'function') {
    return null;
  }

  const decision = memoryFirewall.evaluateMemoryIngress({
    feedbackEvent,
    memoryRecord,
    sourceIdentifier: 'feedback-loop',
  });

  if (!decision || decision.allowed) {
    return null;
  }

  appendDiagnosticRecord({
    ...require('./project-identity').projectForRecord(feedbackEvent),
    source: 'memory_firewall',
    step: 'memory_ingress',
    context: decision.redactedPreview || '',
    metadata: {
      provider: decision.provider || 'unknown',
      mode: decision.mode || null,
      degraded: Boolean(decision.degraded),
      firewallResult: decision.firewallResult || null,
      blockedPatterns: Array.isArray(decision.blockedPatterns) ? decision.blockedPatterns : [],
      requestedProvider: decision.requestedProvider || null,
      memoryInjectionTelemetry: decision.telemetry || null,
    },
    diagnosis: {
      diagnosed: true,
      rootCauseCategory: 'guardrail_triggered',
      criticalFailureStep: 'memory_ingress',
      violations: buildMemoryFirewallViolations(decision),
      evidence: [
        decision.reason || 'Memory ingress blocked',
        ...(decision.threatIndicators || []),
      ].filter(Boolean),
    },
  }, options);

  summary.rejected += 1;
  summary.lastUpdated = now;
  saveSummary(summary, options);

  return {
    accepted: false,
    status: 'blocked',
    reason: decision.reason,
    message: 'Feedback blocked by memory-ingress security checks.',
    feedbackEvent,
    security: {
      provider: decision.provider || 'unknown',
      mode: decision.mode || null,
      threatIndicators: decision.threatIndicators || [],
      degraded: Boolean(decision.degraded),
      provenance: decision.provenance || null,
      telemetry: decision.telemetry || null,
    },
  };
}

function readDiagnosticEntries(logPath) {
  const { DIAGNOSTIC_LOG_PATH } = getFeedbackPaths();
  return readJSONL(logPath || DIAGNOSTIC_LOG_PATH);
}

function trackBackgroundSideEffect(taskPromise) {
  if (!taskPromise || typeof taskPromise.then !== 'function') {
    return null;
  }

  let tracked;
  tracked = Promise.resolve(taskPromise)
    .catch(() => {
      // Non-critical side effects should never fail the primary feedback write.
    })
    .finally(() => {
      pendingBackgroundSideEffects.delete(tracked);
    });

  pendingBackgroundSideEffects.add(tracked);
  return tracked;
}

async function waitForBackgroundSideEffects() {
  while (pendingBackgroundSideEffects.size > 0) {
    await Promise.allSettled([...pendingBackgroundSideEffects]);
  }
}

function getPendingBackgroundSideEffectCount() {
  return pendingBackgroundSideEffects.size;
}

function readJSONL(filePath, { maxLines = 500, maxBytes = 4 * 1024 * 1024 } = {}) {
  assertScopedDataPath(filePath);
  if (!fs.existsSync(filePath)) return [];
  // Always go through readTextTail. A maxLines slice after readFileSync still
  // materializes the whole file and throws on prod-sized JSONL (0x1fffffe8).
  let content = '';
  try {
    content = maxBytes > 0
      ? readTextTail(filePath, maxBytes).text
      : readTextTail(filePath, 0).text;
  } catch {
    return [];
  }
  const lines = content.split('\n').filter(Boolean);
  // maxLines <= 0 used to mean "all lines"; keep a hard safety cap for callers.
  const effectiveMax = maxLines > 0 ? maxLines : 20_000;
  const tail = lines.slice(-effectiveMax);
  const results = [];
  for (const line of tail) {
    try { results.push(JSON.parse(line)); } catch { /* skip malformed */ }
  }
  return results;
}

function normalizeSignal(signal) {
  const value = String(signal || '').trim().toLowerCase();
  if (['up', 'thumbsup', 'thumbs-up', 'positive', 'good'].includes(value)) return 'positive';
  if (['down', 'thumbsdown', 'thumbs-down', 'negative', 'bad'].includes(value)) return 'negative';
  if (value === 'thumbs_up') return 'positive';
  if (value === 'thumbs_down') return 'negative';
  return null;
}

function hashFeedbackSourcePart(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  return crypto.createHash('sha256').update(text).digest('hex');
}

function parseFeedbackSourceTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  const text = String(value || '').trim();
  if (!text) return Date.now();
  if (/^\d+$/.test(text)) {
    const numeric = Number(text);
    return numeric > 1e12 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Build a privacy-preserving identity for one external thumbs event.
 * Raw session, prompt, and project identifiers are hashed before persistence.
 * A prompt ID wins when present so two distinct prompts with identical text are
 * still separate events; otherwise the session + project + text fingerprint is
 * deduplicated inside a short capture window.
 */
function buildFeedbackSourceIdentity(input = {}) {
  const signal = normalizeSignal(input.signal);
  if (!signal) return null;
  // Emoji-only prompts normalize to no alphanumeric text. Preserve a stable,
  // non-sensitive canonical value so duplicate 👍/👎 hook deliveries still
  // share one source identity and cannot create duplicate feedback rows.
  const normalizedText = normalizeFeedbackText(input.promptText || input.context) || `thumbs-${signal}`;

  const sessionHash = hashFeedbackSourcePart(input.sessionId);
  const promptIdHash = hashFeedbackSourcePart(input.promptId);
  const projectHash = hashFeedbackSourcePart(input.projectDir || input.project);
  if (!sessionHash && !promptIdHash) return null;

  const textHash = hashFeedbackSourcePart(normalizedText);
  const discriminator = promptIdHash
    ? `prompt:${sessionHash || ''}:${projectHash || ''}:${promptIdHash}`
    : `content:${sessionHash || ''}:${projectHash || ''}:${textHash}`;
  const eventHash = hashFeedbackSourcePart(['v1', signal, discriminator].join(':'));
  const key = `fev_${eventHash}`;

  return {
    key,
    signal,
    normalizedText,
    sessionHash,
    promptIdHash,
    projectHash,
    eventTimestampMs: parseFeedbackSourceTimestamp(input.timestamp),
    source: String(input.source || 'external').replace(/[^a-z0-9._-]/gi, '-').slice(0, 64),
  };
}

function normalizeFeedbackSourceIdentity(identity, params = {}) {
  if (!identity || typeof identity !== 'object' || typeof identity.key !== 'string') return null;
  const signal = normalizeSignal(params.signal || identity.signal);
  if (!signal) return null;
  const normalizedText = normalizeFeedbackText(
    identity.normalizedText || params.context || params.whatWentWrong || params.whatWorked,
  ) || `thumbs-${signal}`;

  return {
    key: `fev_${hashFeedbackSourcePart(identity.key)}`,
    signal,
    normalizedText,
    sessionHash: hashFeedbackSourcePart(identity.sessionHash),
    promptIdHash: hashFeedbackSourcePart(identity.promptIdHash),
    projectHash: hashFeedbackSourcePart(identity.projectHash),
    eventTimestampMs: parseFeedbackSourceTimestamp(identity.eventTimestampMs),
    source: String(identity.source || 'external').replace(/[^a-z0-9._-]/gi, '-').slice(0, 64),
  };
}

function publicFeedbackSourceMetadata(identity) {
  if (!identity) return null;
  return {
    key: identity.key,
    sessionHash: identity.sessionHash,
    promptIdHash: identity.promptIdHash,
    projectHash: identity.projectHash,
    source: identity.source,
    timestamp: new Date(identity.eventTimestampMs).toISOString(),
  };
}

function readClaimState(claimPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(claimPath, 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}

function writeClaimState(claimPath, state) {
  const target = path.join(claimPath, 'state.json');
  const temporary = path.join(claimPath, `state.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

function sleepSync(milliseconds) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, milliseconds);
}

function replaceStaleClaim(claimPath) {
  const nonce = crypto.randomBytes(4).toString('hex');
  const stalePath = `${claimPath}.stale-${process.pid}-${Date.now()}-${nonce}`;
  try {
    fs.renameSync(claimPath, stalePath);
    fs.rmSync(stalePath, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EEXIST')) return false;
    throw error;
  }
}

function waitForClaimCompletion(claimPath, deadlineMs) {
  let state = readClaimState(claimPath);
  while ((!state || state.status === 'pending') && Date.now() < deadlineMs) {
    sleepSync(FEEDBACK_EVENT_CLAIM_POLL_MS);
    state = readClaimState(claimPath);
  }
  return state;
}

function findRecordById(filePath, id) {
  if (!id) return null;
  const entries = readJSONL(filePath, { maxLines: 500 });
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.id === id) return entries[index];
  }
  return null;
}

function duplicateCaptureResult(receipt, paths, options = {}) {
  const feedbackEvent = findRecordById(paths.FEEDBACK_LOG_PATH, receipt?.feedbackId);
  const memoryRecord = findRecordById(paths.MEMORY_LOG_PATH, receipt?.memoryId);
  return {
    accepted: Boolean(receipt?.accepted),
    captured: Boolean(receipt?.signalLogged),
    promoted: Boolean(receipt?.promoted),
    promotionAccepted: Boolean(receipt?.promoted),
    signalLogged: Boolean(receipt?.signalLogged),
    duplicate: true,
    pending: Boolean(options.pending),
    status: options.pending ? 'duplicate_in_progress' : 'duplicate',
    reason: options.pending ? 'source_event_capture_in_progress' : 'source_event_already_captured',
    message: options.pending
      ? 'Equivalent feedback is already being captured.'
      : 'This feedback event was already captured; no counters or lessons were changed.',
    feedbackEvent: feedbackEvent || (receipt?.feedbackId ? { id: receipt.feedbackId } : null),
    memoryRecord: memoryRecord || (receipt?.memoryId ? { id: receipt.memoryId } : null),
  };
}

function sourceHashMatches(expected, actual) {
  return !expected || !actual || expected === actual;
}

function isDuplicateFeedbackEntry(entry, identity) {
  if (!entry || entry.signal !== identity.signal) return false;
  if (normalizeFeedbackText(entry.submittedContext || entry.context) !== identity.normalizedText) return false;

  const sourceEvent = entry.sourceEvent || {};
  if (!sourceHashMatches(identity.sessionHash, sourceEvent.sessionHash)) return false;
  if (!sourceHashMatches(identity.projectHash, sourceEvent.projectHash)) return false;
  if (!sourceHashMatches(identity.promptIdHash, sourceEvent.promptIdHash)) return false;
  if (identity.promptIdHash && sourceEvent.promptIdHash === identity.promptIdHash) return true;

  const timestamp = parseFeedbackSourceTimestamp(sourceEvent.timestamp || entry.timestamp);
  return Math.abs(identity.eventTimestampMs - timestamp) <= FEEDBACK_EVENT_REPEAT_GAP_MS;
}

function receiptFromFeedbackEntry(entry, paths) {
  if (!entry) return null;
  const memories = readJSONL(paths.MEMORY_LOG_PATH, { maxLines: 500 });
  const memory = memories.find((candidate) => candidate?.sourceFeedbackId === entry.id);
  return {
    status: 'complete',
    feedbackId: entry.id,
    memoryId: memory?.id,
    accepted: !Array.isArray(entry.validationIssues) || entry.validationIssues.length === 0,
    promoted: entry.actionType !== 'no-action'
      && (!Array.isArray(entry.validationIssues) || entry.validationIssues.length === 0),
    signalLogged: true,
    completedAtMs: Date.parse(entry.timestamp || '') || Date.now(),
  };
}

function recentDuplicateReceipt(identity, paths) {
  const entries = readJSONL(paths.FEEDBACK_LOG_PATH, { maxLines: 250 });
  const entry = entries.findLast((candidate) => isDuplicateFeedbackEntry(candidate, identity));
  return receiptFromFeedbackEntry(entry, paths);
}

function tryCreateFeedbackClaim(claimPath) {
  try {
    fs.mkdirSync(claimPath, { mode: 0o700 });
    writeClaimState(claimPath, { status: 'pending', startedAtMs: Date.now() });
    return { owned: true, claimPath };
  } catch (error) {
    if (error?.code === 'EEXIST') return null;
    throw error;
  }
}

function existingClaimResult(state, identity, paths) {
  const stateTimestamp = Number(state?.completedAtMs || state?.startedAtMs || 0);
  const ageMs = stateTimestamp > 0 ? Date.now() - stateTimestamp : 0;
  if (state?.status === 'complete' && identity.promptIdHash) {
    return duplicateCaptureResult(state, paths);
  }
  if (state?.status === 'complete') {
    // Compare when the prompts were typed, not when the first capture finished.
    // Claims written before eventTimestampMs existed fall back to capture age.
    const sameEvent = Number.isFinite(state.eventTimestampMs)
      ? Math.abs(identity.eventTimestampMs - state.eventTimestampMs) <= FEEDBACK_EVENT_REPEAT_GAP_MS
      : ageMs <= FEEDBACK_EVENT_DEDUPE_WINDOW_MS;
    if (sameEvent) return duplicateCaptureResult(state, paths);
  }
  if (state?.status === 'pending' && ageMs <= FEEDBACK_EVENT_CLAIM_STALE_MS) {
    return duplicateCaptureResult(state, paths, { pending: true });
  }
  return null;
}

function acquireFeedbackEventClaim(identity, paths) {
  const recent = recentDuplicateReceipt(identity, paths);
  if (recent) return { owned: false, result: duplicateCaptureResult(recent, paths) };

  const claimsRoot = path.join(paths.FEEDBACK_DIR, '.feedback-event-claims');
  const claimPath = path.join(claimsRoot, identity.key);
  ensureDir(claimsRoot);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ownedClaim = tryCreateFeedbackClaim(claimPath);
    if (ownedClaim) return ownedClaim;

    const state = waitForClaimCompletion(claimPath, Date.now() + FEEDBACK_EVENT_CLAIM_WAIT_MS);
    const duplicateResult = existingClaimResult(state, identity, paths);
    if (duplicateResult) return { owned: false, result: duplicateResult };
    if (!replaceStaleClaim(claimPath)) continue;
  }

  return {
    owned: false,
    result: duplicateCaptureResult(null, paths, { pending: true }),
  };
}

function finalizeFeedbackEventClaim(claim, result, identity) {
  if (!claim?.owned) return;
  writeClaimState(claim.claimPath, {
    status: 'complete',
    eventTimestampMs: identity?.eventTimestampMs ?? null,
    startedAtMs: Date.now(),
    completedAtMs: Date.now(),
    accepted: Boolean(result?.accepted),
    promoted: Boolean(result?.promoted || result?.memoryRecord),
    signalLogged: Boolean(result?.signalLogged || result?.feedbackEvent),
    feedbackId: result?.feedbackEvent?.id || null,
    memoryId: result?.memoryRecord?.id || null,
  });
}

function releaseFeedbackEventClaim(claim) {
  if (claim?.owned && claim.claimPath) {
    fs.rmSync(claim.claimPath, { recursive: true, force: true });
  }
}

function parseOptionalObject(input, name) {
  if (input == null) return {};
  if (typeof input === 'object' && !Array.isArray(input)) return input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return {};
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${name} must be an object`);
    }
    return parsed;
  }
  throw new Error(`${name} must be object or JSON string`);
}

function loadSummary(options = {}) {
  const { SUMMARY_PATH } = getFeedbackPaths(options);
  if (!fs.existsSync(SUMMARY_PATH)) {
    return {
      total: 0,
      positive: 0,
      negative: 0,
      accepted: 0,
      rejected: 0,
      lastUpdated: null,
    };
  }
  return JSON.parse(fs.readFileSync(SUMMARY_PATH, 'utf-8'));
}

function saveSummary(summary, options = {}) {
  const { SUMMARY_PATH } = getFeedbackPaths(options);
  ensureDir(path.dirname(SUMMARY_PATH));
  fs.writeFileSync(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`);
}

// ============================================================
// ML Side-Effect Helpers — Sequence Tracking (ML-03) and
// Diversity Tracking (ML-04). Inline feedback-loop implementation.
// ============================================================

function inferDomain(tags, context) {
  const tagSet = new Set((tags || []).map((t) => t.toLowerCase()));
  const ctx = (context || '').toLowerCase();
  if (tagSet.has('test') || tagSet.has('testing') || ctx.includes('test')) return 'testing';
  if (tagSet.has('security') || ctx.includes('secret')) return 'security';
  if (tagSet.has('perf') || tagSet.has('performance') || ctx.includes('performance')) return 'performance';
  if (tagSet.has('ui') || tagSet.has('component') || ctx.includes('component')) return 'ui-components';
  if (tagSet.has('api') || tagSet.has('endpoint') || ctx.includes('endpoint')) return 'api-integration';
  if (tagSet.has('git') || tagSet.has('commit') || ctx.includes('commit')) return 'git-workflow';
  if (tagSet.has('doc') || tagSet.has('readme') || ctx.includes('readme')) return 'documentation';
  if (tagSet.has('debug') || tagSet.has('debugging') || ctx.includes('error')) return 'debugging';
  if (tagSet.has('arch') || tagSet.has('architecture') || ctx.includes('design')) return 'architecture';
  if (tagSet.has('data') || tagSet.has('schema') || ctx.includes('schema')) return 'data-modeling';
  return 'general';
}

/**
 * Infer granular outcome category from signal + context.
 * Satisfies QUAL-03 — beyond binary up/down.
 * @param {string} signal - 'positive' or 'negative'
 * @param {string} context - feedback context string
 * @returns {string} granular outcome category
 */
function inferOutcome(signal, context) {
  const cl = (context || '').toLowerCase();
  if (signal === 'positive') {
    if (cl.includes('first try') || cl.includes('immediately') || cl.includes('right away')) return 'quick-success';
    if (cl.includes('thorough') || cl.includes('comprehensive') || cl.includes('in-depth')) return 'deep-success';
    if (cl.includes('creative') || cl.includes('novel') || cl.includes('elegant')) return 'creative-success';
    if (cl.includes('partial') || cl.includes('mostly') || cl.includes('some issues')) return 'partial-success';
    return 'standard-success';
  } else {
    if (cl.includes('wrong') || cl.includes('incorrect') || cl.includes('factual')) return 'factual-error';
    if (cl.includes('shallow') || cl.includes('surface') || cl.includes('superficial')) return 'insufficient-depth';
    if (cl.includes('slow') || cl.includes('took too long') || cl.includes('inefficient')) return 'efficiency-issue';
    if (cl.includes('assumption') || cl.includes('guessed') || cl.includes('assumed')) return 'false-assumption';
    if (cl.includes('partial') || cl.includes('incomplete') || cl.includes('missing')) return 'incomplete';
    return 'standard-failure';
  }
}

/**
 * Enrich feedbackEvent with richContext metadata.
 * Satisfies QUAL-02 — domain, filePaths, errorType, outcomeCategory.
 * Non-throwing: returns original event on any error.
 * @param {object} feedbackEvent - base feedback event
 * @param {object} params - original captureFeedback params
 * @returns {object} enriched feedbackEvent
 */
function enrichFeedbackContext(feedbackEvent, params) {
  try {
    const domain = inferDomain(feedbackEvent.tags, feedbackEvent.context);
    const outcomeCategory = inferOutcome(feedbackEvent.signal, feedbackEvent.context);
    const filePaths = Array.isArray(params.filePaths)
      ? params.filePaths
      : typeof params.filePaths === 'string' && params.filePaths.trim()
        ? params.filePaths.split(',').map((f) => f.trim()).filter(Boolean)
        : [];
    const errorType = params.errorType || null;
    const protectedFiles = filePaths.filter((filePath) => /(^|\/)(agents\.md|claude(\.local)?\.md|gemini\.md|readme\.md|\.gitignore|skill\.md)$|^\.husky\/|^config\/gates\//i.test(filePath));
    const combinedText = [
      feedbackEvent.context || '',
      feedbackEvent.whatWentWrong || '',
      feedbackEvent.whatToChange || '',
      ...(Array.isArray(feedbackEvent.tags) ? feedbackEvent.tags : []),
    ].join(' ').toLowerCase();
    const includesPhrase = (phrase) => combinedText.includes(phrase);
    const includesOrderedTerms = (firstTerm, secondTerm) => {
      const firstIndex = combinedText.indexOf(firstTerm);
      if (firstIndex === -1) return false;
      return combinedText.indexOf(secondTerm, firstIndex + firstTerm.length) !== -1;
    };
    const enforcement = {
      scopeViolation: includesPhrase('scope creep')
        || includesPhrase('out of scope')
        || includesOrderedTerms('outside', 'scope')
        || includesPhrase('wrong files')
        || includesPhrase('unrelated files'),
      approvalFailure: includesPhrase('without approval')
        || includesPhrase('missing approval')
        || includesPhrase('approval required')
        || includesPhrase('permission required'),
      protectedFileViolation: protectedFiles.length > 0
        || includesPhrase('protected file')
        || includesPhrase('policy file')
        || includesPhrase('hook file'),
      protectedFiles,
    };

    return {
      ...feedbackEvent,
      richContext: {
        domain,
        filePaths,
        errorType,
        outcomeCategory,
        enforcement,
      },
    };
  } catch (_err) {
    return feedbackEvent;
  }
}

function calculateTrend(rewards) {
  if (rewards.length < 2) return 0;
  const recent = rewards.slice(-3);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

function calculateTimeGaps(sequence) {
  const gaps = [];
  for (let i = 1; i < sequence.length; i++) {
    const prev = parseTimestamp(sequence[i - 1].timestamp);
    const curr = parseTimestamp(sequence[i].timestamp);
    if (prev && curr) {
      gaps.push((curr - prev) / 1000 / 60); // minutes
    }
  }
  return gaps;
}

function extractActionPatterns(sequence) {
  const patterns = {};
  sequence.forEach((f) => {
    (f.tags || []).forEach((tag) => {
      if (!patterns[tag]) patterns[tag] = { positive: 0, negative: 0 };
      if (f.signal === 'positive') patterns[tag].positive++;
      else patterns[tag].negative++;
    });
  });
  return patterns;
}

function buildSequenceFeatures(recentEntries, currentEntry) {
  const sequence = [...recentEntries, currentEntry];
  return {
    rewardSequence: sequence.map((f) => (f.signal === 'positive' ? 1 : -1)),
    tagFrequency: sequence.reduce((acc, f) => {
      (f.tags || []).forEach((tag) => {
        acc[tag] = (acc[tag] || 0) + 1;
      });
      return acc;
    }, {}),
    recentTrend: calculateTrend(sequence.slice(-5).map((f) => (f.signal === 'positive' ? 1 : -1))),
    timeGaps: calculateTimeGaps(sequence),
    actionPatterns: extractActionPatterns(sequence),
  };
}

function appendSequence(historyEntries, feedbackEvent, paths, outcome = {}) {
  const sequencePath = path.join(paths.FEEDBACK_DIR, 'feedback-sequences.jsonl');
  const recent = Array.isArray(historyEntries) ? historyEntries.slice(-SEQUENCE_WINDOW) : [];
  const features = buildSequenceFeatures(recent, feedbackEvent);
  const rubric = feedbackEvent.rubric || null;
  const filePaths = feedbackEvent.richContext && Array.isArray(feedbackEvent.richContext.filePaths)
    ? feedbackEvent.richContext.filePaths
    : [];
  const accepted = outcome.accepted === true;
  const targetRisk = feedbackEvent.signal === 'negative' || !accepted ? 1 : 0;
  const entry = {
    id: `seq_${Date.now()}`,
    timestamp: new Date().toISOString(),
    targetReward: feedbackEvent.signal === 'positive' ? 1 : -1,
    targetTags: feedbackEvent.tags,
    accepted,
    actionType: feedbackEvent.actionType || null,
    actionReason: feedbackEvent.actionReason || null,
    context: feedbackEvent.context || '',
    skill: feedbackEvent.skill || null,
    domain: feedbackEvent.richContext ? feedbackEvent.richContext.domain : 'general',
    outcomeCategory: feedbackEvent.richContext ? feedbackEvent.richContext.outcomeCategory : 'unknown',
    filePathCount: filePaths.length,
    errorType: feedbackEvent.richContext ? feedbackEvent.richContext.errorType : null,
    rubric: rubric
      ? {
        rubricId: rubric.rubricId || null,
        weightedScore: rubric.weightedScore,
        failingCriteria: rubric.failingCriteria || [],
        failingGuardrails: rubric.failingGuardrails || [],
        judgeDisagreements: rubric.judgeDisagreements || [],
      }
      : null,
    targetRisk,
    riskLabel: targetRisk === 1 ? 'high-risk' : 'low-risk',
    features,
    label: feedbackEvent.signal === 'positive' ? 'positive' : 'negative',
  };
  appendJSONL(sequencePath, entry);
}

function updateDiversityTracking(feedbackEvent, paths) {
  const diversityPath = path.join(paths.FEEDBACK_DIR, 'diversity-tracking.json');
  let diversity = { domains: {}, lastUpdated: null, diversityScore: 0 };
  if (fs.existsSync(diversityPath)) {
    try {
      diversity = JSON.parse(fs.readFileSync(diversityPath, 'utf-8'));
    } catch {
      // start fresh on parse error
    }
  }

  const domain = inferDomain(feedbackEvent.tags, feedbackEvent.context);
  if (!diversity.domains[domain]) {
    diversity.domains[domain] = { count: 0, positive: 0, negative: 0, lastSeen: null };
  }

  diversity.domains[domain].count++;
  diversity.domains[domain].lastSeen = feedbackEvent.timestamp;
  if (feedbackEvent.signal === 'positive') diversity.domains[domain].positive++;
  else diversity.domains[domain].negative++;

  const totalFeedback = Object.values(diversity.domains).reduce((s, d) => s + d.count, 0);
  const domainCount = Object.keys(diversity.domains).length;
  const idealPerDomain = totalFeedback / DOMAIN_CATEGORIES.length;
  const variance = Object.values(diversity.domains).reduce((s, d) => {
    return s + Math.pow(d.count - idealPerDomain, 2);
  }, 0) / Math.max(domainCount, 1);

  diversity.diversityScore = Math.max(0, 100 - Math.sqrt(variance) * 10).toFixed(1);
  diversity.lastUpdated = new Date().toISOString();
  diversity.recommendation = Number(diversity.diversityScore) < 50
    ? `Low diversity (${diversity.diversityScore}%). Try feedback in: ${DOMAIN_CATEGORIES.filter((d) => !diversity.domains[d]).join(', ')}`
    : `Good diversity (${diversity.diversityScore}%)`;

  fs.writeFileSync(diversityPath, JSON.stringify(diversity, null, 2) + '\n');
}

function extractAndSetConstraints(context) {
  if (!context) return;
  try {
    const { setConstraint } = require('./gates-engine');
    const lower = context.toLowerCase();

    // Extraction heuristics
    if (lower.includes('local only') || lower.includes('not in git') || lower.includes("don't push") || lower.includes("no push")) {
      setConstraint('local_only', true);
    }
  } catch (err) {
    // Non-critical if gates engine not loaded
  }
}

function inferSemanticTags(context = '') {
  const lower = String(context || '').toLowerCase();
  const tags = new Set();

  // Issue #6310 item 7: require whole-word business terms (including plurals), never substrings like "pro" in "approved"/"approach"/"project".
  if (/\b(?:revenue|revenues|mrr|arr|paid\s+(?:customers?|plans?|users?|tiers?)|dollars?|pricing|prices?)\b/.test(lower)) {
    tags.add('entity:Revenue');
  }
  if (/\b(?:customers?|pro\s+(?:plans?|tiers?|licenses?|subscriptions?)|pricing\s+tiers?)\b/.test(lower)) {
    tags.add('entity:Customer');
  }
  if (/\b(?:funnels?|conversions?|checkouts?|visitors?|(?:sales|inbound)\s+leads?)\b/.test(lower)) {
    tags.add('entity:Funnel');
  }
  if (/\b(?:roi|campaigns?|attributions?)\b/.test(lower)) {
    tags.add('metric:ROI');
  }

  return Array.from(tags);
}

function inferLessonFromConversation(conversationWindow, signal) {
  const normalizedWindow = normalizeConversationWindow(conversationWindow);
  if (normalizedWindow.length === 0) return null;

  const userMessages = normalizedWindow.filter(m => m.role === 'user');
  const assistantMessages = normalizedWindow.filter(m => m.role === 'assistant');

  const lastUserMsg = userMessages[userMessages.length - 1]?.content || '';
  const lastAssistantMsg = assistantMessages[assistantMessages.length - 1]?.content || '';

  const userIntent = lastUserMsg.slice(0, 200);
  const assistantAction = lastAssistantMsg.slice(0, 200);
  // "Assistant did: (nothing) → User rejected this" teaches nothing (9 Dec 2026 field report): no lesson without both sides.
  if (!userIntent.trim() || !assistantAction.trim()) return null;

  const lesson = signal === 'negative'
    ? `User asked: "${userIntent}" → Assistant did: "${assistantAction}" → User rejected this`
    : `User asked: "${userIntent}" → Assistant did: "${assistantAction}" → User approved this`;

  const filePaths = extractConversationPaths(normalizedWindow);
  const errorPatterns = extractConversationErrors(normalizedWindow);

  const tags = [];
  if (filePaths.length > 0) tags.push('has-file-context');
  if (errorPatterns.length > 0) tags.push('has-error-context');
  if (filePaths.some((filePath) => /(^|\/)(agents\.md|claude(\.local)?\.md|gemini\.md|readme\.md|\.gitignore|skill\.md)$|^\.husky\/|^config\/gates\//i.test(filePath))) {
    tags.push('protected-file-context');
  }

  return {
    lesson,
    whatWentWrong: signal === 'negative' ? `Assistant response to "${userIntent.slice(0, 60)}..." was rejected` : null,
    whatWorked: signal === 'positive' ? `Assistant response to "${userIntent.slice(0, 60)}..." was approved` : null,
    tags,
    filePaths,
    errorPatterns,
    messageCount: normalizedWindow.length,
  };
}

const LAST_ACTION_CONTENT_MAX = 400;

function boundedActionText(value) {
  if (value == null || value === '') return null;
  // Structured input: redact credential-named keys before serializing, since the string patterns cannot see key names.
  const text = typeof value === 'string' ? value : (() => { try { return JSON.stringify(redactSecretKeysDeep(value)); } catch { return ''; } })();
  const trimmed = redactSecrets(String(text || '').trim()).slice(0, LAST_ACTION_CONTENT_MAX);
  return trimmed || null;
}

function actionContentFields(lastAction) {
  if (!lastAction || typeof lastAction !== 'object') return {};
  const command = boundedActionText(lastAction.command);
  const input = command ? null : boundedActionText(lastAction.input ?? lastAction.args ?? lastAction.arguments);
  return {
    ...(command ? { command } : {}),
    ...(input ? { input } : {}),
  };
}

// Right after a thumbs-down: say truthfully whether anything now blocks the action it was about. A command the
// person thumbed down is usually blocked at once by its auto-promoted gate (hardDeny); otherwise lesson-to-check
// counts repeats of the command or tool target and, at REPEAT_BLOCK_MIN, enables a block now (no transcript
// backtest here, so it stays fast; the next full run backtests it). Returns null when the check itself failed.
function autoGateBlocking(feedbackDir, command) {
  if (!command) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8'));
    const gates = Array.isArray(data) ? data : (Array.isArray(data.gates) ? data.gates : []);
    return gates.find((g) => {
      if (!g || g.hardDeny !== true || g.action !== 'block' || typeof g.pattern !== 'string') return false;
      try { return new RegExp(g.pattern, 'i').test(command); } catch { return false; }
    }) || null;
  } catch { return null; }
}

function repeatEnforcementFor(feedbackEvent, feedbackDir) {
  try {
    if (process.env.THUMBGATE_REPEAT_BLOCKS === '0') return null;
    const ltc = require('./lesson-to-check');
    const sc = require('./proof-scorecard');
    const key = ltc.actionKeyOf(feedbackEvent);
    if (!key && feedbackEvent.outboundAnchor === 'none') {
      return { blocking: false, repeats: 0, note: 'This lesson is advice only: it blocks nothing until a gate is built from it. It is about something you sent, but no post, message, comment or email was close by to attach it to. Say which one it was, or thumb it down right after the next one.' };
    }
    if (!key && ltc.isReadOnlyDown(feedbackEvent)) {
      return { blocking: false, repeats: 0, note: 'This lesson is advice only: the call it was filed under only reads, and a read never earns a block.' };
    }
    if (!key) {
      return { blocking: false, repeats: 0, note: 'This lesson is advice only: it blocks nothing until a gate is built from it. No command or file was recorded with it, so no block can match it yet.' };
    }
    ltc.runLessonToCheck({ stores: [feedbackDir], calls: [], audit: [], release: false });
    const checks = ltc.loadChecks(feedbackDir).checks.filter((c) => c.key === key);
    const repeats = Math.max(1, ...checks.map((c) => Number(c.repeats) || 0));
    const shown = key.startsWith('tool:') ? key.slice(5) : `\`${key} …\``;
    const times = `${repeats} time${repeats === 1 ? '' : 's'}`;
    // Only a gate the engine actually loads blocks: the free tier caps learned gates (Codex review, #5578).
    let loaded;
    try { loaded = new Set(require('./gates-engine').loadGatesConfig(undefined, undefined, { feedbackDir }).gates.filter((g) => g && g.action === 'block').map((g) => g.id)); } catch { loaded = null; }
    const enforced = (id) => !loaded || loaded.has(id);
    const capped = (id) => ({ blocking: false, repeats, gateId: id, key, note: `Saved as a block on ${shown} (gate ${id}), but it is not enforced yet: the free plan's limit on learned gates is full. It blocks once a slot frees up, or on Pro.` });
    const auto = autoGateBlocking(feedbackDir, sc.recordedCommand(feedbackEvent));
    if (auto) {
      if (!enforced(auto.id)) return capped(auto.id);
      // Since 4 Dec 2026 a one-thumbs-down gate warns unless THUMBGATE_THUMBS_DOWN_BLOCKS=1: say which it does.
      let refuses = null;
      try { refuses = require('./gates-engine').gateBlocks(auto.id); } catch { refuses = null; }
      if (refuses === null) {
        return { blocking: false, repeats, gateId: auto.id, key, note: `Saved as gate ${auto.id} on ${shown}; thumbed down ${times}. Run \`thumbgate doctor\` to see whether it warns or refuses.` };
      }
      if (!refuses) {
        const isStrongHardDeny = auto.action === 'block'
          && auto.hardDeny === true
          && !auto.condition
          && Number(auto.humanStrength) === 2;
        const optInHint = isStrongHardDeny
          ? `To refuse it, set THUMBGATE_THUMBS_DOWN_BLOCKS=1, or THUMBGATE_HARD_BLOCK_GATES=${auto.id}.`
          : `To refuse it, set THUMBGATE_THUMBS_DOWN_BLOCKS=1 or THUMBGATE_HARD_BLOCK_GATES=${auto.id}.`;
        return { blocking: false, repeats, gateId: auto.id, key, note: `Saved: ${shown} now gets a warning with this lesson (gate ${auto.id}); thumbed down ${times}. It is not refused. ${optInHint}` };
      }
      return { blocking: true, repeats, gateId: auto.id, key, note: `${shown} is blocked from now on (gate ${auto.id}); thumbed down ${times}.` };
    }
    const live = checks.find((c) => c.status === 'enabled' && !c.coveredBy);
    if (live) {
      if (!enforced(live.id)) return capped(live.id);
      const why = live.promotedBy === 'severity' ? ' and it is a critical mistake (config/risk-tolerance.json)' : '';
      return { blocking: true, repeats, gateId: live.id, key, note: `${shown} has been thumbed down ${times}${why}, so ThumbGate now blocks it (gate ${live.id}).` };
    }
    const demoted = checks.find((c) => c.demotedAt);
    if (demoted) {
      return { blocking: false, repeats, key, note: `Advice only: the block on ${shown} was demoted (${demoted.reason}).` };
    }
    // lesson-to-check stores each check's block threshold (critical keys block sooner); the next one above the count applies.
    const ahead = checks.map((c) => Number(c.threshold)).filter((n) => Number.isFinite(n) && n > repeats);
    const at = ahead.length ? Math.min(...ahead) : ltc.REPEAT_BLOCK_MIN;
    return { blocking: false, repeats, key, note: `Advice only for now: ${shown} has ${repeats} of ${at} thumbs-downs; at ${at} it becomes a block.` };
  } catch {
    return null;
  }
}

function sessionFolder() {
  return require('./feedback-paths').sessionWorkingDir();
}

function captureFeedback(params, options = {}) {
  options = { ...options, hosted: options.hosted || Boolean(tenantDataScope()) };
  const _captureStart = Date.now();
  // An optional project name files the lesson under that project instead of "Unassigned".
  if (options.hosted && params && typeof params.project === 'string' && params.project.trim() && params.projectKey == null) {
    const named = require('./project-identity').projectFromName(params.project);
    if (named) params = { ...params, ...named };
  }
  const project = require('./project-identity').projectForCapture(params, options);
  const { FEEDBACK_LOG_PATH, MEMORY_LOG_PATH, FEEDBACK_DIR } = getFeedbackPaths(options);
  const signal = normalizeSignal(params.signal);
  if (!signal) {
    return {
      accepted: false,
      reason: `Invalid signal "${params.signal}". Use up/down or positive/negative.`,
    };
  }

  let strength;
  if (params.strength != null) {
    strength = normalizeFeedbackStrength(params.strength, { strict: true });
    if (strength === null) {
      return {
        accepted: false,
        reason: `Invalid strength "${params.strength}". Use 1 or 2.`,
      };
    }
  } else {
    const inferredStrong = [params.context, params.whatWentWrong, params.whatWorked].some((field) => {
      if (typeof field !== 'string' || !field.trim()) return false;
      const detected = detectFeedbackSignal(field);
      return Boolean(detected && normalizeSignal(detected.signal) === signal && detected.strength === 2);
    });
    strength = inferredStrong ? 2 : 1;
  }

  const { isTranscriptShaped, resolveProjectFromCwd } = require('./project-scope');
  if (isTranscriptShaped(params)) {
    return {
      accepted: false,
      reason: 'Rejected: feedback payload contains raw transport transcript tokens (<task-notification>, <tool-use-id>, etc.)',
    };
  }

  // An agent logging a thumb the person already gave (same sign, same project, within minutes) would count it twice.
  // Exception (field report 2026-12-23): if the person's hook row was a bare thumb with no reusable lesson yet and the
  // agent now supplies real lesson details (whatWentWrong/whatToChange/whatWorked), enrich that thumb into a memory
  // record WITHOUT appending a second feedback-log row or incrementing the human thumb counter.
  let enrichedDuplicateOf = null;
  if (params.actor === 'agent') {
    try {
      const actorMod = require('./feedback-actor');
      const projectId = (params.scope && params.scope.projectId) || resolveProjectFromCwd(params.cwd || options.cwd || process.cwd()) || null;
      const ref = actorMod.resolveReplyRef(params, null, options.hosted ? {} : process.env);
      const dupe = actorMod.findNearDuplicate(FEEDBACK_LOG_PATH, {
        signal,
        projectId,
        memoryLogPath: MEMORY_LOG_PATH,
        // The same event, not just the same sign: an unrelated agent correction after a person's thumb is its own thumb.
        candidate: { signal, context: params.context || '', reviewOrigin: 'automated', actor: 'agent', sessionId: ref.sessionId, replyId: ref.replyId, scope: { projectId }, timestamp: new Date().toISOString() },
      });
      if (dupe) {
        const suppliesLesson = Boolean(
          String(params.whatWentWrong || '').trim()
          || String(params.whatToChange || '').trim()
          || String(params.whatWorked || '').trim()
        );
        if (!dupe.hasLesson && suppliesLesson) {
          enrichedDuplicateOf = dupe.id;
          strength = Math.max(strength, dupe.strength || 1);
        } else {
          return {
            accepted: false,
            duplicateOf: dupe.id,
            reason: `Already recorded as the person's own thumb ${dupe.minutesAgo} min ago (${dupe.id}); not counted twice.`,
          };
        }
      }
    } catch { /* the check never blocks a capture */ }
  }

  // The prompt hook matches words anywhere in a message; only a real thumbs-down or correction may create a mistake.
  // Exact tag: `auto-capture-fallback` is history sync, which has already recognised the correction.
  if (signal === 'negative' && String(params.tags || '').split(',').map((tag) => tag.trim()).includes('auto-capture')) {
    const { isTypedThumbsDown, NOT_RECORDED } = require('./feedback-history-distiller');
    if (!isTypedThumbsDown(params.context)) return { accepted: false, reason: NOT_RECORDED };
  }

  // Record vote on lesson if lessonId or lessonKey is provided
  const targetLessonId = params.lessonId || params.lessonKey;
  let lessonVoteResult = null;
  if (targetLessonId) {
    try {
      const { voteOnLesson } = require('./verified-lessons');
      lessonVoteResult = voteOnLesson(targetLessonId, signal, { feedbackDir: options.feedbackDir || FEEDBACK_DIR });
    } catch (_voteErr) {
      /* lesson voting is non-blocking */
    }
  }

  const submittedContext = params.context || '';
  const distillation = distillFeedbackHistory({
    signal,
    context: submittedContext,
    whatWentWrong: params.whatWentWrong,
    whatToChange: params.whatToChange,
    whatWorked: params.whatWorked,
    relatedFeedbackId: params.relatedFeedbackId,
    chatHistory: params.chatHistory || params.messages,
    allowLocalConversationFallback: params.allowLocalConversationFallback === true,
    lastAction: params.lastAction,
    feedbackDir: FEEDBACK_DIR,
    projectKey: project.projectKey,
  });

  // The turn a typed thumb rates (request + reply, from the transcript). An empty side means the thumb cannot be
  // tied to what it rates: it is still logged and counted, but it makes no lesson (Igor, 1 Dec 2026).
  const ratedTurn = params.ratedTurn && typeof params.ratedTurn === 'object'
    ? { request: redactSecrets(String(params.ratedTurn.request || '')).trim().slice(0, 300), reply: redactSecrets(String(params.ratedTurn.reply || '')).trim().slice(0, 400) }
    : null;
  const unratedTurn = Boolean(ratedTurn && (!ratedTurn.request || !ratedTurn.reply));
  const shouldUseDistilledContext = !submittedContext || isGenericFeedbackText(submittedContext, signal);
  const ratedContext = ratedTurn && !unratedTurn
    ? `${signal === 'negative' ? 'Thumbs-down' : 'Thumbs-up'} on the reply to "${ratedTurn.request}": ${ratedTurn.reply}`
    : null;
  const context = shouldUseDistilledContext && ratedContext
    ? ratedContext
    : shouldUseDistilledContext && !ratedTurn && distillation.inferredFields.context
      ? distillation.inferredFields.context
      : submittedContext;
  // A bare thumb ("thumbs down", no words) is about the reply it rates, not an older message the distiller found:
  // keep that reply as what went wrong (Igor, 2 Dec 2026: a bare thumbs-down became "It ignored a prior
  // instruction: stop blocking yourself").
  const bareRatedThumb = signal === 'negative' && ratedContext
    && (!params.whatWentWrong || isGenericFeedbackText(params.whatWentWrong, signal));
  // One-tap reason (feedback-reasons.js): a thumbs-down picked from the closed list says why without typed words.
  const reasonEntry = require('./feedback-reasons').normalizeReason(params.reason);
  const reasonNote = reasonEntry && signal === 'negative' ? reasonEntry.whatWentWrong : null;
  let whatWentWrong = bareRatedThumb
    ? `The reply to "${ratedTurn.request.slice(0, 160)}" was thumbed down: ${ratedTurn.reply.slice(0, 240)}`
    : params.whatWentWrong || reasonNote || distillation.inferredFields.whatWentWrong || null;
  if (whatWentWrong) whatWentWrong = scrubSelfUnblockAdvice(whatWentWrong);
  let whatToChange = params.whatToChange || (bareRatedThumb ? null : distillation.inferredFields.whatToChange) || null;
  if (whatToChange) whatToChange = scrubSelfUnblockAdvice(whatToChange);
  let whatWorked = params.whatWorked || distillation.inferredFields.whatWorked || null;
  if (whatWorked) whatWorked = scrubSelfUnblockAdvice(whatWorked);
  extractAndSetConstraints(context);

  const providedTags = Array.isArray(params.tags)
    ? params.tags
    : String(params.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

  const semanticTags = inferSemanticTags(context);
  const tags = Array.from(new Set([...providedTags, ...semanticTags, ...(reasonEntry ? [`reason:${reasonEntry.code}`] : [])]));

  // Infer lesson from conversation window if provided
  let inferredContext = context;
  if (Array.isArray(params.conversationWindow) && params.conversationWindow.length > 0) {
    const windowSummary = inferLessonFromConversation(params.conversationWindow, signal);
    if (windowSummary) {
      inferredContext = windowSummary.lesson;
      if (windowSummary.tags) {
        tags.push(...windowSummary.tags.filter(t => !tags.includes(t)));
      }
      if (!params.whatWentWrong && windowSummary.whatWentWrong) {
        params.whatWentWrong = windowSummary.whatWentWrong;
      }
      if (!params.whatWorked && windowSummary.whatWorked) {
        params.whatWorked = windowSummary.whatWorked;
      }
    }
  }

  // Infer structured IF/THEN rule from conversation
  let structuredRule = null;
  if (Array.isArray(params.conversationWindow) && params.conversationWindow.length >= 2) {
    try {
      const { inferStructuredLesson } = require('./lesson-inference');
      structuredRule = inferStructuredLesson(params.conversationWindow, signal, inferredContext);
    } catch (_err) { /* non-critical */ }
  }

  // Reflector agent: auto-propose rules on negative feedback
  let reflection = null;
  if (signal === 'negative' && Array.isArray(params.conversationWindow) && params.conversationWindow.length >= 2) {
    try {
      reflection = reflect({
        conversationWindow: params.conversationWindow,
        context: inferredContext,
        whatWentWrong: params.whatWentWrong,
        structuredRule,
        feedbackEvent: null, // not yet constructed
      });
    } catch (_err) { /* non-critical */ }
  }

  let rubricEvaluation = null;
  try {
    if (params.rubricScores != null || params.guardrails != null) {
      rubricEvaluation = buildRubricEvaluation({
        rubricScores: params.rubricScores,
        guardrails: parseOptionalObject(params.guardrails, 'guardrails'),
      });
    }
  } catch (err) {
    return {
      accepted: false,
      reason: `Invalid rubric payload: ${err.message}`,
    };
  }

  const resolvedAction = resolveFeedbackAction({
    signal,
    strength,
    context,
    whatWentWrong,
    whatToChange,
    whatWorked,
    reasoning: params.reasoning,
    visualEvidence: params.visualEvidence,
    tags,
    rubricEvaluation,
  });
  const action = unratedTurn
    ? { type: 'no-action', reason: 'No lesson: the thumb has no rated turn (the request or the reply it rates is empty). The thumb is still counted.' }
    : resolvedAction;

  // The caller rarely sends the action or the turns before it; read them from the transcript that proves this session.
  const hasAction = Object.keys(actionContentFields(params.lastAction)).length > 0;
  const callerWindow = Array.isArray(params.conversationWindow) ? params.conversationWindow : [];
  // A window that holds no agent turn records nothing the agent did, so it does not stop the transcript lookup.
  const hasAgentTurn = callerWindow.some((m, i) => i > 0 && /^(?:assistant|agent|model|ai|claude)$/i.test(String((m && m.role) || '')));
  const incident = options.hosted || hasAction || hasAgentTurn ? null : require('./transcript-incident').resolveIncident({
    sourceEvent: params.sourceEvent,
    mcpCall: params.matchTranscriptCall,
    sessionId: params.transcriptSessionId,
    prompt: submittedContext,
    hash: hashFeedbackSourcePart,
  });
  // A thumbs-up on a reply is praise for the reply; the tool call before it (a tab close) did not earn it.
  const praisedReply = Boolean(incident && incident.repliedAfterAction && signal === 'positive');
  let actedOn = praisedReply ? params.lastAction : (incident && incident.lastAction ? incident.lastAction : params.lastAction);
  // A thumbs-down about something sent (a post, message, comment, reply) is about the latest outbound action, never the
  // last tool call: that is often a read or a script that ran after it (9 Dec 2026 field report). With no outbound
  // action near, the lesson is stored as advice only and says so.
  let outboundAnchor = null;
  if (signal === 'negative') {
    const sendGate = require('./send-gate');
    const talk = [submittedContext, params.context, params.whatWentWrong, params.whatToChange].filter(Boolean).join(' ');
    if (sendGate.isAboutSend(talk)) {
      const inputOf = (a) => {
        if (!a) return {};
        if (a.toolInput && typeof a.toolInput === 'object') return a.toolInput;
        if (typeof a.command === 'string') return { command: a.command };
        if (a.input && typeof a.input === 'object') return a.input;
        if (typeof a.input === 'string') { try { return JSON.parse(a.input); } catch { return {}; } }
        return {};
      };
      const actedIsSend = Boolean(actedOn && sendGate.isOutboundCall(actedOn.tool, inputOf(actedOn)));
      // A call that changes something outside the chat (a remote push, a delete, a publish, a file write, a POST) keeps
      // its own key: a thumb on such a push that mentions "send" is about the push. Anything else, reads and unknown
      // scripts included, gives way to the latest send.
      const actedCommand = actedOn ? (inputOf(actedOn).command || '') : '';
      const actedBare = actedCommand.replace(/'[^']*'|"[^"]*"/g, ' ');
      const actedIsRisky = Boolean(actedOn) && !sendGate.isReadOnlyCall(actedOn.tool, inputOf(actedOn)) && (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(String(actedOn.tool || ''))
        || /\bgit\s+(?:push|reset|clean|rebase|commit|tag)\b|\bgh\s+(?:pr\s+(?:merge|close)|release\s+create|workflow\s+run)\b|\bdocker\s+push\b|\b(?:vercel|railway|netlify)\s+(?:deploy|up)\b|\brm\s+-|\bnpm\s+publish\b|\bcurl\b[^\n|;&]*-X\s*(?:POST|PUT|PATCH|DELETE)|\b(?:terraform|kubectl|aws)\b[^\n]*\b(?:destroy|delete|rm)\b|\bDROP\s+TABLE\b/i.test(actedBare));
      if (!actedIsSend && !actedIsRisky) {
        const looked = incident || (options.hosted ? null : require('./transcript-incident').resolveIncident({
          sourceEvent: params.sourceEvent,
          mcpCall: params.matchTranscriptCall,
          sessionId: params.transcriptSessionId,
          prompt: submittedContext,
          hash: hashFeedbackSourcePart,
        }));
        const outbound = looked && looked.outboundAction ? looked.outboundAction : null;
        actedOn = outbound;
        outboundAnchor = outbound ? 'attached' : 'none';
      } else if (actedIsSend) {
        outboundAnchor = 'attached';
      }
    }
  }
  // Finding 5 (2026-12-19): when negative feedback describes a conversational/behavioral mistake
  // (e.g. asking the user to paste or do a manual step) and the last tool call was a benign read-only
  // lookup (find, ls, cat, rg, grep, tcc-read, Read, Glob, Grep) NOT named by the feedback, do not key
  // auto-block enforcement on that benign read tool.
  if (signal === "negative" && actedOn) {
    const sendGate = require("./send-gate");
    const talk = [submittedContext, params.context, params.whatWentWrong, params.whatToChange].filter(Boolean).join(" ");
    const BEHAVIORAL_MISTAKE_RE = /\b(?:asked?\s+(?:me|the\s+user|you)\s+to|manual\s+step|paste|copy[- ]?paste|told\s+(?:me|the\s+user)\s+to|instead\s+of\s+doing\s+it|lazy|do\s+it\s+yourself|don'?t\s+ask\s+(?:me|the\s+user))\b/i;
    const inputObj = actedOn.toolInput && typeof actedOn.toolInput === "object"
      ? actedOn.toolInput
      : (typeof actedOn.command === "string" ? { command: actedOn.command } : {});
    const actedCmd = String(inputObj.command || actedOn.command || "").trim();
    const firstTok = actedCmd.split(/\s+/)[0] || "";
    const isBenignRead = sendGate.isReadOnlyCall(actedOn.tool, inputObj)
      || /^(?:find|ls|cat|rg|grep|head|tail|stat|wc|tcc-read)$/i.test(firstTok);
    const mentionsTool = firstTok && firstTok.length >= 3 && talk.toLowerCase().includes(firstTok.toLowerCase());
    if (isBenignRead && BEHAVIORAL_MISTAKE_RE.test(talk) && !mentionsTool) {
      actedOn = null;
    }
  }
  // The person's own correction beats a sentence distilled from older history.
  if (incident && signal === 'negative' && !params.whatToChange) {
    const incidentCorrection = require('./transcript-incident').correctionIn(submittedContext);
    if (incidentCorrection) whatToChange = scrubSelfUnblockAdvice(incidentCorrection);
  }

  // Tool-call attribution: link feedback to specific action (#203)
  // Keep the action itself (the command or tool input, bounded and secret-redacted), not only the tool name: a DPO
  // pair's rejected side is this action, and two different Bash commands both read "Bash" without it.
  const lastAction = actedOn
    ? {
      tool: actedOn.tool || 'unknown',
      contextKey: actedOn.contextKey || null,
      file: actedOn.file || null,
      timestamp: actedOn.timestamp || null,
      ...actionContentFields(actedOn),
    }
    : null;

  const now = new Date().toISOString();
  // The session's working folder, not the MCP server's: a server started in another folder stamped captures with
  // that folder's name (2 Dec 2026). Claude Code gives hooks and servers CLAUDE_PROJECT_DIR; hooks also record the
  // folder of the latest call (feedback-paths noteActiveProject, sessionDir).
  const effectiveCwd = params.cwd || options.cwd || (!options.hosted && sessionFolder()) || process.cwd();
  const detectedProject = options.hosted ? null : resolveProjectFromCwd(effectiveCwd);
  const normalizedScope = require('./memory-scope-readiness').normalizeScope(params);
  if (!normalizedScope.projectId && detectedProject) normalizedScope.projectId = detectedProject;
  if (!normalizedScope.processId) normalizedScope.processId = 'agent';
  if (!normalizedScope.sessionId) normalizedScope.sessionId = `session_${Date.now()}`;

  const feedbackToolName = params.lastAction?.tool || params.tool || params.toolName || 'unknown';
  const feedbackFailureClass = params.failureType || params.errorType
    || (signal === 'negative' ? (reasonEntry && reasonEntry.failureType) || 'execution' : 'success');
  const metadata = {
    ...(params.metadata || {}),
    project: normalizedScope.projectId,
    repo: normalizedScope.projectId,
    tool: feedbackToolName,
    failureClass: feedbackFailureClass,
  };

  const feedbackRowId = `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rawFeedbackEvent = {
    ...project,
    id: feedbackRowId,
    // Same thumb, same thumbId in every store. A caller that already has one (hosted sync passes the cloud row's id) hands it
    // down; otherwise the thumb is named by this row's own id.
    thumbId: require('./feedback-actor').cleanId(params.thumbId) || feedbackRowId,
    signal,
    strength,
    context,
    submittedContext,
    scope: normalizedScope,
    metadata,
    relatedFeedbackId: params.relatedFeedbackId || null,
    lastAction,
    ...(outboundAnchor ? { outboundAnchor } : {}),
    whatWentWrong,
    whatToChange,
    whatWorked,
    reason: reasonEntry ? reasonEntry.code : null,
    reasoning: params.reasoning || null,
    visualEvidence: params.visualEvidence || null,
    conversationWindow: Array.isArray(distillation.conversationWindow) && distillation.conversationWindow.length > 0 ? distillation.conversationWindow : null,
    distillation: distillation.usedHistory
      ? {
        source: distillation.source,
        relatedFeedbackId: distillation.relatedFeedbackId,
        evidence: distillation.evidence,
        lessonProposal: distillation.lessonProposal,
      }
      : null,
    tags,
    skill: params.skill || null,
    failureType: params.failureType || null,
    rubric: rubricEvaluation
      ? {
        rubricId: rubricEvaluation.rubricId,
        weightedScore: rubricEvaluation.weightedScore,
        failingCriteria: rubricEvaluation.failingCriteria,
        failingGuardrails: rubricEvaluation.failingGuardrails,
        judgeDisagreements: rubricEvaluation.judgeDisagreements,
        promotionEligible: rubricEvaluation.promotionEligible,
      }
      : null,
    actionType: action.type,
    actionReason: action.reason || null,
    conversationWindow: !incident && callerWindow.length > 0
      ? callerWindow.slice(-10).map(m => ({
        role: m.role,
        content: (m.content || '').slice(0, 500),
        timestamp: m.timestamp || null,
      }))
      : incident ? (praisedReply && incident.repliedWindow ? incident.repliedWindow : incident.conversationWindow)
        : (Array.isArray(distillation.conversationWindow) && distillation.conversationWindow.length > 0
          ? distillation.conversationWindow
          : null),
    structuredRule: structuredRule || null,
    ...(reflection && { reflection }),
    gateAction: params.gateAction || null,
    // The shell command the thumbs-down is about (recorded by the pre-action hook); auto-promotion groups on it.
    // With an outbound anchor the command is the send's (or none), never the read or test that ran after it.
    ...(() => {
      if (outboundAnchor === 'none') return {};
      if (outboundAnchor === 'attached') {
        const own = actedOn && typeof actedOn.command === 'string' ? actedOn.command : (actedOn && actedOn.toolInput && typeof actedOn.toolInput.command === 'string' ? actedOn.toolInput.command : '');
        const sent = own.trim() ? (require('./send-gate').sendPartOf(own) || own.trim()) : '';
        return sent ? { failedCommand: sent.slice(0, 400) } : {};
      }
      return typeof params.failedCommand === 'string' && params.failedCommand.trim() ? { failedCommand: params.failedCommand.trim().slice(0, 400) } : {};
    })(),
    ...(ratedTurn ? { ratedTurn } : {}),
    // Which session and reply the thumb is about (null when no transcript or caller named them). Never a guess by time.
    ...(() => {
      const { resolveReplyRef } = require('./feedback-actor');
      const env = options.hosted ? {} : process.env;
      let ref = resolveReplyRef(params, incident, env);
      // A caller that sent its own action or window skipped the incident lookup above; the ids still come from the transcript.
      if (!options.hosted && !incident && (!ref.sessionId || !ref.replyId)) {
        const found = require('./transcript-incident').resolveIncident({
          sourceEvent: params.sourceEvent,
          mcpCall: params.matchTranscriptCall,
          sessionId: params.transcriptSessionId,
          prompt: submittedContext,
          hash: hashFeedbackSourcePart,
        });
        ref = resolveReplyRef(params, found, env);
      }
      return { sessionId: ref.sessionId, replyId: ref.replyId };
    })(),
    reviewOrigin: normalizeReviewOrigin(params.reviewOrigin),
    // Which place the thumb came from (see originFor); older rows have none.
    originSource: /^[a-z0-9][a-z0-9._-]{0,47}$/.test(String(params.originSource || '')) ? String(params.originSource) : undefined,
    // Who gave it: 'human' (the person) or 'agent' (an agent logging a thumb). Absent on older rows.
    ...(params.actor === 'agent' || params.actor === 'human' || params.actor === 'relayed' ? { actor: params.actor } : {}),
    ...(params.actor === 'agent' && params.agentIdentity && typeof params.agentIdentity === 'object' ? { agentIdentity: params.agentIdentity } : {}),
    sourceEvent: publicFeedbackSourceMetadata(params.sourceEvent),
    memorySource: params.memorySource && typeof params.memorySource === 'object'
      ? {
        type: params.memorySource.type || null,
        identifier: params.memorySource.identifier || null,
        trust: params.memorySource.trust || null,
      }
      : null,
    timestamp: now,
  };

  // Rich context enrichment (QUAL-02, QUAL-03) — non-blocking
  let feedbackEvent = enrichFeedbackContext(rawFeedbackEvent, params);
  const shouldDiagnose = signal === 'negative'
    || (rubricEvaluation && (
      (rubricEvaluation.failingCriteria || []).length > 0
      || (rubricEvaluation.failingGuardrails || []).length > 0
    ))
    || (typeof rawFeedbackEvent.actionReason === 'string' && /rubric gate/i.test(rawFeedbackEvent.actionReason));
  const diagnosis = shouldDiagnose
    ? diagnoseFailure({
      step: 'feedback_capture',
      context,
      rubricEvaluation,
      feedbackEvent,
      suspect: signal === 'negative' || action.type === 'no-action',
    })
    : null;
  const storedDiagnosis = toStoredDiagnosis(diagnosis);
  if (storedDiagnosis) {
    feedbackEvent = {
      ...feedbackEvent,
      diagnosis: storedDiagnosis,
    };
  }
  const historyEntries = readJSONL(FEEDBACK_LOG_PATH).slice(-SEQUENCE_WINDOW);

  // The same thumb already sits in one of this machine's logs (the person's row and an agent's, or two stores):
  // keep the one row, never count it twice. Skip when explicitly enriching a bare human thumb into a lesson.
  if (!enrichedDuplicateOf) {
    try {
      const twin = require('./feedback-actor').findTwinAcrossStores(feedbackEvent, { feedbackDir: FEEDBACK_DIR });
      if (twin) {
        return {
          accepted: true,
          duplicate: true,
          status: 'duplicate',
          reason: 'thumb_already_recorded',
          message: `This thumb is already recorded (${twin.id}); no counters or lessons were changed.`,
          feedbackEvent: { id: twin.id },
          memoryRecord: null,
        };
      }
    } catch { /* the check never blocks a capture */ }
  }

  const summary = loadSummary(options);
  // Only count real user feedback in the summary, not audit-trail gate events or enrichments of an existing thumb
  const isAuditEntry = Array.isArray(tags) && tags.includes(AUDIT_TRAIL_TAG);
  if (!tenantDataScope() && !isAuditEntry && !enrichedDuplicateOf) {
    summary.total += 1;
    summary[signal] += 1;
  }

  if (action.type === 'no-action') {
    if (enrichedDuplicateOf) {
      return {
        accepted: false,
        duplicateOf: enrichedDuplicateOf,
        reason: `Already recorded as the person's own thumb (${enrichedDuplicateOf}) and follow-up lacked actionable lesson details; not counted twice.`,
      };
    }
    const firewallBlocked = maybeBlockMemoryIngress({ feedbackEvent, summary, now, options });
    if (firewallBlocked) {
      return firewallBlocked;
    }
    const clarification = buildClarificationMessage({
      signal,
      context,
      whatWentWrong,
      whatToChange,
      whatWorked,
    });
    summary.rejected += 1;
    summary.lastUpdated = now;
    saveSummary(summary, options);
    appendJSONL(FEEDBACK_LOG_PATH, feedbackEvent);
    try { require('./feedback-store-registry').registerStore(FEEDBACK_DIR); } catch { /* registry is optional */ }
    emitAnonymousFeedbackPing(signal);
    try { appendRejectionLedger(feedbackEvent, action.reason, options); } catch { /* non-critical */ }
    try {
      appendSequence(historyEntries, feedbackEvent, getFeedbackPaths(options), { accepted: false });
    } catch { /* non-critical */ }
    try {
      const riskScorer = getRiskScorerModule();
      if (riskScorer) riskScorer.trainAndPersistRiskModel(FEEDBACK_DIR);
    } catch { /* non-critical */ }
    try {
      const { trainAndPersistInterventionPolicy } = require('./intervention-policy');
      trainAndPersistInterventionPolicy(FEEDBACK_DIR);
    } catch { /* non-critical */ }
    updateStatuslineWithLesson({
      accepted: true,
      signal,
      feedbackId: feedbackEvent.id,
    });
    return {
      accepted: true,
      captured: true,
      success: true,
      lessonVote: lessonVoteResult,
      promoted: false,
      promotionAccepted: false,
      signalLogged: true,
      status: clarification ? 'clarification_required' : 'rejected',
      reason: action.reason,
      message: clarification ? clarification.message : 'Signal logged, but reusable memory was not created.',
      feedbackEvent,
      ...(clarification || {}),
    };
  }

  // Lifecycle hard blocks for transport transcripts and oversized blobs must
  // reject promotion before memory-log writes. Secret-like content intentionally
  // continues to the ingress firewall below, which blocks all raw writes and
  // emits only redacted diagnostics.
  try {
    const { evaluateMemoryPromotion } = require('./agent-memory-lifecycle');
    const lifecycle = evaluateMemoryPromotion({
      type: action.memory && action.memory.type,
      content: [
        action.memory && action.memory.title,
        action.memory && action.memory.content,
        context,
        whatWentWrong,
        whatWorked,
        whatToChange,
      ].filter(Boolean).join('\n'),
      source: feedbackEvent.sourceEvent || feedbackEvent.id || 'capture_feedback',
      outcome: whatWorked || whatWentWrong || action.reason || null,
      explicitUserSignal: signal === 'positive' || signal === 'negative',
      allowWorkingPromotion: false,
    });
    if (lifecycle && lifecycle.decision !== 'promote') {
      const hardIssues = (lifecycle.issues || []).filter((issue) =>
        issue === 'transport_transcript'
        || issue === 'oversized_blob'
      );
      if (hardIssues.length > 0) {
        const blockedEvent = {
          ...feedbackEvent,
          lifecycleDecision: lifecycle.decision,
          lifecycleIssues: lifecycle.issues,
        };
        if (!enrichedDuplicateOf) {
          summary.rejected += 1;
          summary.lastUpdated = now;
          saveSummary(summary, options);
          appendJSONL(FEEDBACK_LOG_PATH, blockedEvent);
          emitAnonymousFeedbackPing(signal);
          refreshStatuslineCounts();
        }
        return {
          accepted: true,
          captured: true,
          promoted: false,
          promotionAccepted: false,
          signalLogged: true,
          status: 'rejected',
          reason: `Memory lifecycle blocked promotion: ${hardIssues.join(', ')}`,
          message: 'Signal logged, but reusable memory was not created (lifecycle policy).',
          feedbackEvent: blockedEvent,
          lifecycle,
        };
      }
    }
  } catch (_lifecycleErr) {
    /* lifecycle evaluation is fail-open for soft issues only; hard path above is explicit */
  }

  const prepared = prepareForStorage(action.memory);
  if (!prepared.ok) {
    const firewallBlocked = maybeBlockMemoryIngress({ feedbackEvent, summary, now, options });
    if (firewallBlocked) {
      return firewallBlocked;
    }
    if (!enrichedDuplicateOf) {
      summary.rejected += 1;
      summary.lastUpdated = now;
      saveSummary(summary, options);
      appendJSONL(FEEDBACK_LOG_PATH, {
        ...feedbackEvent,
        validationIssues: prepared.issues,
      });
      emitAnonymousFeedbackPing(signal);
      refreshStatuslineCounts();
    }
    try { appendRejectionLedger(feedbackEvent, `Schema validation failed: ${prepared.issues.join('; ')}`, options); } catch { /* non-critical */ }
    try {
      appendSequence(historyEntries, feedbackEvent, getFeedbackPaths(options), { accepted: false });
    } catch { /* non-critical */ }
    try {
      const riskScorer = getRiskScorerModule();
      if (riskScorer) riskScorer.trainAndPersistRiskModel(FEEDBACK_DIR);
    } catch { /* non-critical */ }
    try {
      const { trainAndPersistInterventionPolicy } = require('./intervention-policy');
      trainAndPersistInterventionPolicy(FEEDBACK_DIR);
    } catch { /* non-critical */ }
    return {
      accepted: false,
      signalLogged: true,
      status: 'rejected',
      reason: `Schema validation failed: ${prepared.issues.join('; ')}`,
      message: 'Signal logged, but reusable memory was not created.',
      feedbackEvent,
      issues: prepared.issues,
    };
  }

  const memoryRecord = {
    ...project,
    id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    ...prepared.memory,
    scope: feedbackEvent.scope,
    metadata: feedbackEvent.metadata || null,
    // The exact command or file the thumb was about, so an injected lesson can say what it covers.
    lastAction: feedbackEvent.lastAction || null,
    richContext: feedbackEvent.richContext || null,
    distillation: feedbackEvent.distillation || null,
    diagnosis: storedDiagnosis,
    structuredRule: structuredRule || null,
    sourceFeedbackId: enrichedDuplicateOf || feedbackEvent.id,
    ...(enrichedDuplicateOf ? { enrichedFromFeedbackId: enrichedDuplicateOf } : {}),
    reviewOrigin: feedbackEvent.reviewOrigin,
    verificationStatus: 'unverified',
    verifications: [],
    verificationCount: 0,
    lastVerifiedAt: null,
    upVotes: 0,
    downVotes: 0,
    netVotes: 0,
    demoted: false,
    timestamp: now,
  };

  // Stamp a cross-session canonical hash on every memory record so future
  // captures can short-circuit dedup without re-canonicalizing legacy entries.
  // See scripts/lesson-canonical.js for the normalization contract.
  try {
    const { canonicalHash } = require('./lesson-canonical');
    const hash = canonicalHash(memoryRecord);
    if (hash) memoryRecord.canonicalHash = hash;
  } catch (_canonErr) { /* canonical hashing is non-blocking */ }

  // Bayesian Belief Update (Project Bayes)
  try {
    const { updateBelief, shouldPrune } = require('./belief-update');
    const existingMemories = require('./project-catalog').readProjectRows(FEEDBACK_DIR, 'memory-log.jsonl', { projectKey: project.projectKey });
    const similarMemory = existingMemories.slice().reverse().find(m => 
      m.tags && m.tags.some(t => memoryRecord.tags.includes(t) && !GENERIC_TAGS.has(t))
    );

    if (similarMemory && similarMemory.bayesian) {
      const likelihood = signal === 'positive' ? 0.9 : 0.1;
      memoryRecord.bayesian = updateBelief(similarMemory.bayesian, likelihood);
      memoryRecord.revisedFromId = similarMemory.id;
      
      if (shouldPrune(memoryRecord.bayesian)) {
        // A person's thumb is never silently discarded (field report 2026-12-07: a real thumbs-down came back
        // pruned). An agent relaying a person's thumb through MCP is marked automated unless it carries the
        // user-prompt-thumbs tag, so only explicitly imported bulk feedback may be pruned; everything else is kept
        // and flagged for review instead.
        const origin = normalizeReviewOrigin(feedbackEvent.reviewOrigin);
        if (origin === 'imported') {
          memoryRecord.pruned = true;
          memoryRecord.pruneReason = 'high_entropy_contradiction';
        } else {
          memoryRecord.contradictionFlag = 'high_entropy_contradiction';
          memoryRecord.keptReason = 'human_feedback_never_pruned';
        }
      }
    }
  } catch (_err) { /* bayesian update is non-blocking */ }

  const firewallBlocked = maybeBlockMemoryIngress({
    options,
    feedbackEvent,
    memoryRecord,
    summary,
    now,
  });
  if (firewallBlocked) {
    return firewallBlocked;
  }

  // Grade the correction the operator actually wrote, and persist it with the
  // entry. assessFeedbackActionability already answered the binary question
  // (promotable at all); this is the graded one, and without computing it here
  // the scorer would be reachable-but-never-called — the same defect class it
  // was added to help detect.
  const rewardScore = scoreFeedbackReward(feedbackEvent);
  if (rewardScore) feedbackEvent.rewardScore = rewardScore;

  if (!enrichedDuplicateOf) {
    appendJSONL(FEEDBACK_LOG_PATH, feedbackEvent);
    emitAnonymousFeedbackPing(signal);
  }

  // Synthesis: merge similar lessons instead of creating duplicates
  let synthesisResult = null;
  try {
    const { findSimilarLesson, mergeIntoExisting, shouldAutoPromote, synthesizePreventionRule, appendJSONLLocal } = require('./lesson-synthesis');
    const graph = require('./lesson-graph');
    const graphOwnsIdentity = graph.scopeKey(memoryRecord)
      && fs.existsSync(graph.resolveDefaultGraphDbPath({ feedbackDir: FEEDBACK_DIR }));
    const candidate = graphOwnsIdentity ? null : findSimilarLesson(MEMORY_LOG_PATH, memoryRecord);
    const similar = candidate && (
      (!graph.scopeKey(memoryRecord) && !graph.scopeKey(candidate.match))
      || graph.sameScope(memoryRecord, candidate.match)
    ) ? candidate : null;

    if (similar) {
      // Merge into existing lesson
      // Only an identical lesson (same canonical hash) collapses into the existing row. A lesson that is merely
      // worded alike is a different lesson (a different page, signer or date): it keeps its own row, the existing
      // row keeps its own text, and the existing row's count still goes up so repeat promotion works.
      const identical = similar.matchType === 'canonical';
      const merged = mergeIntoExisting(MEMORY_LOG_PATH, similar.match, memoryRecord, feedbackEvent, { enrichContent: identical });
      if (!identical) {
        memoryRecord.occurrences = 1;
        memoryRecord.similarToId = similar.match.id;
        appendJSONL(MEMORY_LOG_PATH, memoryRecord);
      }
      synthesisResult = { action: identical ? 'merged' : 'kept-distinct', existingId: similar.match.id, similarity: similar.similarity, occurrences: merged.occurrences };
      // A lesson seen again that nothing blocks: propose the block for the person's yes (never creates it).
      try {
        const proposal = require('./block-proposals').proposeBlock({ lesson: { ...merged, id: merged.id || similar.match.id }, feedbackEvent, feedbackDir: FEEDBACK_DIR });
        if (proposal) synthesisResult.blockProposal = proposal;
      } catch { /* a proposal never blocks a capture */ }

      // Auto-promote if threshold reached, but only after the rule
      // validator (scripts/rule-validator.js) confirms the proposed trigger
      // matches the seed lesson and has acceptable precision on recent
      // overlapping-tag events. This plugs the Autogenesis "validate
      // before integrate" phase that was missing from the original
      // promotion path — previously every threshold-crossing lesson
      // shipped a rule regardless of whether it would over-block positives.
      if (shouldAutoPromote(merged)) {
        const rule = synthesizePreventionRule(merged);
        let validation = null;
        try {
          const { validateProposedRule } = require('./rule-validator');
          // Sample the last 50 memory events across both signals. Using
          // memory-log rather than feedback-log because memory records
          // carry the richer title/content fields the validator scores
          // against, and findSimilarLesson already reads this file.
          const recentEvents = require('./project-catalog').readProjectRows(FEEDBACK_DIR, 'memory-log.jsonl', { projectKey: project.projectKey }).slice(-50);
          validation = validateProposedRule(rule, {
            seedLesson: merged,
            recentEvents,
          });
          rule.validation = validation;
        } catch (_valErr) {
          // Validator failure must not block the existing pipeline; fall
          // back to the legacy "promote unconditionally" behavior.
          validation = { shouldPromote: true, reason: 'validator_error', error: _valErr.message };
          rule.validation = validation;
        }

        synthesisResult.preventionRule = rule;
        synthesisResult.validation = validation;
        if (validation.shouldPromote) {
          synthesisResult.autoPromoted = true;
          // Store the synthesized rule
          const rulesPath = path.join(path.dirname(MEMORY_LOG_PATH), 'synthesized-rules.jsonl');
          appendJSONLLocal(rulesPath, rule);
        } else {
          // Park rejected rules in a side log so operators can audit them.
          synthesisResult.autoPromoted = false;
          synthesisResult.rejectionReason = validation.reason;
          const rejectedPath = path.join(path.dirname(MEMORY_LOG_PATH), 'rejected-rules.jsonl');
          appendJSONLLocal(rejectedPath, rule);
        }
      }
    } else {
      // No similar lesson — check exact duplicate, then store
      const duplicateMemory = findDuplicateMemory(MEMORY_LOG_PATH, memoryRecord);
      if (!duplicateMemory) {
        memoryRecord.occurrences = 1;
        appendJSONL(MEMORY_LOG_PATH, memoryRecord);
      }
      synthesisResult = { action: duplicateMemory ? 'exact-duplicate-skipped' : 'new-lesson' };
    }
  } catch (_synthErr) {
    // Fallback to original behavior
    const duplicateMemory = findDuplicateMemory(MEMORY_LOG_PATH, memoryRecord);
    if (!duplicateMemory) {
      appendJSONL(MEMORY_LOG_PATH, memoryRecord);
    }
    synthesisResult = { action: 'fallback', error: _synthErr.message };
  }

  // Dual-write to SQLite lesson DB — deferred to avoid blocking response
  let correctiveActions = [];
  let lessonDB;
  try {
    lessonDB = getLessonDB(options);
    if (lessonDB) {
      const { upsertLesson, inferCorrectiveActions } = require('./lesson-db');
      upsertLesson(lessonDB, feedbackEvent, memoryRecord);
      if (feedbackEvent.signal === 'negative') {
        correctiveActions = inferCorrectiveActions(lessonDB, feedbackEvent, 3);
      }
    }
  } catch (_err) {
    // Lesson DB write is non-critical — never fail the capture pipeline
  } finally {
    if (tenantDataScope() && lessonDB) lessonDB.close();
  }

  try {
    const graph = require('./lesson-graph');
    const db = graph.openGraphDBIfExists({ feedbackDir: FEEDBACK_DIR });
    if (db) {
      try {
        graph.registerLesson(db, memoryRecord);
      } finally {
        db.close();
      }
    }
  } catch {
    // Graph enrichment is optional; JSONL remains the source of truth.
  }

  if (enrichedDuplicateOf && summary.rejected > 0) {
    summary.rejected -= 1;
  }
  summary.accepted += 1;
  summary.lastUpdated = now;
  saveSummary(summary, options);

  const _captureMs = Date.now() - _captureStart;

  // Funnel activation: first non-audit accepted feedback marks product usage.
  // Acquisition is init; activation is "operator actually used the feedback loop."
  if (!isAuditEntry) {
    try {
      const markerPath = path.join(FEEDBACK_DIR, 'activation-recorded.json');
      if (!fs.existsSync(markerPath)) {
        const { appendFunnelEvent } = require('./billing');
        appendFunnelEvent({
          stage: 'activation',
          event: 'first_feedback_capture',
          installId: feedbackEvent.installId || process.env.THUMBGATE_INSTALL_ID || null,
          evidence: feedbackEvent.id,
          metadata: {
            signal,
            source: 'capture_feedback',
          },
        });
        fs.writeFileSync(markerPath, JSON.stringify({
          at: new Date().toISOString(),
          feedbackId: feedbackEvent.id,
          signal,
        }), 'utf8');
      }
    } catch { /* activation funnel is best-effort */ }
  }

  // Auto-open feedback session for follow-up capture
  let feedbackSession = null;
  try {
    const { openSession } = require('./feedback-session');
    feedbackSession = openSession(feedbackEvent.id, signal, inferredContext);
  } catch (_err) { /* non-critical */ }

  const correctiveActionsReminder = buildCorrectiveActionsReminder(correctiveActions);

  // Goldfish check (Elephant-Goldfish Model): the next session reads this lesson with none of this chat. Only the
  // session writing it still has the context to fix it, so say now if it won't stand on its own. Warn only.
  let goldfish = null;
  try {
    const { checkLesson } = require('./lesson-goldfish');
    const check = checkLesson(memoryRecord);
    if (check.problems.length > 0) {
      goldfish = {
        problems: check.problems,
        hint: 'A fresh session reads this lesson without this chat. While you still have the context, record what happened and what to do instead, naming the file, command or tool involved.',
      };
    }
  } catch { /* the check is advice; capture never depends on it */ }

  // Build result immediately — all remaining side-effects are deferred
  const result = {
    accepted: true,
    captured: true,
    promoted: true,
    promotionAccepted: true,
    status: 'promoted',
    ...(enrichedDuplicateOf ? { enriched: true, duplicateOf: enrichedDuplicateOf } : {}),
    message: enrichedDuplicateOf
      ? `Enriched recent thumb (${enrichedDuplicateOf}) with reusable memory without double-counting.`
      : (signal === 'negative'
        ? 'Feedback promoted to reusable memory. This lesson is advice only: it blocks nothing until a gate is built from it.'
        : 'Feedback promoted to reusable memory.'),
    feedbackEvent,
    memoryRecord,
    _captureMs,
    ...(correctiveActions.length > 0 && { correctiveActions }),
    ...(correctiveActionsReminder && {
      systemReminder: correctiveActionsReminder,
      thumbgateSystemReminder: correctiveActionsReminder,
    }),
    ...(reflection && { reflection }),
    ...(feedbackSession && { feedbackSession }),
    ...(synthesisResult && { synthesis: synthesisResult }),
    ...(goldfish && { goldfish }),
  };

  // Update statusline with lesson info (include proposed rule if reflection available)
  updateStatuslineWithLesson({
    accepted: true,
    signal,
    memoryId: memoryRecord.id,
    feedbackId: feedbackEvent.id,
    lesson: reflection?.proposedRule?.rule
      ? `${inferredContext || context} | Rule: ${reflection.proposedRule.rule}`
      : (inferredContext || context),
    turnCount: Array.isArray(params.conversationWindow) ? params.conversationWindow.length : 0,
  });

  // --- Synchronous side-effects (fast, needed by analyzeFeedback) ---
  const mlPaths = getFeedbackPaths(options);
  try {
    appendSequence(historyEntries, feedbackEvent, mlPaths, { accepted: true });
  } catch { /* Sequence tracking failure is non-critical */ }
  try {
    updateDiversityTracking(feedbackEvent, mlPaths);
  } catch { /* Diversity tracking failure is non-critical */ }
  try {
    const riskScorer = getRiskScorerModule();
    if (riskScorer) riskScorer.trainAndPersistRiskModel(FEEDBACK_DIR);
  } catch { /* non-critical */ }
  try {
    const { stageCandidateBrandRuleFromFeedback } = require('./brand-standards-gate');
    const candidateRule = stageCandidateBrandRuleFromFeedback(feedbackEvent, { feedbackDir: FEEDBACK_DIR });
    if (candidateRule) {
      result.candidateBrandRule = candidateRule;
    }
  } catch { /* brand rule candidate learning is non-blocking */ }
  try {
    const { trainAndPersistInterventionPolicy } = require('./intervention-policy');
    trainAndPersistInterventionPolicy(FEEDBACK_DIR);
  } catch { /* non-critical */ }
  try {
    const toolName = feedbackEvent.toolName || feedbackEvent.tool_name || 'unknown';
    const toolInput = feedbackEvent.context || feedbackEvent.input || '';
    recordAction(toolName, toolInput);
    if (feedbackEvent.signal === 'negative') {
      attributeFeedback('negative', feedbackEvent.context || '');
    } else if (feedbackEvent.signal === 'positive') {
      attributeFeedback('positive', feedbackEvent.context || '');
    }
  } catch { /* attribution is non-blocking */ }

  // Vector storage — track promise synchronously so waitForBackgroundSideEffects works
  const vectorStore = getVectorStoreModule();
  if (vectorStore && typeof vectorStore.upsertFeedback === 'function') {
    void trackBackgroundSideEffect(vectorStore.upsertFeedback(feedbackEvent));
  }

  // Auto-promote gates on negative feedback (sync — tests depend on immediate promotion)
  if (feedbackEvent.signal === 'negative') {
    try {
      const autoPromote = require('./auto-promote-gates');
      const promoteResult = autoPromote.promote(FEEDBACK_LOG_PATH, { gateAction: feedbackEvent.gateAction });
      // Free tier: a 4th learned rule is stored but not enforced. Say so once, in one line.
      if (promoteResult && promoteResult.upgradeLine && !tenantDataScope()) {
        process.stderr.write(`${promoteResult.upgradeLine}\n`);
      }
      // First-rule activation telemetry: anonymous ping the first time
      // a prevention rule auto-promotes for this install. Idempotent —
      // see scripts/activation-tracker.js. Critical for activation funnel
      // analytics; no rule content, just install_id + days_to_first_rule.
      if (promoteResult && Array.isArray(promoteResult.promotions) && promoteResult.promotions.length > 0) {
        try {
          const { recordFirstRulePromotion } = require('./activation-tracker');
          recordFirstRulePromotion({
            promotionCount: promoteResult.promotions.length,
            totalGates: promoteResult.totalGates,
          });
        } catch { /* activation telemetry is non-critical */ }

        // Prompt-file mutation and git commits are explicit opt-in side effects.
        // Feedback capture must never detach an unrequested process that edits
        // AGENTS.md/GEMINI.md merely because a negative rule was promoted.
        if (!tenantDataScope() && isSelfHarnessOptimizerEnabled()) {
          try {
            const { fork } = require('node:child_process');
            const localOptimizerPath = path.join(process.cwd(), 'scripts', 'self-harness-optimizer.js');
            const packageOptimizerPath = path.join(__dirname, 'self-harness-optimizer.js');

            if (fs.existsSync(localOptimizerPath)) {
              fork(localOptimizerPath, [], { stdio: 'ignore', detached: true }).unref();
            } else if (fs.existsSync(packageOptimizerPath)) {
              fork(packageOptimizerPath, [], { stdio: 'ignore', detached: true }).unref();
            }
          } catch (err) {
            console.error('Failed to trigger self-harness optimizer:', err);
          }
        }
      }
    } catch (error) {
      if (error.code === 'THUMBGATE_LEDGER_BUSY') result.gatePromotionPending = true;
    }
    // A person's thumbs-down on an unchecked status claim becomes a claim-gate rule at the second one (item N).
    try { require('./claim-gate-rules').recordFromFeedback(feedbackEvent, path.dirname(FEEDBACK_LOG_PATH), { cwd: params.cwd || options.cwd || undefined }); } catch { /* rule writing is best effort */ }
    try {
      const gatePrompt = require('./auto-promote-gates').gatePromptFor(feedbackEvent);
      if (gatePrompt) result.gatePrompt = gatePrompt;
    } catch { /* the prompt is advisory */ }
    // After auto-promotion, so the message says what actually blocks now (2 Dec 2026: every capture said
    // "advice only" even when its command was already blocked).
    const enforcement = repeatEnforcementFor(feedbackEvent, FEEDBACK_DIR);
    if (enforcement) {
      result.enforcement = enforcement;
      result.message = `Feedback promoted to reusable memory. ${enforcement.note}`;
    }
  }

  // Auto-export to Obsidian if configured (deferred but tracked)
  if (!tenantDataScope() && process.env.THUMBGATE_OBSIDIAN_VAULT_PATH) {
    const exportPromise = new Promise((resolve) => {
      setImmediate(() => {
        try {
          const { exportAll } = require('./obsidian-export');
          exportAll({
            feedbackDir: FEEDBACK_DIR,
            outputDir: process.env.THUMBGATE_OBSIDIAN_VAULT_PATH,
          });
        } catch {
          resolve();
          return;
        }
        resolve();
      });
    });
    void trackBackgroundSideEffect(exportPromise);
  }

  // --- Deferred side-effects (contextFs, RLAIF — non-critical, potentially slow) ---
  setImmediate(() => {
    try {
      const contextFs = getContextFsModule();
      if (contextFs && typeof contextFs.registerFeedback === 'function') {
        contextFs.registerFeedback(feedbackEvent, memoryRecord);
      }
    } catch { /* Non-critical */ }

    try {
      const sam = getSelfAuditModule();
      if (sam) sam.selfAuditAndLog(feedbackEvent, mlPaths);
    } catch { /* non-critical */ }

    // Auto-create lesson for statusbar display
    try {
      const { createLesson } = require('./lesson-inference');
      createLesson({
        feedbackId: feedbackEvent.id,
        signal: feedbackEvent.signal,
        inferredLesson: memoryRecord ? memoryRecord.title : (feedbackEvent.context || '').slice(0, 200),
        confidence: memoryRecord ? 70 : 40,
        tags: feedbackEvent.tags || [],
        metadata: {
          reviewOrigin: feedbackEvent.reviewOrigin,
        },
      });
    } catch { /* non-critical — lesson creation should never block feedback */ }
  });

  return result;
}

function captureFeedbackIdempotent(params = {}, options = {}) {
  options = { ...options, hosted: options.hosted || Boolean(tenantDataScope()) };
  const paths = getFeedbackPaths(options);
  const project = require('./project-identity').projectForCapture(params, options);
  const identity = normalizeFeedbackSourceIdentity(params.sourceEvent, params);
  if (identity) { identity.key = 'fev_' + hashFeedbackSourcePart(project.projectKey + ':' + identity.key); identity.projectHash = hashFeedbackSourcePart(project.projectKey); }
  if (!identity) return captureFeedback(params, options);

  const claim = acquireFeedbackEventClaim(identity, paths);
  if (!claim.owned) return claim.result;

  try {
    const result = captureFeedback({ ...params, sourceEvent: identity }, options);
    finalizeFeedbackEventClaim(claim, result, identity);
    return result;
  } catch (error) {
    releaseFeedbackEventClaim(claim);
    throw error;
  }
}

function incrementBucket(buckets, key, signal) {
  if (!key) return;
  if (!buckets[key]) buckets[key] = { positive: 0, negative: 0, total: 0 };
  buckets[key][signal] += 1;
  buckets[key].total += 1;
}

function summarizeRubric(entry, summary) {
  if (entry.actionType === 'no-action' && typeof entry.actionReason === 'string' && entry.actionReason.includes('Rubric gate')) {
    summary.blocked += 1;
  }
  if (entry.rubric?.weightedScore != null) summary.samples += 1;

  for (const criterion of entry.rubric?.failingCriteria || []) {
    if (!summary.criteria[criterion]) summary.criteria[criterion] = { failures: 0 };
    summary.criteria[criterion].failures += 1;
  }
}

function summarizeFeedbackEntries(entries) {
  const summary = {
    skills: {},
    tags: {},
    criteria: {},
    samples: 0,
    blocked: 0,
    positive: 0,
    negative: 0,
  };

  for (const entry of entries) {
    if (entry.signal === 'positive') summary.positive += 1;
    if (entry.signal === 'negative') summary.negative += 1;

    incrementBucket(summary.skills, entry.skill, entry.signal);
    for (const tag of entry.tags || []) {
      incrementBucket(summary.tags, tag, entry.signal);
    }
    summarizeRubric(entry, summary);
  }

  return summary;
}

function roundedRate(numerator, denominator) {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 1000 : 0;
}

function addRec(output, message, remediation) {
  output.messages.push(message);
  output.remediations.push(remediation);
}

function feedbackTrend(windowStats, rate7d, rate30d) {
  if (windowStats['7d'].total === 0 || windowStats['30d'].total === 0) return 'stable';
  if (rate7d > rate30d + 0.05) return 'improving';
  if (rate7d < rate30d - 0.05) return 'degrading';
  return 'stable';
}

function feedbackWindows(entries, positive, total) {
  const now = Date.now();
  const windowStats = {
    '7d': { total: 0, positive: 0 },
    '30d': { total: 0, positive: 0 },
  };
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

  for (const entry of entries) {
    const timestamp = entry.timestamp ? new Date(entry.timestamp).getTime() : 0;
    const age = now - timestamp;
    if (age <= sevenDaysMs) {
      windowStats['7d'].total += 1;
      if (entry.signal === 'positive') windowStats['7d'].positive += 1;
    }
    if (age <= thirtyDaysMs) {
      windowStats['30d'].total += 1;
      if (entry.signal === 'positive') windowStats['30d'].positive += 1;
    }
  }

  const rate7d = roundedRate(windowStats['7d'].positive, windowStats['7d'].total);
  const rate30d = roundedRate(windowStats['30d'].positive, windowStats['30d'].total);
  const trend = feedbackTrend(windowStats, rate7d, rate30d);

  return {
    rate7d,
    rate30d,
    trend,
    windows: {
      '7d': { ...windowStats['7d'], rate: rate7d },
      '30d': { ...windowStats['30d'], rate: rate30d },
      lifetime: { total, positive, rate: roundedRate(positive, total) },
    },
  };
}

function addSkillRecs(skills, output) {
  for (const [skill, stat] of Object.entries(skills)) {
    const negRate = stat.total > 0 ? stat.negative / stat.total : 0;
    if (stat.total < 3 || negRate < 0.5) continue;
    addRec(output, `IMPROVE skill '${skill}' (${stat.negative}/${stat.total} negative)`, {
      type: 'skill-improve',
      target: skill,
      evidence: {
        positive: stat.positive,
        negative: stat.negative,
        total: stat.total,
        negativeRate: roundedRate(stat.negative, stat.total),
      },
      action: 'review-and-update-skill',
      rationale: `Skill '${skill}' has ${stat.negative}/${stat.total} negative feedback events (${Math.round(negRate * 100)}% negative rate).`,
    });
  }
}

function addTagRecs(tags, output) {
  for (const [tag, stat] of Object.entries(tags)) {
    const posRate = stat.total > 0 ? stat.positive / stat.total : 0;
    if (stat.total < 3 || posRate < 0.8) continue;
    addRec(output, `REUSE pattern '${tag}' (${stat.positive}/${stat.total} positive)`, {
      type: 'pattern-reuse',
      target: tag,
      evidence: {
        positive: stat.positive,
        negative: stat.negative,
        total: stat.total,
        positiveRate: roundedRate(stat.positive, stat.total),
      },
      action: 'replicate-pattern',
      rationale: `Pattern '${tag}' has ${stat.positive}/${stat.total} positive feedback events (${Math.round(posRate * 100)}% positive rate).`,
    });
  }
}

function addTrendRecs(metrics, output) {
  const { recent, recentRate, approvalRate, trend, trendBasis, rate7d, rate30d } = metrics;
  if (trend !== 'degrading') return;
  if (trendBasis === 'last-20-vs-lifetime') {
    addRec(output, 'DECLINING trend in last 20 signals; tighten verification before response.', {
      type: 'trend-declining',
      target: 'recent-signals',
      evidence: { recentRate, approvalRate, sampleSize: recent.length },
      action: 'tighten-verification-before-response',
      rationale: `Recent approval rate (${Math.round(recentRate * 100)}%) has dropped ≥10pp below lifetime (${Math.round(approvalRate * 100)}%).`,
    });
  }
  if (trendBasis === 'last-20-vs-lifetime') return;
  addRec(output, `DEGRADING 7d trend (${rate7d}) vs 30d (${rate30d}); increase prevention rule injection.`, {
    type: 'trend-degrading',
    target: '7d-window',
    evidence: { rate7d, rate30d, delta: Math.round((rate7d - rate30d) * 1000) / 1000 },
    action: 'increase-prevention-rule-injection',
    rationale: `7d rate (${rate7d}) is below 30d rate (${rate30d}) by more than threshold.`,
  });
}

function addRiskBuckets(buckets, kind, output) {
  for (const bucket of buckets.slice(0, 2)) {
    addRec(output, `CHECK high-risk ${kind} '${bucket.key}' (${bucket.highRisk}/${bucket.total} high-risk)`, {
      type: `high-risk-${kind}`,
      target: bucket.key,
      evidence: { highRisk: bucket.highRisk, total: bucket.total, riskRate: bucket.riskRate },
      action: `audit-${kind}-failures`,
      rationale: `${kind === 'domain' ? 'Domain' : 'Tag'} '${bucket.key}' has ${bucket.highRisk}/${bucket.total} high-risk events (${Math.round((bucket.riskRate || 0) * 100)}% risk rate).`,
    });
  }
}

function addRiskRecs(feedbackDir, output) {
  try {
    const riskScorer = getRiskScorerModule();
    if (!riskScorer) return null;
    const boostedRisk = riskScorer.getRiskSummary(feedbackDir);
    if (!boostedRisk) return null;
    addRiskBuckets(boostedRisk.highRiskDomains, 'domain', output);
    addRiskBuckets(boostedRisk.highRiskTags, 'tag', output);
    return boostedRisk;
  } catch {
    return null;
  }
}

function addDelegationRecs(feedbackDir, output) {
  try {
    const delegationRuntime = getDelegationRuntimeModule();
    if (!delegationRuntime || typeof delegationRuntime.summarizeDelegation !== 'function') return null;
    const delegation = delegationRuntime.summarizeDelegation(feedbackDir);
    if (delegation.attemptCount >= 3 && delegation.verificationFailureRate >= 0.5) {
      addRec(output, `REDUCE delegation: verification failure rate is ${Math.round(delegation.verificationFailureRate * 100)}%`, {
        type: 'delegation-reduce',
        target: 'verification-failure-rate',
        evidence: {
          verificationFailureRate: delegation.verificationFailureRate,
          attemptCount: delegation.attemptCount,
        },
        action: 'reduce-delegation-use',
        rationale: `Delegation verification failure rate is ${Math.round(delegation.verificationFailureRate * 100)}% across ${delegation.attemptCount} attempts.`,
      });
    }
    if (delegation.avoidedDelegationCount >= 3) {
      addRec(output, `REVIEW delegation policy: ${delegation.avoidedDelegationCount} handoff starts were blocked before execution`, {
        type: 'delegation-policy-review',
        target: 'handoff-blocks',
        evidence: { avoidedDelegationCount: delegation.avoidedDelegationCount },
        action: 'review-delegation-policy',
        rationale: `${delegation.avoidedDelegationCount} handoff starts were blocked before execution.`,
      });
    }
    return delegation;
  } catch {
    return null;
  }
}

function addDiagnosticRecs(diagnostics, output) {
  for (const bucket of diagnostics.categories.slice(0, 2)) {
    addRec(output, `DIAGNOSE '${bucket.key}' failures (${bucket.count})`, {
      type: 'diagnose-failure-category',
      target: bucket.key,
      evidence: { count: bucket.count },
      action: 'investigate-failure-category',
      rationale: `Failure category '${bucket.key}' has ${bucket.count} diagnosed events.`,
    });
  }
}

function getSQLiteFallback(useSQLite, entries) {
  if (!useSQLite || entries.length > 0) return null;
  const db = getLessonDB();
  if (!db) return null;
  try {
    const { getStatsFromDB } = require('./lesson-db');
    const sqliteStats = getStatsFromDB(db);
    return sqliteStats.total > 0 ? normalizeAnalysisShape(sqliteStats) : null;
  } catch {
    return null;
  } finally {
    if (tenantDataScope()) db.close();
  }
}

function analyzeFeedback(logPath, options = {}) {
  const { FEEDBACK_LOG_PATH } = getFeedbackPaths();
  const resolvedPath = logPath || FEEDBACK_LOG_PATH;
  const feedbackDir = path.dirname(resolvedPath);
  const paths = buildFeedbackPathsFromDir(feedbackDir);
  const useSQLite = options.projectKey == null && !options.humanOnly && (!logPath || path.resolve(resolvedPath) === path.resolve(FEEDBACK_LOG_PATH));
  // Prefer caller-supplied entries (dashboard already bounded the read).
  let entries = Array.isArray(options.entries)
    ? options.entries.slice()
    : readJSONL(resolvedPath, {
      maxLines: Number(options.maxLines) > 0 ? Number(options.maxLines) : 20_000,
      maxBytes: Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 4 * 1024 * 1024,
    });
  if (options.projectKey != null && !Array.isArray(options.entries)) entries = require('./project-catalog').readProjectRows(feedbackDir, 'feedback-log.jsonl', options);
  if (options.extraEntries) entries = require('./hosted-notes').withNoteRows(entries, options.extraEntries);
  const rawTotal = entries.length;
  let guessedThumbs = 0;
  if (options.humanOnly) {
    // A person's thumbs only: rows guessed from prompt history (claude-history-sync / auto-capture-fallback) are
    // stored as reviewOrigin "human" but were never typed as a thumb, so they are left out unless strictHuman: false.
    const { isCountedHumanFeedback, isLegacyMcpCapture, isCountedPersonFeedback } = require('./human-feedback');
    const isHostedLegacy = (entry) => Boolean(options.includeLegacyHostedMcp && isLegacyMcpCapture(entry));
    const isRelayedOrigin = (entry) => normalizeReviewOrigin(entry.reviewOrigin) === 'agent_relayed';
    const human = entries.filter((entry) => normalizeReviewOrigin(entry.reviewOrigin) === 'human' || isRelayedOrigin(entry) || isHostedLegacy(entry));
    const counted = human.filter((entry) => isCountedPersonFeedback(entry, options) || isCountedHumanFeedback(entry));
    guessedThumbs = human.length - counted.length;
    entries = options.strictHuman === false ? human : counted;
  }
  const fallback = getSQLiteFallback(useSQLite, entries);
  if (fallback) return fallback;

  const diagnosticEntries = options.projectKey != null
    ? require('./project-catalog').readProjectRows(feedbackDir, 'diagnostic-log.jsonl', options)
    : readDiagnosticEntries(path.join(feedbackDir, 'diagnostic-log.jsonl'));
  const summary = summarizeFeedbackEntries(entries);
  const { skills, tags, criteria, samples, blocked, positive, negative } = summary;
  const total = positive + negative;
  const approvalRate = roundedRate(positive, total);
  const recent = entries.slice(-20);
  const recentPos = recent.filter((e) => e.signal === 'positive').length;
  const recentRate = roundedRate(recentPos, recent.length);
  const { rate7d, rate30d, trend: windowTrend, windows } = feedbackWindows(entries, positive, total);
  // One trend, computed once, so the report never says "improving" in one field and "DECLINING" in another
  // (Igor, 1 Dec 2026). The last 20 against lifetime decides once there are 10+ older signals to compare
  // with; before that the last 20 are the lifetime, so 7 days against 30 decides.
  const trendBasis = recent.length >= 10 && entries.length - recent.length >= 10 ? 'last-20-vs-lifetime' : '7d-vs-30d';
  const trend = trendBasis === 'last-20-vs-lifetime'
    ? (recentRate < approvalRate - 0.1 ? 'degrading' : recentRate > approvalRate + 0.1 ? 'improving' : 'stable')
    : windowTrend;
  const recs = { messages: [], remediations: [] };

  addSkillRecs(skills, recs);
  addTagRecs(tags, recs);
  addTrendRecs({ recent, recentRate, approvalRate, trend, trendBasis, rate7d, rate30d }, recs);
  const boostedRisk = options.projectKey != null ? null : addRiskRecs(paths.FEEDBACK_DIR, recs);
  const diagnostics = aggregateFailureDiagnostics([...entries, ...diagnosticEntries]);
  const delegation = options.projectKey != null ? null : addDelegationRecs(paths.FEEDBACK_DIR, recs);
  addDiagnosticRecs(diagnostics, recs);

  return normalizeAnalysisShape({
    total,
    totalPositive: positive,
    totalNegative: negative,
    approvalRate,
    recentRate,
    windows,
    trend,
    trendBasis,
    // Hand-given thumbs against ones a hook or sync wrote from scraped text (auto-capture-fallback, history sync).
    origin: (() => {
      const { isCountedHumanFeedback, isLegacyMcpCapture } = require('./human-feedback');
      const rated = entries.filter((e) => e.signal === 'positive' || e.signal === 'negative');
      const { isAgentRelayedFeedback, isCountedPersonFeedback } = require('./human-feedback');
      const isRelayed = (e) => isAgentRelayedFeedback(e)
        || Boolean(options.includeLegacyHostedMcp && isLegacyMcpCapture(e));
      const handEntries = rated.filter((e) => isCountedPersonFeedback(e, options));
      const relayed = handEntries.filter(isRelayed).length;
      const hand = handEntries.length;
      return { hand, direct: hand - relayed, relayed, auto: rated.length - hand };
    })(),
    skills,
    tags,
    rubric: {
      samples,
      blockedPromotions: blocked,
      failingCriteria: criteria,
    },
    diagnostics,
    delegation,
    boostedRisk,
    recommendations: recs.messages,
    actionableRemediations: recs.remediations,
    rawTotal,
    excludedTotal: rawTotal - entries.length,
    // Rows guessed from prompt history, stored as human but never typed as a thumb: shown apart, never in the rates.
    guessedThumbs,
  });
}

function buildPreventionRules(minOccurrences = 2, options = {}) {
  const resolvedMinOccurrences = Number.isFinite(minOccurrences)
    ? minOccurrences
    : getEffectiveSetting('prevention_min_occurrences', 2);
  const { MEMORY_LOG_PATH, DIAGNOSTIC_LOG_PATH } = getFeedbackPaths();
  const memories = require('./hosted-notes').withNoteRows(readJSONL(MEMORY_LOG_PATH), options.extraMemories)
    .filter((m) => m.category === 'error');
  const diagnosticEntries = readDiagnosticEntries(DIAGNOSTIC_LOG_PATH);
  if (memories.length === 0) {
    if (diagnosticEntries.length === 0) {
      return '# Prevention Rules\n\nNo mistake memories recorded yet.';
    }
  }

  // Time-weighted decay: recent mistakes count more (#202)
  const decayHalfLifeDays = options.decayHalfLifeDays || 7;
  const lambda = Math.LN2 / decayHalfLifeDays;
  const now = Date.now();

  function decayWeight(memory) {
    const ts = memory.timestamp ? new Date(memory.timestamp).getTime() : now;
    const daysSince = (now - ts) / (24 * 60 * 60 * 1000);
    return Math.exp(-lambda * daysSince);
  }

  // CEO contract tags beat generic richContext.domain=general so honesty/overclaim
  // whatToChange is not drowned by hook noise in the "general" bucket.
  const PRIORITY_DOMAIN_TAGS = [
    'honesty',
    'overclaim',
    'completion-claim',
    'production-truth',
    'false-completion',
    'pr-hygiene',
    'ceo-feedback',
  ];
  const GENERIC_TAGS = new Set([
    'feedback',
    'negative',
    'positive',
    'entity:Customer',
    'thumbs-down',
    'thumbs-up',
  ]);

  function isNoiseTitle(title) {
    const t = String(title || '');
    return /hookEventName|user_prompt_submit|"sessionId"/i.test(t);
  }

  function extractAvoidLine(content) {
    return String(content || '')
      .split('\n')
      .find((l) => l.toLowerCase().startsWith('how to avoid:')) || null;
  }

  function domainKeyForMemory(m) {
    const tags = Array.isArray(m.tags) ? m.tags : [];
    for (const tag of PRIORITY_DOMAIN_TAGS) {
      if (tags.includes(tag)) return tag;
    }
    const rcDomain = m.richContext && m.richContext.domain;
    if (rcDomain && rcDomain !== 'unknown' && rcDomain !== 'general') {
      return rcDomain;
    }
    return tags.find((t) => !GENERIC_TAGS.has(t)) || 'general';
  }

  function pickBestMemory(items) {
    let best = items[items.length - 1];
    let bestScore = -Infinity;
    items.forEach((m, index) => {
      let score = index;
      if (isNoiseTitle(m.title)) score -= 1000;
      const avoid = extractAvoidLine(m.content);
      if (avoid) score += 100;
      if (avoid && /never/i.test(avoid)) score += 50;
      if ((m.tags || []).some((t) => PRIORITY_DOMAIN_TAGS.includes(t))) score += 40;
      if ((m.occurrences || 1) > 1) score += 10;
      if (score >= bestScore) {
        bestScore = score;
        best = m;
      }
    });
    return best;
  }

  const buckets = {};
  const rubricBuckets = {};
  const diagnosisBuckets = {};
  const repeatedViolationBuckets = {};
  const priorityContracts = [];
  for (const m of memories) {
    if (isNoiseTitle(m.title) && !extractAvoidLine(m.content)) {
      // Skip pure hook-noise shells with no actionable avoid line.
      continue;
    }
    const key = domainKeyForMemory(m);
    if (!buckets[key]) buckets[key] = { items: [], weightedCount: 0 };
    const w = decayWeight(m);
    const occ = m.occurrences || 1;
    buckets[key].items.push(m);
    buckets[key].weightedCount += w * occ;

    const tags = Array.isArray(m.tags) ? m.tags : [];
    const avoid = extractAvoidLine(m.content);
    if (
      avoid
      && tags.some((t) => PRIORITY_DOMAIN_TAGS.includes(t))
    ) {
      priorityContracts.push({
        id: m.id,
        tags: tags.filter((t) => PRIORITY_DOMAIN_TAGS.includes(t)),
        rule: avoid.replace(/^How to avoid:\s*/i, ''),
        title: m.title,
        occurrences: occ,
      });
    }

    const failed = m.rubricSummary && Array.isArray(m.rubricSummary.failingCriteria)
      ? m.rubricSummary.failingCriteria
      : [];
    failed.forEach((criterion) => {
      if (!rubricBuckets[criterion]) rubricBuckets[criterion] = [];
      for (let i = 0; i < occ; i++) rubricBuckets[criterion].push(m);
    });

    if (m.diagnosis && m.diagnosis.rootCauseCategory) {
      if (!diagnosisBuckets[m.diagnosis.rootCauseCategory]) diagnosisBuckets[m.diagnosis.rootCauseCategory] = [];
      for (let i = 0; i < occ; i++) diagnosisBuckets[m.diagnosis.rootCauseCategory].push(m);
    }

    (m.diagnosis && Array.isArray(m.diagnosis.violations) ? m.diagnosis.violations : []).forEach((violation) => {
      const vKey = violation.constraintId || violation.message;
      if (!vKey) return;
      if (!repeatedViolationBuckets[vKey]) repeatedViolationBuckets[vKey] = [];
      for (let i = 0; i < occ; i++) repeatedViolationBuckets[vKey].push(m);
    });
  }

  for (const entry of diagnosticEntries) {
    const diagnosis = entry && entry.diagnosis ? entry.diagnosis : null;
    if (!diagnosis || !diagnosis.rootCauseCategory) continue;
    if (!diagnosisBuckets[diagnosis.rootCauseCategory]) diagnosisBuckets[diagnosis.rootCauseCategory] = [];
    diagnosisBuckets[diagnosis.rootCauseCategory].push(entry);

    (Array.isArray(diagnosis.violations) ? diagnosis.violations : []).forEach((violation) => {
      const key = violation.constraintId || violation.message;
      if (!key) return;
      if (!repeatedViolationBuckets[key]) repeatedViolationBuckets[key] = [];
      repeatedViolationBuckets[key].push(entry);
    });
  }

  const lines = ['# Prevention Rules', '', 'Generated from negative feedback memories (time-weighted, half-life: ' + decayHalfLifeDays + 'd).'];

  // High-priority CEO contracts: always emit actionable whatToChange (threshold 1).
  if (priorityContracts.length > 0) {
    lines.push('');
    lines.push('## High-Priority Contracts');
    const seen = new Set();
    priorityContracts
      .sort((a, b) => (b.occurrences || 1) - (a.occurrences || 1))
      .forEach((c) => {
        const dedupe = c.rule.slice(0, 120);
        if (seen.has(dedupe)) return;
        seen.add(dedupe);
        lines.push(`- **[${c.tags.join(', ')}]** ${c.rule}`);
        lines.push(`  - Source: ${c.title}`);
      });
  }

  Object.entries(buckets)
    .sort((a, b) => b[1].weightedCount - a[1].weightedCount)
    .forEach(([domain, { items, weightedCount }]) => {
      const effectiveOccurrences = Math.round(weightedCount);
      // Priority domains promote with a single solid memory (CEO contracts).
      const threshold = PRIORITY_DOMAIN_TAGS.includes(domain) ? 1 : resolvedMinOccurrences;
      if (effectiveOccurrences < threshold) return;
      const best = pickBestMemory(items);
      const avoid = extractAvoidLine(best.content)
        || 'How to avoid: Investigate and prevent recurrence';
      lines.push('');
      lines.push(`## ${domain}`);
      lines.push(`- Recurrence count: ${items.length} (weighted: ${weightedCount.toFixed(1)})`);
      lines.push(`- Rule: ${avoid.replace(/^How to avoid:\s*/i, '')}`);
      lines.push(`- Latest mistake: ${best.title}`);
    });

  const rubricEntries = Object.entries(rubricBuckets)
    .sort((a, b) => b[1].length - a[1].length)
    .filter(([, items]) => items.length >= resolvedMinOccurrences);
  if (rubricEntries.length > 0) {
    lines.push('');
    lines.push('## Rubric Failure Dimensions');
    rubricEntries.forEach(([criterion, items]) => {
      lines.push(`- ${criterion}: ${items.length} failures`);
    });
  }

  const diagnosisEntries = Object.entries(diagnosisBuckets)
    .sort((a, b) => b[1].length - a[1].length)
    .filter(([, items]) => items.length >= resolvedMinOccurrences);
  if (diagnosisEntries.length > 0) {
    lines.push('');
    lines.push('## Root Cause Categories');
    diagnosisEntries.forEach(([category, items]) => {
      lines.push(`- ${category}: ${items.length} failures`);
    });
  }

  const repeatedViolationEntries = Object.entries(repeatedViolationBuckets)
    .sort((a, b) => b[1].length - a[1].length)
    .filter(([, items]) => items.length >= resolvedMinOccurrences);
  if (repeatedViolationEntries.length > 0) {
    lines.push('');
    lines.push('## Repeated Failure Constraints');
    repeatedViolationEntries.forEach(([constraintId, items]) => {
      lines.push(`- ${constraintId}: ${items.length} failures`);
    });
  }

  if (lines.length === 3) {
    lines.push('');
    lines.push(`No domain has reached the threshold (${resolvedMinOccurrences}) yet.`);
  }

  return lines.join('\n');
}

function writePreventionRules(filePath, minOccurrences = 2) {
  const { PREVENTION_RULES_PATH } = getFeedbackPaths();
  const outPath = filePath || PREVENTION_RULES_PATH;
  const resolvedMinOccurrences = Number.isFinite(minOccurrences)
    ? minOccurrences
    : getEffectiveSetting('prevention_min_occurrences', 2);
  const markdown = buildPreventionRules(resolvedMinOccurrences);
  ensureDir(path.dirname(outPath));
  fs.writeFileSync(outPath, `${markdown}\n`);

  const contextFs = getContextFsModule();
  if (contextFs && typeof contextFs.registerPreventionRules === 'function') {
    try {
      contextFs.registerPreventionRules(markdown, { minOccurrences: resolvedMinOccurrences, outputPath: outPath });
    } catch {
      // Non-critical
    }
  }
  return { path: outPath, markdown };
}

function feedbackSummary(recentN = 20, options = {}) {
  const { FEEDBACK_LOG_PATH } = getFeedbackPaths(options);
  const storedEntries = require('./project-catalog').readProjectRows(path.dirname(FEEDBACK_LOG_PATH), 'feedback-log.jsonl', options);
  const allEntries = require('./hosted-notes').withNoteRows(storedEntries, options.extraEntries);
  const rawCount = allEntries.length;
  let entries = allEntries;
  const { isCountedHumanFeedback, isLegacyMcpCapture } = require('./human-feedback');
  if (options.humanOnly) {
    const { isCountedPersonFeedback } = require('./human-feedback');
    entries = entries.filter((entry) =>
      isCountedPersonFeedback(entry, options)
      || (options.strictHuman === false && normalizeReviewOrigin(entry.reviewOrigin) === 'human'));
  }
  if (entries.length === 0) {
    if (rawCount > 0) {
      return `## Feedback Summary\n0 counted thumbs (${rawCount} recorded, ${rawCount} not counted).`;
    }
    return '## Feedback Summary\nNo feedback recorded yet.';
  }

  const recent = entries.slice(-recentN);
  const positive = recent.filter((e) => e.signal === 'positive').length;
  const negative = recent.filter((e) => e.signal === 'negative').length;
  const pct = Math.round((positive / recent.length) * 100);

  const analysis = analyzeFeedback(FEEDBACK_LOG_PATH, options);

  const { isAgentRelayedFeedback } = require('./human-feedback');
  const isRelayed = (e) => isAgentRelayedFeedback(e)
    || Boolean(options.includeLegacyHostedMcp && isLegacyMcpCapture(e));
  const relayedCount = recent.filter(isRelayed).length;
  const nonRelayed = recent.filter((e) => !isRelayed(e));
  const agentCount = nonRelayed.filter((e) => e.actor === 'agent').length;
  const directCount = nonRelayed.length - agentCount;
  const sourceLine = `- Source: ${recent.length} thumbs: ${directCount} direct, ${relayedCount} passed on by Claude${agentCount > 0 ? `, ${agentCount} by agents` : ''}`;

  const lines = [
    `## Feedback Summary (last ${recent.length})`,
    `- Positive: ${positive}`,
    `- Negative: ${negative}`,
    `- Approval: ${pct}%`,
    `- Overall approval: ${Math.round(analysis.approvalRate * 100)}%`,
    sourceLine,
  ];

  if (analysis.delegation) {
    lines.push(`- Delegation attempts: ${analysis.delegation.attemptCount}`);
    lines.push(`- Delegation accepted/rejected/aborted: ${analysis.delegation.acceptedCount}/${analysis.delegation.rejectedCount}/${analysis.delegation.abortedCount}`);
    lines.push(`- Delegation verification failure rate: ${Math.round((analysis.delegation.verificationFailureRate || 0) * 100)}%`);
  }

  if (analysis.boostedRisk) {
    lines.push(`- Boosted risk base rate: ${Math.round((analysis.boostedRisk.baseRate || 0) * 100)}%`);
    lines.push(`- Boosted risk mode: ${analysis.boostedRisk.mode}`);
    if (analysis.boostedRisk.highRiskDomains.length > 0) {
      const topDomain = analysis.boostedRisk.highRiskDomains[0];
      lines.push(`- Highest-risk domain: ${topDomain.key} (${Math.round(topDomain.riskRate * 100)}%)`);
    }
  }

  if (analysis.recommendations.length > 0) {
    lines.push('- Recommendations:');
    analysis.recommendations.slice(0, 5).forEach((r) => lines.push(`  - ${r}`));
  }

  return lines.join('\n');
}

function parseArgs(argv) {
  const args = {};
  argv.forEach((arg) => {
    if (!arg.startsWith('--')) return;
    const [key, ...rest] = arg.slice(2).split('=');
    args[key] = rest.length > 0 ? rest.join('=') : true;
  });
  return args;
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));

  if (args.test) {
    runTests();
    return;
  }

  if (args.capture) {
    const result = captureFeedback({
      signal: args.signal,
      context: args.context || '',
      whatWentWrong: args['what-went-wrong'],
      whatToChange: args['what-to-change'],
      whatWorked: args['what-worked'],
      reason: args.reason,
      rubricScores: args['rubric-scores'],
      guardrails: args.guardrails,
      tags: args.tags,
      skill: args.skill,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.accepted ? 0 : 2);
  }

  if (args.analyze) {
    console.log(JSON.stringify(analyzeFeedback(), null, 2));
    return;
  }

  if (args.summary) {
    console.log(feedbackSummary(Number(args.recent || 20), { humanOnly: true }));
    return;
  }

  if (args.rules) {
    const result = writePreventionRules(args.output, Number(args.min || 2));
    console.log(`Wrote prevention rules to ${result.path}`);
    return;
  }

  console.log(`Usage:
  node scripts/feedback-loop.js --capture --signal=up --context="..." --tags="verification,fix"
  node scripts/feedback-loop.js --capture --signal=up --context="..." --rubric-scores='[{\"criterion\":\"correctness\",\"score\":4}]' --guardrails='{\"testsPassed\":true}'
  node scripts/feedback-loop.js --analyze
  node scripts/feedback-loop.js --summary --recent=20
  node scripts/feedback-loop.js --rules [--min=2] [--output=path]
  node scripts/feedback-loop.js --test`);
}

function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition, name) {
    if (condition) {
      passed++;
      console.log(`  PASS ${name}`);
    } else {
      failed++;
      console.log(`  FAIL ${name}`);
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'thumbgate-loop-test-'));
  const localFeedbackLog = path.join(tmpDir, 'feedback-log.jsonl');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  const savedInitCwd = process.env.INIT_CWD;
  process.env.INIT_CWD = savedInitCwd || process.cwd();

  assert(getFeedbackPaths().FEEDBACK_DIR === tmpDir, 'explicit feedback dir wins over npm INIT_CWD');

  appendJSONL(localFeedbackLog, { signal: 'positive', tags: ['testing'], skill: 'verify' });
  appendJSONL(localFeedbackLog, { signal: 'negative', tags: ['testing'], skill: 'verify' });
  appendJSONL(localFeedbackLog, { signal: 'positive', tags: ['testing'], skill: 'verify' });

  const stats = analyzeFeedback(localFeedbackLog);
  assert(stats.total === 3, 'analyzeFeedback counts total events');
  assert(stats.totalPositive === 2, 'analyzeFeedback counts positives');
  assert(stats.totalNegative === 1, 'analyzeFeedback counts negatives');
  assert(stats.tags.testing.total === 3, 'analyzeFeedback tracks tags');

  const good = captureFeedback({
    signal: 'up',
    context: 'Ran tests and included output',
    whatWorked: 'Evidence-first flow',
    tags: ['verification', 'testing'],
    skill: 'executor',
  });
  assert(good.accepted, 'captureFeedback accepts valid positive feedback');

  const blocked = captureFeedback({
    signal: 'up',
    context: 'Looks good',
    whatWorked: 'Skipped proof',
    tags: ['verification'],
    rubricScores: JSON.stringify([
      { criterion: 'verification_evidence', score: 5, judge: 'judge-a' },
      { criterion: 'verification_evidence', score: 2, judge: 'judge-b', evidence: 'no test output present' },
    ]),
    guardrails: JSON.stringify({
      testsPassed: false,
      pathSafety: true,
      budgetCompliant: true,
    }),
  });
  assert(blocked.accepted && blocked.promoted === false, 'captureFeedback stores but does not promote unsafe positive feedback');

  const bad = captureFeedback({ signal: 'down' });
  assert(bad.accepted && bad.promoted === false, 'captureFeedback stores vague negative feedback without promotion');
  assert(bad.needsClarification === true, 'captureFeedback requests clarification for vague negative feedback');

  const summary = feedbackSummary(5);
  assert(summary.includes('Feedback Summary'), 'feedbackSummary returns text output');

  const rules = writePreventionRules(path.join(tmpDir, 'rules.md'), 1);
  assert(rules.markdown.includes('# Prevention Rules'), 'writePreventionRules writes markdown rules');
  const postStats = analyzeFeedback(path.join(tmpDir, 'feedback-log.jsonl'));
  assert(postStats.rubric.blockedPromotions >= 1, 'analyzeFeedback tracks blocked rubric promotions');

  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.THUMBGATE_FEEDBACK_DIR;
  if (savedInitCwd === undefined) delete process.env.INIT_CWD;
  else process.env.INIT_CWD = savedInitCwd;
  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

/**
 * Compact the memory JSONL log — remove exact-content duplicates, keep the most recent.
 * @returns {{ before: number, after: number, removed: number }}
 */
function compactMemories() {
  const { MEMORY_LOG_PATH } = getFeedbackPaths();
  const all = readJSONL(MEMORY_LOG_PATH, { maxLines: 0 });
  const seen = new Map();

  // Walk newest-first so we keep the latest version of each memory
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i];
    const key = (m.content || '').trim().toLowerCase();
    if (!key) {
      // Keep records with no content (edge case)
      seen.set(`__empty_${i}`, m);
      continue;
    }
    if (!seen.has(key)) {
      seen.set(key, m);
    }
  }

  const deduped = [...seen.values()].reverse();
  ensureDir(path.dirname(MEMORY_LOG_PATH));
  fs.writeFileSync(MEMORY_LOG_PATH, deduped.map((r) => JSON.stringify(r)).join('\n') + (deduped.length ? '\n' : ''));

  return {
    before: all.length,
    after: deduped.length,
    removed: all.length - deduped.length,
  };
}

function buildCorrectiveActionsReminder(correctiveActions = []) {
  if (!Array.isArray(correctiveActions) || correctiveActions.length === 0) return null;
  const lines = correctiveActions
    .slice(0, 3)
    .map((action) => {
      const type = String(action.type || action.source || 'corrective_action').replace(/_/g, ' ');
      const text = String(action.text || action.action || action.description || '').trim();
      if (!text) return null;
      return `  - ${type}: ${text.slice(0, 240)}`;
    })
    .filter(Boolean);
  if (lines.length === 0) return null;
  return `[ThumbGate] Corrective actions from prior lessons - apply before the next tool call:\n${lines.join('\n')}`;
}

module.exports = {
  scrubSelfUnblockAdvice,
  captureFeedback: captureFeedbackIdempotent,
  emitAnonymousFeedbackPing,
  buildFeedbackSourceIdentity,
  compactMemories,
  buildCorrectiveActionsReminder,
  analyzeFeedback,
  buildPreventionRules,
  writePreventionRules,
  feedbackSummary,
  listEnforcementMatrix,
  readJSONL,
  renderRecentThumbs,
  syncRecentThumbsFromLog,
  appendDiagnosticRecord,
  readDiagnosticEntries,
  getFeedbackPaths,
  inferDomain,
  inferOutcome,
  enrichFeedbackContext,
  inferLessonFromConversation,
  updateStatuslineWithLesson,
  waitForBackgroundSideEffects,
  getPendingBackgroundSideEffectCount,
  isSelfHarnessOptimizerEnabled,
  getFeedbackPaths,
  get FEEDBACK_LOG_PATH() {
    return getFeedbackPaths().FEEDBACK_LOG_PATH;
  },
  get DIAGNOSTIC_LOG_PATH() {
    return getFeedbackPaths().DIAGNOSTIC_LOG_PATH;
  },
  get MEMORY_LOG_PATH() {
    return getFeedbackPaths().MEMORY_LOG_PATH;
  },
  get SUMMARY_PATH() {
    return getFeedbackPaths().SUMMARY_PATH;
  },
  get PREVENTION_RULES_PATH() {
    return getFeedbackPaths().PREVENTION_RULES_PATH;
  },
};

if (require.main === module) {
  runCli();
}
