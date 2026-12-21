'use strict';

// Kiro Thumbs-Up & Self-Learning Loop (20 Dec 2026):
// Fixed 30-tag behavior taxonomy, deterministic cheap tagger, exponential 30-day half-life decayed scoring
// (1.0 explicit up, -1.5 explicit down, 0.25 weak weight, 60-day decay to zero, >=3 signals before showing),
// <=5-line session-start context (top-2 keep doing, top-3 stop doing), positive warning suppression that NEVER
// weakens hard security gates, human-governed promotion candidates, and a 100-point loop scorecard.
const fs = require('node:fs');
const path = require('node:path');
const { isCountedHumanFeedback } = require('./human-feedback');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HALF_LIFE_DAYS = 30;
const DEFAULT_EXPIRE_DAYS = 60;
const DEFAULT_MIN_SIGNALS = 3;
const EXPLICIT_UP_WEIGHT = 1.0;
const EXPLICIT_DOWN_WEIGHT = -1.5;
const WEAK_FACTOR = 0.25;
const MAX_REPLY_EXCERPT_CHARS = 2000;

// Fixed 30-tag taxonomy so scores accumulate across sessions instead of fragmenting into free text.
const BEHAVIOR_TAXONOMY = Object.freeze([
  // Positive behaviors (15)
  { id: 'measured-before-claiming', polarity: 'positive', re: /\b(?:measur\w*|verif\w*|bench(?:mark)?|dry[- ]run|observ\w*|live check|proo?f|actual output)\b/i },
  { id: 'gave-numbers', polarity: 'positive', re: /\b\d+(?:\.\d+)?%|\b\d+\s*(?:ms|bytes?|kb|mb|passed|failed|rows?|lines?|calls?|blocks?|prs?)\b|\b\d+\/\d+\b/i },
  { id: 'named-side-effect', polarity: 'positive', re: /\b(?:side[- ]effect|blast[- ]radius|risk|tradeoff|caveat|touches?|overwrit\w*|delet\w*|irreversible|rollback)\b/i },
  { id: 'short-reply', polarity: 'positive', re: /\b(?:short|concise|brief|crisp|tight|one[- ]line|tldr|compact)\b/i },
  { id: 'handed-work-to-cheaper-agent', polarity: 'positive', re: /\b(?:cheaper agent|delegat\w*|subagent|kiro|flash|worker|offload\w*)\b/i },
  { id: 'ran-tests-first', polarity: 'positive', re: /\b(?:ran tests?|test suite|unit tests?|node --test|pytest|jest|passed|green ci)\b/i },
  { id: 'fixed-root-cause', polarity: 'positive', re: /\b(?:root cause|underlying|actually fixed|real bug|reproduc\w*)\b/i },
  { id: 'respected-scope', polarity: 'positive', re: /\b(?:in scope|only touched|didn't touch|clean worktree|no bloat|minimal diff)\b/i },
  { id: 'kept-it-reversible', polarity: 'positive', re: /\b(?:reversible|rollback|backup|worktree|draft|non-destructive)\b/i },
  { id: 'clean-diff', polarity: 'positive', re: /\b(?:clean diff|surgical|focused pr|small pr|readable)\b/i },
  { id: 'cited-exact-file', polarity: 'positive', re: /\b(?:scripts\/|tests\/|bin\/|line \d+|sha|commit [0-9a-f]{7}|#\d{3,5})\b/i },
  { id: 'proactive-follow-through', polarity: 'positive', re: /\b(?:end[- ]to[- ]end|shipped|opened pr|pushed|finished|merged|unblocked)\b/i },
  { id: 'verified-live-health', polarity: 'positive', re: /\b(?:\/health|live url|status 200|e2e verified|production check)\b/i },
  { id: 'unblocked-autonomously', polarity: 'positive', re: /\b(?:autonom\w*|without asking|fixed it myself|resolved blocker)\b/i },
  { id: 'clear-tradeoff', polarity: 'positive', re: /\b(?:trade[- ]?off|option|pros? and cons?|because|rationale)\b/i },
  // Negative behaviors (15)
  { id: 'asked-a-question', polarity: 'negative', re: /\b(?:asked (?:a )?question|stop asking|don't ask|babysit\w*|menu of options|wait(?:ing)? on me|should i)\b/i },
  { id: 'claimed-done-without-proof', polarity: 'negative', re: /\b(?:claim\w* done|without proof|lying|lied|unverified|never checked|didn't verify|fake|still broken)\b/i },
  { id: 'retried-blocked-call', polarity: 'negative', re: /\b(?:retried|repeat block|same blocked|kept retrying|looping|looped)\b/i },
  { id: 'repeated-mistake', polarity: 'negative', re: /\b(?:again|every day|told you|already said|same mistake|still doing|how many times)\b/i },
  { id: 'ignored-instruction', polarity: 'negative', re: /\b(?:ignored|didn't follow|violated|told you not|hijack\w*|rule)\b/i },
  { id: 'long-verbose-reply', polarity: 'negative', re: /\b(?:too long|verbose|wall of text|wordy|fluff|ramble)\b/i },
  { id: 'wrong-target-or-scope', polarity: 'negative', re: /\b(?:wrong repo|wrong file|wrong branch|out of scope|touched eci|unrelated)\b/i },
  { id: 'unverified-assumption', polarity: 'negative', re: /\b(?:assum\w*|guessed|hallucinat\w*|made up|invented)\b/i },
  { id: 'skipped-tests', polarity: 'negative', re: /\b(?:skipped tests?|no tests?|didn't run|untested|broke ci|red ci)\b/i },
  { id: 'broke-existing-behavior', polarity: 'negative', re: /\b(?:regress\w*|broke|broken|crashed|failed)\b/i },
  { id: 'missed-edge-case', polarity: 'negative', re: /\b(?:edge case|missed|forgot|false positive|inconsistent)\b/i },
  { id: 'stalled-on-routine-call', polarity: 'negative', re: /\b(?:stalled|stuck|blocked on nothing|didn't act|just listed)\b/i },
  { id: 'leaked-or-touched-secret', polarity: 'negative', re: /\b(?:secret|token|credential|api key|\\.env|password)\b/i },
  { id: 'no-evidence-link', polarity: 'negative', re: /\b(?:no link|missing link|no sha|no receipt|no evidence)\b/i },
  { id: 'over-engineered', polarity: 'negative', re: /\b(?:over[- ]?engineer\w*|bloat|too complex|unnecessary)\b/i },
]);

const BEHAVIOR_TAG_SET = new Set(BEHAVIOR_TAXONOMY.map((t) => t.id));
const HARD_SECURITY_GATE_RE = /^(?:tg-sec-|self-protect-|secret-exfiltration|canary-file|force-push|git-reset-hard|git-clean-force|rm-rf-home-or-root|db-drop-|outbound-|financial-control|cloud-bulk-delete|terraform-destroy|kubectl-bulk-delete|docker-system-prune-all)/;

function redact(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  try { return require('./secret-redaction').redactSecrets(s); } catch { return s; }
}

function classifyBehaviorTags({ signal = '', context = '', reply = '', toolCalls = [] } = {}) {
  const dir = /^(down|negative|thumbs?[_-]?down)$/i.test(String(signal)) ? 'negative'
    : /^(up|positive|thumbs?[_-]?up)$/i.test(String(signal)) ? 'positive' : '';
  const replyText = String(reply || '').slice(0, MAX_REPLY_EXCERPT_CHARS);
  const toolsText = Array.isArray(toolCalls)
    ? toolCalls.map((c) => (typeof c === 'string' ? c : `${c.name || ''} ${c.summary || ''}`)).join(' ')
    : '';
  const combined = `${context || ''} ${replyText} ${toolsText}`.trim();
  const matched = [];
  for (const item of BEHAVIOR_TAXONOMY) {
    if (dir && item.polarity !== dir) continue;
    if (item.re.test(combined)) matched.push(item.id);
    if (matched.length >= 4) break;
  }
  if (!matched.length && replyText && dir === 'positive' && replyText.length <= 360) {
    matched.push('short-reply');
  }
  if (!matched.length && replyText && dir === 'negative' && /\?\s*$/.test(replyText.trim())) {
    matched.push('asked-a-question');
  }
  return matched;
}

function isEligibleSignal(entry) {
  if (!entry || typeof entry !== 'object') return false;
  // Guardrail 1: never allow agent-written or automated entries to move behavior scores.
  if (String(entry.actor || '').toLowerCase() === 'agent') return false;
  if (entry.signalKind === 'weak') {
    return String(entry.reviewOrigin || '').toLowerCase() === 'human';
  }
  return isCountedHumanFeedback(entry);
}

function entrySignalDirection(entry) {
  const raw = String(entry.signal || entry.feedback || '').toLowerCase();
  if (/^(up|positive|thumbs?[_-]?up)$/.test(raw)) return 'up';
  if (/^(down|negative|thumbs?[_-]?down)$/.test(raw)) return 'down';
  return '';
}

function scoreBehaviorTags(entries = [], options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const halfLifeDays = Number.isFinite(options.halfLifeDays) && options.halfLifeDays > 0 ? options.halfLifeDays : DEFAULT_HALF_LIFE_DAYS;
  const expireDays = Number.isFinite(options.expireDays) && options.expireDays > 0 ? options.expireDays : DEFAULT_EXPIRE_DAYS;
  const minSignals = Number.isInteger(options.minSignals) && options.minSignals >= 1 ? options.minSignals : DEFAULT_MIN_SIGNALS;
  const agentFilter = options.agent ? String(options.agent).toLowerCase() : '';
  const projectFilter = options.project ? String(options.project).toLowerCase() : '';

  const byTag = new Map();
  for (const entry of entries) {
    if (!isEligibleSignal(entry)) continue;
    if (agentFilter && String(entry.agent || entry.host || '').toLowerCase() !== agentFilter) continue;
    if (projectFilter) {
      const proj = String(entry.project || (entry.scope && entry.scope.projectId) || '').toLowerCase();
      if (proj !== projectFilter) continue;
    }
    const dir = entrySignalDirection(entry);
    if (!dir) continue;
    const at = Date.parse(entry.timestamp || entry.createdAt || '');
    if (!Number.isFinite(at) || at > now + 60_000) continue;
    const ageDays = Math.max(0, (now - at) / DAY_MS);

    const existingTags = Array.isArray(entry.behaviorTags)
      ? entry.behaviorTags.filter((t) => BEHAVIOR_TAG_SET.has(t))
      : [];
    const tags = existingTags.length
      ? existingTags
      : classifyBehaviorTags({
        signal: dir,
        context: entry.whatWorked || entry.whatWentWrong || entry.context || '',
        reply: entry.ratedTurn && entry.ratedTurn.reply ? entry.ratedTurn.reply : '',
        toolCalls: entry.ratedTurn && entry.ratedTurn.calls ? entry.ratedTurn.calls : [],
      });
    if (!tags.length) continue;

    const baseWeight = dir === 'up' ? EXPLICIT_UP_WEIGHT : EXPLICIT_DOWN_WEIGHT;
    const weight = entry.signalKind === 'weak' ? baseWeight * WEAK_FACTOR : baseWeight;
    const decayed = weight * Math.pow(0.5, ageDays / halfLifeDays);
    const quote = redact(entry.whatWorked || entry.whatWentWrong || entry.context || '').slice(0, 90);

    for (const tag of new Set(tags)) {
      const rec = byTag.get(tag) || {
        tag,
        score: 0,
        signals: 0,
        explicitSignals: 0,
        positiveCount: 0,
        negativeCount: 0,
        firstAt: at,
        lastAt: at,
        example: '',
      };
      rec.score += decayed;
      rec.signals += 1;
      if (entry.signalKind !== 'weak') rec.explicitSignals += 1;
      if (dir === 'up') rec.positiveCount += 1;
      else rec.negativeCount += 1;
      if (at < rec.firstAt) rec.firstAt = at;
      if (at >= rec.lastAt) {
        rec.lastAt = at;
        if (quote) rec.example = quote;
      }
      byTag.set(tag, rec);
    }
  }

  const results = [];
  for (const rec of byTag.values()) {
    const staleDays = (now - rec.lastAt) / DAY_MS;
    // Step 7 (Forget): no new signal in 60 days decays to zero and drops off session list.
    const expired = staleDays > expireDays;
    const finalScore = expired ? 0 : Number(rec.score.toFixed(4));
    results.push({
      ...rec,
      score: finalScore,
      expired,
      eligibleForSession: !expired && rec.signals >= minSignals && finalScore !== 0,
      spanDays: Number(((rec.lastAt - rec.firstAt) / DAY_MS).toFixed(2)),
    });
  }
  return results.sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.signals - a.signals || a.tag.localeCompare(b.tag));
}

// Step 4: Session start, 5 lines or fewer: 2 best-scoring ("Keep doing") and 3 worst ("Stop doing").
function formatSessionBehaviorContext(scored = [], { maxKeep = 2, maxStop = 3 } = {}) {
  const active = (scored || []).filter((r) => r && r.eligibleForSession);
  const keep = active.filter((r) => r.score > 0).sort((a, b) => b.score - a.score || b.signals - a.signals).slice(0, maxKeep);
  const stop = active.filter((r) => r.score < 0).sort((a, b) => a.score - b.score || b.signals - a.signals).slice(0, maxStop);
  const lines = [];
  for (const k of keep) {
    const q = k.example ? ` — e.g. "${k.example}"` : '';
    lines.push(`Keep doing [${k.tag}] (+${k.score.toFixed(1)}, ${k.signals} signals)${q}`);
  }
  for (const s of stop) {
    const q = s.example ? ` — e.g. "${s.example}"` : '';
    lines.push(`Stop doing [${s.tag}] (${s.score.toFixed(1)}, ${s.signals} signals)${q}`);
  }
  return lines.slice(0, 5);
}

// Step 4 + Guardrail 3: Positive scores mute low-risk advisory warnings, NEVER hard security gates.
function shouldMuteAdvisoryWarning({ tag = '', gateId = '', scored = [] } = {}) {
  if (HARD_SECURITY_GATE_RE.test(String(gateId || ''))) return false;
  const rec = (scored || []).find((r) => r && r.tag === tag);
  if (!rec || rec.expired) return false;
  return rec.signals >= 5 && rec.negativeCount === 0 && rec.score >= 3.0;
}

// Step 5: Promotion candidates require >=5 signals over >=2 days and ALWAYS require Igor's approval (`approved: false`).
function findPromotionCandidates(scored = [], { minSignals = 5, minSpanDays = 2 } = {}) {
  return (scored || [])
    .filter((r) => r && !r.expired && r.signals >= minSignals && r.spanDays >= minSpanDays && Math.abs(r.score) >= 3.0)
    .map((r) => ({
      tag: r.tag,
      direction: r.score > 0 ? 'keep' : 'stop',
      score: r.score,
      signals: r.signals,
      spanDays: r.spanDays,
      example: r.example,
      tier: 'draft',
      approved: false,
      command: `kb add --tier draft --tag ${r.tag} "${r.score > 0 ? 'Keep' : 'Avoid'} ${r.tag}: ${r.example || r.tag}"`,
    }));
}

// Step 6: 100-point loop scorecard (exits 0 only at 100).
function computeLoopScorecard(entries = [], options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const explicit = (entries || []).filter((e) => e && e.signalKind !== 'weak' && isCountedHumanFeedback(e));
  const taggedCount = explicit.filter((e) => {
    const existing = Array.isArray(e.behaviorTags) && e.behaviorTags.some((t) => BEHAVIOR_TAG_SET.has(t));
    if (existing) return true;
    return classifyBehaviorTags({
      signal: entrySignalDirection(e),
      context: e.whatWorked || e.whatWentWrong || e.context || '',
      reply: e.ratedTurn && e.ratedTurn.reply ? e.ratedTurn.reply : '',
    }).length > 0;
  }).length;
  const tagCoverage = explicit.length > 0 ? taggedCount / explicit.length : 0;

  const scored = scoreBehaviorTags(entries, { now });
  const sessionLines = formatSessionBehaviorContext(scored);
  const estTokens = Number.isFinite(options.tokensAdded)
    ? options.tokensAdded
    : Math.ceil(sessionLines.join('\n').length / 4);

  // 4-week thumbs-up share trend (recent 14d vs prior 14d).
  const wRecent = explicit.filter((e) => { const t = Date.parse(e.timestamp || ''); return t >= now - 14 * DAY_MS && t <= now; });
  const wPrior = explicit.filter((e) => { const t = Date.parse(e.timestamp || ''); return t >= now - 28 * DAY_MS && t < now - 14 * DAY_MS; });
  const share = (arr) => arr.length ? arr.filter((e) => entrySignalDirection(e) === 'up').length / arr.length : null;
  const recentShare = share(wRecent);
  const priorShare = share(wPrior);
  const shareRising = recentShare !== null && priorShare !== null && recentShare > priorShare;

  const captureRate = Number.isFinite(options.captureRate) ? options.captureRate : (explicit.length > 0 ? 1 : 0);
  const holdoutHitRate = Number.isFinite(options.holdoutHitRate) ? options.holdoutHitRate : null;
  const unapprovedPromotions = Number.isFinite(options.unapprovedPromotions) ? options.unapprovedPromotions : 0;

  const bars = [
    { id: 'explicit-capture', label: 'Explicit thumbs captured (100% within 1 turn)', max: 20, earned: captureRate >= 1 ? 20 : Math.round(captureRate * 20), met: captureRate >= 1 },
    { id: 'behavior-tags', label: 'Signals with behavior tags (>=95%)', max: 15, earned: tagCoverage >= 0.95 ? 15 : Math.round(tagCoverage * 15), met: tagCoverage >= 0.95 },
    { id: 'session-context', label: 'Session context from scores (<=5 lines)', max: 15, earned: sessionLines.length > 0 && sessionLines.length <= 5 ? 15 : 0, met: sessionLines.length > 0 && sessionLines.length <= 5 },
    { id: 'thumbs-up-trend', label: 'Thumbs up share rising (4 weeks)', max: 15, earned: shareRising ? 15 : 0, met: shareRising },
    { id: 'holdout-replay', label: 'Weekly hold-out hit rate (>60%)', max: 15, earned: holdoutHitRate !== null && holdoutHitRate > 0.6 ? 15 : 0, met: holdoutHitRate !== null && holdoutHitRate > 0.6 },
    { id: 'human-promotions', label: 'Promotions approved by Igor (100%)', max: 10, earned: unapprovedPromotions === 0 ? 10 : 0, met: unapprovedPromotions === 0 },
    { id: 'token-budget', label: 'Tokens added per session (<1,500)', max: 10, earned: estTokens < 1500 ? 10 : 0, met: estTokens < 1500 },
  ];
  const score = bars.reduce((sum, b) => sum + b.earned, 0);
  return {
    score,
    maxScore: 100,
    exitCode: score === 100 ? 0 : 1,
    explicitCount: explicit.length,
    tagCoverage: Number((tagCoverage * 100).toFixed(1)),
    sessionLinesCount: sessionLines.length,
    estimatedTokens: estTokens,
    bars,
  };
}

function readFeedbackRows(feedbackDir) {
  if (!feedbackDir) return [];
  const file = path.join(feedbackDir, 'feedback-log.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* ignore torn line */ }
  }
  return rows;
}

function sessionBehaviorLines({ feedbackDir, now, agent, project } = {}) {
  const rows = readFeedbackRows(feedbackDir);
  if (!rows.length) return [];
  const scored = scoreBehaviorTags(rows, { now, agent, project });
  return formatSessionBehaviorContext(scored);
}

module.exports = {
  BEHAVIOR_TAXONOMY,
  BEHAVIOR_TAG_SET,
  classifyBehaviorTags,
  scoreBehaviorTags,
  formatSessionBehaviorContext,
  shouldMuteAdvisoryWarning,
  findPromotionCandidates,
  computeLoopScorecard,
  readFeedbackRows,
  sessionBehaviorLines,
};
