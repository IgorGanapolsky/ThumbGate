#!/usr/bin/env node
'use strict';
/**
 * Gate Blame v0 — causal history for a gate decision.
 * Pattern adapted (not copied) from Delta's public "Agent Blame" idea
 * (delta.dev, read 2026-12-21). Pure functions over already-logged records.
 * Identity is never invented: unknown agent/human stays null.
 * Redaction reuses the canonical scripts/secret-redaction.js helper.
 */
const { redactSecrets } = require('./secret-redaction');

const DEFAULT_WINDOW_MS = 30 * 24 * 3600 * 1000;
const DEFAULT_OVERRIDE_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_MAX_FEEDBACK = 50;
const MAX_MESSAGE_CHARS = 240;
const MAX_EXCERPT_CHARS = 200;
const MAX_TAG_CHARS = 80;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_BEHAVIOR_TAGS = 64;
const MAX_REDACT_INPUT_CHARS = 8192;
const SUPPLEMENTAL_SECRET_PATTERN = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g;

function redact(text) {
  if (typeof text !== 'string') return text;
  const bounded = text.length > MAX_REDACT_INPUT_CHARS ? text.slice(0, MAX_REDACT_INPUT_CHARS) : text;
  return redactSecrets(bounded).replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]');
}

function sanitizeLine(text, maxChars) {
  if (typeof text !== 'string') return null;
  const cleaned = redact(text).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return maxChars && cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

function toNonNegativeInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** Shared strict classifier for epoch numbers (10-digit seconds or 13-14 digit ms up to 1e14). */
function classifyEpochNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n >= 1e9 && n < 1e10) return Math.trunc(n * 1000);
  if (n >= 1e12 && n < 1e14) return Math.trunc(n);
  return null;
}

