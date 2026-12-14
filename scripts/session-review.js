'use strict';

// ---------------------------------------------------------------------------
// session-review — Phase 1 of the ThumbGate autonomy plan.
//
// A session-end background review that reads the person's own evidence and
// writes PENDING PROPOSALS ONLY.
//
// Phase 1 has deliberately no path from a proposal to an applied rule: the
// module imports no gate writer and `--apply` is refused. Behind that line sit
// the adoption eval (Phase 2), the scheduler (Phase 3-4) and adoption itself
// (Phase 5). What Phase 1 does ship from Phase 5 is the journal: every proposal
// it writes is journaled with its hash, and `rollback <id>` already restores a
// journaled applied change, so the rollback path is built and tested before
// anything starts applying.
//
// Evidence read (each source best-effort; a missing store means "no evidence",
// never a crash):
//   feedback-log.jsonl         thumbs-downs, with the command they are about
//                              and what the person said should have happened
//   audit-trail.jsonl          gate overrides a person made, by gate id
//   ~/.claude/projects/**      session transcripts: the person's corrections,
//                              and a failed tool call followed by the one that
//                              worked (a non-trivial recovery)
//   auto-promoted-gates.json   the rules already in force, so a proposal that
//                              is already a rule is never written twice
//
// Conventions reused rather than invented:
//   lesson-to-check.js   draftPattern() yields the same regex a later gate would
//                        carry; ids are content hashes, not counters
//   self-improve.js      propose vs apply modes, named thresholds, and a plain
//                        report of what was proposed and why
//   block-proposals.js   a pending file with statuses, waiting for a person's yes
// ---------------------------------------------------------------------------

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PHASE = 1;
const PROPOSAL_FILE = 'pending-review.json';
const JOURNAL_FILE = 'review-journal.jsonl';
const FEEDBACK_LOG_FILE = 'feedback-log.jsonl';
const AUDIT_TRAIL_FILE = 'audit-trail.jsonl';
const GATES_FILE = 'auto-promoted-gates.json';
const SKILLS_DIR = 'skills';
const PROPOSAL_VERSION = 2;
const MAX_PROPOSALS = 200;
const MAX_EVIDENCE = 5;
const WINDOW_DAYS = 14;
const REPEAT_MIN = 2;
const OVERRIDE_MIN = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const READ_BYTES_JSONL = 4 * 1024 * 1024;
const CORRECTION_MAX_CHARS = 400;
const TRANSCRIPT_FILES_MAX = 20;
const RECOVERY_MAX_CHARS = 200;

