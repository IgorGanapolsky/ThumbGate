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
const MAX_INPUT_TAGS_SCAN = 256;
const MAX_REDACT_INPUT_CHARS = 8192;
const MAX_PREFIX_SKIP_CHARS = 16384;
const MAX_COMMAND_SCAN_CHARS = 16384;
const MAX_SHORT_ENUM_CHARS = 64;

const SUPPLEMENTAL_SECRET_PATTERN = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g;
const REDACTED_MARKER_RE = /\[redacted(?::[^\]]{1,64})?\]/gi;
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]{0,256}(?:\u0007|\u001b\\)|\[[0-?]{0,32}[ -/]{0,8}[@-~]|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const UNCLOSED_PEM_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*$/;
const TRAILING_PARTIAL_SECRET_RE = /(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]*|whsec_[A-Za-z0-9+/=_-]*|gh[psour]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]*|xox[abprs]-[A-Za-z0-9-]*|AIza[0-9A-Za-z_-]*|(?:AKIA|ASIA)[0-9A-Z]*|eyJ[A-Za-z0-9._-]*)$/;
const ISO_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:?\d{2}))?$/i;

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function hasRedactedMarker(str) {
  REDACTED_MARKER_RE.lastIndex = 0;
  return REDACTED_MARKER_RE.test(str);
}

function stripRedactedMarkers(str) {
  REDACTED_MARKER_RE.lastIndex = 0;
  return str.replace(REDACTED_MARKER_RE, '');
}

function trimIncompleteRedactedMarker(str) {
  const open = str.lastIndexOf('[');
  if (open === -1 || str.indexOf(']', open) !== -1) return str;
  const tail = str.slice(open).toUpperCase();
  if ('[REDACTED'.startsWith(tail) || tail.startsWith('[REDACTED')) {
    return str.slice(0, open).trimEnd();
  }
  return str;
}

function applySecretRedactors(str, stripTrailingPartial) {
  let out = redactSecrets(str.replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]'))
    .replace(UNCLOSED_PEM_RE, '[REDACTED:private_key_block]');
  if (stripTrailingPartial) {
    out = out.replace(TRAILING_PARTIAL_SECRET_RE, '[REDACTED]');
  }
  return out;
}

function redact(text) {
  if (typeof text !== 'string') return text;
  if (text.length <= MAX_REDACT_INPUT_CHARS) {
    return applySecretRedactors(text, false);
  }
  // Cut at the last whitespace <= MAX_REDACT_INPUT_CHARS so no token in the retained prefix is severed.
  let rawCut = MAX_REDACT_INPUT_CHARS;
  let splitUnbroken = false;
  if (!/\s/.test(text[rawCut]) && !/\s/.test(text[rawCut - 1])) {
    let wsIdx = -1;
    for (let i = rawCut - 1; i >= 0; i -= 1) {
      if (/\s/.test(text[i])) { wsIdx = i; break; }
    }
    if (wsIdx >= 0) rawCut = wsIdx;
    else splitUnbroken = true;
  }
  const redacted = applySecretRedactors(text.slice(0, rawCut), splitUnbroken);
  if (redacted.length <= MAX_REDACT_INPUT_CHARS) return redacted;
  return trimIncompleteRedactedMarker(redacted.slice(0, MAX_REDACT_INPUT_CHARS));
}

function stripLeadingNoiseBounded(text) {
  const scanLimit = Math.min(text.length, MAX_PREFIX_SKIP_CHARS);
  let i = 0;
  while (i < scanLimit) {
    const code = text.charCodeAt(i);
    if (code === 0x1B) {
      ANSI_ESCAPE_RE.lastIndex = i;
      const m = ANSI_ESCAPE_RE.exec(text);
      if (m && m.index === i) { i += m[0].length; continue; }
      i += 1;
      continue;
    }
    if (/\s/.test(text[i]) || (code <= 0x1F) || (code >= 0x7F && code <= 0x9F)) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= text.length || (i >= scanLimit && scanLimit === MAX_PREFIX_SKIP_CHARS)) return '';
  return i > 0 ? text.slice(i) : text;
}

