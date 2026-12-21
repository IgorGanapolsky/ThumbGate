#!/usr/bin/env node
'use strict';

/**
 * Plan Gate — implementing the CodeRabbit "Planning-First" pattern.
 *
 * 1. (Static) Validates structured 'PLAN.md' / 'PRD' content (used in loop-closure).
 * 2. (Dynamic) Intercepts high-risk tool calls during agent execution.
 */

const crypto = require('node:crypto');
const fs = require('fs');
const os = require('node:os');
const path = require('path');
const { withJsonStore } = require('./file-ledger-lock');
const { canonicalizeToolCall } = require('./harness-tool-names');

const RISK_TOOLS = ['Bash', 'Write', 'Edit', 'Deploy'];
const WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode']);
const PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({
  minFiles: 3,
  maxFilesPerSession: 100,
  maxSessions: 100,
  ttlDays: 7,
  transcriptMaxBytes: 262144,
  rewarnStep: 3,
});
const DAY_MS = 24 * 60 * 60 * 1000;
const NOOP = () => {};

// ---------------------------------------------------------------------------
// Gate validators (Legacy / Loop Closure)
// ---------------------------------------------------------------------------

function countTableRows(content, sectionHeading) {
  const sectionRegex = new RegExp(
    `#+\\s*${sectionHeading}[^\\n]*\\n([\\s\\S]*?)(?=\\n#+\\s|$)`,
  );
  const match = content.match(sectionRegex);
  if (!match) return 0;

  const lines = match[1].split('\n').filter((l) => l.trim().startsWith('|'));
  // Subtract header row and separator row
  const dataRows = lines.filter(
    (l) => !/^\|\s*-+/.test(l.trim()) && !/^\|\s*:?-+/.test(l.trim()),
  );
  // First row is the header
  return Math.max(0, dataRows.length - 1);
}

function countContracts(content) {
  const sectionRegex = /#+\s*Contracts[^\n]*\n([\s\S]*?)(?=\n#+\s|$)/;
  const match = content.match(sectionRegex);
  if (!match) return 0;

  const section = match[1];
  // Find code blocks and look for interface/type keywords inside them
  const codeBlockRegex = /```[\s\S]*?```/g;
  let count = 0;
  let blockMatch;
  while ((blockMatch = codeBlockRegex.exec(section)) !== null) {
    const block = blockMatch[0];
    const interfaceMatches = block.match(/\b(interface|type)\s+\w+/g);
    if (interfaceMatches) count += interfaceMatches.length;
  }
  return count;
}

function countValidationScenarios(content) {
  const sectionRegex =
    /#+\s*Validation\s+Checklist[^\n]*\n([\s\S]*?)(?=\n#+\s|$)/;
  const match = content.match(sectionRegex);
  if (!match) return 0;

  const lines = match[1].split('\n');
  return lines.filter((l) => /^\s*-\s*\[\s*\]/.test(l)).length;
}

