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
const TERMINAL_PLAN_STATUSES = new Set(['COMPLETE', 'DONE', 'CLOSED']);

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
  return Number.isInteger(parsed) && parsed >= 2 && parsed <= 1000 ? parsed : PLAN_THEN_EXECUTE_DEFAULTS.minFiles;
}

function planThenExecuteLedgerPath(options = {}, env = options.env || process.env) {
  if (options && typeof options.ledgerFile === 'string' && options.ledgerFile.trim()) return options.ledgerFile.trim();
  if (env && env.THUMBGATE_PLAN_LEDGER_FILE) return env.THUMBGATE_PLAN_LEDGER_FILE;
  return path.join((env && (env.HOME || env.USERPROFILE)) || os.homedir(), '.thumbgate', 'plan-then-execute.json');
}

function isPlanArtifactPath(filePath, cwd = process.cwd()) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const normalizedInput = filePath.trim().replaceAll('\\', '/');
  if (/^(?:plan|prd|implementation[-_]?plan)\.md$/i.test(path.posix.basename(normalizedInput))) return true;
  const resolvedRoot = path.resolve(cwd || process.cwd());
  const rel = path.relative(resolvedRoot, path.resolve(resolvedRoot, normalizedInput)).replaceAll('\\', '/');
  const candidate = (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel : normalizedInput;
  return /(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i.test(candidate);
}

function extractEditedFiles(toolName, toolInput = {}, cwd = process.cwd()) {
  if (!WRITE_EDIT_TOOLS.has(toolName) || !toolInput || typeof toolInput !== 'object') return [];
  const root = path.resolve(cwd || process.cwd());
  const rawPaths = [];
  for (const key of ['file_path', 'notebook_path', 'target_file', 'filePath', 'path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) rawPaths.push(toolInput[key].trim());
  }
  if (Array.isArray(toolInput.file_paths)) {
    for (const p of toolInput.file_paths) if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== 'object') continue;
      const found = ['file_path', 'path', 'target_file', 'filePath'].find((k) => typeof edit[k] === 'string' && edit[k].trim());
      if (found) rawPaths.push(edit[found].trim());
    }
  }
  return Array.from(new Set(rawPaths.map((raw) => path.resolve(root, raw))));
}

function firstValidId(candidates) {
  for (const candidate of candidates) {
    const val = String(candidate || '').trim();
    if (val && val !== 'unknown') return val;
  }
  return '';
}

function sessionKeyOf(payload = {}, cwd = process.cwd()) {
  const sid = firstValidId([payload.session_id, payload.sessionId, payload.conversation_id, payload.conversationId]);
  if (!sid) return '';
  const agentId = firstValidId([payload.agent_id, payload.agentId]);
  const resolvedCwd = path.resolve(cwd || process.cwd());
  return agentId ? `${sid}::${agentId}::${resolvedCwd}` : `${sid}::${resolvedCwd}`;
}