function parseTimestampValue(raw) {
  if (typeof raw === 'number') {
    return classifyEpochNumber(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    // Pure numeric strings (optional decimal, no leading zeros unless "0") use the exact same numeric classifier.
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      if (/^[+-]?0\d/.test(trimmed)) return null;
      return classifyEpochNumber(Number(trimmed));
    }
    const t = Date.parse(trimmed);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function isUsableTimestampValue(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim().length > 0;
  return false;
}

/** Walk timestamp -> ts -> createdAt, preferring the first parseable field; else first usable raw value. */
function resolveTimestamp(r) {
  if (!r || typeof r !== 'object') return { raw: null, ms: null };
  const candidates = [r.timestamp, r.ts, r.createdAt];
  let firstRaw = null;
  for (const val of candidates) {
    if (!isUsableTimestampValue(val)) continue;
    if (firstRaw === null) firstRaw = val;
    const ms = parseTimestampValue(val);
    if (ms !== null) return { raw: val, ms };
  }
  return { raw: firstRaw, ms: null };
}

function formatChainTimestamp(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') return sanitizeLine(raw, MAX_TIMESTAMP_CHARS);
  return null;
}

function tsOf(r) {
  return resolveTimestamp(r).ms;
}

function signalOf(f) {
  const raw = f && typeof f === 'object' ? firstNonEmptyString(f.signal, f.feedback, f.thumb) : null;
  const s = raw ? raw.trim().toLowerCase() : '';
  if (['up', 'positive', 'thumbs_up', 'thumbs-up', '👍'].includes(s)) return 'up';
  if (['down', 'negative', 'thumbs_down', 'thumbs-down', '👎'].includes(s)) return 'down';
  return null;
}

/** Known gate -> behavior/domain tags written by existing capture paths.
 * kiro-thumbs-loop writes tool:<name>, cmd:git-push, cmd:rm-rf, reply:*;
 * feedback-loop writes domain tags (security, git, filesystem, ...) and no
 * top-level gateId. Matching feedback against the gateId alone drops it. */
const GATE_BEHAVIOR_TAGS = {
  'tg-sec-persistence': ['security', 'persistence', 'daemon', 'launchagent'],
  'tg-sec-agent-self-unblock': ['security', 'override', 'self-unblock'],
  'secret-exfiltration': ['security', 'secrets', 'secret', 'exfiltration'],
  'force-push': ['git', 'cmd:git-push', 'force-push'],
  'rm-rf': ['filesystem', 'cmd:rm-rf', 'deletion'],
  'prod-db': ['database', 'prod', 'production'],
};

const GENERIC_GATE_TOKENS = new Set(['tg', 'sec', 'gate', 'guard', 'check', 'rule']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const DENY_WARN_DECISIONS = new Set(['deny', 'warn', 'blocked', 'refused']);

function commandOf(e) {
  if (!e || typeof e !== 'object') return '';
  return firstNonEmptyString(
    e.command,
    e.toolInput && e.toolInput.command,
    e.input && e.input.command
  ) || '';
}

function splitCommandSegments(cmd) {
  return String(cmd || '').split(/(?:&&|\|\||[;|\n])/).map((s) => s.trim()).filter(Boolean);
}

/** Strictly linear-time O(L) scanner for `git ... push` (eliminates regex backtracking ReDoS). */
function hasGitPushCommand(cmd) {
  for (const seg of splitCommandSegments(cmd)) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
    if (i >= tokens.length) continue;
    const bin = tokens[i].split('/').pop().toLowerCase();
    if (bin !== 'git') continue;
    i += 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (!tok.startsWith('-')) {
        if (tok.toLowerCase() === 'push') return true;
        break;
      }
      if (GIT_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
        i += 2;
      } else {
        i += 1;
      }
    }
  }
  return false;
}

/** Strictly linear-time O(L) scanner for recursive+force `rm` (`rm -rf`, `rm -fr`, `rm -r -f`, `--recursive --force`). */
function hasRmRfCommand(cmd) {
  for (const seg of splitCommandSegments(cmd)) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
    if (i >= tokens.length) continue;
    const bin = tokens[i].split('/').pop().toLowerCase();
    if (bin !== 'rm') continue;
    let recursive = false;
    let force = false;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const tok = tokens[j];
      if (tok === '--') break;
      if (!tok.startsWith('-') || tok === '-') continue;
      if (tok === '--recursive') recursive = true;
      else if (tok === '--force') force = true;
      else if (!tok.startsWith('--')) {
        const flags = tok.slice(1);
        if (flags.includes('r') || flags.includes('R')) recursive = true;
        if (flags.includes('f')) force = true;
      }
    }
    if (recursive && force) return true;
  }
  return false;
}

