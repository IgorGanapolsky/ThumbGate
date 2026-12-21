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
  const flag = String((env && env.THUMBGATE_PLAN_THEN_EXECUTE) || '').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(flag);
}

function resolveMinFiles(options = {}, env = process.env) {
  const raw = options.minFiles ?? (env && env.THUMBGATE_PLAN_MIN_FILES);
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 2) return parsed;
  return PLAN_THEN_EXECUTE_DEFAULTS.minFiles;
}

function planThenExecuteLedgerPath(options = {}, env = options.env || process.env) {
  if (env && env.THUMBGATE_PLAN_LEDGER_FILE) return env.THUMBGATE_PLAN_LEDGER_FILE;
  const home = (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  return path.join(home, '.thumbgate', 'plan-then-execute.json');
}

function isPlanArtifactPath(filePath, cwd = process.cwd()) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const base = path.basename(filePath.trim());
  if (/^(?:plan|prd|implementation[-_]?plan)\.md$/i.test(base)) return true;
  const resolvedRoot = path.resolve(cwd || process.cwd());
  const resolvedFile = path.resolve(resolvedRoot, filePath.trim());
  const rel = path.relative(resolvedRoot, resolvedFile).replaceAll('\\', '/');
  const candidate = (!rel.startsWith('..') && !path.isAbsolute(rel)) ? rel : filePath.trim().replaceAll('\\', '/');
  return /(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i.test(candidate);
}

function extractEditedFiles(toolName, toolInput = {}, cwd = process.cwd()) {
  if (!WRITE_EDIT_TOOLS.has(toolName) || !toolInput || typeof toolInput !== 'object') return [];
  const root = path.resolve(cwd || process.cwd());
  const rawPaths = [];
  for (const key of ['file_path', 'notebook_path', 'target_file', 'filePath', 'path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
      rawPaths.push(toolInput[key].trim());
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== 'object') continue;
      for (const key of ['file_path', 'path', 'target_file', 'filePath']) {
        if (typeof edit[key] === 'string' && edit[key].trim()) {
          rawPaths.push(edit[key].trim());
          break;
        }
      }
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of rawPaths) {
    const resolved = path.resolve(root, raw);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function sessionKeyOf(payload = {}, cwd = process.cwd()) {
  const sid = String(
    payload.session_id
    || payload.sessionId
    || payload.conversation_id
    || payload.conversationId
    || ''
  ).trim();
  if (!sid || sid === 'unknown') return '';
  return `${sid}::${path.resolve(cwd || process.cwd())}`;
}

function hasRepoPlanFile(cwd, options = {}) {
  if (options.checkRepoPlan === false) return false;
  const root = path.resolve(cwd || process.cwd());
  for (const name of ['PLAN.md', 'plan.md']) {
    const full = path.join(root, name);
    try {
      if (!fs.existsSync(full)) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (!content || !content.trim()) continue;
      const headingStatus = getStatus(content);
      if (headingStatus && headingStatus.toUpperCase() === 'COMPLETE') continue;
      if (/^\s*\*{0,2}status\*{0,2}\s*:\s*complete\b/im.test(content)) continue;
      return true;
    } catch {
      // Fail open on unreadable PLAN.md
    }
  }
  return false;
}

function stripSystemReminders(text) {
  return String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
}

function stripFencedCode(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, '');
}

function hasStatedPlanInText(text) {
  const cleaned = stripFencedCode(stripSystemReminders(text));
  if (!cleaned.trim()) return false;
  if (/^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b[^\n]*\n+\s*\S.{7,}/im.test(cleaned)) {
    return true;
  }
  if (/^\s*(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\s*:\s*(?:\S.{7,}|[^\n]*\n+\s*\S.{7,})/im.test(cleaned)) {
    return true;
  }
  if (/(?:^|\n)\s*(?:here(?:'s| is)\s+(?:the|a|my)\s+(?:short\s+)?plan|i(?:'ll| will)\s+(?:proceed|implement|update|make\s+these\s+changes)\s*(?:in\s+(?:this\s+order|steps)|as\s+follows)?|steps\s+to\s+fix)[^\n]*\n(?:\s*(?:\d+[.)]|[-*])\s+\S.{5,}\n?){2,}/im.test(cleaned)) {
    return true;
  }
  return false;
}

function readTranscriptTail(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return { text: '', startOffset: 0 };
  let fd;
  try {
    if (!fs.existsSync(transcriptPath)) return { text: '', startOffset: 0 };
    fd = fs.openSync(transcriptPath, 'r');
    const stat = fs.fstatSync(fd);
    const size = Number(stat.size) || 0;
    if (size === 0) return { text: '', startOffset: 0 };
    const rawOffset = Math.max(0, size - maxBytes);
    const length = size - rawOffset;
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, rawOffset);
    const slice = buf.subarray(0, bytesRead);
    if (rawOffset > 0) {
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx === -1) return { text: '', startOffset: size };
      return {
        text: slice.subarray(nlIdx + 1).toString('utf8'),
        startOffset: rawOffset + nlIdx + 1,
      };
    }
    return { text: slice.toString('utf8'), startOffset: 0 };
  } catch {
    return { text: '', startOffset: 0 };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractHumanPromptText(entry) {
  if (!entry || typeof entry !== 'object' || entry.isMeta === true) return null;
  const role = entry.type || (entry.message && entry.message.role);
  if (role !== 'user') return null;
  const content = entry.message ? entry.message.content : entry.content;
  if (typeof content === 'string') {
    const stripped = stripSystemReminders(content).trim();
    return stripped.length > 0 ? stripped : null;
  }
  if (Array.isArray(content)) {
    const nonToolBlocks = content.filter((b) => b && b.type !== 'tool_result');
    if (nonToolBlocks.length === 0) return null;
    const textParts = [];
    let hasMeaningfulBlock = false;
    for (const block of nonToolBlocks) {
      if (block.type === 'text') {
        const stripped = stripSystemReminders(block.text || '').trim();
        if (stripped.length > 0) {
          hasMeaningfulBlock = true;
          textParts.push(stripped);
        }
      } else {
        hasMeaningfulBlock = true;
      }
    }
    if (!hasMeaningfulBlock) return null;
    return textParts.length > 0 ? textParts.join('\n') : '[non-text-prompt]';
  }
  return null;
}

function inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes = PLAN_THEN_EXECUTE_DEFAULTS.transcriptMaxBytes) {
  const result = { stated: false, source: null, turnAnchor: '' };
  const { text, startOffset } = readTranscriptTail(transcriptPath, maxBytes);
  if (!text) return result;
  const rawLines = text.split('\n');
  const offsets = new Array(rawLines.length);
  let cursor = startOffset;
  for (let i = 0; i < rawLines.length; i += 1) {
    offsets[i] = cursor;
    cursor += Buffer.byteLength(rawLines[i], 'utf8') + 1;
  }
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const line = rawLines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const promptText = extractHumanPromptText(entry);
    if (promptText !== null) {
      const id = entry.uuid || entry.timestamp || String(offsets[i]);
      result.turnAnchor = crypto.createHash('sha256').update(`${id}::${promptText}`).digest('hex').slice(0, 16);
      break;
    }
    const role = entry.type || (entry.message && entry.message.role);
    if (role === 'assistant') {
      const content = entry.message ? entry.message.content : entry.content;
      if (typeof content === 'string') {
        if (hasStatedPlanInText(content)) {
          result.stated = true;
          if (!result.source) result.source = 'assistant-plan';
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_use' && PLAN_TOOL_NAMES.has(block.name)) {
            result.stated = true;
            result.source = 'planning-tool';
          } else if (block.type === 'text' && hasStatedPlanInText(block.text)) {
            result.stated = true;
            if (!result.source) result.source = 'assistant-plan';
          }
        }
      }
    }
  }
  return result;
}