function normalizeStatusToken(raw) {
  return String(raw || '').replace(/[*_#`]/g, '').trim().toUpperCase();
}

function hasRepoPlanFile(cwd, options = {}, now = Date.now()) {
  if (options.checkRepoPlan === false) return false;
  const maxAgeDays = Number.isFinite(Number(options.planFileMaxAgeDays)) ? Number(options.planFileMaxAgeDays) : PLAN_THEN_EXECUTE_DEFAULTS.ttlDays;
  const root = path.resolve(cwd || process.cwd());
  for (const name of ['PLAN.md', 'plan.md']) {
    const full = path.join(root, name);
    try {
      if (!fs.existsSync(full)) continue;
      if (maxAgeDays > 0 && now - fs.statSync(full).mtimeMs > maxAgeDays * DAY_MS) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (!content || !content.trim()) continue;
      if (TERMINAL_PLAN_STATUSES.has(normalizeStatusToken(getStatus(content)))) continue;
      if (/^\s*(?:#{1,4}\s*)?\*{0,2}status\*{0,2}\s*:\s*\*{0,2}(?:complete|done|closed)\b/im.test(content)) continue;
      return true;
    } catch { /* Fail open on unreadable PLAN.md */ }
  }
  return false;
}

// Linear indexOf scanners avoid CodeQL polynomial-ReDoS and bad-tag-filter alerts while keeping unclosed delimiters.
function stripDelimitedBlocks(text, openToken, closeToken, caseInsensitive = false) {
  const src = String(text || '');
  if (!src) return '';
  const hay = caseInsensitive ? src.toLowerCase() : src;
  const open = caseInsensitive ? openToken.toLowerCase() : openToken;
  const close = caseInsensitive ? closeToken.toLowerCase() : closeToken;
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const start = hay.indexOf(open, pos);
    const end = start === -1 ? -1 : hay.indexOf(close, start + open.length);
    if (start === -1 || end === -1) { out += src.slice(pos); break; }
    out += src.slice(pos, start);
    pos = end + close.length;
  }
  return out;
}

const stripSystemReminders = (text) => stripDelimitedBlocks(text, '<system-reminder>', '</system-reminder>', true);
const stripFencedCode = (text) => stripDelimitedBlocks(text, '```', '```', false);

function hasStatedPlanInText(text) {
  const cleaned = stripFencedCode(stripSystemReminders(text));
  if (!cleaned.trim()) return false;
  return /^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b[^\n]*\n+\s*\S.{7,}/im.test(cleaned)
    || /^\s*(?:[-*]\s+)?\*{0,2}(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\*{0,2}\s*:\s*(?:\S.{7,}|[^\n]*\n+\s*\S.{7,})/im.test(cleaned)
    || /(?:^|\n)\s*(?:here(?:'s| is)\s+(?:the|a|my)\s+(?:short\s+)?plan|i(?:'ll| will)\s+(?:proceed|implement|update|make\s+these\s+changes)\s*(?:in\s+(?:this\s+order|steps)|as\s+follows)?|steps\s+to\s+fix)[^\n]*\n(?:\s*(?:\d+[.)]|[-*])\s+\S.{5,}\n?){2,}/im.test(cleaned);
}

function readTranscriptTail(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return { text: '', startOffset: 0 };
  let fd;
  try {
    if (!fs.existsSync(transcriptPath)) return { text: '', startOffset: 0 };
    fd = fs.openSync(transcriptPath, 'r');
    const size = Number(fs.fstatSync(fd).size) || 0;
    if (size === 0) return { text: '', startOffset: 0 };
    const rawOffset = Math.max(0, size - maxBytes);
    const buf = Buffer.allocUnsafe(size - rawOffset);
    const slice = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, rawOffset));
    if (rawOffset > 0) {
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx === -1) return { text: '', startOffset: size };
      return { text: slice.subarray(nlIdx + 1).toString('utf8'), startOffset: rawOffset + nlIdx + 1 };
    }
    return { text: slice.toString('utf8'), startOffset: 0 };
  } catch { return { text: '', startOffset: 0 }; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

const unwrapMessage = (entry) => (entry.message && typeof entry.message === 'object' ? entry.message : entry);

function normalizeTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'response_item') return entry;
  const item = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  if (item.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
    const content = Array.isArray(item.content)
      ? item.content.filter((c) => c && typeof c.text === 'string').map((c) => ({ type: 'text', text: c.text }))
      : [];
    return { type: item.role, uuid: item.id || entry.uuid, timestamp: entry.timestamp, message: { role: item.role, content } };
  }
  if ((item.type === 'function_call' || item.type === 'custom_tool_call') && typeof item.name === 'string' && item.name.trim()) {
    return { type: 'assistant', timestamp: entry.timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', name: item.name.trim() }] } };
  }
  return entry;
}

function extractHumanPromptText(entry) {
  if (!entry || typeof entry !== 'object' || entry.isMeta === true || entry.isSidechain === true) return null;
  const msg = unwrapMessage(entry);
  if ((entry.type || msg.role) !== 'user') return null;
  const content = msg.content;
  if (typeof content === 'string') {
    const stripped = stripSystemReminders(content).trim();
    return stripped.length > 0 ? stripped : null;
  }
  if (!Array.isArray(content)) return null;
  const nonToolBlocks = content.filter((b) => b && b.type !== 'tool_result');
  if (nonToolBlocks.length === 0) return null;
  const textParts = [];
  let hasMeaningfulBlock = false;
  for (const block of nonToolBlocks) {
    if (block.type !== 'text') { hasMeaningfulBlock = true; continue; }
    const stripped = stripSystemReminders(block.text || '').trim();
    if (stripped.length > 0) { hasMeaningfulBlock = true; textParts.push(stripped); }
  }
  if (!hasMeaningfulBlock) return null;
  return textParts.length > 0 ? textParts.join('\n') : '[non-text-prompt]';
}

function inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  const result = { stated: false, source: null, turnAnchor: '' };
  const { text, startOffset } = readTranscriptTail(transcriptPath, maxBytes);
  if (!text) return result;
  const rawLines = text.split('\n');
  const offsets = new Array(rawLines.length);
  for (let i = 0, cursor = startOffset; i < rawLines.length; i += 1) {
    offsets[i] = cursor;
    cursor += Buffer.byteLength(rawLines[i], 'utf8') + 1;
  }
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const line = rawLines[i].trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object' || entry.isSidechain === true) continue;
    entry = normalizeTranscriptEntry(entry);
    const promptText = extractHumanPromptText(entry);
    if (promptText !== null) {
      const id = entry.uuid || entry.timestamp || String(offsets[i]);
      result.turnAnchor = crypto.createHash('sha256').update(`${id}::${promptText}`).digest('hex').slice(0, 16);
      break;
    }
    const msg = unwrapMessage(entry);
    if ((entry.type || msg.role) !== 'assistant') continue;
    const content = msg.content;
    if (typeof content === 'string') {
      if (hasStatedPlanInText(content)) { result.stated = true; if (!result.source) result.source = 'assistant-plan'; }
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use' && PLAN_TOOL_NAMES.has(block.name)) { result.stated = true; result.source = 'planning-tool'; }
        else if (block.type === 'text' && hasStatedPlanInText(block.text)) { result.stated = true; if (!result.source) result.source = 'assistant-plan'; }
      }
    }
  }
  return result;
}