function getStatus(content) {
  const match = content.match(/#+\s*Status[^\n]*\n\s*(\S+)/);
  return match ? match[1].trim() : null;
}

function validatePlan(content) {
  const questionCount = countTableRows(content, 'Clarifying Questions Resolved');
  const contractCount = countContracts(content);
  const scenarioCount = countValidationScenarios(content);
  const status = getStatus(content);

  const gates = [
    {
      name: 'Clarifying Questions',
      pass: questionCount >= 3,
      detail: `${questionCount} questions resolved`,
    },
    {
      name: 'Contracts Defined',
      pass: contractCount >= 1,
      detail: `${contractCount} interface${contractCount !== 1 ? 's' : ''} found`,
    },
    {
      name: 'Validation Checklist',
      pass: scenarioCount >= 2,
      detail: `${scenarioCount} scenarios defined`,
    },
    {
      name: 'Status',
      pass: status !== 'COMPLETE',
      detail:
        status === 'COMPLETE'
          ? 'COMPLETE (already finished — cannot re-approve)'
          : `${status || 'UNKNOWN'} (not COMPLETE)`,
    },
  ];

  const allPass = gates.every((g) => g.pass);
  return { gates, allPass };
}

function formatReport(result) {
  const lines = result.gates.map(
    (g) => `${g.pass ? '✅' : '❌'} ${g.name}: ${g.detail}`,
  );
  lines.push('');
  lines.push(
    result.allPass
      ? 'RESULT: PASS — all gates satisfied'
      : 'RESULT: BLOCKED — resolve issues above before spawning agents',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Dynamic Gating (CodeRabbit Orchestration Pattern)
// ---------------------------------------------------------------------------

/**
 * Evaluates the planning state for the current tool call.
 */
function evaluatePlanGate(toolName, toolInput, options = {}) {
  if (!RISK_TOOLS.includes(toolName)) return null;

  const projectRoot = options.projectRoot || process.cwd();
  const planPath = path.join(projectRoot, 'PLAN.md');

  // Tier 1: Existence Check
  if (!fs.existsSync(planPath)) {
    return {
      decision: 'warn',
      gate: 'plan-gate-missing',
      message: '⚠️ THUMBGATE: High-risk tool call without a PLAN.md. Please create a plan documenting your intent and assumptions.',
      severity: 'high'
    };
  }

  // Tier 2: Alignment Check (Simple)
  const planContent = fs.readFileSync(planPath, 'utf8');
  const action = toolName === 'Bash' ? toolInput.command : toolInput.filePath;
  
  if (action && !planContent.toLowerCase().includes(path.basename(action).toLowerCase())) {
    return {
      decision: 'warn',
      gate: 'plan-gate-drift',
      message: `⚠️ THUMBGATE: Strategic Drift detected. The action "${action}" is not mentioned in your PLAN.md.`,
      severity: 'medium'
    };
  }

  // Tier 3: Implicit Assumption Extraction
  const assumptions = extractAssumptions(planContent);
  if (assumptions.length > 0) {
    return {
      decision: 'warn',
      gate: 'plan-gate-assumptions',
      message: '🔍 THUMBGATE: Explicitly verify these implicit assumptions before proceeding:\n- ' + assumptions.join('\n- '),
      severity: 'medium'
    };
  }

  // Tier 4: Self-Critique / Risk Mitigation Check (Tip #8)
  const hasCritique = /(?:critique|self-critique|risk|mitigation|alternative|flaw|weakness|pitfall)/i.test(planContent);
  if (!hasCritique) {
    return {
      decision: 'warn',
      gate: 'plan-gate-critique-missing',
      message: '🧐 THUMBGATE: No Self-Critique/Risk Analysis detected in your PLAN.md. Please add a "Critique", "Risks", or "Mitigations" section to evaluate potential flaws in this plan before executing high-risk tools.',
      severity: 'medium'
    };
  }

  return null;
}

/**
 * Scans plan content for "Assumes" or "Implicit" keywords.
 */
function extractAssumptions(content) {
  const lines = content.split('\n');
  const assumptions = [];
  const regex = /(?:assume|assumption|implicit|pre-requisite|depends on)s?[:\-]?\s*(.*)/i;
  
  for (const line of lines) {
    const match = line.match(regex);
    if (match && match[1].trim()) {
      assumptions.push(match[1].trim());
    }
  }
  return assumptions.slice(0, 5);
}

// ---------------------------------------------------------------------------
// TG-14: Plan-Then-Execute Check (warn on 3+ file task with no stated plan)
// ---------------------------------------------------------------------------

function isPlanThenExecuteEnabled(env = process.env) {
  return !['off', '0', 'false', 'no'].includes(String((env && env.THUMBGATE_PLAN_THEN_EXECUTE) || '').trim().toLowerCase());
}

function resolveMinFiles(options = {}, env = process.env) {
  const parsed = Number(options.minFiles ?? (env && env.THUMBGATE_PLAN_MIN_FILES));
  return Number.isInteger(parsed) && parsed >= 2 ? parsed : PLAN_THEN_EXECUTE_DEFAULTS.minFiles;
}

function planThenExecuteLedgerPath(options = {}, env = options.env || process.env) {
  if (env && env.THUMBGATE_PLAN_LEDGER_FILE) return env.THUMBGATE_PLAN_LEDGER_FILE;
  return path.join((env && (env.HOME || env.USERPROFILE)) || os.homedir(), '.thumbgate', 'plan-then-execute.json');
}

function isPlanArtifactPath(filePath, cwd = process.cwd()) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const file = filePath.trim();
  if (/^(?:plan|prd|implementation[-_]?plan)\.md$/i.test(path.basename(file))) return true;
  const root = path.resolve(cwd || process.cwd());
  const rel = path.relative(root, path.resolve(root, file)).replaceAll('\\', '/');
  const candidate = (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel : file.replaceAll('\\', '/');
  return /(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i.test(candidate);
}

/** Non-empty string paths a write/edit call touches, resolved against cwd (blank values never become cwd). */
function extractEditedFiles(toolName, toolInput = {}, cwd = process.cwd()) {
  if (!WRITE_EDIT_TOOLS.has(toolName) || !toolInput || typeof toolInput !== 'object') return [];
  const pick = (obj, keys) => keys.map((k) => obj[k]).filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
  const raw = pick(toolInput, ['file_path', 'notebook_path', 'target_file', 'filePath', 'path']);
  for (const edit of Array.isArray(toolInput.edits) ? toolInput.edits : []) {
    if (edit && typeof edit === 'object') raw.push(...pick(edit, ['file_path', 'path', 'target_file', 'filePath']).slice(0, 1));
  }
  const root = path.resolve(cwd || process.cwd());
  return [...new Set(raw.map((p) => path.resolve(root, p)))];
}

function sessionKeyOf(payload = {}, cwd = process.cwd()) {
  const sid = String(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || '').trim();
  return !sid || sid === 'unknown' ? '' : `${sid}::${path.resolve(cwd || process.cwd())}`;
}

/** An active PLAN.md/plan.md: present, non-empty, and not marked COMPLETE (heading or inline form). */
function hasRepoPlanFile(cwd, options = {}) {
  if (options.checkRepoPlan === false) return false;
  for (const name of ['PLAN.md', 'plan.md']) {
    try {
      const full = path.join(path.resolve(cwd || process.cwd()), name);
      if (!fs.existsSync(full)) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (!content.trim() || String(getStatus(content) || '').toUpperCase() === 'COMPLETE') continue;
      if (/^\s*\*{0,2}status\*{0,2}\s*:\s*complete\b/im.test(content)) continue;
      return true;
    } catch { /* unreadable PLAN.md: fail open */ }
  }
  return false;
}

const stripSystemReminders = (text) => String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
const stripFencedCode = (text) => String(text || '').replace(/```[\s\S]*?```/g, '');

const PLAN_TEXT_PATTERNS = [
  /^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b[^\n]*\n+\s*\S.{7,}/im,
  /^\s*(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\s*:\s*(?:\S.{7,}|[^\n]*\n+\s*\S.{7,})/im,
  /(?:^|\n)\s*(?:here(?:'s| is)\s+(?:the|a|my)\s+(?:short\s+)?plan|i(?:'ll| will)\s+(?:proceed|implement|update|make\s+these\s+changes)\s*(?:in\s+(?:this\s+order|steps)|as\s+follows)?|steps\s+to\s+fix)[^\n]*\n(?:\s*(?:\d+[.)]|[-*])\s+\S.{5,}\n?){2,}/im,
];

/** A stated plan needs a plan heading/prefix with a body, or an intent lead-in plus 2+ steps; bare bullet lists do not count. */
function hasStatedPlanInText(text) {
  const cleaned = stripFencedCode(stripSystemReminders(text));
  return Boolean(cleaned.trim()) && PLAN_TEXT_PATTERNS.some((re) => re.test(cleaned));
}

/** Last maxBytes of the transcript, starting on a whole line; startOffset is that line's byte offset in the file. */
function readTranscriptTail(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  const empty = { text: '', startOffset: 0 };
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fs.existsSync(transcriptPath)) return empty;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = Number(fs.fstatSync(fd).size) || 0;
    const offset = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - offset);
    const slice = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, offset));
    if (offset === 0) return { text: slice.toString('utf8'), startOffset: 0 };
    const nl = slice.indexOf(0x0a);
    return nl === -1 ? { text: '', startOffset: size } : { text: slice.subarray(nl + 1).toString('utf8'), startOffset: offset + nl + 1 };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Text of a real human prompt, or null for meta entries and tool_result turns carrying only reminders. */
function extractHumanPromptText(entry) {
  if (!entry || typeof entry !== 'object' || entry.isMeta === true) return null;
  if ((entry.type || (entry.message && entry.message.role)) !== 'user') return null;
  const content = entry.message ? entry.message.content : entry.content;
  if (typeof content === 'string') return stripSystemReminders(content).trim() || null;
  if (!Array.isArray(content)) return null;
  const blocks = content.filter((b) => b && b.type !== 'tool_result');
  const texts = blocks.filter((b) => b.type === 'text').map((b) => stripSystemReminders(b.text).trim()).filter(Boolean);
  if (texts.length) return texts.join('\n');
  return blocks.some((b) => b.type !== 'text') ? '[non-text-prompt]' : null;
}

/** Scan back to the latest human prompt: did the assistant plan since then, and which turn is this (turnAnchor)? */
function inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  const result = { stated: false, source: null, turnAnchor: '' };
  const { text, startOffset } = readTranscriptTail(transcriptPath, maxBytes);
  if (!text) return result;
  const lines = text.split('\n');
  const offsets = [];
  lines.reduce((at, line) => { offsets.push(at); return at + Buffer.byteLength(line, 'utf8') + 1; }, startOffset);
  const mark = (source) => { result.stated = true; if (!result.source || source === 'planning-tool') result.source = source; };
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const prompt = extractHumanPromptText(entry);
    if (prompt !== null) {
      const id = entry.uuid || entry.timestamp || String(offsets[i]);
      result.turnAnchor = crypto.createHash('sha256').update(`${id}::${prompt}`).digest('hex').slice(0, 16);
      break;
    }
    if ((entry.type || (entry.message && entry.message.role)) !== 'assistant') continue;
    const content = entry.message ? entry.message.content : entry.content;
    if (typeof content === 'string') { if (hasStatedPlanInText(content)) mark('assistant-plan'); continue; }
    for (const b of Array.isArray(content) ? content : []) {
      if (b && b.type === 'tool_use' && PLAN_TOOL_NAMES.has(b.name)) mark('planning-tool');
      else if (b && b.type === 'text' && hasStatedPlanInText(b.text)) mark('assistant-plan');
    }
  }
  return result;
}