function readPlanLedger(file) {
  try {
    if (!fs.existsSync(file)) return { version: 1, sessions: {} };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      return { version: parsed.version || 1, sessions: { ...parsed.sessions } };
    }
  } catch {
    // Missing or corrupt ledger: start clean
  }
  return { version: 1, sessions: {} };
}

function prunePlanSessions(sessions, now, cfg) {
  const entries = Object.entries(sessions || {}).filter(([, entry]) => {
    if (!entry || typeof entry !== 'object') return false;
    const updated = Date.parse(entry.updatedAt || '');
    if (!Number.isFinite(updated)) return true;
    return now - updated <= cfg.ttlDays * DAY_MS;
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

function evaluatePlanThenExecute(payload = {}, options = {}) {
  try {
    const env = options.env || process.env;
    if (!isPlanThenExecuteEnabled(env)) {
      return { warn: false, deny: false, message: '', distinctFiles: [], commit: NOOP };
    }
    const rawName = payload.tool_name || payload.toolName || '';
    const rawInput = payload.tool_input || payload.toolInput || {};
    const { toolName, toolInput } = canonicalizeToolCall(rawName, rawInput);
    const cwd = path.resolve(payload.cwd || options.cwd || process.cwd());
    const files = extractEditedFiles(toolName, toolInput, cwd);
    if (files.length === 0) {
      return { warn: false, deny: false, message: '', distinctFiles: [], commit: NOOP };
    }

    const cfg = {
      ...PLAN_THEN_EXECUTE_DEFAULTS,
      ...(options.config || {}),
      minFiles: resolveMinFiles(options, env),
    };
    const key = sessionKeyOf(payload, cwd);
    const ledgerFile = planThenExecuteLedgerPath(options, env);
    const now = options.now || Date.now();
    const transcript = inspectTranscriptSinceHumanPrompt(payload.transcript_path, cfg.transcriptMaxBytes);
    const inlineStated = hasStatedPlanInText(payload.assistant_text || payload.last_assistant_message || '');
    const isPlanEdit = files.some((f) => isPlanArtifactPath(f, cwd));

    const evaluateAgainstStore = (store) => {
      store.sessions = prunePlanSessions(store.sessions, now, cfg);
      const prior = (key && store.sessions[key]) ? store.sessions[key] : null;
      const shouldReset = Boolean(
        prior
        && prior.turnAnchor
        && transcript.turnAnchor
        && prior.turnAnchor !== transcript.turnAnchor
      );
      const base = (!prior || shouldReset)
        ? {
            files: [],
            turnAnchor: '',
            planArtifactWritten: false,
            planConfirmed: false,
            lastWarnedCount: 0,
            updatedAt: new Date(now).toISOString(),
          }
        : {
            files: Array.isArray(prior.files) ? [...prior.files] : [],
            turnAnchor: prior.turnAnchor || '',
            planArtifactWritten: Boolean(prior.planArtifactWritten),
            planConfirmed: Boolean(prior.planConfirmed),
            lastWarnedCount: Number(prior.lastWarnedCount) || 0,
            updatedAt: prior.updatedAt || new Date(now).toISOString(),
          };

      base.turnAnchor = transcript.turnAnchor || base.turnAnchor || '';
      base.updatedAt = new Date(now).toISOString();

      if (isPlanEdit) {
        base.planArtifactWritten = true;
        if (key) store.sessions[key] = base;
        return { warn: false, deny: false, message: '', distinctFiles: base.files, dirty: Boolean(key) };
      }

      const fileSet = new Set(base.files);
      for (const f of files) {
        if (fileSet.size >= cfg.maxFilesPerSession) break;
        fileSet.add(f);
      }
      const projectedFiles = Array.from(fileSet);
      base.files = projectedFiles;

      let warn = false;
      let message = '';
      if (projectedFiles.length >= cfg.minFiles) {
        const stated = Boolean(
          base.planArtifactWritten
          || base.planConfirmed
          || hasRepoPlanFile(cwd, options)
          || transcript.stated
          || inlineStated
        );
        if (stated) {
          base.planConfirmed = true;
        } else if (base.lastWarnedCount === 0 || projectedFiles.length >= base.lastWarnedCount + cfg.rewarnStep) {
          warn = true;
          base.lastWarnedCount = projectedFiles.length;
          message = formatPlanWarningMessage(projectedFiles);
        }
      }

      if (key) store.sessions[key] = base;
      return { warn, deny: false, message, distinctFiles: projectedFiles, dirty: Boolean(key) };
    };

    if (options.dryRun === true || !key) {
      const previewStore = key ? readPlanLedger(ledgerFile) : { version: 1, sessions: {} };
      const preview = evaluateAgainstStore(previewStore);
      let committed = false;
      const commit = !key ? NOOP : () => {
        if (committed) return;
        committed = true;
        try {
          withJsonStore(ledgerFile, (write) => {
            const liveStore = readPlanLedger(ledgerFile);
            const liveOutcome = evaluateAgainstStore(liveStore);
            if (liveOutcome.dirty) write(liveStore);
          });
        } catch {
          // Fail open on lock contention or disk error
        }
      };
      return {
        warn: preview.warn,
        deny: false,
        message: preview.message,
        distinctFiles: preview.distinctFiles,
        commit,
      };
    }

    let outcome = { warn: false, deny: false, message: '', distinctFiles: [] };
    withJsonStore(ledgerFile, (write) => {
      const liveStore = readPlanLedger(ledgerFile);
      outcome = evaluateAgainstStore(liveStore);
      if (outcome.dirty) write(liveStore);
    });
    return {
      warn: outcome.warn,
      deny: false,
      message: outcome.message,
      distinctFiles: outcome.distinctFiles,
      commit: NOOP,
    };
  } catch {
    return { warn: false, deny: false, message: '', distinctFiles: [], commit: NOOP };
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
