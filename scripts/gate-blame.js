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
const SUPPLEMENTAL_SECRET_PATTERN = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g;

function redact(text) {
  if (typeof text !== 'string') return text;
  return redactSecrets(text).replaceAll(SUPPLEMENTAL_SECRET_PATTERN, '[REDACTED]');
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

function isUsableTimestampValue(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim().length > 0;
  return false;
}

function rawTimestampOf(r) {
  if (!r || typeof r !== 'object') return null;
  if (isUsableTimestampValue(r.timestamp)) return r.timestamp;
  if (isUsableTimestampValue(r.ts)) return r.ts;
  if (isUsableTimestampValue(r.createdAt)) return r.createdAt;
  return null;
}

function tsOf(r) {
  const raw = rawTimestampOf(r);
  if (raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    // Match string branch strictly: 10-digit Unix seconds (1e9..1e10-1) scale *1000;
    // ambiguous 11-12 digit numbers (1e10..1e12-1) return null; other finite values stay ms.
    if (raw >= 1e9 && raw < 1e10) return raw * 1000;
    if (raw >= 1e10 && raw < 1e12) return null;
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    // Strict unit handling: 13+ digits = Unix ms; 10 digits = Unix seconds (*1000); 11-12 digits rejected as ambiguous.
    if (/^\d{13,}$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    if (/^\d{10}$/.test(trimmed)) {
      return Number(trimmed) * 1000;
    }
    if (/^\d{11,12}$/.test(trimmed)) return null;
    const t = Date.parse(trimmed);
    return Number.isFinite(t) ? t : null;
  }
  return null;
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
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path']);

function commandOf(e) {
  return String((e && (e.command || (e.toolInput && e.toolInput.command) || (e.input && e.input.command))) || '');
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
  if (normKey === 'prod-db' && /(?:^|-)(?:non|pre)-prod-db(?:$|-)/.test(normGate)) return false;
  let searchFrom = 0;
  while (searchFrom <= normGate.length - normKey.length) {
    const idx = normGate.indexOf(normKey, searchFrom);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || normGate[idx - 1] === '-';
    const afterIdx = idx + normKey.length;
    const afterOk = afterIdx === normGate.length || normGate[afterIdx] === '-';
    if (beforeOk && afterOk) return true;
    searchFrom = idx + 1;
  }
  return false;
}

/** Resolve the behavior tags a gate event is associated with. */
function resolveGateBehaviorTags(event) {
  const tags = new Set();
  if (!event || typeof event !== 'object') return [];
  const gateId = redact(String(event.gateId || '')).trim().toLowerCase();
  if (gateId) tags.add(gateId);
  for (const [key, mapped] of Object.entries(GATE_BEHAVIOR_TAGS)) {
    if (matchesGateKey(gateId, key)) mapped.forEach((t) => tags.add(t));
  }
  // Domain tokens from the gate id itself (tg-sec-persistence -> persistence), skipping generic prefixes
  // and negated environment tokens (`non-*`, `pre-prod`/`pre-production` must not emit `prod`, while
  // legitimate `pre-commit` / `pre-push` gates retain `commit` / `push`).
  const gateTokens = gateId.split(/[-_]/);
  for (let i = 0; i < gateTokens.length; i += 1) {
    const tok = gateTokens[i];
    const prev = i > 0 ? gateTokens[i - 1] : '';
    if (prev === 'non' || (prev === 'pre' && (tok === 'prod' || tok === 'production'))) continue;
    if (tok.length > 2 && !GENERIC_GATE_TOKENS.has(tok) && tok !== 'non' && tok !== 'pre') tags.add(tok);
  }
  if (event.toolName && String(event.toolName).trim()) tags.add('tool:' + redact(String(event.toolName)).trim().toLowerCase());
  const cmd = commandOf(event);
  if (hasGitPushCommand(cmd)) { tags.add('cmd:git-push'); tags.add('git'); }
  if (hasRmRfCommand(cmd)) { tags.add('cmd:rm-rf'); tags.add('filesystem'); }
  for (const t of [].concat(event.behaviorTags || [], event.tags || [])) {
    if (typeof t === 'string' && t.trim()) tags.add(redact(t).trim().toLowerCase());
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

function compareSortTs(a, b) {
  if (a._sortTs === b._sortTs) return 0;
  return a._sortTs - b._sortTs;
}

function gateBlame(event, feedback = [], options = {}) {
  if (!event || typeof event !== 'object' || typeof event.gateId !== 'string' || !event.gateId.trim()) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const windowMs = Number.isFinite(opts.windowMs) && opts.windowMs >= 0 ? opts.windowMs : DEFAULT_WINDOW_MS;
  const maxFeedback = Number.isFinite(opts.maxFeedback) && Math.trunc(opts.maxFeedback) >= 1 ? Math.trunc(opts.maxFeedback) : DEFAULT_MAX_FEEDBACK;
  const feedbackList = Array.isArray(feedback) ? feedback : [];
  const eventTs = tsOf(event);
  const eventGateClean = sanitizeLine(event.gateId, 120);
  if (!eventGateClean) return null;
  const eventGateLower = eventGateClean.toLowerCase();
  const allGateTags = resolveGateBehaviorTags(event);
  // Exclude coarse `tool:*` tags from standalone tag matching so feedback on an unrelated
  // Bash command does not cross-contaminate security denials triggered via Bash.
  const specificGateTags = new Set(allGateTags.filter((t) => !t.startsWith('tool:')));
  const linked = [];
  for (const f of feedbackList) {
    if (!f || typeof f !== 'object') continue;
    const signal = signalOf(f);
    if (!signal) continue;
    const fTs = tsOf(f);
    if (eventTs !== null) {
      if (fTs === null) continue; // fail closed on untimestamped feedback when event has a timestamp
      if (fTs > eventTs || eventTs - fTs > windowMs) continue;
    }
    let strength = null;
    const explicitGateId = typeof f.gateId === 'string' ? f.gateId.trim() : '';
    if (explicitGateId) {
      if (explicitGateId.toLowerCase() === eventGateLower) strength = 'explicit';
    } else if ([...feedbackTags(f)].some((t) => !t.startsWith('tool:') && specificGateTags.has(t))) {
      strength = 'tagged';
    }
    if (!strength) continue;
    const fbAgentRaw = firstNonEmptyString(f.agent, f.agentId);
    const rawFbTs = rawTimestampOf(f);
    linked.push({
      signal,
      strength,
      timestamp: typeof rawFbTs === 'string' ? redact(rawFbTs) : rawFbTs,
      _sortTs: fTs ?? -Infinity,
      agent: fbAgentRaw ? sanitizeLine(fbAgentRaw, 80) : null,
      // Redact BEFORE truncating so a secret straddling the cut cannot leak.
      excerpt: typeof f.excerpt === 'string' ? sanitizeLine(f.excerpt, MAX_EXCERPT_CHARS) : null,
    });
  }
  linked.sort(compareSortTs);
  const totalCounts = {
    up: linked.filter((f) => f.signal === 'up').length,
    down: linked.filter((f) => f.signal === 'down').length,
  };
  const strengthCounts = {
    explicit: linked.filter((f) => f.strength === 'explicit').length,
    tagged: linked.filter((f) => f.strength === 'tagged').length,
  };
  // Prioritize higher-confidence 'explicit' entries ahead of 'tagged' when capping to maxFeedback,
  // then restore chronological order.
  let selected = linked;
  if (linked.length > maxFeedback) {
    const explicit = linked.filter((f) => f.strength === 'explicit');
    const tagged = linked.filter((f) => f.strength === 'tagged');
    const keptExplicit = explicit.slice(-maxFeedback);
    const remaining = maxFeedback - keptExplicit.length;
    const keptTagged = remaining > 0 ? tagged.slice(-remaining) : [];
    selected = [...keptExplicit, ...keptTagged].sort(compareSortTs);
  }
  const bounded = selected.map(({ _sortTs, ...item }) => item);
  const override = event.override && typeof event.override === 'object' ? event.override : null;
  const overrideActorRaw = firstNonEmptyString(override && override.actor, event.overrideActor);
  const eventAgentRaw = firstNonEmptyString(event.agentId, event.agent);
  const rawEvTs = rawTimestampOf(event);
  return {
    gateId: eventGateClean,
    decision: typeof event.decision === 'string' ? sanitizeLine(event.decision, 40) : null,
    toolName: typeof event.toolName === 'string' ? sanitizeLine(event.toolName, 40) : null,
    agent: eventAgentRaw ? sanitizeLine(eventAgentRaw, 80) : null,
    source: typeof event.source === 'string' ? sanitizeLine(event.source, 80) : null,
    timestamp: typeof rawEvTs === 'string' ? redact(rawEvTs) : rawEvTs,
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
  if (!chain || typeof chain !== 'object') return 'Gate Blame: no gate event to explain.';
  const gateIdClean = sanitizeLine(String(chain.gateId || ''), 80) || 'unknown';
  const decisionClean = sanitizeLine(String(chain.decision || 'unknown decision'), 40) || 'unknown decision';
  const toolClean = chain.toolName ? sanitizeLine(String(chain.toolName), 40) : null;
  const tsClean = chain.timestamp !== undefined && chain.timestamp !== null ? sanitizeLine(String(chain.timestamp), 40) : null;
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
  const items = Array.isArray(chain.feedback) ? chain.feedback : [];
  const counts = chain.counts && typeof chain.counts === 'object' ? chain.counts : { up: 0, down: 0 };
  const totalLinked = Number(counts.down || 0) + Number(counts.up || 0);
  if (items.length === 0 && totalLinked === 0) {
    lines.push('Feedback history: none linked — this gate has no recorded thumbs behind it yet.');
  } else {
    const sc = chain.strengthCounts && typeof chain.strengthCounts === 'object'
      ? chain.strengthCounts
      : {
          explicit: items.filter((f) => f.strength === 'explicit').length,
          tagged: items.filter((f) => f.strength === 'tagged').length,
        };
    const parts = [];
    const expCount = Number(sc.explicit || 0);
    const tagCount = Number(sc.tagged || 0);
    if (expCount > 0) parts.push(`${expCount} explicit`);
    if (tagCount > 0) parts.push(`${tagCount} tagged`);
    const truncNote = totalLinked > items.length ? `, showing ${items.length} of ${totalLinked}` : '';
    lines.push(`Feedback history: ${Number(counts.down || 0)} thumbs-down, ${Number(counts.up || 0)} thumbs-up linked (${parts.join(', ') || 'linked'}${truncNote}).`);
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

/** Blame the most recent deny/warn. Override records (decision:'override',
 * written by scripts/override-audit.js, actor defaults to 'agent') are NOT
 * deny/warn candidates; a later override for the same gate within overrideWindowMs
 * (and same sessionId when both carry one) annotates the denial it overrode. */
function latestGateBlame(events = [], feedback = [], gateId = null, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const eventList = Array.isArray(events) ? events : [];
  const targetGateLower = typeof gateId === 'string' && gateId.trim() ? gateId.trim().toLowerCase() : null;
  const overrideWindowMs = Number.isFinite(opts.overrideWindowMs) && opts.overrideWindowMs >= 0
    ? opts.overrideWindowMs
    : DEFAULT_OVERRIDE_WINDOW_MS;
  const indexed = eventList
    .filter((e) => e && typeof e === 'object' && typeof e.gateId === 'string' && e.gateId.trim())
    .map((e, idx) => ({ e, idx, ts: tsOf(e) }));
  // Sort descending by timestamp; missing timestamps fall strictly to the end, ties prefer later array entry.
  indexed.sort((a, b) => {
    const at = a.ts === null ? -Infinity : a.ts;
    const bt = b.ts === null ? -Infinity : b.ts;
    if (bt !== at) return bt - at;
    return b.idx - a.idx;
  });
  const candidateItem = indexed.find(({ e }) =>
    ['deny', 'warn', 'blocked', 'refused'].includes(String(e.decision || '').trim().toLowerCase()) &&
    (!targetGateLower || e.gateId.trim().toLowerCase() === targetGateLower));
  if (!candidateItem) return null;
  const candidate = candidateItem.e;
  const candidateTs = candidateItem.ts;
  const candidateGateLower = candidate.gateId.trim().toLowerCase();
  const candidateSession = firstNonEmptyString(candidate.sessionId, candidate.session_id);

  let matchedOverride = null;
  if (candidateTs !== null) {
    // Pick the earliest override for the same gate occurring after candidateTs within overrideWindowMs
    // (on an exact same-millisecond tie, require array order after the denial).
    const matchingOverrides = indexed
      .filter(({ e, ts, idx }) => {
        if (String(e.decision || '').trim().toLowerCase() !== 'override') return false;
        if (e.gateId.trim().toLowerCase() !== candidateGateLower) return false;
        if (ts === null || ts < candidateTs || ts - candidateTs > overrideWindowMs) return false;
        if (ts === candidateTs && idx <= candidateItem.idx) return false;
        const ovSession = firstNonEmptyString(e.sessionId, e.session_id);
        if (candidateSession && ovSession && candidateSession !== ovSession) return false;
        return true;
      })
      .sort((a, b) => (a.ts - b.ts) || (a.idx - b.idx));
    matchedOverride = matchingOverrides.length > 0 ? matchingOverrides[0].e : null;
  }

  const matchedOverrideObj = matchedOverride && matchedOverride.override && typeof matchedOverride.override === 'object'
    ? matchedOverride.override
    : {};
  const resolvedOverrideActor = matchedOverride
    ? firstNonEmptyString(matchedOverrideObj.actor, matchedOverride.actor)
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