function matchesGateKey(gateId, key) {
  const normGate = gateId.replace(/_/g, '-');
  const normKey = key.replace(/_/g, '-');
  if (normGate === normKey) return true;
  let searchFrom = 0;
  while (searchFrom <= normGate.length - normKey.length) {
    const idx = normGate.indexOf(normKey, searchFrom);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || normGate[idx - 1] === '-';
    const afterIdx = idx + normKey.length;
    const afterOk = afterIdx === normGate.length || normGate[afterIdx] === '-';
    if (beforeOk && afterOk) {
      const prefix = normGate.slice(0, idx);
      const negatedByNon = /(?:^|-)non-$/.test(prefix);
      const negatedByPreProd = normKey === 'prod-db' && /(?:^|-)pre-$/.test(prefix);
      if (!negatedByNon && !negatedByPreProd) return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

function addBoundedTag(tags, raw) {
  if (tags.size >= MAX_BEHAVIOR_TAGS) return;
  const cleaned = sanitizeLine(raw, MAX_TAG_CHARS);
  if (cleaned) tags.add(cleaned.toLowerCase());
}

/** Resolve the behavior tags a gate event is associated with. */
function resolveGateBehaviorTags(event) {
  const tags = new Set();
  if (!event || typeof event !== 'object') return [];
  const gateId = typeof event.gateId === 'string'
    ? (sanitizeLine(event.gateId, MAX_TAG_CHARS) || '').toLowerCase()
    : '';
  if (gateId) tags.add(gateId);
  for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
    if (gateId && matchesGateKey(gateId, key)) {
      for (const t of mapped) addBoundedTag(tags, t);
    }
  }
  // Domain tokens from the gate id itself (tg-sec-persistence -> persistence), skipping generic prefixes,
  // redacted placeholders, and negated environment tokens (`non-*`, `pre-prod`/`pre-production`).
  if (gateId) {
    const gateTokens = gateId.split(/[-_]/);
    for (let i = 0; i < gateTokens.length; i += 1) {
      const tok = gateTokens[i];
      const prev = i > 0 ? gateTokens[i - 1] : '';
      if (prev === 'non' || (prev === 'pre' && (tok === 'prod' || tok === 'production'))) continue;
      if (tok.includes('[redacted]')) continue;
      if (tok.length > 2 && !GENERIC_GATE_TOKENS.has(tok) && tok !== 'non' && tok !== 'pre') addBoundedTag(tags, tok);
    }
  }
  if (typeof event.toolName === 'string' && event.toolName.trim()) {
    addBoundedTag(tags, `tool:${event.toolName.trim()}`);
  }
  const cmd = commandOf(event);
  if (hasGitPushCommand(cmd)) { addBoundedTag(tags, 'cmd:git-push'); addBoundedTag(tags, 'git'); }
  if (hasRmRfCommand(cmd)) { addBoundedTag(tags, 'cmd:rm-rf'); addBoundedTag(tags, 'filesystem'); }
  for (const t of [].concat(event.behaviorTags || [], event.tags || [])) {
    if (typeof t === 'string' && t.trim()) addBoundedTag(tags, t);
  }
  return [...tags];
}

function feedbackTags(f) {
  const tags = new Set();
  if (!f || typeof f !== 'object') return tags;
  const listFields = [
    f.tags,
    f.behaviorTags,
    f.richContext && f.richContext.tags,
    f.richContext && f.richContext.behaviorTags,
  ];
  for (const arr of listFields) {
    if (!Array.isArray(arr)) continue;
    for (const t of arr) {
      if (typeof t === 'string' && t.trim()) tags.add(t.trim().toLowerCase());
    }
  }
  const domain = f.richContext && f.richContext.domain;
  if (typeof domain === 'string' && domain.trim()) tags.add(domain.trim().toLowerCase());
  if (typeof f.domain === 'string' && f.domain.trim()) tags.add(f.domain.trim().toLowerCase());
  return tags;
}

function compareSortEntries(a, b) {
  if (a._sortTs !== b._sortTs) return a._sortTs - b._sortTs;
  return a._idx - b._idx;
}

function gateBlame(event, feedback = [], options = {}) {
  if (!event || typeof event !== 'object' || typeof event.gateId !== 'string' || !event.gateId.trim()) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs >= 0 ? opts.windowMs : DEFAULT_WINDOW_MS;
  const maxFeedback = Number.isFinite(opts.maxFeedback) && Math.trunc(opts.maxFeedback) >= 1 ? Math.trunc(opts.maxFeedback) : DEFAULT_MAX_FEEDBACK;
  const feedbackList = Array.isArray(feedback) ? feedback : [];
  const evTime = resolveTimestamp(event);
  const eventTs = evTime.ms;
  // Canonical comparison key (matches latestGateBlame): trimmed lowercase raw gateId.
  // Output field chain.gateId is sanitized/truncated separately so >120-char or secret-bearing IDs stay consistent.
  const eventGateKey = event.gateId.trim().toLowerCase();
  const eventGateClean = sanitizeLine(event.gateId, 120);
  if (!eventGateClean) return null;
  const allGateTags = resolveGateBehaviorTags(event);
  // Exclude coarse `tool:*` tags and redacted placeholder tokens from standalone `'tagged'` matching.
  const specificGateTags = new Set(allGateTags.filter((t) => !t.startsWith('tool:') && !t.includes('[redacted]')));
  const linked = [];
  for (let idx = 0; idx < feedbackList.length; idx += 1) {
    const f = feedbackList[idx];
    if (!f || typeof f !== 'object') continue;
    const signal = signalOf(f);
    if (!signal) continue;
    const fbTime = resolveTimestamp(f);
    const fTs = fbTime.ms;
    if (eventTs !== null) {
      if (fTs === null) continue; // fail closed on untimestamped feedback when event has a timestamp
      if (fTs > eventTs || eventTs - fTs > windowMs) continue;
    }
    let strength = null;
    const explicitGateId = typeof f.gateId === 'string' ? f.gateId.trim() : '';
    if (explicitGateId) {
      if (explicitGateId.toLowerCase() === eventGateKey) strength = 'explicit';
    } else if ([...feedbackTags(f)].some((t) => !t.startsWith('tool:') && !t.includes('[redacted]') && specificGateTags.has(t))) {
      strength = 'tagged';
    }
    if (!strength) continue;
    const fbAgentRaw = firstNonEmptyString(f.agent, f.agentId);
    linked.push({
      signal,
      strength,
      timestamp: formatChainTimestamp(fbTime.raw),
      _sortTs: fTs ?? -Infinity,
      _idx: idx,
      agent: fbAgentRaw ? sanitizeLine(fbAgentRaw, 80) : null,
      // Redact BEFORE truncating so a secret straddling the cut cannot leak.
      excerpt: typeof f.excerpt === 'string' ? sanitizeLine(f.excerpt, MAX_EXCERPT_CHARS) : null,
    });
  }
  linked.sort(compareSortEntries);
  const totalCounts = {
    up: linked.filter((f) => f.signal === 'up').length,
    down: linked.filter((f) => f.signal === 'down').length,
  };
  const strengthCounts = {
    explicit: linked.filter((f) => f.strength === 'explicit').length,
    tagged: linked.filter((f) => f.strength === 'tagged').length,
  };
  // Prioritize higher-confidence 'explicit' entries ahead of 'tagged' when capping to maxFeedback,
  // then restore chronological + original input order via compareSortEntries (_idx tie-breaker).
  let selected = linked;
  if (linked.length > maxFeedback) {
    const explicit = linked.filter((f) => f.strength === 'explicit');
    const tagged = linked.filter((f) => f.strength === 'tagged');
    const keptExplicit = explicit.slice(-maxFeedback);
    const remaining = maxFeedback - keptExplicit.length;
    const keptTagged = remaining > 0 ? tagged.slice(-remaining) : [];
    selected = [...keptExplicit, ...keptTagged].sort(compareSortEntries);
  }
  const bounded = selected.map(({ _sortTs, _idx, ...item }) => item);
  const override = event.override && typeof event.override === 'object' ? event.override : null;
  const overrideActorRaw = firstNonEmptyString(override && override.actor, event.overrideActor);
  const eventAgentRaw = firstNonEmptyString(event.agentId, event.agent);
  return {
    gateId: eventGateClean,
    decision: typeof event.decision === 'string' ? sanitizeLine(event.decision, 40) : null,
    toolName: typeof event.toolName === 'string' ? sanitizeLine(event.toolName, 40) : null,
    agent: eventAgentRaw ? sanitizeLine(eventAgentRaw, 80) : null,
    source: typeof event.source === 'string' ? sanitizeLine(event.source, 80) : null,
    timestamp: formatChainTimestamp(evTime.raw),
    message: typeof event.message === 'string' ? sanitizeLine(event.message, MAX_MESSAGE_CHARS) : null,
    overridden: Boolean(event.overridden || override),
    overrideActor: overrideActorRaw ? sanitizeLine(overrideActorRaw, 80) : null,
    behaviorTags: allGateTags,
    feedback: bounded,
    counts: totalCounts,
    strengthCounts,
  };
}

function renderGateBlame(chain) {
  if (!chain || typeof chain !== 'object' || Array.isArray(chain)) {
    return 'Gate Blame: no gate event to explain.';
  }
  const gateIdClean = sanitizeLine(String(chain.gateId || ''), 80) || 'unknown';
  const decisionClean = sanitizeLine(String(chain.decision || 'unknown decision'), 40) || 'unknown decision';
  const toolClean = chain.toolName ? sanitizeLine(String(chain.toolName), 40) : null;
  const tsClean = chain.timestamp !== undefined && chain.timestamp !== null ? sanitizeLine(String(chain.timestamp), MAX_TIMESTAMP_CHARS) : null;
  const agentClean = chain.agent ? sanitizeLine(String(chain.agent), 80) : null;
  const sourceClean = chain.source ? sanitizeLine(String(chain.source), 80) : null;
  const lines = [
    `Gate Blame: ${gateIdClean} → ${decisionClean}` +
      (toolClean ? ` on ${toolClean}` : '') +
      (tsClean ? ` at ${tsClean}` : ''),
    `Agent: ${agentClean || 'unattributed'}${sourceClean ? ` (source: ${sourceClean})` : ''}`,
  ];
  const msg = typeof chain.message === 'string' ? sanitizeLine(chain.message, MAX_MESSAGE_CHARS) : null;
  if (msg) lines.push(`Why: ${msg}`);
  const items = Array.isArray(chain.feedback) ? chain.feedback.filter((f) => f && typeof f === 'object') : [];
  const hasCountsObj = chain.counts && typeof chain.counts === 'object' && !Array.isArray(chain.counts);
  const downCount = hasCountsObj
    ? toNonNegativeInt(chain.counts.down)
    : items.filter((f) => signalOf(f) === 'down').length;
  const upCount = hasCountsObj
    ? toNonNegativeInt(chain.counts.up)
    : items.filter((f) => signalOf(f) === 'up').length;
  const totalLinked = downCount + upCount;
  if (items.length === 0 && totalLinked === 0) {
    lines.push('Feedback history: none linked — this gate has no recorded thumbs behind it yet.');
  } else {
    const hasStrengthObj = chain.strengthCounts && typeof chain.strengthCounts === 'object' && !Array.isArray(chain.strengthCounts);
    const expCount = hasStrengthObj
      ? toNonNegativeInt(chain.strengthCounts.explicit)
      : items.filter((f) => f.strength === 'explicit').length;
    const tagCount = hasStrengthObj
      ? toNonNegativeInt(chain.strengthCounts.tagged)
      : items.filter((f) => f.strength === 'tagged').length;
    const parts = [];
    if (expCount > 0) parts.push(`${expCount} explicit`);
    if (tagCount > 0) parts.push(`${tagCount} tagged`);
    const truncNote = totalLinked > items.length ? `, showing ${items.length} of ${totalLinked}` : '';
    lines.push(`Feedback history: ${downCount} thumbs-down, ${upCount} thumbs-up linked (${parts.join(', ') || 'linked'}${truncNote}).`);
    const last = items[items.length - 1];
    const lastExcerpt = last && typeof last.excerpt === 'string' ? sanitizeLine(last.excerpt, MAX_EXCERPT_CHARS) : null;
    if (lastExcerpt) {
      const sigClean = sanitizeLine(String(last.signal || 'signal'), 16) || 'signal';
      lines.push(`Latest signal (${sigClean}): "${lastExcerpt}"`);
    }
  }
  const ovActorClean = chain.overrideActor ? sanitizeLine(String(chain.overrideActor), 80) : null;
  lines.push(chain.overridden
    ? `Override: overridden by ${ovActorClean || 'an unattributed actor'} — count it as a possible false positive.`
    : 'Override: none recorded.');
  lines.push('Next step: thumbs-down this explanation if the gate was wrong; the signal tunes the gate, positives never relax safety gates.');
  return lines.slice(0, 8).join('\n');
}

/** Blame the most recent deny/warn in O(E) time and O(1) auxiliary space.
 * Override records (decision:'override', written by scripts/override-audit.js,
 * actor defaults to 'agent') are NOT deny/warn candidates; the earliest later
 * override for the same gate within overrideWindowMs (and same sessionId when
 * both carry one) annotates the denial it overrode. */
function latestGateBlame(events = [], feedback = [], gateId = null, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const eventList = Array.isArray(events) ? events : [];
  const targetGateLower = typeof gateId === 'string' && gateId.trim() ? gateId.trim().toLowerCase() : null;
  const overrideWindowMs = Number.isFinite(opts.overrideWindowMs) && opts.overrideWindowMs >= 0
    ? opts.overrideWindowMs
    : DEFAULT_OVERRIDE_WINDOW_MS;

  // Pass 1 (O(E) time, O(1) space): select newest deny/warn/blocked/refused candidate
  // (missing timestamps sort as -Infinity; ties prefer later array index).
  let candidate = null;
  let candidateIdx = -1;
  let candidateTs = null;
  let candidateSortTs = -Infinity;
  for (let idx = 0; idx < eventList.length; idx += 1) {
    const e = eventList[idx];
    if (!e || typeof e !== 'object' || typeof e.gateId !== 'string' || !e.gateId.trim()) continue;
    const dec = String(e.decision || '').trim().toLowerCase();
    if (!DENY_WARN_DECISIONS.has(dec)) continue;
    if (targetGateLower && e.gateId.trim().toLowerCase() !== targetGateLower) continue;
    const ts = tsOf(e);
    const sortTs = ts === null ? -Infinity : ts;
    if (candidate === null || sortTs > candidateSortTs || (sortTs === candidateSortTs && idx > candidateIdx)) {
      candidate = e;
      candidateIdx = idx;
      candidateTs = ts;
      candidateSortTs = sortTs;
    }
  }
  if (!candidate) return null;

  const candidateGateLower = candidate.gateId.trim().toLowerCase();
  const candidateSessionRaw = firstNonEmptyString(candidate.sessionId, candidate.session_id);
  const candidateSession = candidateSessionRaw ? candidateSessionRaw.trim() : null;

  // Pass 2 (O(E) time, O(1) space): find earliest subsequent matching override within overrideWindowMs.
  let matchedOverride = null;
  let matchedOverrideTs = Infinity;
  let matchedOverrideIdx = Infinity;
  if (candidateTs !== null) {
    for (let idx = 0; idx < eventList.length; idx += 1) {
      const e = eventList[idx];
      if (!e || typeof e !== 'object' || typeof e.gateId !== 'string' || !e.gateId.trim()) continue;
      if (String(e.decision || '').trim().toLowerCase() !== 'override') continue;
      if (e.gateId.trim().toLowerCase() !== candidateGateLower) continue;
      const ts = tsOf(e);
      if (ts === null || ts < candidateTs || ts - candidateTs > overrideWindowMs) continue;
      if (ts === candidateTs && idx <= candidateIdx) continue;
      const ovSessionRaw = firstNonEmptyString(e.sessionId, e.session_id);
      const ovSession = ovSessionRaw ? ovSessionRaw.trim() : null;
      if (candidateSession && ovSession && candidateSession !== ovSession) continue;
      if (ts < matchedOverrideTs || (ts === matchedOverrideTs && idx < matchedOverrideIdx)) {
        matchedOverride = e;
        matchedOverrideTs = ts;
        matchedOverrideIdx = idx;
      }
    }
  }

  const matchedOverrideObj = matchedOverride && matchedOverride.override && typeof matchedOverride.override === 'object'
    ? matchedOverride.override
    : {};
  const resolvedOverrideActor = matchedOverride
    ? firstNonEmptyString(matchedOverrideObj.actor, matchedOverride.actor, matchedOverride.overrideActor)
    : null;
  const event = matchedOverride
    ? {
        ...candidate,
        overridden: true,
        overrideActor: undefined,
        override: { ...matchedOverrideObj, actor: resolvedOverrideActor },
      }
    : candidate;
  return gateBlame(event, feedback, opts);
}

module.exports = {
  gateBlame,
  renderGateBlame,
  latestGateBlame,
  redact,
  resolveGateBehaviorTags,
  tsOf,
  feedbackTags,
  hasGitPushCommand,
  hasRmRfCommand,
};