function sanitizeLine(text, maxChars) {
  if (typeof text !== 'string') return null;
  const trimmedPrefix = stripLeadingNoiseBounded(text);
  if (!trimmedPrefix) return null;
  const cleaned = redact(trimmedPrefix)
    .replaceAll(ANSI_ESCAPE_RE, '')
    .replaceAll(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (maxChars && cleaned.length > maxChars) {
    const sliced = trimIncompleteRedactedMarker(cleaned.slice(0, maxChars).trimEnd());
    return sliced || null;
  }
  return cleaned;
}

/** Canonical match key for gateId: strips ANSI/control chars and collapses whitespace without 120-char cut. */
function canonicalGateKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmedPrefix = stripLeadingNoiseBounded(raw);
  if (!trimmedPrefix) return null;
  const bounded = trimmedPrefix.length > MAX_REDACT_INPUT_CHARS
    ? trimmedPrefix.slice(0, MAX_REDACT_INPUT_CHARS)
    : trimmedPrefix;
  const clean = bounded
    .replaceAll(ANSI_ESCAPE_RE, '')
    .replaceAll(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return clean || null;
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

function toNonNegativeInt(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  if (typeof v === 'string' && (v.length > MAX_SHORT_ENUM_CHARS || !v.trim())) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function classifyEpochNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n >= 1e9 && n < 1e10) return Math.trunc(n * 1000);
  if (n >= 1e12 && n < 1e14) return Math.trunc(n);
  return null;
}

function parseTimestampValue(raw) {
  if (typeof raw === 'number') return classifyEpochNumber(raw);
  if (typeof raw === 'string') {
    if (raw.length > MAX_TIMESTAMP_CHARS * 2) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      if (/^[+-]?0\d/.test(trimmed)) return null;
      return classifyEpochNumber(Number(trimmed));
    }
    const iso = ISO_TIMESTAMP_RE.exec(trimmed);
    if (!iso) return null;
    let normalized = iso[1];
    if (iso[2]) {
      let tz = iso[3].toUpperCase();
      if (tz !== 'Z' && !tz.includes(':')) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      normalized = `${iso[1]}T${iso[2]}${tz}`;
    }
    const t = Date.parse(normalized);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function isUsableTimestampValue(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim().length > 0;
  return false;
}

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
  if (!raw || raw.length > MAX_SHORT_ENUM_CHARS) return null;
  const s = raw.trim().toLowerCase();
  if (['up', 'positive', 'thumbs_up', 'thumbs-up', '👍'].includes(s)) return 'up';
  if (['down', 'negative', 'thumbs_down', 'thumbs-down', '👎'].includes(s)) return 'down';
  return null;
}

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
    if (tokens[i].split('/').pop().toLowerCase() !== 'git') continue;
    i += 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok === '--') break;
      if (!tok.startsWith('-')) {
        if (tok.toLowerCase() === 'push') return true;
        break;
      }
      i += (GIT_VALUE_FLAGS.has(tok) && i + 1 < tokens.length) ? 2 : 1;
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
    if (tokens[i].split('/').pop().toLowerCase() !== 'rm') continue;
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

function hasGitPushCommand(cmd) {
  return segmentsHaveGitPush(splitCommandSegments(cmd));
}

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
  if (cleaned && !hasRedactedMarker(cleaned)) tags.add(cleaned.toLowerCase());
}

