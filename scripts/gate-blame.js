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
const MAX_GATE_ID_CHARS = 120;
const MAX_MESSAGE_CHARS = 240;
const MAX_EXCERPT_CHARS = 200;
const MAX_TAG_CHARS = 80;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_BEHAVIOR_TAGS = 64;
const MAX_REDACT_INPUT_CHARS = 8192;
const REDACT_LOOKAHEAD_CHARS = 256;
const MAX_COMMAND_SCAN_CHARS = 16384;

const SUPPLEMENTAL_SECRET_PATTERN = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g;
const REDACTED_MARKER_RE = /\[redacted(?::[^\]]{1,64})?\]/i;
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]{0,256}(?:\u0007|\u001b\\)|\[[0-?]{0,32}[ -/]{0,8}[@-~]|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const UNCLOSED_PEM_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i;

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function redact(text) {
  if (typeof text !== 'string') return text;
  if (text.length <= MAX_REDACT_INPUT_CHARS) {
    return redactSecrets(text.replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]'));
  }
  // Redact an extended lookahead slice first so secrets spanning MAX_REDACT_INPUT_CHARS are matched in full.
  const windowStr = text.slice(0, MAX_REDACT_INPUT_CHARS + REDACT_LOOKAHEAD_CHARS);
  const redacted = redactSecrets(windowStr.replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]'))
    .replace(UNCLOSED_PEM_RE, '[REDACTED:private_key_block]');
  if (redacted.length <= MAX_REDACT_INPUT_CHARS) return redacted;
  let cut = MAX_REDACT_INPUT_CHARS;
  if (!/\s/.test(redacted[cut]) && !/\s/.test(redacted[cut - 1])) {
    const floor = Math.max(0, MAX_REDACT_INPUT_CHARS - REDACT_LOOKAHEAD_CHARS);
    for (let i = cut - 1; i >= floor; i -= 1) {
      if (/\s/.test(redacted[i])) { cut = i; break; }
    }
  }
  const slice = redacted.slice(0, cut);
  const openBracket = slice.lastIndexOf('[REDACTED');
  if (openBracket !== -1 && slice.indexOf(']', openBracket) === -1) {
    return slice.slice(0, openBracket);
  }
  return slice;
}

function sanitizeLine(text, maxChars) {
  if (typeof text !== 'string') return null;
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  if (start >= text.length) return null;
  const cleaned = redact(start > 0 ? text.slice(start) : text)
    .replaceAll(ANSI_ESCAPE_RE, '')
    .replaceAll(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return maxChars && cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

function toNonNegativeInt(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  if (typeof v === 'string' && !v.trim()) return 0;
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
  if (typeof raw === 'number') return classifyEpochNumber(raw);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      if (/^[+-]?0\d/.test(trimmed)) return null;
      return classifyEpochNumber(Number(trimmed));
    }
    if (!ISO_TIMESTAMP_RE.test(trimmed)) return null;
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
  if (!isRecord(r)) return { raw: null, ms: null };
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
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') return sanitizeLine(raw, MAX_TIMESTAMP_CHARS);
  return null;
}

function tsOf(r) {
  return resolveTimestamp(r).ms;
}

function signalOf(f) {
  const raw = isRecord(f) ? firstNonEmptyString(f.signal, f.feedback, f.thumb) : null;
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

const NEGATABLE_SPANS = [
  ...Object.keys(GATE_BEHAVIOR_TAGS).map((k) => k.split('-')),
  ['prod', 'database'],
  ['production', 'database'],
  ['production', 'db'],
];
const GENERIC_GATE_TOKENS = new Set(['sec', 'gate', 'guard', 'check', 'rule']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const DENY_WARN_DECISIONS = new Set(['deny', 'warn', 'blocked', 'refused']);

function commandOf(e) {
  if (!isRecord(e)) return '';
  return firstNonEmptyString(
    e.command,
    isRecord(e.toolInput) ? e.toolInput.command : null,
    isRecord(e.input) ? e.input.command : null
  ) || '';
}

function splitCommandSegments(cmd) {
  if (typeof cmd !== 'string' || !cmd) return [];
  const bounded = cmd.length > MAX_COMMAND_SCAN_CHARS ? cmd.slice(0, MAX_COMMAND_SCAN_CHARS) : cmd;
  return bounded.split(/(?:&&|\|\||[;&|\n])/).map((s) => s.trim()).filter(Boolean);
}

function segmentsHaveGitPush(segments) {
  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
    if (i >= tokens.length) continue;
    const bin = tokens[i].split('/').pop().toLowerCase();
    if (bin !== 'git') continue;
    i += 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok === '--') break;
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

function segmentsHaveRmRf(segments) {
  for (const seg of segments) {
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

/** Strictly linear-time O(L) scanner for `git ... push` (bounded by MAX_COMMAND_SCAN_CHARS). */
function hasGitPushCommand(cmd) {
  return segmentsHaveGitPush(splitCommandSegments(cmd));
}

/** Strictly linear-time O(L) scanner for recursive+force `rm` (bounded by MAX_COMMAND_SCAN_CHARS). */
function hasRmRfCommand(cmd) {
  return segmentsHaveRmRf(splitCommandSegments(cmd));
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

function negatedTokenIndices(tokens) {
  const negated = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === 'non') {
      let spanLen = 1;
      for (const span of NEGATABLE_SPANS) {
        if (span.length > spanLen && i + span.length < tokens.length && span.every((s, k) => tokens[i + 1 + k] === s)) {
          spanLen = span.length;
        }
      }
      for (let k = 1; k <= spanLen && i + k < tokens.length; k += 1) negated.add(i + k);
    } else if (tokens[i] === 'pre' && i + 1 < tokens.length && (tokens[i + 1] === 'prod' || tokens[i + 1] === 'production')) {
      negated.add(i + 1);
      if (i + 2 < tokens.length && (tokens[i + 2] === 'db' || tokens[i + 2] === 'database')) negated.add(i + 2);
    }
  }
  return negated;
}

function addBoundedTag(tags, raw) {
  if (tags.size >= MAX_BEHAVIOR_TAGS) return;
  const cleaned = sanitizeLine(raw, MAX_TAG_CHARS);
  if (cleaned) tags.add(cleaned.toLowerCase());
}

/** Resolve the behavior tags a gate event is associated with. */
function resolveGateBehaviorTags(event) {
  const tags = new Set();
  if (!isRecord(event)) return [];
  const gateIdFull = typeof event.gateId === 'string'
    ? (sanitizeLine(event.gateId, MAX_GATE_ID_CHARS) || '').toLowerCase()
    : '';
  if (gateIdFull) addBoundedTag(tags, gateIdFull);
  for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
    if (gateIdFull && matchesGateKey(gateIdFull, key)) {
      for (const t of mapped) addBoundedTag(tags, t);
    }
  }
  if (gateIdFull) {
    const gateTokens = gateIdFull.split(/[-_]/);
    const negated = negatedTokenIndices(gateTokens);
    for (let i = 0; i < gateTokens.length; i += 1) {
      if (negated.has(i)) continue;
      const tok = gateTokens[i];
      if (REDACTED_MARKER_RE.test(tok)) continue;
      if (tok.length > 2 && !GENERIC_GATE_TOKENS.has(tok) && tok !== 'non' && tok !== 'pre') addBoundedTag(tags, tok);
    }
  }
  if (typeof event.toolName === 'string' && event.toolName.trim()) {
    addBoundedTag(tags, `tool:${event.toolName.trim()}`);
  }
  const segments = splitCommandSegments(commandOf(event));
  if (segments.length > 0) {
    if (segmentsHaveGitPush(segments)) { addBoundedTag(tags, 'cmd:git-push'); addBoundedTag(tags, 'git'); }
    if (segmentsHaveRmRf(segments)) { addBoundedTag(tags, 'cmd:rm-rf'); addBoundedTag(tags, 'filesystem'); }
  }
  for (const arr of [event.behaviorTags, event.tags]) {
    if (!Array.isArray(arr)) continue;
    for (const t of arr) {
      if (tags.size >= MAX_BEHAVIOR_TAGS) break;
      if (typeof t === 'string' && t.trim()) addBoundedTag(tags, t);
    }
  }
  return [...tags];
}

function feedbackTags(f) {
  const tags = new Set();
  if (!isRecord(f)) return tags;
  const rc = isRecord(f.richContext) ? f.richContext : null;
  const listFields = [f.tags, f.behaviorTags, rc && rc.tags, rc && rc.behaviorTags];
  for (const arr of listFields) {
    if (!Array.isArray(arr)) continue;
    for (const t of arr) {
      if (typeof t === 'string' && t.trim()) tags.add(t.trim().toLowerCase());
    }
  }
  if (rc && typeof rc.domain === 'string' && rc.domain.trim()) tags.add(rc.domain.trim().toLowerCase());
  if (typeof f.domain === 'string' && f.domain.trim()) tags.add(f.domain.trim().toLowerCase());
  return tags;
}

function compareSortEntries(a, b) {
  if (a._sortTs !== b._sortTs) return a._sortTs - b._sortTs;
  return a._idx - b._idx;
}

function hasTaggedMatch(fbTagSet, specificGateTags) {
  for (const t of fbTagSet) {
    if (!t.startsWith('tool:') && !REDACTED_MARKER_RE.test(t) && specificGateTags.has(t)) return true;
  }
  return false;
}

function gateBlame(event, feedback = [], options = {}) {
  if (!isRecord(event) || typeof event.gateId !== 'string' || !event.gateId.trim()) return null;
  const opts = isRecord(options) ? options : {};
  const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs >= 0 ? opts.windowMs : DEFAULT_WINDOW_MS;
  const maxFeedback = Number.isFinite(opts.maxFeedback) && Math.trunc(opts.maxFeedback) >= 1 ? Math.trunc(opts.maxFeedback) : DEFAULT_MAX_FEEDBACK;
  const feedbackList = Array.isArray(feedback) ? feedback : [];
  const evTime = resolveTimestamp(event);
  const eventTs = evTime.ms;
  const eventGateKey = event.gateId.trim().toLowerCase();
  const eventGateClean = sanitizeLine(event.gateId, MAX_GATE_ID_CHARS);
  if (!eventGateClean) return null;
  const allGateTags = resolveGateBehaviorTags(event);
  const specificGateTags = new Set(allGateTags.filter((t) => !t.startsWith('tool:') && !REDACTED_MARKER_RE.test(t)));
  const linked = [];
  for (let idx = 0; idx < feedbackList.length; idx += 1) {
    const f = feedbackList[idx];
    if (!isRecord(f)) continue;
    const signal = signalOf(f);
    if (!signal) continue;
    const fbTime = resolveTimestamp(f);
    const fTs = fbTime.ms;
    if (eventTs !== null) {
      if (fTs === null) continue;
      if (fTs > eventTs || eventTs - fTs > windowMs) continue;
    }
    let strength = null;
    const explicitGateId = typeof f.gateId === 'string' ? f.gateId.trim() : '';
    if (explicitGateId) {
      if (explicitGateId.toLowerCase() === eventGateKey) strength = 'explicit';
    } else if (specificGateTags.size > 0 && hasTaggedMatch(feedbackTags(f), specificGateTags)) {
      strength = 'tagged';
    }
    if (!strength) continue;
    linked.push({ signal, strength, _rawTs: fbTime.raw, _sortTs: fTs ?? -Infinity, _idx: idx, _f: f });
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
  let selected = linked;
  if (linked.length > maxFeedback) {
    const explicit = linked.filter((f) => f.strength === 'explicit');
    const tagged = linked.filter((f) => f.strength === 'tagged');
    const keptExplicit = explicit.slice(-maxFeedback);
    const remaining = maxFeedback - keptExplicit.length;
    const keptTagged = remaining > 0 ? tagged.slice(-remaining) : [];
    selected = [...keptExplicit, ...keptTagged].sort(compareSortEntries);
  }
  // Defer redaction/sanitization to retained entries only (O(maxFeedback * L) instead of O(F * L)).
  const bounded = selected.map(({ signal, strength, _rawTs, _f }) => {
    const fbAgentRaw = firstNonEmptyString(_f.agent, _f.agentId);
    return {
      signal,
      strength,
      timestamp: formatChainTimestamp(_rawTs),
      agent: fbAgentRaw ? sanitizeLine(fbAgentRaw, 80) : null,
      excerpt: typeof _f.excerpt === 'string' ? sanitizeLine(_f.excerpt, MAX_EXCERPT_CHARS) : null,
    };
  });
  const override = isRecord(event.override) ? event.override : null;
  const overridden = Boolean(event.overridden || override);
  const overrideActorRaw = overridden ? firstNonEmptyString(override && override.actor, event.overrideActor) : null;
  const eventAgentRaw = firstNonEmptyString(event.agentId, event.agent);
  return {
    gateId: eventGateClean,
    decision: typeof event.decision === 'string' ? sanitizeLine(event.decision, 40) : null,
    toolName: typeof event.toolName === 'string' ? sanitizeLine(event.toolName, 40) : null,
    agent: eventAgentRaw ? sanitizeLine(eventAgentRaw, 80) : null,
    source: typeof event.source === 'string' ? sanitizeLine(event.source, 80) : null,
    timestamp: formatChainTimestamp(evTime.raw),
    message: typeof event.message === 'string' ? sanitizeLine(event.message, MAX_MESSAGE_CHARS) : null,
    overridden,
    overrideActor: overrideActorRaw ? sanitizeLine(overrideActorRaw, 80) : null,
    behaviorTags: allGateTags,
    feedback: bounded,
    counts: totalCounts,
    strengthCounts,
  };
}

function sanitizeOptionalString(val, maxChars) {
  return typeof val === 'string' ? sanitizeLine(val, maxChars) : null;
}

function renderGateBlame(chain) {
  if (!isRecord(chain)) {
    return 'Gate Blame: no gate event to explain.';
  }
  const gateIdClean = sanitizeOptionalString(chain.gateId, MAX_GATE_ID_CHARS) || 'unknown';
  const decisionClean = sanitizeOptionalString(chain.decision, 40) || 'unknown decision';
  const toolClean = sanitizeOptionalString(chain.toolName, 40);
  const tsClean = typeof chain.timestamp === 'number' && Number.isFinite(chain.timestamp)
    ? String(chain.timestamp)
    : sanitizeOptionalString(chain.timestamp, MAX_TIMESTAMP_CHARS);
  const agentClean = sanitizeOptionalString(chain.agent, 80);
  const sourceClean = sanitizeOptionalString(chain.source, 80);
  const lines = [
    `Gate Blame: ${gateIdClean} → ${decisionClean}` +
      (toolClean ? ` on ${toolClean}` : '') +
      (tsClean ? ` at ${tsClean}` : ''),
    `Agent: ${agentClean || 'unattributed'}${sourceClean ? ` (source: ${sourceClean})` : ''}`,
  ];
  const msg = sanitizeOptionalString(chain.message, MAX_MESSAGE_CHARS);
  if (msg) lines.push(`Why: ${msg}`);
  const items = Array.isArray(chain.feedback) ? chain.feedback.filter((f) => isRecord(f)) : [];
  const hasCountsObj = isRecord(chain.counts);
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
    const hasStrengthObj = isRecord(chain.strengthCounts);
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
    const lastExcerpt = last ? sanitizeOptionalString(last.excerpt, MAX_EXCERPT_CHARS) : null;
    if (lastExcerpt) {
      const sigClean = sanitizeOptionalString(last.signal, 16) || 'signal';
      lines.push(`Latest signal (${sigClean}): "${lastExcerpt}"`);
    }
  }
  const ovActorClean = sanitizeOptionalString(chain.overrideActor, 80);
  lines.push(chain.overridden
    ? `Override: overridden by ${ovActorClean || 'an unattributed actor'} — count it as a possible false positive.`
    : 'Override: none recorded.');
  lines.push('Next step: thumbs-down this explanation if the gate was wrong; the signal tunes the gate, positives never relax safety gates.');
  return lines.slice(0, 8).join('\n');
}

/** Select the newest deny/warn event and earliest matching override in O(E) time / O(1) space,
 * then delegate feedback linking to gateBlame. */
function latestGateBlame(events = [], feedback = [], gateId = null, options = {}) {
  const opts = isRecord(options) ? options : {};
  const eventList = Array.isArray(events) ? events : [];
  const targetGateLower = typeof gateId === 'string' && gateId.trim() ? gateId.trim().toLowerCase() : null;
  const overrideWindowMs = Number.isFinite(opts.overrideWindowMs) && opts.overrideWindowMs >= 0
    ? opts.overrideWindowMs
    : DEFAULT_OVERRIDE_WINDOW_MS;

  let candidate = null;
  let candidateIdx = -1;
  let candidateTs = null;
  let candidateSortTs = -Infinity;
  for (let idx = 0; idx < eventList.length; idx += 1) {
    const e = eventList[idx];
    if (!isRecord(e) || typeof e.gateId !== 'string' || !e.gateId.trim() || typeof e.decision !== 'string') continue;
    const dec = e.decision.trim().toLowerCase();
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

  let matchedOverride = null;
  let matchedOverrideTs = Infinity;
  let matchedOverrideIdx = Infinity;
  if (candidateTs !== null) {
    for (let idx = 0; idx < eventList.length; idx += 1) {
      const e = eventList[idx];
      if (!isRecord(e) || typeof e.gateId !== 'string' || !e.gateId.trim() || typeof e.decision !== 'string') continue;
      if (e.decision.trim().toLowerCase() !== 'override') continue;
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

  const matchedOverrideObj = matchedOverride && isRecord(matchedOverride.override) ? matchedOverride.override : {};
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
