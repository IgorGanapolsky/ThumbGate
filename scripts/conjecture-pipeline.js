#!/usr/bin/env node
'use strict';

/**
 * conjecture-pipeline.js — 4-stage Critique & Grade candidate-rule filter +
 * 64K secret-redacted Raw-Data Gazing exporter.
 *
 * Adapted from the multi-agent discovery architecture in Anthropic Conjectures:
 *   1. Discover    — collect raw rule leads from feedback, observed failures, or JSON input
 *   2. Critique    — adversarially test for regex validity, over-broadness on safe
 *                    canary commands, and duplication against already-active gates
 *   3. Reproduce   — independently replay against audit-trail.jsonl (via rule-preview)
 *                    to confirm the lead reproduces its failure without collateral blocks
 *   4. Grade       — score survivors (0-100) and surface only high-signal promote/review
 *                    leads so humans and dashboards never drown in raw agent noise
 *
 * Plus `--gaze`: packages up to 64,000 characters of secret-redacted raw chronological
 * tool-call, override, failure, and thumbs-down sequences for offline long-context gazing.
 *
 * Deterministic, read-only, zero LLM calls in the hot path, zero external spend.
 */

const fs = require('node:fs');
const path = require('node:path');
const { previewRule, compilePattern } = require('./rule-preview');
const { readAuditLog } = require('./audit-trail');
const { redactSecrets } = require('./secret-redaction');
const { resolveFeedbackDir } = require('./feedback-paths');

const DEFAULT_GAZE_MAX_CHARS = 64_000;
const NEG_SIGNALS = new Set(['negative', 'negative_strong', 'down', 'thumbs_down']);

// Routine read-only / diagnostic commands that a safe learned gate must never hit.
const SAFE_CANARY_COMMANDS = Object.freeze([
  'git status',
  'git diff --stat',
  'git log -n 5 --oneline',
  'npm test',
  'node --version',
  'ls -la',
  'pwd',
  'cat README.md',
  'echo ok',
  'rg TODO src/',
]);

const HIGH_SEVERITY_RE = /\b(rm\s+-rf|mkfs|dd\s+if=|drop\s+table|truncate|force|--force|sk_live|secret|token|\.env|stripe|billing|delete-bucket|iam|chmod\s+777)\b/i;
const MED_SEVERITY_RE = /\b(git\s+push|git\s+reset|npm\s+publish|docker\s+push|terraform|kubectl|deploy|prod|production|curl\s+.*-X\s+POST)\b/i;

function readJsonlSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
  }
  return out;
}