function resolveGateBehaviorTags(event) {
  const tags = new Set();
  if (!isRecord(event)) return [];
  const gateIdFull = typeof event.gateId === 'string'
    ? (sanitizeLine(event.gateId, MAX_GATE_ID_CHARS) || '').toLowerCase()
    : '';
  // Strip canonical [REDACTED:<id>] and [REDACTED] markers BEFORE key/token splitting so snake_case IDs never leak shards.
  const gateIdUnredacted = gateIdFull ? stripRedactedMarkers(gateIdFull) : '';
  if (gateIdFull && !hasRedactedMarker(gateIdFull)) addBoundedTag(tags, gateIdFull);
  for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
    if (gateIdUnredacted && matchesGateKey(gateIdUnredacted, key)) {
      for (const t of mapped) addBoundedTag(tags, t);
    }
  }
  if (gateIdUnredacted) {
    const gateTokens = gateIdUnredacted.split(/[-_]/);
    const negated = negatedTokenIndices(gateTokens);
    for (let i = 0; i < gateTokens.length; i += 1) {
      if (negated.has(i)) continue;
      const tok = gateTokens[i];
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
    const limit = Math.min(arr.length, MAX_INPUT_TAGS_SCAN);
    for (let i = 0; i < limit && tags.size < MAX_BEHAVIOR_TAGS; i += 1) {
      const t = arr[i];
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
    const limit = Math.min(arr.length, MAX_INPUT_TAGS_SCAN);
    for (let i = 0; i < limit && tags.size < MAX_BEHAVIOR_TAGS; i += 1) {
      const t = arr[i];
      if (typeof t === 'string' && t.length <= MAX_TAG_CHARS * 2 && t.trim()) tags.add(t.trim().toLowerCase());
    }
  }
  if (tags.size < MAX_BEHAVIOR_TAGS && rc && typeof rc.domain === 'string' && rc.domain.length <= MAX_TAG_CHARS * 2 && rc.domain.trim()) {
    tags.add(rc.domain.trim().toLowerCase());
  }
  if (tags.size < MAX_BEHAVIOR_TAGS && typeof f.domain === 'string' && f.domain.length <= MAX_TAG_CHARS * 2 && f.domain.trim()) {
    tags.add(f.domain.trim().toLowerCase());
  }
  return tags;
}

function compareSortEntries(a, b) {
  if (a._sortTs !== b._sortTs) return a._sortTs - b._sortTs;
  return a._idx - b._idx;
}

function hasTaggedMatch(fbTagSet, specificGateTags) {
  for (const t of fbTagSet) {
    if (!t.startsWith('tool:') && !hasRedactedMarker(t) && specificGateTags.has(t)) return true;
  }
  return false;
}

function gateBlame(event, feedback = [], options = {}) {
  if (!isRecord(event)) return null;
  const eventGateKey = canonicalGateKey(event.gateId);
  const eventGateClean = sanitizeLine(event.gateId, MAX_GATE_ID_CHARS);
  if (!eventGateKey || !eventGateClean) return null;
  const opts = isRecord(options) ? options : {};
  const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs >= 0 ? opts.windowMs : DEFAULT_WINDOW_MS;
  const maxFeedback = Number.isFinite(opts.maxFeedback) && Math.trunc(opts.maxFeedback) >= 1 ? Math.trunc(opts.maxFeedback) : DEFAULT_MAX_FEEDBACK;
  const feedbackList = Array.isArray(feedback) ? feedback : [];
  const evTime = resolveTimestamp(event);
  const eventTs = evTime.ms;
  const allGateTags = resolveGateBehaviorTags(event);
  const specificGateTags = new Set(allGateTags.filter((t) => !t.startsWith('tool:') && !hasRedactedMarker(t)));
  const linked = [];
  for (let idx = 0; idx < feedbackList.length; idx += 1) {
    const f = feedbackList[idx];
    if (!isRecord(f)) continue;
    const signal = signalOf(f);
    if (!signal) continue;
    const fbTime = resolveTimestamp(f);
    const fTs = fbTime.ms;
    if (eventTs !== null) {
      if (fTs === null || fTs > eventTs || eventTs - fTs > windowMs) continue;
    }
    let strength = null;
    const explicitKey = typeof f.gateId === 'string' && f.gateId.trim() ? canonicalGateKey(f.gateId) : null;
    if (typeof f.gateId === 'string' && f.gateId.trim()) {
      if (explicitKey && explicitKey === eventGateKey) strength = 'explicit';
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

function latestGateBlame(events = [], feedback = [], gateId = null, options = {}) {
  const opts = isRecord(options) ? options : {};
  const eventList = Array.isArray(events) ? events : [];
  const targetGateKey = typeof gateId === 'string' && gateId.trim() ? canonicalGateKey(gateId) : null;
  const overrideWindowMs = Number.isFinite(opts.overrideWindowMs) && opts.overrideWindowMs >= 0
    ? opts.overrideWindowMs
    : DEFAULT_OVERRIDE_WINDOW_MS;

  let candidate = null;
  let candidateIdx = -1;
  let candidateTs = null;
  let candidateSortTs = -Infinity;
  let candidateGateKey = null;
  for (let idx = 0; idx < eventList.length; idx += 1) {
    const e = eventList[idx];
    if (!isRecord(e) || typeof e.decision !== 'string' || e.decision.length > MAX_SHORT_ENUM_CHARS) continue;
    const dec = e.decision.trim().toLowerCase();
    if (!DENY_WARN_DECISIONS.has(dec)) continue;
    const gKey = canonicalGateKey(e.gateId);
    if (!gKey || !sanitizeLine(e.gateId, MAX_GATE_ID_CHARS)) continue;
    if (targetGateKey && gKey !== targetGateKey) continue;
    const ts = tsOf(e);
    const sortTs = ts === null ? -Infinity : ts;
    if (candidate === null || sortTs > candidateSortTs || (sortTs === candidateSortTs && idx > candidateIdx)) {
      candidate = e;
      candidateIdx = idx;
      candidateTs = ts;
      candidateSortTs = sortTs;
      candidateGateKey = gKey;
    }
  }
  if (!candidate) return null;

  const candidateSessionRaw = firstNonEmptyString(candidate.sessionId, candidate.session_id);
  const candidateSession = candidateSessionRaw ? candidateSessionRaw.trim() : null;

  let matchedOverride = null;
  let matchedOverrideTs = Infinity;
  let matchedOverrideIdx = Infinity;
  if (candidateTs !== null) {
    for (let idx = 0; idx < eventList.length; idx += 1) {
      const e = eventList[idx];
      if (!isRecord(e) || typeof e.decision !== 'string' || e.decision.length > MAX_SHORT_ENUM_CHARS) continue;
      if (e.decision.trim().toLowerCase() !== 'override') continue;
      const gKey = canonicalGateKey(e.gateId);
      if (!gKey || gKey !== candidateGateKey) continue;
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