function readPlanLedger(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.sessions && typeof parsed.sessions === 'object') return { version: parsed.version || 1, sessions: { ...parsed.sessions } };
  } catch { /* missing or corrupt ledger: start clean */ }
  return { version: 1, sessions: {} };
}

/** Drop sessions idle past ttlDays, then keep the newest maxSessions. */
function prunePlanSessions(sessions, now, cfg) {
  const at = (e) => Date.parse(e.updatedAt || '') || 0;
  return Object.fromEntries(Object.entries(sessions || {})
    .filter(([, e]) => e && typeof e === 'object' && (!Number.isFinite(Date.parse(e.updatedAt || '')) || now - at(e) <= cfg.ttlDays * DAY_MS))
    .sort((a, b) => at(b[1]) - at(a[1]))
    .slice(0, cfg.maxSessions));
}

function formatPlanWarningMessage(files) {
  const more = files.length > 4 ? ` (+${files.length - 4} more)` : '';
  return ['<system-reminder>',
    `[THUMBGATE:plan-then-execute] This task is about to touch ${files.length} files (${files.slice(0, 4).map((f) => path.basename(f)).join(', ')}${more}) with no stated plan.`,
    'Pause and state a short 2 to 5 step plan naming the target files and verification check before continuing multi-file edits to avoid rework.',
    '</system-reminder>'].join('\n');
}