function readPlanLedger(file) {
  try {
    if (!fs.existsSync(file)) return { version: 1, sessions: {} };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
      return { version: parsed.version || 1, sessions: { ...parsed.sessions } };
    }
  } catch { /* Missing or corrupt ledger: start clean */ }
  return { version: 1, sessions: {} };
}

function prunePlanSessions(sessions, now, cfg) {
  const entries = Object.entries(sessions || {}).filter(([, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const updated = Date.parse(entry.updatedAt || '');
    return Number.isFinite(updated) && now - updated <= cfg.ttlDays * DAY_MS;
  });
  entries.sort((a, b) => (Date.parse(b[1].updatedAt || '') || 0) - (Date.parse(a[1].updatedAt || '') || 0));
  return Object.fromEntries(entries.slice(0, cfg.maxSessions));
}

function formatPlanWarningMessage(projectedFiles) {
  const sample = projectedFiles.slice(0, 4).map((f) => path.basename(f)).join(', ');
  const more = projectedFiles.length > 4 ? ` (+${projectedFiles.length - 4} more)` : '';
  return [
    '<system-reminder>',
    `[THUMBGATE:plan-then-execute] This task is about to touch ${projectedFiles.length} files (${sample}${more}) with no stated plan.`,
    'Pause and state a short 2 to 5 step plan naming the target files and verification check before continuing multi-file edits to avoid rework.',
    '</system-reminder>',
  ].join('\n');
}

function buildSessionState(prior, shouldReset, turnAnchor, now) {
  const base = (!prior || shouldReset)
    ? { files: [], turnAnchor: '', planArtifactWritten: false, planConfirmed: false, lastWarnedCount: 0, updatedAt: new Date(now).toISOString() }
    : { files: Array.isArray(prior.files) ? [...prior.files] : [], turnAnchor: prior.turnAnchor || '', planArtifactWritten: Boolean(prior.planArtifactWritten), planConfirmed: Boolean(prior.planConfirmed), lastWarnedCount: Number(prior.lastWarnedCount) || 0, updatedAt: prior.updatedAt || new Date(now).toISOString() };
  base.turnAnchor = turnAnchor || base.turnAnchor || '';
  base.updatedAt = new Date(now).toISOString();
  return base;
}

function evaluatePlanThenExecute(payload = {}, options = {}) {
  try {
    const env = options.env || process.env;
    if (!isPlanThenExecuteEnabled(env)) return { warn: false, deny: false, message: '', distinctFiles: [] };
    const rawName = payload.tool_name || payload.toolName || '';
    const rawInput = payload.tool_input || payload.toolInput || {};
    const inputCwd = rawInput && typeof rawInput.cwd === 'string' && rawInput.cwd.trim() ? rawInput.cwd.trim() : '';
    const sessionCwd = path.resolve(payload.cwd || inputCwd || options.cwd || process.cwd());
    const editCwd = inputCwd ? path.resolve(sessionCwd, inputCwd) : sessionCwd;
    const { toolName, toolInput } = canonicalizeToolCall(rawName, rawInput, { cwd: editCwd });
    const files = extractEditedFiles(toolName, toolInput, editCwd);
    const isPlanTool = PLAN_TOOL_NAMES.has(rawName) || PLAN_TOOL_NAMES.has(toolName);
    const cfg = { ...PLAN_THEN_EXECUTE_DEFAULTS, ...(options.config || {}), minFiles: resolveMinFiles(options, env) };
    const key = sessionKeyOf(payload, sessionCwd);
    const ledgerFile = planThenExecuteLedgerPath(options, env);
    const now = options.now || Date.now();
    const inlineStated = hasStatedPlanInText(payload.assistant_text || payload.last_assistant_message || '');
    const payloadTurnId = firstValidId([payload.turn_id, payload.turnId]);

    if (files.length === 0) {
      if (options.dryRun === true || !key) return { warn: false, deny: false, message: '', distinctFiles: [] };
      const transcript = (isPlanTool || (!inlineStated && Boolean(payload.transcript_path)))
        ? inspectTranscriptSinceHumanPrompt(payload.transcript_path, cfg.transcriptMaxBytes)
        : { stated: false, source: null, turnAnchor: '' };
      const turnAnchor = transcript.turnAnchor || (payloadTurnId ? `turn:${payloadTurnId}` : '');
      const evidenceStated = Boolean(isPlanTool || inlineStated || transcript.stated);
      if (!evidenceStated && !turnAnchor) return { warn: false, deny: false, message: '', distinctFiles: [] };
      withJsonStore(ledgerFile, (write) => {
        const liveStore = readPlanLedger(ledgerFile);
        liveStore.sessions = prunePlanSessions(liveStore.sessions, now, cfg);
        const prior = liveStore.sessions[key] || null;
        const shouldReset = Boolean(prior && prior.turnAnchor && turnAnchor && prior.turnAnchor !== turnAnchor);
        if (!evidenceStated && !shouldReset) return;
        const base = buildSessionState(prior, shouldReset, turnAnchor, now);
        if (!shouldReset && evidenceStated && prior && prior.planConfirmed && (!turnAnchor || prior.turnAnchor === turnAnchor)) return;
        if (evidenceStated) base.planConfirmed = true;
        liveStore.sessions[key] = base;
        write(liveStore);
      });
      return { warn: false, deny: false, message: '', distinctFiles: [] };
    }

    const maxTrackedFiles = Math.max(cfg.maxFilesPerSession, cfg.minFiles);
    const transcript = inspectTranscriptSinceHumanPrompt(payload.transcript_path, cfg.transcriptMaxBytes);
    const turnAnchor = transcript.turnAnchor || (payloadTurnId ? `turn:${payloadTurnId}` : '');
    const planFiles = files.filter((f) => isPlanArtifactPath(f, sessionCwd));
    const nonPlanFiles = files.filter((f) => !isPlanArtifactPath(f, sessionCwd));

    const evaluateAgainstStore = (store) => {
      store.sessions = prunePlanSessions(store.sessions, now, cfg);
      const prior = (key && store.sessions[key]) ? store.sessions[key] : null;
      const shouldReset = Boolean(prior && prior.turnAnchor && turnAnchor && prior.turnAnchor !== turnAnchor);
      const base = buildSessionState(prior, shouldReset, turnAnchor, now);
      if (planFiles.length > 0) base.planArtifactWritten = true;
      const fileSet = new Set(base.files);
      for (const f of nonPlanFiles) {
        if (fileSet.size >= maxTrackedFiles) break;
        fileSet.add(f);
      }
      const projectedFiles = Array.from(fileSet);
      base.files = projectedFiles;

      let warn = false;
      let message = '';
      const stated = Boolean(base.planArtifactWritten || base.planConfirmed || hasRepoPlanFile(sessionCwd, options, now) || transcript.stated || inlineStated);
      if (stated) base.planConfirmed = true;
      else if (projectedFiles.length >= cfg.minFiles && (base.lastWarnedCount === 0 || projectedFiles.length >= base.lastWarnedCount + cfg.rewarnStep)) {
        warn = true;
        base.lastWarnedCount = projectedFiles.length;
        message = formatPlanWarningMessage(projectedFiles);
      }
      if (key) store.sessions[key] = base;
      return { warn, deny: false, message, distinctFiles: projectedFiles, dirty: Boolean(key) };
    };

    if (options.dryRun === true || !key) {
      const preview = evaluateAgainstStore(key ? readPlanLedger(ledgerFile) : { version: 1, sessions: {} });
      return { warn: preview.warn, deny: false, message: preview.message, distinctFiles: preview.distinctFiles };
    }
    let outcome = { warn: false, deny: false, message: '', distinctFiles: [] };
    withJsonStore(ledgerFile, (write) => {
      const liveStore = readPlanLedger(ledgerFile);
      outcome = evaluateAgainstStore(liveStore);
      if (outcome.dirty) write(liveStore);
    });
    return { warn: outcome.warn, deny: false, message: outcome.message, distinctFiles: outcome.distinctFiles };
  } catch { return { warn: false, deny: false, message: '', distinctFiles: [] }; }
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
  PLAN_THEN_EXECUTE_DEFAULTS,
  sessionKeyOf,
  hasStatedPlanInText,
  evaluatePlanThenExecute,
};

// Run only when executed directly
if (require.main === module) {
  run();
}
