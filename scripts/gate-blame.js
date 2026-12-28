#!/usr/bin/env node
'use strict';
/**
 * Gate Blame v0 — causal history for a gate decision.
 * Adapted (not copied) from Delta's public "Agent Blame" idea (delta.dev, 2026-12-21).
 * Pure functions over logged records; identity is never invented; reuses secret-redaction.js.
 */
const { redactSecrets } = require('./secret-redaction');
const DEFAULT_WINDOW_MS = 30 * 24 * 3600 * 1000, DEFAULT_OVERRIDE_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_MAX_FEEDBACK = 50, MAX_FEEDBACK_LIMIT = 500, MAX_GATE_ID_CHARS = 120, MAX_MESSAGE_CHARS = 240;
const MAX_EXCERPT_CHARS = 200, MAX_TAG_CHARS = 80, MAX_TIMESTAMP_CHARS = 64, MAX_BEHAVIOR_TAGS = 64;
const MAX_INPUT_TAGS_SCAN = 256, MAX_REDACT_INPUT_CHARS = 8192, REDACT_WS_LOOKBACK_CHARS = 512;
const MAX_PREFIX_SKIP_CHARS = 16384, MAX_COMMAND_SCAN_CHARS = 16384, MAX_SHORT_ENUM_CHARS = 64, MAX_SESSION_ID_CHARS = 256;
const SUPPLEMENTAL_SECRET_PATTERN = /(?<![A-Za-z0-9])(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)/g;
const REDACTED_MARKER_RE = /\[redacted(?::[^\]]{1,64})?\]/gi;
const ANSI_ESCAPE_SRC = '\\u001b(?:\\][^\\u0007\\u001b]{0,256}(?:\\u0007|\\u001b\\\\)|\\[[0-?]{0,32}[ -/]{0,8}[@-~])';
const ANSI_ESCAPE_RE = new RegExp(ANSI_ESCAPE_SRC, 'g');
const ANSI_ESCAPE_STICKY_RE = new RegExp(ANSI_ESCAPE_SRC, 'y');
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const TRAILING_INCOMPLETE_ANSI_RE = /\u001b(?:\[[0-?]{0,32}[ -/]{0,8}|\][^\u0007\u001b]{0,256})?$/;
const CLOSED_ENCRYPTED_PEM_RE = /-----BEGIN ENCRYPTED PRIVATE KEY-----[\s\S]+?-----END ENCRYPTED PRIVATE KEY-----/g;
const UNCLOSED_PEM_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*$/;
const OBFUSCATED_PROVIDER_RE = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9+/=_-]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}\.[A-Za-z0-9._-]{8,}/g;
const OBFUSCATED_AUTH_RE = /(Authorization\\?["']?\s*:\s*\\?["']?(?:Bearer|Token|Basic))\s+[a-z0-9._~+/=-]{8,}|(Bearer|Token)\s+(?:(?=[a-z._~+/=-]*\d)[a-z0-9._~+/=-]{16,}|[a-z0-9._~+/=-]{32,})/gi;
const OBFUSCATED_ASSIGN_RE = /([A-Za-z0-9_.-]{0,40}?(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?token|client[_-]?secret))(\\?["']?\s*[:=]\s*)(?:(?<!\\)"((?:\\[^\r\n]|[^"\\\r\n]){16,})("?)|'((?:\\[^\r\n]|[^'\\\r\n]){16,})('?)|\\"((?:\\(?!")[^\r\n]|[^"\\\r\n]){16,})((?:\\")?)|([^"'\\\s\r\n]{16,}))/gi;
const OBFUSCATED_TRAILING_ASSIGN_RE = /([A-Za-z0-9_.-]{0,40}?(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?token|client[_-]?secret))(\\?["']?\s*[:=]\s*\\?["']?)((?:\\[^\r\n]|[^\\\r\n])+\\?)$/i;
const TRAILING_PARTIAL_SRC = '(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]*|whsec_[A-Za-z0-9+/=_-]*|gh[psour]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]*|xox[abprs]-[A-Za-z0-9-]*|AIza[0-9A-Za-z_-]*|(?:AKIA|ASIA)[0-9A-Z]*|eyJ[A-Za-z0-9._-]*)$';
const TRAILING_PARTIAL_SECRET_RE = new RegExp(`(?<![A-Za-z0-9])${TRAILING_PARTIAL_SRC}`);
const OBFUSCATED_TRAILING_PARTIAL_RE = new RegExp(TRAILING_PARTIAL_SRC);
const TRAILING_AUTH_RE = /(Authorization\\?["']?\s*:\s*\\?["']?(?:Bearer|Token|Basic))\s+\S*$|(Bearer|Token)\s+\S*$/i;
const JSON_DQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(["']?\s*[:=]\s*(?<!\\)")((?:\\[^\r\n]|[^"\\\r\n]){16,})("?)/g;
const JSON_SQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(["']?\s*[:=]\s*')((?:\\[^\r\n]|[^'\\\r\n]){16,})('?)/g;
const JSON_ESCQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(\\"?\s*[:=]\s*\\")((?:\\(?!")[^\r\n]|[^"\\\r\n]){16,})((?:\\")?)/g;
const UNQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(\s*[:=]\s*)([A-Za-z0-9._+=~/@#$%^*!?-]{16,})/g;
const TRAILING_DQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(["']?\s*[:=]\s*(?<!\\)")((?:\\[^\r\n]|[^"\\\r\n])+\\?)$/;
const TRAILING_SQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(["']?\s*[:=]\s*')((?:\\[^\r\n]|[^'\\\r\n])+\\?)$/;
const TRAILING_ESCQUOTED_ASSIGN_RE = /\b([\w.-]{2,128})(\\"?\s*[:=]\s*\\")((?:\\(?!")[^\r\n]|[^"\\\r\n])+\\?)$/;
const TRAILING_CREDENTIAL_ASSIGN_RE = /\b([\w.-]{2,128})(\\?["']?\s*[:=]\s*\\?["']?)([A-Za-z0-9._+=~/@#$%^*!?-]+)$/;
const SOLE_REDACTED_RE = /^\[REDACTED(?::[^\]]{1,64})?\]$/i;
const SECRET_ASSIGN_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?token|client[_-]?secret)/i;
const PUBLIC_ASSIGN_KEY_RE = /publishable|public/i;
const ISO_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:?\d{2}))?$/i;
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasRedactedMarker = (s) => { REDACTED_MARKER_RE.lastIndex = 0; return REDACTED_MARKER_RE.test(s); };
const stripRedactedMarkers = (s) => { REDACTED_MARKER_RE.lastIndex = 0; return s.replace(REDACTED_MARKER_RE, ' '); };
const stripAnsiAndControl = (s) => s.replace(TRAILING_INCOMPLETE_ANSI_RE, '').replaceAll(ANSI_ESCAPE_RE, '').replaceAll(CONTROL_CHARS_RE, '');
function hasNonWhitespaceBounded(str, maxScan = MAX_PREFIX_SKIP_CHARS) {
  if (typeof str !== 'string') return false;
  const limit = Math.min(str.length, maxScan);
  for (let i = 0; i < limit; i += 1) if (!/\s/.test(str[i])) return true;
  return false;
}
function trimIncompleteRedactedMarker(str) {
  const open = str.lastIndexOf('[');
  if (open === -1 || str.indexOf(']', open) !== -1) return str;
  const tail = str.slice(open).toUpperCase();
  return ('[REDACTED'.startsWith(tail) || tail.startsWith('[REDACTED')) ? str.slice(0, open).trimEnd() : str;
}
const redactAssign = (m, key, pre, val, post = '') => (
  !SOLE_REDACTED_RE.test(val.trim()) && SECRET_ASSIGN_KEY_RE.test(key) && !PUBLIC_ASSIGN_KEY_RE.test(key)
    ? `${key}${pre}[REDACTED:secret_assignment]${post}` : m
);
function runSecretPasses(str, wasTruncated, stripTrailingPartial) {
  let out = redactSecrets(str.replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]'))
    .replaceAll(CLOSED_ENCRYPTED_PEM_RE, '[REDACTED:private_key_block]')
    .replace(UNCLOSED_PEM_RE, '[REDACTED:private_key_block]')
    .replaceAll(JSON_DQUOTED_ASSIGN_RE, redactAssign)
    .replaceAll(JSON_SQUOTED_ASSIGN_RE, redactAssign)
    .replaceAll(JSON_ESCQUOTED_ASSIGN_RE, redactAssign)
    .replaceAll(UNQUOTED_ASSIGN_RE, (m, k, p, v) => redactAssign(m, k, p, v));
  if (wasTruncated) {
    out = out.replace(TRAILING_DQUOTED_ASSIGN_RE, (m, k, p, v) => redactAssign(m, k, p, v))
      .replace(TRAILING_SQUOTED_ASSIGN_RE, (m, k, p, v) => redactAssign(m, k, p, v))
      .replace(TRAILING_ESCQUOTED_ASSIGN_RE, (m, k, p, v) => redactAssign(m, k, p, v));
  }
  if (stripTrailingPartial) {
    out = out.replace(TRAILING_PARTIAL_SECRET_RE, '[REDACTED]')
      .replace(TRAILING_AUTH_RE, (_m, h1, h2) => `${h1 || h2} [REDACTED:bearer_token]`)
      .replace(TRAILING_CREDENTIAL_ASSIGN_RE, (m, k, p, v) => redactAssign(m, k, p, v));
  }
  return out;
}
function applySecretRedactors(str, wasTruncated, stripTrailingPartial) {
  const noTailAnsi = str.replace(TRAILING_INCOMPLETE_ANSI_RE, '');
  const truncated = wasTruncated || noTailAnsi.length < str.length;
  const shouldStripPartial = stripTrailingPartial || (wasTruncated && noTailAnsi.length < str.length);
  const sentinel = noTailAnsi.replaceAll(ANSI_ESCAPE_RE, '\u0001').replaceAll(CONTROL_CHARS_RE, '\u0001');
  const pass1 = runSecretPasses(sentinel, truncated, shouldStripPartial);
  if (!pass1.includes('\u0001')) return pass1;
  const parts = pass1.split(/(\s+)/);
  let lastNonWs = -1;
  for (let i = parts.length - 1; i >= 0; i -= 2) if (parts[i]) { lastNonWs = i; break; }
  for (let i = 0; i < parts.length; i += 2) {
    const tok = parts[i];
    if (!tok.includes('\u0001')) continue;
    const hasInternal = /[A-Za-z0-9_-]\u0001+[A-Za-z0-9_-]/.test(tok);
    let cleaned = tok.replaceAll('\u0001', '');
    if (hasInternal) {
      cleaned = cleaned.replaceAll(OBFUSCATED_PROVIDER_RE, '[REDACTED]');
      if (shouldStripPartial && i === lastNonWs) cleaned = cleaned.replace(OBFUSCATED_TRAILING_PARTIAL_RE, '[REDACTED]');
    }
    parts[i] = cleaned;
  }
  const hasAssignSentinel = /[A-Za-z0-9_:=\\"']\u0001|\u0001[A-Za-z0-9_:=\\"']/.test(pass1);
  let out = runSecretPasses(parts.join(''), truncated, shouldStripPartial)
    .replaceAll(OBFUSCATED_AUTH_RE, (_m, h1, h2) => `${h1 || h2} [REDACTED:bearer_token]`);
  if (hasAssignSentinel) {
    out = out.replaceAll(OBFUSCATED_ASSIGN_RE, (m, key, pre, dv, dq, sv, sq, ev, eq, uv) => {
      const val = dv || sv || ev || uv || '';
      if (SOLE_REDACTED_RE.test(val.trim()) || PUBLIC_ASSIGN_KEY_RE.test(key)) return m;
      const open = dv ? '"' : sv ? "'" : ev ? '\\"' : '';
      const close = dv ? (dq || '') : sv ? (sq || '') : ev ? (eq || '') : '';
      return `${key}${pre}${open}[REDACTED:secret_assignment]${close}`;
    });
    if (truncated) {
      out = out.replace(OBFUSCATED_TRAILING_ASSIGN_RE, (m, key, pre, val) => (
        !SOLE_REDACTED_RE.test(val.trim()) && !PUBLIC_ASSIGN_KEY_RE.test(key) ? `${key}${pre}[REDACTED:secret_assignment]` : m
      ));
    }
  }
  return out;
}

function redact(text) {
  if (typeof text !== 'string') return text;
  let rawCut = text.length;
  let splitUnbroken = false;
  if (text.length > MAX_REDACT_INPUT_CHARS) {
    rawCut = MAX_REDACT_INPUT_CHARS;
    if (!/\s/.test(text[rawCut]) && !/\s/.test(text[rawCut - 1])) {
      const floor = Math.max(0, rawCut - REDACT_WS_LOOKBACK_CHARS);
      let wsIdx = -1;
      for (let i = rawCut - 1; i >= floor; i -= 1) if (/\s/.test(text[i])) { wsIdx = i; break; }
      if (wsIdx >= 0) rawCut = wsIdx;
      else splitUnbroken = true;
    }
  }
  const wasTruncated = rawCut < text.length;
  const redacted = applySecretRedactors(wasTruncated ? text.slice(0, rawCut) : text, wasTruncated, splitUnbroken);
  return redacted.length <= MAX_REDACT_INPUT_CHARS ? redacted : trimIncompleteRedactedMarker(redacted.slice(0, MAX_REDACT_INPUT_CHARS));
}
function stripLeadingNoiseBounded(text) {
  const scanLimit = Math.min(text.length, MAX_PREFIX_SKIP_CHARS);
  let i = 0;
  while (i < scanLimit) {
    const code = text.charCodeAt(i);
    if (code === 0x1B) {
      ANSI_ESCAPE_STICKY_RE.lastIndex = i;
      const m = ANSI_ESCAPE_STICKY_RE.exec(text);
      i += m ? m[0].length : 1;
      continue;
    }
    if (/\s/.test(text[i]) || code <= 0x1F || (code >= 0x7F && code <= 0x9F)) { i += 1; continue; }
    break;
  }
  if (i >= text.length || (i >= scanLimit && scanLimit === MAX_PREFIX_SKIP_CHARS)) return '';
  return i > 0 ? text.slice(i) : text;
}
function sanitizeLine(text, maxChars) {
  if (typeof text !== 'string') return null;
  const trimmedPrefix = stripLeadingNoiseBounded(text);
  if (!trimmedPrefix) return null;
  const cleaned = redact(trimmedPrefix).replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (maxChars && cleaned.length > maxChars) {
    return trimIncompleteRedactedMarker(cleaned.slice(0, maxChars).trimEnd()) || null;
  }
  return cleaned;
}
function canonicalGateKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmedPrefix = stripLeadingNoiseBounded(raw);
  if (!trimmedPrefix) return null;
  const bounded = trimmedPrefix.length > MAX_REDACT_INPUT_CHARS ? trimmedPrefix.slice(0, MAX_REDACT_INPUT_CHARS) : trimmedPrefix;
  const clean = stripAnsiAndControl(bounded).replace(/\s+/g, ' ').trim().toLowerCase();
  return clean || null;
}
function firstSanitizedLine(maxChars, ...values) {
  for (const val of values) {
    const clean = typeof val === 'string' ? sanitizeLine(val, maxChars) : null;
    if (clean) return clean;
  }
  return null;
}
function firstNonEmptyString(...values) {
  for (const val of values) if (hasNonWhitespaceBounded(val)) return val;
  return null;
}
function firstShortTrimmedString(maxLen, ...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.length <= maxLen) {
      const t = val.trim();
      if (t) return t;
    }
  }
  return null;
}
function toNonNegativeInt(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  if (typeof v === 'string' && (v.length > MAX_SHORT_ENUM_CHARS || !v.trim())) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n)) : 0;
}
function classifyEpochNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n >= 1e9 && n < 1e10) return Math.round(n * 1000);
  if (n >= 1e12 && n < 1e14) return Math.trunc(n);
  return null;
}
function parseTimestampValue(raw) {
  if (typeof raw === 'number') return classifyEpochNumber(raw);
  if (typeof raw !== 'string' || raw.length > MAX_TIMESTAMP_CHARS * 2) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    return /^[+-]?0\d/.test(trimmed) ? null : classifyEpochNumber(Number(trimmed));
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
function resolveTimestamp(r) {
  if (!isRecord(r)) return { raw: null, ms: null };
  let firstRaw = null;
  for (const val of [r.timestamp, r.ts, r.createdAt]) {
    const usable = (typeof val === 'number' && Number.isFinite(val)) || hasNonWhitespaceBounded(val);
    if (!usable) continue;
    if (firstRaw === null) firstRaw = val;
    const ms = parseTimestampValue(val);
    if (ms !== null) return { raw: val, ms };
  }
  return { raw: firstRaw, ms: null };
}
function formatChainTimestamp(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  return typeof raw === 'string' ? sanitizeLine(raw, MAX_TIMESTAMP_CHARS) : null;
}
function tsOf(r) {
  if (!isRecord(r)) return null;
  for (const val of [r.timestamp, r.ts, r.createdAt]) {
    const ms = parseTimestampValue(val);
    if (ms !== null) return ms;
  }
  return null;
}
function signalOf(f) {
  const s = isRecord(f) ? firstShortTrimmedString(MAX_SHORT_ENUM_CHARS, f.signal, f.feedback, f.thumb) : null;
  if (!s) return null;
  const low = s.toLowerCase();
  if (['up', 'positive', 'thumbs_up', 'thumbs-up', '👍'].includes(low)) return 'up';
  if (['down', 'negative', 'thumbs_down', 'thumbs-down', '👎'].includes(low)) return 'down';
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
  ['prod', 'database'], ['production', 'database'], ['production', 'db'],
];
const GENERIC_GATE_TOKENS = new Set(['sec', 'gate', 'guard', 'check', 'rule']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const DENY_WARN_DECISIONS = new Set(['deny', 'warn', 'blocked', 'refused']);
function commandOf(e) {
  if (!isRecord(e)) return '';
  return firstNonEmptyString(e.command, isRecord(e.toolInput) ? e.toolInput.command : null, isRecord(e.input) ? e.input.command : null) || '';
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
    if (i >= tokens.length || tokens[i].split('/').pop().toLowerCase() !== 'git') continue;
    for (i += 1; i < tokens.length;) {
      const tok = tokens[i];
      if (tok === '--') break;
      if (!tok.startsWith('-')) { if (tok.toLowerCase() === 'push') return true; break; }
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
    if (i >= tokens.length || tokens[i].split('/').pop().toLowerCase() !== 'rm') continue;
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
const hasGitPushCommand = (cmd) => segmentsHaveGitPush(splitCommandSegments(cmd));
const hasRmRfCommand = (cmd) => segmentsHaveRmRf(splitCommandSegments(cmd));
function matchesGateKey(gateId, key) {
  const normGate = gateId.replace(/_/g, '-');
  const normKey = key.replace(/_/g, '-');
  if (normGate === normKey) return true;
  for (let from = 0; from <= normGate.length - normKey.length;) {
    const idx = normGate.indexOf(normKey, from);
    if (idx === -1) return false;
    const afterIdx = idx + normKey.length;
    if ((idx === 0 || normGate[idx - 1] === '-') && (afterIdx === normGate.length || normGate[afterIdx] === '-')) {
      const prefix = normGate.slice(0, idx);
      if (!/(?:^|-)non-(?:\s+-)*$/.test(prefix) && !(normKey === 'prod-db' && /(?:^|-)pre-(?:\s+-)*$/.test(prefix))) return true;
    }
    from = idx + 1;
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
  const gateIdFull = typeof event.gateId === 'string' ? (sanitizeLine(event.gateId, MAX_GATE_ID_CHARS) || '').toLowerCase() : '';
  const gateIdUnredacted = gateIdFull ? stripRedactedMarkers(gateIdFull) : '';
  if (gateIdFull && gateIdFull.length <= MAX_TAG_CHARS && !hasRedactedMarker(gateIdFull)) addBoundedTag(tags, gateIdFull);
  if (gateIdUnredacted) {
    for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
      if (matchesGateKey(gateIdUnredacted, key)) for (const t of mapped) addBoundedTag(tags, t);
    }
    const gateTokens = gateIdUnredacted.split(/[-_\s]+/).filter(Boolean);
    const negated = negatedTokenIndices(gateTokens);
    for (let i = 0; i < gateTokens.length; i += 1) {
      const tok = gateTokens[i];
      if (!negated.has(i) && tok.length > 2 && tok.length <= MAX_TAG_CHARS && !GENERIC_GATE_TOKENS.has(tok) && tok !== 'non' && tok !== 'pre') addBoundedTag(tags, tok);
    }
  }
  const toolClean = typeof event.toolName === 'string' ? sanitizeLine(event.toolName, 40) : null;
  if (toolClean) addBoundedTag(tags, `tool:${toolClean}`);
  const segments = splitCommandSegments(commandOf(event));
  if (segments.length > 0) {
    if (segmentsHaveGitPush(segments)) { addBoundedTag(tags, 'cmd:git-push'); addBoundedTag(tags, 'git'); }
    if (segmentsHaveRmRf(segments)) { addBoundedTag(tags, 'cmd:rm-rf'); addBoundedTag(tags, 'filesystem'); }
  }
  for (const arr of [event.behaviorTags, event.tags]) {
    if (!Array.isArray(arr)) continue;
    const limit = Math.min(arr.length, MAX_INPUT_TAGS_SCAN);
    for (let i = 0; i < limit && tags.size < MAX_BEHAVIOR_TAGS; i += 1) {
      const raw = arr[i];
      if (typeof raw !== 'string' || raw.length > MAX_TAG_CHARS * 2 || !raw.trim()) continue;
      const cleaned = sanitizeLine(raw, MAX_TAG_CHARS + 1);
      if (cleaned && cleaned.length <= MAX_TAG_CHARS && !hasRedactedMarker(cleaned)) tags.add(cleaned.toLowerCase());
    }
  }
  return [...tags];
}
function feedbackTags(f) {
  const tags = new Set();
  if (!isRecord(f)) return tags;
  const rc = isRecord(f.richContext) ? f.richContext : null;
  const norm = (t) => stripAnsiAndControl(t).replace(/\s+/g, ' ').trim().toLowerCase();
  for (const arr of [f.tags, f.behaviorTags, rc && rc.tags, rc && rc.behaviorTags]) {
    if (!Array.isArray(arr)) continue;
    const limit = Math.min(arr.length, MAX_INPUT_TAGS_SCAN);
    for (let i = 0; i < limit && tags.size < MAX_BEHAVIOR_TAGS; i += 1) {
      const t = arr[i];
      if (typeof t === 'string' && t.length <= MAX_TAG_CHARS * 2) { const c = norm(t); if (c) tags.add(c); }
    }
  }
  for (const dom of [rc && rc.domain, f.domain]) {
    if (tags.size < MAX_BEHAVIOR_TAGS && typeof dom === 'string' && dom.length <= MAX_TAG_CHARS * 2) {
      const c = norm(dom); if (c) tags.add(c);
    }
  }
  return tags;
}
const compareSortEntries = (a, b) => (a._sortTs !== b._sortTs ? a._sortTs - b._sortTs : a._idx - b._idx);
function hasTaggedMatch(fbTagSet, specificGateTags) {
  for (const t of fbTagSet) if (!t.startsWith('tool:') && !hasRedactedMarker(t) && specificGateTags.has(t)) return true;
  return false;
}

function gateBlame(event, feedback = [], options = {}) {
  if (!isRecord(event) || (typeof event.gateId === 'string' && event.gateId.length > MAX_PREFIX_SKIP_CHARS)) return null;
  const eventGateKey = canonicalGateKey(event.gateId);
  const eventGateClean = sanitizeLine(event.gateId, MAX_GATE_ID_CHARS);
  if (!eventGateKey || !eventGateClean) return null;
  const opts = isRecord(options) ? options : {};
  const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs >= 0 ? opts.windowMs : DEFAULT_WINDOW_MS;
  const maxFeedback = Number.isFinite(opts.maxFeedback) && Math.trunc(opts.maxFeedback) >= 1
    ? Math.min(MAX_FEEDBACK_LIMIT, Math.trunc(opts.maxFeedback)) : DEFAULT_MAX_FEEDBACK;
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
    if (eventTs !== null && (fTs === null || fTs > eventTs || eventTs - fTs > windowMs)) continue;
    let strength = null;
    if (typeof f.gateId === 'string' && f.gateId.length > MAX_PREFIX_SKIP_CHARS) continue;
    if (hasNonWhitespaceBounded(f.gateId)) {
      const explicitKey = canonicalGateKey(f.gateId);
      if (explicitKey && explicitKey === eventGateKey) strength = 'explicit';
    } else if (specificGateTags.size > 0 && hasTaggedMatch(feedbackTags(f), specificGateTags)) {
      strength = 'tagged';
    }
    if (strength) linked.push({ signal, strength, _rawTs: fbTime.raw, _sortTs: fTs ?? -Infinity, _idx: idx, _f: f });
  }
  linked.sort(compareSortEntries);
  const totalCounts = { up: linked.filter((f) => f.signal === 'up').length, down: linked.filter((f) => f.signal === 'down').length };
  const strengthCounts = { explicit: linked.filter((f) => f.strength === 'explicit').length, tagged: linked.filter((f) => f.strength === 'tagged').length };
  let selected = linked;
  if (linked.length > maxFeedback) {
    const keptExplicit = linked.filter((f) => f.strength === 'explicit').slice(-maxFeedback);
    const remaining = maxFeedback - keptExplicit.length;
    const keptTagged = remaining > 0 ? linked.filter((f) => f.strength === 'tagged').slice(-remaining) : [];
    selected = [...keptExplicit, ...keptTagged].sort(compareSortEntries);
  }
  const bounded = selected.map(({ signal, strength, _rawTs, _f }) => ({
    signal, strength, timestamp: formatChainTimestamp(_rawTs),
    agent: firstSanitizedLine(80, _f.agent, _f.agentId),
    excerpt: typeof _f.excerpt === 'string' ? sanitizeLine(_f.excerpt, MAX_EXCERPT_CHARS) : null,
  }));
  const override = isRecord(event.override) ? event.override : null;
  const overridden = Boolean(event.overridden || override);
  return {
    gateId: eventGateClean,
    decision: typeof event.decision === 'string' ? sanitizeLine(event.decision, 40) : null,
    toolName: typeof event.toolName === 'string' ? sanitizeLine(event.toolName, 40) : null,
    agent: firstSanitizedLine(80, event.agentId, event.agent),
    source: typeof event.source === 'string' ? sanitizeLine(event.source, 80) : null,
    timestamp: formatChainTimestamp(evTime.raw),
    message: typeof event.message === 'string' ? sanitizeLine(event.message, MAX_MESSAGE_CHARS) : null,
    overridden,
    overrideActor: overridden ? firstSanitizedLine(80, override && override.actor, event.overrideActor) : null,
    behaviorTags: allGateTags, feedback: bounded, counts: totalCounts, strengthCounts,
  };
}
const sanitizeOptionalString = (val, maxChars) => (typeof val === 'string' ? sanitizeLine(val, maxChars) : null);

function renderGateBlame(chain) {
  if (!isRecord(chain)) return 'Gate Blame: no gate event to explain.';
  const gateIdClean = sanitizeOptionalString(chain.gateId, MAX_GATE_ID_CHARS) || 'unknown';
  const decisionClean = sanitizeOptionalString(chain.decision, 40) || 'unknown decision';
  const toolClean = sanitizeOptionalString(chain.toolName, 40);
  const tsClean = typeof chain.timestamp === 'number' && Number.isFinite(chain.timestamp)
    ? String(chain.timestamp)
    : sanitizeOptionalString(chain.timestamp, MAX_TIMESTAMP_CHARS);
  const agentClean = sanitizeOptionalString(chain.agent, 80);
  const sourceClean = sanitizeOptionalString(chain.source, 80);
  const lines = [
    `Gate Blame: ${gateIdClean} → ${decisionClean}${toolClean ? ` on ${toolClean}` : ''}${tsClean ? ` at ${tsClean}` : ''}`,
    `Agent: ${agentClean || 'unattributed'}${sourceClean ? ` (source: ${sourceClean})` : ''}`,
  ];
  const msg = sanitizeOptionalString(chain.message, MAX_MESSAGE_CHARS);
  if (msg) lines.push(`Why: ${msg}`);
  const items = Array.isArray(chain.feedback) ? chain.feedback.filter((f) => isRecord(f)) : [];
  const hasCountsObj = isRecord(chain.counts);
  const downCount = hasCountsObj ? toNonNegativeInt(chain.counts.down) : items.filter((f) => signalOf(f) === 'down').length;
  const upCount = hasCountsObj ? toNonNegativeInt(chain.counts.up) : items.filter((f) => signalOf(f) === 'up').length;
  const totalLinked = Math.min(Number.MAX_SAFE_INTEGER, downCount + upCount);
  if (items.length === 0 && totalLinked === 0) {
    lines.push('Feedback history: none linked — this gate has no recorded thumbs behind it yet.');
  } else {
    const hasStrengthObj = isRecord(chain.strengthCounts);
    const expCount = hasStrengthObj ? toNonNegativeInt(chain.strengthCounts.explicit) : items.filter((f) => f.strength === 'explicit').length;
    const tagCount = hasStrengthObj ? toNonNegativeInt(chain.strengthCounts.tagged) : items.filter((f) => f.strength === 'tagged').length;
    const parts = [];
    if (expCount > 0) parts.push(`${expCount} explicit`);
    if (tagCount > 0) parts.push(`${tagCount} tagged`);
    const truncNote = totalLinked > items.length ? `, showing ${items.length} of ${totalLinked}` : '';
    lines.push(`Feedback history: ${downCount} thumbs-down, ${upCount} thumbs-up linked (${parts.join(', ') || 'linked'}${truncNote}).`);
    const last = items[items.length - 1];
    const lastExcerpt = last ? sanitizeOptionalString(last.excerpt, MAX_EXCERPT_CHARS) : null;
    if (lastExcerpt) lines.push(`Latest signal (${sanitizeOptionalString(last.signal, 16) || 'signal'}): "${lastExcerpt}"`);
  }
  const ovActorClean = sanitizeOptionalString(chain.overrideActor, 80);
  lines.push(chain.overridden
    ? `Override: overridden by ${ovActorClean || 'an unattributed actor'} — count it as a possible false positive.`
    : 'Override: none recorded.');
  lines.push('Next step: thumbs-down this explanation if the gate was wrong; the signal tunes the gate, positives never relax safety gates.');
  return lines.slice(0, 8).join('\n');
}
function sessionOf(e) {
  for (const val of [e.sessionId, e.session_id]) {
    if (typeof val !== 'string') continue;
    if (val.length > MAX_SESSION_ID_CHARS) return Symbol('oversized-session');
    const t = val.trim();
    if (t) return t;
  }
  return null;
}

function latestGateBlame(events = [], feedback = [], gateId = null, options = {}) {
  const opts = isRecord(options) ? options : {};
  const eventList = Array.isArray(events) ? events : [];
  let targetGateKey = null;
  if (typeof gateId === 'string' && gateId.length > MAX_PREFIX_SKIP_CHARS) return null;
  if (hasNonWhitespaceBounded(gateId)) {
    targetGateKey = canonicalGateKey(gateId);
    if (!targetGateKey) return null; // fail closed on non-empty ANSI/control-only gateId filter
  }
  const overrideWindowMs = Number.isFinite(opts.overrideWindowMs) && opts.overrideWindowMs >= 0
    ? opts.overrideWindowMs
    : DEFAULT_OVERRIDE_WINDOW_MS;
  let candidate = null, candidateIdx = -1, candidateTs = null, candidateSortTs = -Infinity, candidateGateKey = null;
  for (let idx = eventList.length - 1; idx >= 0; idx -= 1) {
    const e = eventList[idx];
    if (!isRecord(e) || typeof e.decision !== 'string' || e.decision.length > MAX_SHORT_ENUM_CHARS) continue;
    if (!DENY_WARN_DECISIONS.has(e.decision.trim().toLowerCase())) continue;
    const ts = tsOf(e);
    const sortTs = ts === null ? -Infinity : ts;
    if (candidate !== null && sortTs <= candidateSortTs) continue;
    if (typeof e.gateId === 'string' && e.gateId.length > MAX_PREFIX_SKIP_CHARS) continue;
    const gKey = canonicalGateKey(e.gateId);
    if (!gKey || (targetGateKey && gKey !== targetGateKey)) continue;
    if (!sanitizeLine(e.gateId, MAX_GATE_ID_CHARS)) continue;
    candidate = e; candidateIdx = idx; candidateTs = ts; candidateSortTs = sortTs; candidateGateKey = gKey;
  }
  if (!candidate) return null;
  const candidateSession = sessionOf(candidate);
  let matchedOverride = null, matchedOverrideTs = Infinity, matchedOverrideIdx = Infinity;
  if (candidateTs !== null && typeof candidateSession !== 'symbol') {
    for (let idx = 0; idx < eventList.length; idx += 1) {
      const e = eventList[idx];
      if (!isRecord(e) || typeof e.decision !== 'string' || e.decision.length > MAX_SHORT_ENUM_CHARS) continue;
      if (e.decision.trim().toLowerCase() !== 'override') continue;
      const ts = tsOf(e);
      if (ts === null || ts < candidateTs || ts - candidateTs > overrideWindowMs || (ts === candidateTs && idx <= candidateIdx)) continue;
      if (ts > matchedOverrideTs || (ts === matchedOverrideTs && idx >= matchedOverrideIdx)) continue;
      const ovSession = sessionOf(e);
      if (typeof ovSession === 'symbol' || (candidateSession && ovSession && candidateSession !== ovSession)) continue;
      if (canonicalGateKey(e.gateId) !== candidateGateKey) continue;
      matchedOverride = e; matchedOverrideTs = ts; matchedOverrideIdx = idx;
    }
  }
  const matchedOverrideObj = matchedOverride && isRecord(matchedOverride.override) ? matchedOverride.override : {};
  const resolvedOverrideActor = matchedOverride
    ? firstSanitizedLine(80, matchedOverrideObj.actor, matchedOverride.actor, matchedOverride.overrideActor)
    : null;
  const event = matchedOverride
    ? { ...candidate, overridden: true, overrideActor: undefined, override: { ...matchedOverrideObj, actor: resolvedOverrideActor } }
    : candidate;
  return gateBlame(event, feedback, opts);
}

module.exports = {
  gateBlame, renderGateBlame, latestGateBlame, redact,
  resolveGateBehaviorTags, tsOf, feedbackTags, hasGitPushCommand, hasRmRfCommand,
};