const NO_WARN = Object.freeze({ warn: false, deny: false, message: '', distinctFiles: [], commit: NOOP });

/**
 * TG-14: warn (never deny) when a task reaches minFiles distinct edited files with no stated plan.
 * Default mode reads, evaluates and writes the ledger in one withJsonStore critical section, so parallel
 * edits cannot race. dryRun previews without writing and returns a once-only commit(). Fails open.
 */
function evaluatePlanThenExecute(payload = {}, options = {}) {
  try {
    const env = options.env || process.env;
    if (!isPlanThenExecuteEnabled(env)) return { ...NO_WARN };
    const { toolName, toolInput } = canonicalizeToolCall(payload.tool_name || payload.toolName || '', payload.tool_input || payload.toolInput || {});
    const cwd = path.resolve(payload.cwd || options.cwd || process.cwd());
    const files = extractEditedFiles(toolName, toolInput, cwd);
    if (files.length === 0) return { ...NO_WARN };

    const cfg = { ...PLAN_THEN_EXECUTE_DEFAULTS, ...(options.config || {}), minFiles: resolveMinFiles(options, env) };
    const key = sessionKeyOf(payload, cwd);
    const ledgerFile = planThenExecuteLedgerPath(options, env);
    const now = options.now || Date.now();
    const transcript = inspectTranscriptSinceHumanPrompt(payload.transcript_path, cfg.transcriptMaxBytes);
    const inlineStated = hasStatedPlanInText(payload.assistant_text || payload.last_assistant_message || '');
    const isPlanEdit = files.some((f) => isPlanArtifactPath(f, cwd));

    const evaluateAgainstStore = (store) => {
      store.sessions = prunePlanSessions(store.sessions, now, cfg);
      const prior = key ? store.sessions[key] : null;
      // A new human prompt (turnAnchor) starts a new task: earlier files and plan state no longer apply.
      const fresh = !prior || Boolean(prior.turnAnchor && transcript.turnAnchor && prior.turnAnchor !== transcript.turnAnchor);
      const entry = {
        files: fresh || !Array.isArray(prior.files) ? [] : [...prior.files],
        turnAnchor: transcript.turnAnchor || (fresh ? '' : prior.turnAnchor || ''),
        planArtifactWritten: !fresh && Boolean(prior.planArtifactWritten),
        planConfirmed: !fresh && Boolean(prior.planConfirmed),
        lastWarnedCount: fresh ? 0 : Number(prior.lastWarnedCount) || 0,
        updatedAt: new Date(now).toISOString(),
      };
      let warn = false;
      let message = '';
      if (isPlanEdit) {
        entry.planArtifactWritten = true;
      } else {
        const set = new Set(entry.files);
        for (const f of files) if (set.size < cfg.maxFilesPerSession) set.add(f);
        entry.files = [...set];
        if (entry.files.length >= cfg.minFiles) {
          if (entry.planArtifactWritten || entry.planConfirmed || hasRepoPlanFile(cwd, options) || transcript.stated || inlineStated) {
            entry.planConfirmed = true;
          } else if (entry.lastWarnedCount === 0 || entry.files.length >= entry.lastWarnedCount + cfg.rewarnStep) {
            warn = true;
            entry.lastWarnedCount = entry.files.length;
            message = formatPlanWarningMessage(entry.files);
          }
        }
      }
      if (key) store.sessions[key] = entry;
      return { warn, deny: false, message, distinctFiles: entry.files, dirty: Boolean(key) };
    };
    const lockedUpdate = () => {
      let outcome = null;
      withJsonStore(ledgerFile, (write) => {
        const store = readPlanLedger(ledgerFile);
        outcome = evaluateAgainstStore(store);
        if (outcome.dirty) write(store);
      });
      return outcome;
    };

    if (options.dryRun === true || !key) {
      const { dirty, ...preview } = evaluateAgainstStore(key ? readPlanLedger(ledgerFile) : { version: 1, sessions: {} });
      let committed = false;
      const commit = !key ? NOOP : () => {
        if (committed) return;
        committed = true;
        try { lockedUpdate(); } catch { /* lock contention or disk error: fail open */ }
      };
      return { ...preview, commit };
    }
    const { dirty, ...outcome } = lockedUpdate();
    return { ...outcome, commit: NOOP };
  } catch {
    return { ...NO_WARN };
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function run() {
  const args = process.argv.slice(2);
  const jsonFlag = args.includes('--json');
  const filePath = args.find((a) => a !== '--json');

  if (!filePath) {
    console.error('Usage: node scripts/plan-gate.js <plan-file.md> [--json]');
    process.exit(1);
  }

  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    console.error(`File not found: ${resolved}`);
    process.exit(1);
  }

  const content = fs.readFileSync(resolved, 'utf-8');
  const result = validatePlan(content);

  if (jsonFlag) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatReport(result));
  }

  process.exit(result.allPass ? 0 : 1);
}

// Export for testing
module.exports = {
  validatePlan,
  formatReport,
  countTableRows,
  countContracts,
  countValidationScenarios,
  getStatus,
  evaluatePlanGate,
  extractAssumptions,
  WRITE_EDIT_TOOLS,
  PLAN_TOOL_NAMES,
  PLAN_THEN_EXECUTE_DEFAULTS,
  isPlanThenExecuteEnabled,
  resolveMinFiles,
  planThenExecuteLedgerPath,
  isPlanArtifactPath,
  extractEditedFiles,
  sessionKeyOf,
  hasRepoPlanFile,
  stripSystemReminders,
  stripFencedCode,
  hasStatedPlanInText,
  readTranscriptTail,
  inspectTranscriptSinceHumanPrompt,
  evaluatePlanThenExecute,
};

// Run only when executed directly
if (require.main === module) {
  run();
}