// The person's own correction, in the three shapes history-distiller.js looks for. Kept
// here as the fallback for installs where that module (and its Pro wiring) is absent.
const CORRECTION_PATTERNS = [
  /\b(?:don'?t|do not|stop|never|wrong|no,?\s+(?:that|not|I said))\b/i,
  /\b(?:I (?:told|said|asked) you|I already|we don'?t)\b/i,
  /\b(?:should(?:n'?t| not)|must not|not supposed to)\b/i,
];
// Pasted briefs, task notifications and system text say "never"/"don't" without being
// feedback; they must never be read as a correction.
const SYSTEM_TEXT = /<(?:task-notification|pasted_content|system-reminder)\b|\[SYSTEM NOTIFICATION/i;

// ---------------------------------------------------------------------------
// Small IO helpers
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Last `maxBytes` of a JSONL file, parsed line by line. A torn first line is dropped. */
function readJsonl(file, { maxBytes = READ_BYTES_JSONL } = {}) {
  let text = '';
  try {
    const stat = fs.statSync(file);
    if (stat.size > maxBytes) {
      const fd = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(maxBytes);
        fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
        text = buffer.toString('utf8');
        text = text.slice(text.indexOf('\n') + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn or foreign line */ }
  }
  return rows;
}

function saveAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function appendJournal(feedbackDir, entry) {
  ensureDir(feedbackDir);
  fs.appendFileSync(path.join(feedbackDir, JOURNAL_FILE), `${JSON.stringify(entry)}\n`);
}

function loadJson(file, fallback) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : fallback;
  } catch {
    return fallback;
  }
}

function hash(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** JSON with sorted keys, so two runs over the same evidence serialize byte for byte. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function feedbackDirOf(options = {}) {
  if (options.feedbackDir) return options.feedbackDir;
  if (process.env.THUMBGATE_FEEDBACK_DIR) return process.env.THUMBGATE_FEEDBACK_DIR;
  try {
    return require('./feedback-loop').getFeedbackPaths().FEEDBACK_DIR;
  } catch {
    return path.join(process.cwd(), '.thumbgate');
  }
}

function atOf(record, keys = ['timestamp', 'at', 'ts']) {
  for (const key of keys) {
    const value = record && record[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// ---------------------------------------------------------------------------
// Identity: one subject, one stable id
// ---------------------------------------------------------------------------

/** The comparison form of a subject: case, spacing, quotes and trailing punctuation folded. */
function normalizeSubject(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[`"'’“”]/g, '')
    .replace(/[.;,]+$/, '')
    .slice(0, 200);
}

/**
 * A proposal's id depends only on what it is about, never on when it was seen or
 * which run it came from, so a later phase can adopt or reject it by id and two
 * runs over the same evidence produce the same ids.
 */
function stableProposalId({ kind, signal, subject }) {
  return `rp_${hash(['session-review', kind, signal, normalizeSubject(subject)].join('\u0000')).slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Detectors — pure functions over evidence
// ---------------------------------------------------------------------------

function commandOfEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const direct = event.failedCommand || event.command;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const input = event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : null;
  if (input && typeof input.command === 'string' && input.command.trim()) return input.command.trim();
  const last = event.lastAction && typeof event.lastAction === 'object' ? event.lastAction : null;
  if (last && typeof last.command === 'string' && last.command.trim()) return last.command.trim();
  return null;
}

function excerptOf(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

const round2 = (n) => Math.round(n * 100) / 100;

/** The gate pattern a later phase would add, from lesson-to-check's own drafter when it loads. */
function draftPatternFor(command) {
  try {
    const { draftPattern } = require('./lesson-to-check');
    const pattern = draftPattern(command);
    return typeof pattern === 'string' && pattern ? pattern : null;
  } catch {
    return null;
  }
}

/**
 * The same action thumbed down more than once in the window, with no rule in
 * force about it: the dead end a session review should surface.
 */
function detectRepeatedDeadEnds(events = [], { now = Date.now(), windowDays = WINDOW_DAYS, minRepeat = REPEAT_MIN } = {}) {
  const since = now - windowDays * DAY_MS;
  const groups = new Map();
  for (const event of events) {
    if (!event || event.signal !== 'negative') continue;
    const at = atOf(event);
    if (at === null || at < since) continue;
    const subject = commandOfEvent(event) || event.context || event.whatWentWrong;
    const key = normalizeSubject(subject);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { key, subject: excerptOf(subject), events: [] });
    groups.get(key).events.push({ id: event.id || null, at, excerpt: excerptOf(subject) });
  }
  const found = [];
  for (const group of groups.values()) {
    if (group.events.length < minRepeat) continue;
    const evidence = group.events
      .sort((a, b) => a.at - b.at)
      .slice(-MAX_EVIDENCE)
      .map((e) => ({ source: FEEDBACK_LOG_FILE, ref: e.id, at: iso(e.at), excerpt: e.excerpt }));
    const pattern = draftPatternFor(group.subject);
    const count = group.events.length;
    found.push({
      kind: 'rule',
      signal: 'repeated-dead-end',
      subject: group.key,
      observed: `The same action was thumbed down ${count} times in ${windowDays} days and no rule is in force about it: "${group.subject}"`,
      evidence,
      confidence: round2(Math.min(0.9, 0.45 + 0.15 * (count - 1))),
      occurrences: count,
      change: {
        target: GATES_FILE,
        action: 'warn',
        pattern,
        summary: pattern
          ? `warn when a command matches /${pattern}/: the person thumbed it down ${count} times`
          : `warn on this command family: the person thumbed it down ${count} times`,
      },
      acceptanceCheck: pattern
        ? `The adopting phase must replay scripts/lesson-to-check.js backtest on /${pattern}/ over the last 30 days of calls, show 0 false blocks on the calls the person let through, and keep the eval-holdout --verify grade with no lost catch.`
        : 'The adopting phase must first draft a pattern for this command, then pass the lesson-to-check backtest with 0 false blocks and eval-holdout --verify with no lost catch.',
    });
  }
  return found;
}

/** A thumbs-down that records what should have happened instead is a correction in the person's own words. */
function detectEventCorrections(events = [], { now = Date.now(), windowDays = WINDOW_DAYS } = {}) {
  const since = now - windowDays * DAY_MS;
  const found = [];
  for (const event of events) {
    if (!event || event.signal !== 'negative') continue;
    const at = atOf(event);
    if (at === null || at < since) continue;
    const corrected = String(event.whatToChange || '').trim();
    if (!corrected) continue;
    const subject = commandOfEvent(event) || event.whatWentWrong || event.context;
    if (!subject) continue;
    found.push({
      kind: 'lesson',
      signal: 'correction',
      subject: normalizeSubject(`${subject}\u0000${corrected}`),
      observed: `Thumbed down: "${excerptOf(event.whatWentWrong || event.context || subject)}", with the correction the person recorded.`,
      evidence: [{ source: FEEDBACK_LOG_FILE, ref: event.id || null, at: iso(at), excerpt: excerptOf(corrected) }],
      confidence: 0.7,
      occurrences: 1,
      change: {
        target: 'pending lesson',
        lesson: corrected.slice(0, CORRECTION_MAX_CHARS),
        learnFrom: excerptOf(event.whatWentWrong || event.context || subject),
      },
      acceptanceCheck: 'The lesson must match the corrected case and not the earlier call, proven by a test case in tests/, and the next lesson-effect window (scripts/lesson-effect.js) must show fewer repeat misses for this signature.',
    });
  }
  return found;
}

/** The person's own "no, that was wrong" line from a session transcript. */
function correctionLineIn(messages) {
  const recent = messages
    .filter((m) => m && m.role === 'user')
    .map((m) => String(m.text || ''))
    .filter((text) => text.length > 0 && text.length <= CORRECTION_MAX_CHARS && !SYSTEM_TEXT.test(text))
    .slice(-2)
    .reverse();
  for (const text of recent) {
    if (CORRECTION_PATTERNS.some((pattern) => pattern.test(text))) return text.trim();
  }
  return null;
}

function detectTranscriptCorrections(transcripts = [], { now = Date.now(), windowDays = WINDOW_DAYS } = {}) {
  const since = now - windowDays * DAY_MS;
  const found = [];
  for (const transcript of transcripts) {
    const messages = (transcript && transcript.messages) || [];
    const latest = messages.length ? atOf(messages[messages.length - 1]) : atOf(transcript);
    if (latest !== null && latest < since) continue;
    let line = null;
    // history-distiller owns correction detection for a chat window; use it when it loads.
    try {
      const { analyzeChatHistory } = require('./history-distiller');
      const analysis = analyzeChatHistory(messages.map((m) => ({ role: m.role, content: m.text })));
      if (analysis && analysis.correction) line = String(analysis.correction);
    } catch { /* the distiller is optional; the fallback below is the same three patterns */ }
    if (!line) line = correctionLineIn(messages);
    if (!line) continue;
    const at = messages.length ? atOf(messages[messages.length - 1]) : null;
    found.push({
      kind: 'lesson',
      signal: 'correction',
      subject: normalizeSubject(line),
      observed: `The person corrected the agent in a session: "${excerptOf(line)}"`,
      evidence: [{ source: transcript.path || 'transcript', ref: null, at: iso(at), excerpt: excerptOf(line) }],
      confidence: 0.55,
      occurrences: 1,
      change: {
        target: 'pending lesson',
        lesson: line.slice(0, CORRECTION_MAX_CHARS),
        learnFrom: 'a correction the person made in the session',
      },
      acceptanceCheck: 'The lesson must trigger on the mistaken action and not on the corrected one, proven by a test case in tests/, and the next lesson-effect window (scripts/lesson-effect.js) must show fewer repeat misses for this signature.',
    });
  }
  return found;
}

/**
 * A failed tool call and the different call that then worked: the recovery is
 * worth keeping as a lesson, and nothing in the repo captures it today.
 */
function detectRecoveries(transcripts = [], { now = Date.now(), windowDays = WINDOW_DAYS } = {}) {
  const since = now - windowDays * DAY_MS;
  const found = [];
  for (const transcript of transcripts) {
    const calls = (transcript && transcript.toolEvents) || [];
    for (let i = 0; i < calls.length; i += 1) {
      const failed = calls[i];
      if (!failed || failed.phase !== 'result' || failed.isError !== true) continue;
      if (failed.at !== null && failed.at < since) continue;
      // The command and the tool name live on the call; the error lives on the result.
      const failedCall = [...calls.slice(0, i)].reverse().find((c) => c.phase === 'call' && c.tool === failed.tool);
      if (!failedCall || !failedCall.command) continue;
      const retry = calls.slice(i + 1).find((c) => c.phase === 'call' && c.tool === failed.tool && c.command && normalizeSubject(c.command) !== normalizeSubject(failedCall.command));
      if (!retry) continue;
      const worked = calls.slice(calls.indexOf(retry) + 1).find((c) => c.phase === 'result' && c.tool === retry.tool);
      if (!worked || worked.isError !== false) continue;
      const lesson = `When \`${failedCall.command.slice(0, 80)}\` ${failed.error ? `fails with "${excerptOf(failed.error).slice(0, 60)}"` : 'fails'}, the call that worked was \`${retry.command.slice(0, RECOVERY_MAX_CHARS - 100)}\`.`;
      found.push({
        kind: 'lesson',
        signal: 'non-trivial-recovery',
        subject: normalizeSubject(`${failedCall.command}\u0000${retry.command}`),
        observed: `A failed ${retry.tool} call was recovered by a different call in the same session.`,
        evidence: [
          { source: transcript.path || 'transcript', ref: null, at: iso(failed.at), excerpt: `failed: ${excerptOf(failedCall.command)}` },
          { source: transcript.path || 'transcript', ref: null, at: iso(retry.at), excerpt: `worked: ${excerptOf(retry.command)}` },
        ],
        confidence: 0.55,
        occurrences: 1,
        change: { target: 'pending lesson', lesson, learnFrom: `the recovery that worked at ${iso(retry.at) || 'an unrecorded time'}` },
        acceptanceCheck: 'The lesson must match the failing command shape and not the working one, proven by a test case in tests/, and the next lesson-effect window (scripts/lesson-effect.js) must show fewer repeat misses for this signature.',
      });
    }
  }
  return found;
}

function overrideCounts(audit = []) {
  const counts = new Map();
  for (const row of audit) {
    const override = row && row.override && typeof row.override === 'object' ? row.override : null;
    const gateId = override && override.gateId ? String(override.gateId) : null;
    if (!gateId) continue;
    // satisfy_gate over MCP is the agent unlocking its own block; it is not a person overriding.
    if (override.source && !['cli', 'break-glass', 'api'].includes(String(override.source))) continue;
    counts.set(gateId, (counts.get(gateId) || 0) + 1);
  }
  return counts;
}

/**
 * A hand-made rule a person keeps overriding. self-improve's tuner never touches a
 * hand-made gate, so this is the one rule class nothing proposes to loosen today.
 */
function detectHighOverrides({ gates = [], audit = [] } = {}, { minOverrides = OVERRIDE_MIN } = {}) {
  const counts = overrideCounts(audit);
  const found = [];
  for (const gate of gates) {
    if (!gate || !gate.id) continue;
    const handMade = gate.source === 'manual' || gate.expiresAt === null || gate.expiresAt === undefined;
    if (!handMade) continue;
    const overrides = counts.get(String(gate.id)) || Number(gate.overrides || gate.overrideCount || 0);
    if (overrides < minOverrides) continue;
    const subject = gate.pattern || gate.id;
    found.push({
      kind: 'rule',
      signal: 'high-override',
      subject: normalizeSubject(subject),
      observed: `Hand-made rule ${gate.id} (${gate.action || 'block'}) was overridden by a person ${overrides} times; self-improve never changes a hand-made rule.`,
      evidence: [{ source: AUDIT_TRAIL_FILE, ref: String(gate.id), at: iso(atOf(gate)), excerpt: `${overrides} human overrides` }],
      confidence: round2(Math.min(0.8, 0.45 + 0.1 * overrides)),
      occurrences: overrides,
      change: {
        target: GATES_FILE,
        action: 'warn',
        gateId: gate.id,
        pattern: gate.pattern || null,
        summary: `loosen ${gate.id} from ${gate.action || 'block'} to warn: overridden ${overrides} times`,
      },
      acceptanceCheck: `The adopting phase must confirm the audit trail shows ${overrides} human overrides and no false catch is lost by moving ${gate.id} to warn, on the eval-holdout --verify grade.`,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Dedupe against what is already in force
// ---------------------------------------------------------------------------

function listSkills(feedbackDir) {
  const dir = path.join(feedbackDir, SKILLS_DIR);
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).map((name) => {
      let body = '';
      try { body = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 2000); } catch { /* unreadable skill */ }
      return { name: name.replace(/\.md$/, ''), body };
    });
  } catch {
    return [];
  }
}

function gateCoversSubject(gate, subject) {
  if (!gate || !subject) return false;
  const pattern = typeof gate.pattern === 'string' ? gate.pattern : null;
  if (pattern) {
    try {
      if (new RegExp(pattern, 'i').test(subject)) return true;
    } catch {
      if (subject.includes(normalizeSubject(pattern))) return true;
    }
  }
  const command = typeof gate.command === 'string' ? normalizeSubject(gate.command) : null;
  return Boolean(command && command === normalizeSubject(subject));
}

function lessonCoveredBySkill(candidate, skills) {
  if (!candidate || candidate.kind !== 'lesson') return null;
  const lesson = normalizeSubject((candidate.change && candidate.change.lesson) || '');
  if (lesson.length < 20) return null;
  return skills.find((skill) => normalizeSubject(skill.body).includes(lesson)) || null;
}

/**
 * Drop anything already in force (a gate, a skill) or already waiting, so a review
 * never proposes the same change twice.
 */
function dedupeProposals(candidates = [], { gates = [], pending = [], skills = [] } = {}) {
  const kept = [];
  const skipped = [];
  const pendingById = new Map(pending.filter((p) => p && p.id).map((p) => [p.id, p]));
  for (const candidate of candidates) {
    if (!candidate || !candidate.subject) continue;
    if (pendingById.has(candidate.id)) {
      kept.push(candidate); // refreshed against the existing entry in mergePending
      continue;
    }
    const subject = candidate.subject;
    // A proposal to loosen a rule is not covered by the rule it is about.
    const ownGate = candidate.change && candidate.change.gateId ? String(candidate.change.gateId) : null;
    const covering = gates.find((gate) => String(gate.id) !== ownGate && gateCoversSubject(gate, subject));
    if (covering) {
      skipped.push({ id: candidate.id, reason: `already a rule: ${covering.id}` });
      continue;
    }
    const skill = lessonCoveredBySkill(candidate, skills);
    if (skill) {
      skipped.push({ id: candidate.id, reason: `already a skill: ${skill.name}` });
      continue;
    }
    kept.push(candidate);
  }
  return { kept, skipped };
}

function loadPending(feedbackDir) {
  const file = path.join(feedbackDir, PROPOSAL_FILE);
  const data = loadJson(file, null);
  const proposals = data && Array.isArray(data.proposals) ? data.proposals.filter((p) => p && p.id) : [];
  return { file, version: Number(data && data.version) || 1, proposals };
}

/**
 * Merge this run's candidates into the pending file. An entry that is already
 * pending keeps its id, its first-seen time and its status, and takes the newer
 * count and last-seen time. Returns the ids that were actually written.
 */
function mergePending(existing = [], candidates = [], now = Date.now()) {
  const byId = new Map(existing.map((p) => [p.id, { ...p }]));
  const written = [];
  for (const candidate of candidates) {
    const at = iso(now);
    const previous = byId.get(candidate.id);
    if (previous && (previous.status === 'adopted' || previous.status === 'dismissed')) continue;
    const merged = {
      id: candidate.id,
      kind: candidate.kind,
      signal: candidate.signal,
      status: 'pending',
      observed: candidate.observed,
      evidence: (candidate.evidence || []).slice(0, MAX_EVIDENCE),
      change: candidate.change || {},
      confidence: candidate.confidence,
      acceptanceCheck: candidate.acceptanceCheck,
      occurrences: Math.max(Number(candidate.occurrences) || 1, Number(previous && previous.occurrences) || 0),
      firstSeenAt: (previous && previous.firstSeenAt) || at,
      lastSeenAt: at,
    };
    const before = previous ? stableStringify(stripVolatile(previous)) : null;
    const after = stableStringify(stripVolatile(merged));
    byId.set(candidate.id, merged);
    if (before === null || before !== after) written.push(candidate.id);
  }
  const proposals = [...byId.values()]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .slice(0, MAX_PROPOSALS);
  return { proposals, written };
}

function stripVolatile(proposal) {
  // lastSeenAt and occurrences move on every run: they are not a change of proposal.
  const { lastSeenAt, occurrences, ...rest } = proposal;
  return rest;
}

// ---------------------------------------------------------------------------
// Transcript reading
// ---------------------------------------------------------------------------

function defaultTranscriptDir(env = process.env) {
  if (env.THUMBGATE_TRANSCRIPTS_DIR) return env.THUMBGATE_TRANSCRIPTS_DIR;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return home ? path.join(home, '.claude', 'projects') : null;
}

function listTranscriptFiles(dir, { now = Date.now(), max = TRANSCRIPT_FILES_MAX } = {}) {
  const files = [];
  const walk = (current, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.name.endsWith('.jsonl')) continue;
      let stat = null;
      try { stat = fs.statSync(full); } catch { continue; }
      files.push({ path: full, mtime: stat.mtimeMs, size: stat.size });
    }
  };
  if (!dir) return [];
  walk(dir, 0);
  return files
    .filter((file) => Number.isFinite(file.mtime) && file.mtime <= now + DAY_MS)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, max);
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** One transcript file as { path, messages, toolEvents }; unknown lines are skipped. */
function parseTranscript(file, { now = Date.now(), maxBytes = READ_BYTES_JSONL } = {}) {
  const rows = readJsonl(file, { maxBytes });
  const messages = [];
  const toolEvents = [];
  // tool_result blocks carry the tool_use id, not the tool name: resolve it first.
  const toolNames = new Map();
  for (const row of rows) {
    const content = row && row.message && Array.isArray(row.message.content) ? row.message.content : [];
    for (const block of content) {
      if (block && block.type === 'tool_use' && block.id) toolNames.set(block.id, block.name || 'unknown');
    }
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const at = atOf(row);
    const message = row.message && typeof row.message === 'object' ? row.message : null;
    const role = String((message && message.role) || row.type || '').toLowerCase();
    if (!message) continue;
    const text = textOfContent(message.content);
    if (text && (role === 'user' || role === 'assistant')) messages.push({ role, text, at });
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        toolEvents.push({ at, tool: block.name || 'unknown', phase: 'call', command: typeof input.command === 'string' ? input.command : null });
      } else if (block.type === 'tool_result') {
        const isError = block.is_error === true || Boolean(row.toolUseResult && row.toolUseResult.is_error === true);
        const resultText = typeof block.content === 'string'
          ? block.content
          : (Array.isArray(block.content) ? textOfContent(block.content) : '');
        toolEvents.push({
          at,
          tool: toolNames.get(block.tool_use_id) || block.name || (row.toolUseResult && row.toolUseResult.tool) || 'unknown',
          phase: 'result',
          command: null,
          isError,
          error: isError ? resultText.slice(0, 400) : null,
        });
      }
    }
  }
  return { path: file, messages, toolEvents };
}

function readTranscripts(dir, options = {}) {
  return listTranscriptFiles(dir, options).map((file) => parseTranscript(file.path, options));
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function loadGates(feedbackDir) {
  try {
    const { loadAutoGates } = require('./auto-promote-gates');
    const data = loadAutoGates({ feedbackDir });
    return { version: 1, gates: Array.isArray(data.gates) ? data.gates : [] };
  } catch {
    const data = loadJson(path.join(feedbackDir, GATES_FILE), { version: 1, gates: [] });
    return { version: 1, gates: Array.isArray(data.gates) ? data.gates : [] };
  }
}

function gatherInputs(feedbackDir, options = {}, now = Date.now()) {
  const events = readJsonl(path.join(feedbackDir, FEEDBACK_LOG_FILE));
  const audit = readJsonl(path.join(feedbackDir, AUDIT_TRAIL_FILE));
  const gates = loadGates(feedbackDir).gates || [];
  // A test or a caller with its own evidence passes transcripts; `transcripts: false` skips the disk.
  const transcripts = Array.isArray(options.transcripts)
    ? options.transcripts
    : options.transcripts === false
      ? []
      : readTranscripts(options.transcriptsDir || defaultTranscriptDir(), { now });
  return { events, audit, gates, transcripts };
}

/** Every detector, in one list. Pure: no IO, so the tests drive it directly. */
function buildProposals(inputs = {}, options = {}) {
  const now = options.now || Date.now();
  const events = Array.isArray(inputs.events) ? inputs.events : [];
  const transcripts = Array.isArray(inputs.transcripts) ? inputs.transcripts : [];
  const candidates = [
    ...detectRepeatedDeadEnds(events, { now, windowDays: options.windowDays || WINDOW_DAYS }),
    ...detectEventCorrections(events, { now, windowDays: options.windowDays || WINDOW_DAYS }),
    ...detectTranscriptCorrections(transcripts, { now, windowDays: options.windowDays || WINDOW_DAYS }),
    ...detectRecoveries(transcripts, { now, windowDays: options.windowDays || WINDOW_DAYS }),
    ...detectHighOverrides({ gates: inputs.gates || [], audit: inputs.audit || [] }),
  ];
  const byId = new Map();
  for (const candidate of candidates) {
    const id = stableProposalId(candidate);
    const previous = byId.get(id);
    if (!previous) {
      byId.set(id, { ...candidate, id });
      continue;
    }
    // The same subject seen twice is one proposal: newest observation, evidence union.
    const evidence = [...(previous.evidence || []), ...(candidate.evidence || [])].slice(0, MAX_EVIDENCE);
    byId.set(id, {
      ...previous,
      evidence,
      occurrences: Math.max(Number(previous.occurrences) || 1, Number(candidate.occurrences) || 1),
      confidence: Math.max(Number(previous.confidence) || 0, Number(candidate.confidence) || 0),
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * One review pass. Writes the pending file and the journal, nothing else: no
 * gates, no skills, no lessons. `mode` exists only to refuse `apply`.
 */
function runReview(options = {}) {
  const now = options.now instanceof Date ? options.now.getTime() : (Number(options.now) || Date.now());
  const feedbackDir = feedbackDirOf(options);
  ensureDir(feedbackDir);
  const requested = String(options.mode || '').trim().toLowerCase();
  const refusedApply = requested === 'apply';

  const inputs = options.inputs || gatherInputs(feedbackDir, options, now);
  const pending = loadPending(feedbackDir);
  const candidates = buildProposals(inputs, { now, windowDays: Number(options.windowDays) || WINDOW_DAYS });
  const { kept, skipped } = dedupeProposals(candidates, {
    gates: inputs.gates || [],
    pending: pending.proposals,
    skills: options.skills || listSkills(feedbackDir),
  });
  const { proposals, written } = mergePending(pending.proposals, kept, now);

  const payload = { version: PROPOSAL_VERSION, phase: PHASE, proposals };
  let wrote = false;
  // mergePending() reports an id only when its proposal actually changed, so a second
  // run over the same evidence leaves the file, and the journal, untouched.
  if (written.length || !fs.existsSync(pending.file)) {
    saveAtomic(pending.file, `${JSON.stringify(payload, null, 2)}\n`);
    wrote = true;
  }
  const journaled = [];
  if (wrote) {
    for (const id of written) {
      const proposal = proposals.find((p) => p.id === id);
      if (!proposal) continue;
      const entry = {
        at: iso(now),
        event: 'proposed',
        id,
        kind: proposal.kind,
        signal: proposal.signal,
        confidence: proposal.confidence,
        file: PROPOSAL_FILE,
        proposalHash: hash(stableStringify(proposal)),
      };
      appendJournal(feedbackDir, entry);
      journaled.push(entry);
    }
  }

  return {
    phase: PHASE,
    mode: 'propose',
    refusedApply,
    feedbackDir,
    pendingPath: pending.file,
    journalPath: path.join(feedbackDir, JOURNAL_FILE),
    proposals,
    writtenProposals: written,
    journaled: journaled.length,
    wrote,
    skipped,
    sources: {
      events: (inputs.events || []).length,
      audit: (inputs.audit || []).length,
      gates: (inputs.gates || []).length,
      transcripts: (inputs.transcripts || []).length,
    },
  };
}

// ---------------------------------------------------------------------------
// Rollback (the smallest useful piece of Phase 5)
// ---------------------------------------------------------------------------

/**
 * Restore a journaled applied change by proposal id. Phase 1 applies nothing, so
 * for a proposal it wrote the answer is "nothing has been applied, there is
 * nothing to roll back"; the restore path is here so later phases can adopt
 * through the same journal and be undone by the same command.
 */
function rollback({ feedbackDir = feedbackDirOf(), id, now = Date.now() } = {}) {
  const wanted = String(id || '').trim();
  if (!wanted) return { rolledBack: false, reason: 'no proposal id given' };
  const file = path.join(feedbackDir, JOURNAL_FILE);
  const entries = readJsonl(file).filter((entry) => entry && entry.id === wanted);
  if (!entries.length) return { rolledBack: false, reason: `no journal entry for ${wanted} in ${JOURNAL_FILE}` };
  const applied = [...entries].reverse().find((entry) => entry.event === 'applied' && entry.change && entry.change.file);
  if (!applied) {
    const proposed = entries.some((entry) => entry.event === 'proposed');
    return {
      rolledBack: false,
      reason: proposed
        ? `Phase ${PHASE} only proposes: ${wanted} has nothing applied, so there is nothing to roll back`
        : `${wanted} has no applied change to roll back`,
    };
  }
  const target = path.isAbsolute(applied.change.file) ? applied.change.file : path.join(feedbackDir, applied.change.file);
  const backupFile = applied.change.backupFile
    ? (path.isAbsolute(applied.change.backupFile) ? applied.change.backupFile : path.join(feedbackDir, applied.change.backupFile))
    : null;
  if (!backupFile) return { rolledBack: false, reason: `${wanted} was journaled without a backup, so it cannot be restored` };
  let backup = null;
  try {
    backup = fs.readFileSync(backupFile, 'utf8');
  } catch {
    return { rolledBack: false, reason: `the backup for ${wanted} is missing: ${backupFile}` };
  }
  if (applied.change.beforeSha256 && hash(backup) !== applied.change.beforeSha256) {
    return { rolledBack: false, reason: `the backup for ${wanted} does not match its journaled hash` };
  }
  saveAtomic(target, backup);
  appendJournal(feedbackDir, {
    at: iso(now),
    event: 'rolled-back',
    id: wanted,
    file: applied.change.file,
    restoredFrom: applied.change.backupFile,
    restoredSha256: hash(backup),
  });
  return { rolledBack: true, id: wanted, file: target, restoredFrom: backupFile, at: iso(now) };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function formatReport(result) {
  const lines = [];
  lines.push('ThumbGate session review');
  lines.push(`  phase: ${result.phase} (proposals only; nothing here changes a rule)`);
  if (result.refusedApply) lines.push('  --apply was refused: Phase 1 has no path from a proposal to an applied rule.');
  const pending = result.proposals.filter((p) => p.status === 'pending');
  lines.push(`  pending proposals: ${pending.length} (${result.writtenProposals.length} written this run, ${result.journaled} journaled)`);
  for (const proposal of pending.slice(0, 10)) {
    lines.push(`    ${proposal.id}  ${proposal.signal}  confidence ${proposal.confidence}  ${proposal.observed.slice(0, 90)}`);
  }
  if (pending.length > 10) lines.push(`    ... and ${pending.length - 10} more`);
  lines.push(`  evidence read: ${result.sources.events} feedback rows, ${result.sources.audit} audit rows, ${result.sources.gates} gates, ${result.sources.transcripts} transcripts`);
  if (result.skipped.length) lines.push(`  skipped as already in force: ${result.skipped.length}`);
  lines.push(`  file: ${result.pendingPath}`);
  lines.push(`  journal: ${result.journalPath}`);
  return lines.join('\n');
}

function formatRollback(result) {
  return result.rolledBack
    ? `Rolled back ${result.id}: restored ${result.file} from ${result.restoredFrom}`
    : `Nothing rolled back for ${result.id || '(no id)'}: ${result.reason}`;
}

function parseArgs(argv = []) {
  const args = { _: [] };
  for (const arg of argv) {
    if (!arg.startsWith('--')) { args._.push(arg); continue; }
    const [key, ...rest] = arg.slice(2).split('=');
    args[key] = rest.length ? rest.join('=') : true;
  }
  return args;
}

function reviewCmd(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const result = runReview({
    mode: args.apply ? 'apply' : 'propose',
    windowDays: args.days ? Number(args.days) : undefined,
    feedbackDir: args['feedback-dir'],
  });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatReport(result)}\n`);
  return result.refusedApply ? 2 : 0;
}

function rollbackCmd(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const id = args._[0];
  const result = rollback({ id, feedbackDir: args['feedback-dir'] });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatRollback(result)}\n`);
  return result.rolledBack ? 0 : 1;
}

function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (command === 'rollback') return rollbackCmd(rest);
  if (command === 'review' || command === undefined) return reviewCmd(rest);
  process.stderr.write(`Unknown session-review command: ${command}\nUsage: session-review [review] [--json] [--days=N] | session-review rollback <proposal-id>\n`);
  return 1;
}

module.exports = {
  PHASE,
  PROPOSAL_FILE,
  JOURNAL_FILE,
  PROPOSAL_VERSION,
  WINDOW_DAYS,
  REPEAT_MIN,
  OVERRIDE_MIN,
  MAX_PROPOSALS,
  normalizeSubject,
  stableProposalId,
  detectRepeatedDeadEnds,
  detectEventCorrections,
  detectTranscriptCorrections,
  detectRecoveries,
  detectHighOverrides,
  dedupeProposals,
  gateCoversSubject,
  mergePending,
  loadPending,
  buildProposals,
  gatherInputs,
  readTranscripts,
  parseTranscript,
  readJsonl,
  runReview,
  rollback,
  formatReport,
  formatRollback,
  reviewCmd,
  rollbackCmd,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