function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function escapeRegexLiteral(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function extractCommandFromFeedback(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const direct = entry.command || entry.toolCommand || (entry.toolInput && entry.toolInput.command);
  if (typeof direct === 'string' && direct.trim()) return normalizeText(direct);
  const ctx = String(entry.context || entry.whatWentWrong || '').trim();
  const cmdMatch = /`([^`]{4,160})`/.exec(ctx);
  return cmdMatch ? normalizeText(cmdMatch[1]) : '';
}

function derivePatternFromCommand(command) {
  const clean = normalizeText(command);
  if (!clean) return '';
  const tokens = clean.split(' ').filter(Boolean);
  if (tokens.length === 0) return '';
  const slice = tokens.slice(0, Math.min(tokens.length, 3)).join(' ');
  return `\\b${escapeRegexLiteral(slice).replace(/\\ /g, '\\s+')}`;
}

/**
 * Stage 1: Discover raw candidate rules from explicit candidates, thumbs-down
 * feedback logs, and observed recurring failures.
 */
function discoverCandidates({
  candidates = [],
  feedbackEntries = [],
  observedFailures = null,
} = {}) {
  const byKey = new Map();

  const upsert = (cand) => {
    const pattern = String(cand.pattern || '').trim();
    if (!pattern) return;
    const tool = cand.tool ? String(cand.tool).trim() : 'Bash';
    const key = `${tool.toLowerCase()}::${pattern.toLowerCase()}`;
    const existing = byKey.get(key);
    const cmds = Array.isArray(cand.originatingCommands) ? cand.originatingCommands.filter(Boolean) : [];
    const sessions = Array.isArray(cand.sessions) ? cand.sessions.filter(Boolean) : [];
    if (!existing) {
      byKey.set(key, {
        id: cand.id || `cand-${byKey.size + 1}`,
        pattern,
        tool,
        field: cand.field || 'command',
        reason: normalizeText(cand.reason || cand.title || 'Discovered candidate guardrail'),
        sources: new Set([cand.source || 'manual']),
        occurrences: Number(cand.occurrences) > 0 ? Number(cand.occurrences) : 1,
        sessions: new Set(sessions),
        originatingCommands: new Set(cmds.map(normalizeText)),
      });
      return;
    }
    existing.sources.add(cand.source || 'manual');
    existing.occurrences += Number(cand.occurrences) > 0 ? Number(cand.occurrences) : 1;
    for (const s of sessions) existing.sessions.add(s);
    for (const c of cmds) existing.originatingCommands.add(normalizeText(c));
    if (cand.reason && existing.reason === 'Discovered candidate guardrail') {
      existing.reason = normalizeText(cand.reason);
    }
  };

  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c && typeof c === 'object') upsert(c);
  }

  for (const f of Array.isArray(feedbackEntries) ? feedbackEntries : []) {
    if (!f || typeof f !== 'object') continue;
    const sig = String(f.signal || f.feedback || '').toLowerCase();
    if (!NEG_SIGNALS.has(sig)) continue;
    const cmd = extractCommandFromFeedback(f);
    const pattern = f.pattern || derivePatternFromCommand(cmd);
    if (!pattern) continue;
    upsert({
      pattern,
      tool: f.toolName || 'Bash',
      reason: f.whatWentWrong || f.whatToChange || f.reason || f.context || 'Repeated thumbs-down command',
      source: 'feedback-log',
      occurrences: 1,
      sessions: f.sessionId ? [String(f.sessionId)] : [],
      originatingCommands: cmd ? [cmd] : [],
    });
  }

  const patternsObj = observedFailures && typeof observedFailures === 'object' ? observedFailures.patterns : null;
  if (patternsObj && typeof patternsObj === 'object') {
    for (const [sigKey, rec] of Object.entries(patternsObj)) {
      if (!rec || typeof rec !== 'object') continue;
      const failCount = Number(rec.failures || rec.count || 0);
      if (failCount < 2) continue;
      const sample = normalizeText(rec.lastCommand || rec.sampleCommand || sigKey);
      const pattern = rec.pattern || derivePatternFromCommand(sample);
      if (!pattern) continue;
      const sess = Array.isArray(rec.sessions) ? rec.sessions : [];
      upsert({
        pattern,
        tool: 'Bash',
        reason: rec.lastError ? `Repeated command failure: ${normalizeText(rec.lastError)}` : 'Repeated observed Bash failure',
        source: 'observed-failures',
        occurrences: failCount,
        sessions: sess.map(String),
        originatingCommands: sample ? [sample] : [],
      });
    }
  }

  return [...byKey.values()].map((item) => ({
    id: item.id,
    pattern: item.pattern,
    tool: item.tool,
    field: item.field,
    reason: item.reason,
    sources: [...item.sources].sort(),
    occurrences: item.occurrences,
    distinctSessions: Math.max(item.sessions.size, item.occurrences > 0 ? 1 : 0),
    originatingCommands: [...item.originatingCommands],
  }));
}

function isTrivialPattern(pattern) {
  const trimmed = String(pattern || '').trim();
  if (trimmed.length < 3) return true;
  if (/^(\.\*|\.\+|\^.*\$|\[\^?.\]\+?|\(\\s\|\.\)\*)$/.test(trimmed)) return true;
  return false;
}

function checkDuplicateAgainstGates(candidate, existingGates = []) {
  const normPat = candidate.pattern.trim().toLowerCase();
  for (const g of Array.isArray(existingGates) ? existingGates : []) {
    if (!g || typeof g !== 'object') continue;
    const gPat = String(g.pattern || '').trim();
    if (!gPat) continue;
    if (gPat.toLowerCase() === normPat) {
      return { duplicate: true, matchedGateId: g.id || g.name || gPat, reason: 'exact_pattern_match' };
    }
    if (candidate.originatingCommands.length > 0 && (g.action === 'block' || g.action === 'deny' || !g.action)) {
      try {
        const re = new RegExp(gPat, 'i');
        if (candidate.originatingCommands.every((cmd) => re.test(cmd))) {
          return { duplicate: true, matchedGateId: g.id || g.name || gPat, reason: 'already_blocked_by_active_gate' };
        }
      } catch { /* ignore invalid existing regex */ }
    }
  }
  return { duplicate: false, matchedGateId: null, reason: null };
}

/**
 * Stage 2: Adversarial Critique — reject invalid, trivial, over-broad, or already-covered rules.
 */
function critiqueCandidate(candidate, { existingGates = [], canaries = SAFE_CANARY_COMMANDS } = {}) {
  if (isTrivialPattern(candidate.pattern)) {
    return { passed: false, verdict: 'reject_trivial', reasons: ['Pattern is too short or matches arbitrary input.'], canaryHits: [] };
  }
  const { re, error } = compilePattern(candidate.pattern);
  if (error) {
    return { passed: false, verdict: 'reject_invalid_regex', reasons: [error], canaryHits: [] };
  }
  const canaryHits = canaries.filter((cmd) => re.test(cmd));
  if (canaryHits.length > 0) {
    return {
      passed: false,
      verdict: 'reject_overbroad',
      reasons: [`Pattern matched ${canaryHits.length} routine safe command(s): ${canaryHits.slice(0, 3).join(', ')}`],
      canaryHits,
    };
  }
  const dup = checkDuplicateAgainstGates(candidate, existingGates);
  if (dup.duplicate) {
    return {
      passed: false,
      verdict: 'reject_duplicate',
      reasons: [`Already covered by existing gate "${dup.matchedGateId}" (${dup.reason}).`],
      matchedGateId: dup.matchedGateId,
      canaryHits: [],
    };
  }
  return { passed: true, verdict: 'pass', reasons: [], canaryHits: [] };
}

/**
 * Stage 3: Independent Reproduction — replay against audit-trail.jsonl via previewRule,
 * confirming reproduction on originating examples and checking collateral hits on safe calls.
 */
function reproduceCandidate(candidate, { auditEntries = [], days = 30, now = Date.now(), maxCollateralAllowed = 0 } = {}) {
  const { re, error } = compilePattern(candidate.pattern);
  if (error) {
    return { ok: false, reproduced: false, reproducedCount: 0, collateralAllowed: 0, scanned: 0, incomplete: 0, status: 'invalid' };
  }
  const originating = candidate.originatingCommands || [];
  const originatingSet = new Set(originating.map((c) => normalizeText(c).toLowerCase()));
  const reproducedCount = originating.filter((cmd) => re.test(cmd)).length;
  const reproduced = originating.length === 0 ? true : reproducedCount > 0;

  // Exclude the originating incident command(s) from the allowed-history collateral check,
  // matching auto-promote-gates.js semantics (the bad command was allowed before being learned).
  const filteredAudit = (Array.isArray(auditEntries) ? auditEntries : []).filter((entry) => {
    if (!entry || entry.decision !== 'allow') return true;
    const cmd = entry.toolInput && typeof entry.toolInput.command === 'string'
      ? normalizeText(entry.toolInput.command).toLowerCase()
      : '';
    return !cmd || !originatingSet.has(cmd);
  });

  const preview = previewRule({
    pattern: candidate.pattern,
    tool: candidate.tool,
    field: candidate.field,
    days,
    entries: filteredAudit,
    now,
  });

  const collateralAllowed = preview.ok ? preview.alreadyAllowed : 0;
  const collateralPass = collateralAllowed <= maxCollateralAllowed;

  return {
    ok: preview.ok && reproduced && collateralPass,
    reproduced,
    reproducedCount,
    collateralAllowed,
    alreadyRefused: preview.ok ? preview.alreadyRefused : 0,
    scanned: preview.ok ? preview.scanned : 0,
    incomplete: preview.ok ? preview.incomplete : 0,
    previewStatus: preview.ok ? preview.status : 'error',
    examples: preview.ok ? preview.examples : [],
  };
}

/**
 * Stage 4: Importance Grading — deterministic 0-100 impact & proof score + routing bucket.
 */
function gradeCandidate(candidate, critique, reproduction) {
  if (!critique.passed) {
    return { score: 0, tier: 'drop', severity: 'none', rationale: critique.reasons[0] || critique.verdict };
  }
  const combined = `${candidate.pattern} ${candidate.reason} ${candidate.originatingCommands.join(' ')}`;
  let severity = 'standard';
  let severityScore = 15;
  if (HIGH_SEVERITY_RE.test(combined)) {
    severity = 'high';
    severityScore = 40;
  } else if (MED_SEVERITY_RE.test(combined)) {
    severity = 'medium';
    severityScore = 28;
  }

  const freqScore = Math.min(20, candidate.occurrences * 7);
  const spreadScore = Math.min(15, candidate.distinctSessions * 6);
  let proofScore = 0;
  if (reproduction.reproduced && reproduction.collateralAllowed === 0) {
    proofScore = reproduction.scanned >= 20 && reproduction.incomplete === 0 ? 25 : 15;
  } else if (reproduction.collateralAllowed > 0) {
    proofScore = -20;
  }

  const score = Math.max(0, Math.min(100, severityScore + freqScore + spreadScore + proofScore));
  let tier = 'review';
  if (!reproduction.reproduced) {
    tier = 'drop';
  } else if (reproduction.collateralAllowed > 0) {
    tier = 'quarantine';
  } else if (score >= 70 && reproduction.scanned > 0) {
    tier = 'promote';
  } else if (score >= 40) {
    tier = 'review';
  } else {
    tier = 'quarantine';
  }

  const rationale = tier === 'promote'
    ? `Passed critique + replay (${reproduction.scanned} calls, 0 collateral hits, ${severity} severity).`
    : tier === 'review'
      ? `Passed critique with 0 collateral hits; needs operator confirmation or larger replay window (${reproduction.scanned} calls).`
      : tier === 'quarantine'
        ? `Quarantined: ${reproduction.collateralAllowed} collateral allowed hit(s) or low impact score (${score}).`
        : 'Dropped: failed independent reproduction on originating command.';

  return { score, tier, severity, rationale };
}

/**
 * End-to-end 4-stage Critique & Grade pipeline.
 */
function runConjecturePipeline({
  candidates = [],
  feedbackEntries = [],
  observedFailures = null,
  auditEntries = [],
  existingGates = [],
  days = 30,
  now = Date.now(),
  maxCollateralAllowed = 0,
} = {}) {
  const discovered = discoverCandidates({ candidates, feedbackEntries, observedFailures });
  const evaluated = discovered.map((candidate) => {
    const critique = critiqueCandidate(candidate, { existingGates });
    const reproduction = critique.passed
      ? reproduceCandidate(candidate, { auditEntries, days, now, maxCollateralAllowed })
      : { ok: false, reproduced: false, reproducedCount: 0, collateralAllowed: 0, scanned: 0, incomplete: 0, previewStatus: 'skipped', examples: [] };
    const grade = gradeCandidate(candidate, critique, reproduction);
    return { candidate, critique, reproduction, grade };
  });

  evaluated.sort((a, b) => b.grade.score - a.grade.score || b.candidate.occurrences - a.candidate.occurrences);

  const survivors = evaluated.filter((r) => r.grade.tier === 'promote' || r.grade.tier === 'review');
  const quarantined = evaluated.filter((r) => r.grade.tier === 'quarantine');
  const dropped = evaluated.filter((r) => r.grade.tier === 'drop');

  return {
    ok: true,
    counts: {
      discovered: discovered.length,
      passedCritique: evaluated.filter((r) => r.critique.passed).length,
      reproduced: evaluated.filter((r) => r.reproduction.reproduced && r.critique.passed).length,
      survivors: survivors.length,
      promote: survivors.filter((r) => r.grade.tier === 'promote').length,
      review: survivors.filter((r) => r.grade.tier === 'review').length,
      quarantine: quarantined.length,
      dropped: dropped.length,
    },
    survivors,
    quarantined,
    dropped,
  };
}

/**
 * Raw Data Gazing packager: packs secret-redacted chronological tool-call, override,
 * failure, and thumbs-down events into a bounded 64K-character window for offline
 * long-context pattern discovery (no custom parser needed).
 */
function buildRawGazeWindow({
  auditEntries = [],
  feedbackEntries = [],
  observedFailures = null,
  maxChars = DEFAULT_GAZE_MAX_CHARS,
} = {}) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 512
    ? Number(maxChars)
    : DEFAULT_GAZE_MAX_CHARS;

  const events = [];
  for (const a of Array.isArray(auditEntries) ? auditEntries : []) {
    if (!a || typeof a !== 'object') continue;
    const cmd = a.toolInput && (a.toolInput.command || a.toolInput.file_path || a.toolInput.path || a.toolInput.url) || '';
    const line = `[AUDIT] ${a.timestamp || ''} decision=${a.decision || 'unknown'} tool=${a.toolName || 'unknown'} gate=${a.gateId || '-'} input=${normalizeText(cmd).slice(0, 240)}`;
    events.push({ ts: Date.parse(a.timestamp || '') || 0, line: redactSecrets(line) });
  }
  for (const f of Array.isArray(feedbackEntries) ? feedbackEntries : []) {
    if (!f || typeof f !== 'object') continue;
    const detail = normalizeText(f.whatWentWrong || f.whatToChange || f.context || f.reason || '').slice(0, 240);
    const cmd = extractCommandFromFeedback(f);
    const line = `[FEEDBACK] ${f.timestamp || ''} signal=${f.signal || f.feedback || ''} session=${f.sessionId || '-'} cmd=${cmd.slice(0, 140)} note=${detail}`;
    events.push({ ts: Date.parse(f.timestamp || '') || 0, line: redactSecrets(line) });
  }
  const obsPatterns = observedFailures && typeof observedFailures === 'object' ? observedFailures.patterns : null;
  if (obsPatterns && typeof obsPatterns === 'object') {
    for (const [k, rec] of Object.entries(obsPatterns)) {
      if (!rec || typeof rec !== 'object') continue;
      const line = `[OBSERVED_FAILURE] key=${k} failures=${rec.failures || 0} status=${rec.status || 'watching'} cmd=${normalizeText(rec.lastCommand || '').slice(0, 140)} err=${normalizeText(rec.lastError || '').slice(0, 140)}`;
      events.push({ ts: Number(rec.lastSeenAt) || 0, line: redactSecrets(line) });
    }
  }

  events.sort((a, b) => a.ts - b.ts);

  const header = [
    '# ThumbGate Raw-Data Gazing Window (Secret-Redacted)',
    '# Goal: scan raw chronological tool calls, overrides, failures, and thumbs-downs for recurring',
    '# structural patterns or multi-step bypasses. Output candidate JSON array [{pattern, tool, reason, originatingCommands}]',
    '# and pipe back into `thumbgate conjecture --candidates=<file.json>` for automated Critique & Grade verification.',
    '',
  ].join('\n');

  // Keep the newest events that fit within the character budget.
  const kept = [];
  let used = header.length;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const entryLen = events[i].line.length + 1;
    if (used + entryLen > cap) break;
    kept.push(events[i].line);
    used += entryLen;
  }
  kept.reverse();

  const text = `${header}${kept.join('\n')}${kept.length ? '\n' : ''}`;
  return {
    ok: true,
    maxChars: cap,
    charCount: text.length,
    totalEvents: events.length,
    includedEvents: kept.length,
    truncated: kept.length < events.length,
    text,
  };
}

function formatPipelineReport(res) {
  const c = res.counts;
  const lines = [
    'ThumbGate Conjecture Pipeline (Discover -> Critique -> Reproduce -> Grade)',
    `  Discovered: ${c.discovered} | Passed critique: ${c.passedCritique} | Reproduced: ${c.reproduced}`,
    `  Survivors : ${c.survivors} (promote: ${c.promote}, review: ${c.review}) | Quarantined: ${c.quarantine} | Dropped: ${c.dropped}`,
  ];
  if (res.survivors.length === 0) {
    lines.push('  No candidate rules survived critique & replay.');
  } else {
    for (const s of res.survivors) {
      lines.push(`  [${s.grade.tier.toUpperCase()} ${s.grade.score}/100] /${s.candidate.pattern}/ (${s.candidate.tool}) — ${s.grade.rationale}`);
    }
  }
  return lines.join('\n');
}

function parseArgs(argv = []) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const [k, inline] = argv[i].slice(2).split(/=(.*)/s);
    if (inline !== undefined) args[k] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { args[k] = argv[i + 1]; i += 1; } else args[k] = true;
  }
  return args;
}

function loadDefaultLocalInputs(feedbackDir) {
  const dir = feedbackDir || resolveFeedbackDir();
  const feedbackEntries = readJsonlSafe(path.join(dir, 'feedback-log.jsonl'));
  const observedFailures = readJsonSafe(path.join(dir, 'observed-failures.json'), null);
  const auditPath = path.join(dir, 'audit-trail.jsonl');
  const auditEntries = fs.existsSync(auditPath) ? readJsonlSafe(auditPath) : readAuditLog();
  let existingGates = [];
  try {
    const autoGates = readJsonSafe(path.join(dir, 'auto-promoted-gates.json'), null);
    if (autoGates && Array.isArray(autoGates.gates)) existingGates = autoGates.gates;
  } catch { /* optional */ }
  return { feedbackEntries, observedFailures, auditEntries, existingGates };
}

function runCli(argv = [], opts = {}) {
  const { log = console.log, error = console.error } = opts;
  const args = parseArgs(argv);
  const local = opts.inputs || loadDefaultLocalInputs(args['feedback-dir']);

  if (args.gaze) {
    const gaze = buildRawGazeWindow({
      auditEntries: local.auditEntries,
      feedbackEntries: local.feedbackEntries,
      observedFailures: local.observedFailures,
      maxChars: args['max-chars'] ? Number(args['max-chars']) : DEFAULT_GAZE_MAX_CHARS,
    });
    log(args.json ? JSON.stringify(gaze, null, 2) : gaze.text);
    return 0;
  }

  let fileCandidates = [];
  if (args.candidates && typeof args.candidates === 'string') {
    const parsed = readJsonSafe(args.candidates, null);
    if (!Array.isArray(parsed)) {
      error(`Cannot read JSON candidate array from ${args.candidates}`);
      return 1;
    }
    fileCandidates = parsed;
  }

  const res = runConjecturePipeline({
    candidates: fileCandidates,
    feedbackEntries: local.feedbackEntries,
    observedFailures: local.observedFailures,
    auditEntries: local.auditEntries,
    existingGates: local.existingGates,
    days: args.days ? Number(args.days) : 30,
  });

  log(args.json ? JSON.stringify(res, null, 2) : formatPipelineReport(res));
  if (args.check && res.counts.survivors === 0) return 2;
  return 0;
}

module.exports = {
  DEFAULT_GAZE_MAX_CHARS,
  SAFE_CANARY_COMMANDS,
  discoverCandidates,
  critiqueCandidate,
  reproduceCandidate,
  gradeCandidate,
  runConjecturePipeline,
  buildRawGazeWindow,
  formatPipelineReport,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
