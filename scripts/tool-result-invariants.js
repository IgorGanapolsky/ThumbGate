'use strict';

/**
 * PostToolUse semantic & invariant checker (Issue #6739 / AGENT-3962).
 *
 * Catches hidden failures inside nominally successful tool outputs (exit 0,
 * HTTP 200, isError unset) and evaluates project-declared invariants in
 * `.thumbgate/invariants.json`.
 *
 * - Report-only by default (`additionalContext` note); blocks in strict mode.
 * - Never rewrites tool output, never executes external tools, respects a
 *   per-call time budget, redacts audit snippets, and returns `{}` on error.
 * - Disable with `THUMBGATE_SEMANTIC_SCAN=0`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redactSecrets } = require('./secret-redaction');

const SEMANTIC_LOG = 'semantic-flags.jsonl';
const MAX_SCAN_CHARS = 400000;
const MAX_JSON_PARSE_CHARS = 256000;
const MAX_INVARIANTS_BYTES = 256000;
const MAX_PATTERN_CHARS = 256;
const DEFAULT_BUDGET_MS = 100;
const MAX_DEEP_EQUAL_DEPTH = 16;
const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const READ_DOC_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
const SECRET_FIELD_NAME_RE = /(?:api[_-]?key|secret|token|password|passwd|pwd|credential|private[_-]?key|auth(?:orization)?|bearer|cookie|session[_-]?key|client[_-]?secret)/i;

const FAILURE_LINE_PATTERNS = [
  { id: 'exit0-error-prefix', re: /^(?:ERROR|FATAL|FAILED):\s+\S/m, label: 'error prefix line' },
  { id: 'exit0-migration-failed', re: /\bMigration failed\b/, label: 'migration failure' },
  { id: 'exit0-deployment-failed', re: /\bDeployment failed\b/, label: 'deployment failure' },
  { id: 'exit0-rollback-failed', re: /\bRollback failed\b/, label: 'rollback failure' },
  { id: 'exit0-unhandled-rejection', re: /\bUnhandledPromiseRejection\b/, label: 'unhandled promise rejection' },
  { id: 'exit0-python-traceback', re: /^Traceback \(most recent call last\):/m, label: 'Python traceback' },
];

function homeOf(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function isStrictMode(env = process.env) {
  return env.THUMBGATE_SEMANTIC_CHECK_MODE === 'strict'
    || env.THUMBGATE_STRICT_ENFORCEMENT === '1'
    || String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live';
}

function logSemanticFinding(entry, env = process.env) {
  try {
    const file = path.join(homeOf(env), '.thumbgate', SEMANTIC_LOG);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch { /* logging never changes hook behavior */ }
}

function safeSnippet(text, maxLen = 160) {
  return redactSecrets(String(text || '')).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function safeValueForPath(dotPath, value, maxLen = 80) {
  const leaf = String(dotPath || '').trim().split('.').at(-1) || '';
  if (SECRET_FIELD_NAME_RE.test(leaf)) return '[REDACTED:credential-field]';
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (leaf) {
    const rawStr = typeof value === 'string' ? value : serialized;
    const contextProbe = `${leaf}=${rawStr}`;
    if (redactSecrets(contextProbe) !== contextProbe) return '[REDACTED:credential]';
  }
  return safeSnippet(serialized, maxLen);
}

function jsonDeepEqual(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (depth >= MAX_DEEP_EQUAL_DEPTH) return false;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonDeepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!jsonDeepEqual(a[key], b[key], depth + 1)) return false;
  }
  return true;
}

function extractResponseText(response) {
  if (typeof response === 'string') return response.slice(0, MAX_SCAN_CHARS);
  if (response === null || response === undefined) return '';
  if (Array.isArray(response)) {
    const parts = [];
    let total = 0;
    for (const item of response) {
      if (total >= MAX_SCAN_CHARS) break;
      const chunk = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' && typeof item.text === 'string' ? item.text : '');
      if (chunk) {
        parts.push(chunk.slice(0, MAX_SCAN_CHARS - total));
        total += chunk.length;
      }
    }
    if (parts.length) return parts.join('\n');
  }
  if (typeof response === 'object') {
    if (Array.isArray(response.content)) {
      const fromBlocks = extractResponseText(response.content);
      if (fromBlocks) return fromBlocks;
    }
    const textFields = ['stdout', 'stderr', 'output', 'text', 'body', 'message'];
    const parts = [];
    let total = 0;
    for (const key of textFields) {
      if (typeof response[key] === 'string' && response[key]) {
        const piece = response[key].slice(0, MAX_SCAN_CHARS - total);
        parts.push(piece);
        total += piece.length;
      }
      if (total >= MAX_SCAN_CHARS) break;
    }
    if (parts.length) return parts.join('\n');
    try {
      return JSON.stringify(response).slice(0, MAX_SCAN_CHARS);
    } catch {
      return '';
    }
  }
  return String(response).slice(0, MAX_SCAN_CHARS);
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_JSON_PARSE_CHARS) return null;
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function collectJsonPayloads(response) {
  const payloads = [];
  const collectBlockArray = (blocks) => {
    for (const block of blocks) {
      if (block && typeof block === 'object' && typeof block.text === 'string') {
        const parsed = tryParseJson(block.text);
        if (parsed !== null) payloads.push(parsed);
      }
    }
  };
  if (Array.isArray(response)) {
    payloads.push(response);
    collectBlockArray(response);
  } else if (response && typeof response === 'object') {
    payloads.push(response);
    if (Array.isArray(response.content)) {
      collectBlockArray(response.content);
    }
    for (const key of ['body', 'stdout', 'output', 'text']) {
      if (typeof response[key] === 'string') {
        const parsed = tryParseJson(response[key]);
        if (parsed !== null) payloads.push(parsed);
      }
    }
  } else if (typeof response === 'string') {
    const parsed = tryParseJson(response);
    if (parsed !== null) payloads.push(parsed);
  }
  return payloads;
}

function resolveJsonPath(target, dotPath) {
  if (!target || typeof target !== 'object' || typeof dotPath !== 'string' || !dotPath.trim()) {
    return { found: false, value: undefined };
  }
  const normalized = dotPath.trim().replace(/^\$\.?/, '');
  if (!normalized) return { found: true, value: target };
  const segments = normalized.split('.');
  let cur = target;
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_KEYS.has(seg)) return { found: false, value: undefined };
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return { found: false, value: undefined };
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false, value: undefined };
      cur = cur[seg];
    }
  }
  return { found: true, value: cur };
}

function detectHiddenErrors(toolName, response, text, payloads) {
  const findings = [];
  const seen = new Set();
  const pushFinding = (rule, detail) => {
    if (seen.has(rule)) return;
    seen.add(rule);
    findings.push({ kind: 'hidden-error', rule, detail });
  };

  for (const obj of payloads) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    if (obj.isError === true) {
      pushFinding('result-is-error', 'tool response set isError: true');
    }
    if (obj.ok === false) {
      const msg = typeof obj.error === 'string' ? `: ${safeSnippet(obj.error, 100)}` : '';
      pushFinding('result-ok-false', `tool response returned ok: false${msg}`);
    }
    if (obj.success === false) {
      const msg = typeof obj.error === 'string' ? `: ${safeSnippet(obj.error, 100)}` : '';
      pushFinding('result-success-false', `tool response returned success: false${msg}`);
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const first = obj.errors[0];
      const msg = typeof first === 'string'
        ? first
        : (first && typeof first === 'object' && typeof first.message === 'string' ? first.message : '');
      const suffix = msg ? ` (${safeSnippet(msg, 100)})` : '';
      pushFinding('result-errors-array', `tool response returned ${obj.errors.length} error(s)${suffix}`);
    }
  }

  if (!READ_DOC_TOOLS.has(toolName) && text) {
    for (const pat of FAILURE_LINE_PATTERNS) {
      const match = text.match(pat.re);
      if (match) {
        const lineStart = text.lastIndexOf('\n', match.index) + 1;
        const lineEnd = text.indexOf('\n', match.index);
        const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
        pushFinding(pat.id, `${pat.label} inside exit-0/200 output: "${safeSnippet(line, 120)}"`);
        break;
      }
    }
  }

  return findings;
}

function loadProjectInvariants(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return { invariants: [], warning: null };
  const filePath = path.join(projectDir, '.thumbgate', 'invariants.json');
  if (!fs.existsSync(filePath)) return { invariants: [], warning: null };
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_INVARIANTS_BYTES) {
      return { invariants: [], warning: `.thumbgate/invariants.json exceeds ${MAX_INVARIANTS_BYTES} byte limit and was ignored.` };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.invariants)) {
      return { invariants: [], warning: '.thumbgate/invariants.json is missing an "invariants" array and was ignored.' };
    }
    return { invariants: parsed.invariants, warning: null };
  } catch (err) {
    return { invariants: [], warning: `Malformed .thumbgate/invariants.json was ignored (${safeSnippet(err.message, 100)}).` };
  }
}

function matchesToolFilter(toolName, filter) {
  if (!filter || filter === '*') return true;
  if (Array.isArray(filter)) return filter.some((entry) => matchesToolFilter(toolName, entry));
  if (typeof filter !== 'string') return false;
  if (filter.endsWith('*')) return toolName.startsWith(filter.slice(0, -1));
  return toolName === filter;
}

function extractCommandText(input) {
  const ti = input && typeof input.tool_input === 'object' && input.tool_input ? input.tool_input : {};
  for (const key of ['command', 'cmd', 'query', 'sql', 'path', 'file_path']) {
    if (typeof ti[key] === 'string' && ti[key]) return ti[key];
  }
  return '';
}

function globMatchesLinear(pattern, text) {
  let pi = 0;
  let ti = 0;
  let star = -1;
  let match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      star = pi;
      match = ti;
      pi += 1;
    } else if (star >= 0) {
      pi = star + 1;
      match += 1;
      ti = match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

function parseCommandAlternatives(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > MAX_PATTERN_CHARS) return null;
  const alts = pattern.split('|').map((part) => part.trim().toLowerCase()).filter(Boolean);
  return alts.length > 0 ? alts : null;
}

function matchesCommandAlternatives(cmdText, alts) {
  const hay = String(cmdText || '').toLowerCase();
  return alts.some((alt) => (alt.includes('*') || alt.includes('?')
    ? globMatchesLinear(alt, hay)
    : hay.includes(alt)));
}

function extractRowCount(payloads, rowsPath) {
  for (const payload of payloads) {
    if (rowsPath) {
      const res = resolveJsonPath(payload, rowsPath);
      if (res.found && Array.isArray(res.value)) return res.value.length;
      continue;
    }
    if (Array.isArray(payload)) return payload.length;
    if (payload && typeof payload === 'object') {
      for (const key of ['rows', 'items', 'results', 'records', 'data']) {
        if (Array.isArray(payload[key])) return payload[key].length;
      }
    }
  }
  return null;
}

function formatVerifyHint(verifyWith) {
  if (!verifyWith) return '';
  if (typeof verifyWith === 'string') return ` Verify with: ${safeSnippet(verifyWith, 120)}.`;
  if (typeof verifyWith === 'object') {
    const parts = [];
    if (verifyWith.tool) parts.push(String(verifyWith.tool));
    if (verifyWith.description) parts.push(String(verifyWith.description));
    if (parts.length) return ` Verify with: ${safeSnippet(parts.join(' - '), 120)}.`;
  }
  return '';
}

function evaluateDeclaredInvariants(invariants, input, toolName, text, payloads, deadlineMs) {
  const findings = [];
  const warnings = [];
  const cmdText = extractCommandText(input);
  let timedOut = false;
  const expired = () => {
    if (Date.now() > deadlineMs) {
      if (!timedOut) {
        timedOut = true;
        warnings.push('ThumbGate semantic invariant evaluation hit its time budget and stopped early.');
      }
      return true;
    }
    return false;
  };

  for (let i = 0; i < invariants.length; i += 1) {
    if (expired()) break;
    const inv = invariants[i];
    if (!inv || typeof inv !== 'object') continue;
    const id = typeof inv.id === 'string' && inv.id.trim() ? inv.id.trim() : `invariant-${i + 1}`;
    if (!matchesToolFilter(toolName, inv.tool)) continue;
    if (inv.commandPattern !== undefined) {
      const alts = parseCommandAlternatives(inv.commandPattern);
      if (!alts) {
        warnings.push(`Invariant "${id}" has an invalid commandPattern and was skipped.`);
        continue;
      }
      if (!matchesCommandAlternatives(cmdText, alts)) continue;
    }

    const expect = inv.expect && typeof inv.expect === 'object' ? inv.expect : null;
    if (!expect) continue;
    const verifySuffix = formatVerifyHint(expect.verifyWith);

    if (expect.jsonPath) {
      const checks = Array.isArray(expect.jsonPath) ? expect.jsonPath : [expect.jsonPath];
      for (const check of checks) {
        if (expired()) break;
        if (!check || typeof check !== 'object' || typeof check.path !== 'string') continue;
        let matched = null;
        for (const payload of payloads) {
          const res = resolveJsonPath(payload, check.path);
          if (res.found) { matched = res; break; }
        }
        if (check.exists === false) {
          if (matched) {
            findings.push({ kind: 'invariant-failed', rule: id, detail: `JSON path "${check.path}" was expected to be absent.${verifySuffix}` });
          }
        } else if (!matched) {
          findings.push({ kind: 'invariant-failed', rule: id, detail: `expected JSON path "${check.path}" was missing.${verifySuffix}` });
        } else if (Object.prototype.hasOwnProperty.call(check, 'equals') && !jsonDeepEqual(matched.value, check.equals)) {
          findings.push({ kind: 'invariant-failed', rule: id, detail: `JSON path "${check.path}" expected ${safeValueForPath(check.path, check.equals)} but got ${safeValueForPath(check.path, matched.value)}.${verifySuffix}` });
        } else if (Object.prototype.hasOwnProperty.call(check, 'notEquals') && jsonDeepEqual(matched.value, check.notEquals)) {
          findings.push({ kind: 'invariant-failed', rule: id, detail: `JSON path "${check.path}" matched disallowed value ${safeValueForPath(check.path, check.notEquals)}.${verifySuffix}` });
        }
      }
      if (timedOut) break;
    }

    if (Number.isInteger(expect.minRows) && expect.minRows >= 0) {
      if (expired()) break;
      const count = extractRowCount(payloads, expect.rowsPath);
      if (count === null || count < expect.minRows) {
        findings.push({
          kind: 'invariant-failed',
          rule: id,
          detail: `expected at least ${expect.minRows} row(s) but observed ${count === null ? 'none' : count}.${verifySuffix}`,
        });
      }
    }

    if (expect.notContains !== undefined) {
      const terms = Array.isArray(expect.notContains) ? expect.notContains : [expect.notContains];
      const hay = expect.caseInsensitive ? text.toLowerCase() : text;
      for (const rawTerm of terms) {
        if (expired()) break;
        if (typeof rawTerm !== 'string' || !rawTerm) continue;
        const needle = expect.caseInsensitive ? rawTerm.toLowerCase() : rawTerm;
        if (hay.includes(needle)) {
          findings.push({
            kind: 'invariant-failed',
            rule: id,
            detail: `output contained disallowed text "${safeSnippet(rawTerm, 80)}".${verifySuffix}`,
          });
          break;
        }
      }
      if (timedOut) break;
    }
  }

  return { findings, warnings };
}

function checkToolResultSemantics(input = {}, env = process.env, options = {}) {
  try {
    if (env.THUMBGATE_SEMANTIC_SCAN === '0') return { findings: [], warnings: [], strict: false };
    if (!input || input.tool_response === undefined) return { findings: [], warnings: [], strict: false };

    const budgetMs = Number(options.budgetMs || env.THUMBGATE_SEMANTIC_BUDGET_MS || DEFAULT_BUDGET_MS);
    const deadlineMs = Date.now() + (Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_BUDGET_MS);
    const toolName = String(input.tool_name || 'tool');
    const response = input.tool_response;
    const text = extractResponseText(response);
    const payloads = collectJsonPayloads(response);

    const findings = detectHiddenErrors(toolName, response, text, payloads);
    const warnings = [];

    const projectDir = input.cwd || env.CLAUDE_PROJECT_DIR || options.projectDir || '';
    const loaded = loadProjectInvariants(projectDir);
    if (loaded.warning) warnings.push(loaded.warning);
    if (loaded.invariants.length > 0) {
      const invResult = evaluateDeclaredInvariants(loaded.invariants, input, toolName, text, payloads, deadlineMs);
      findings.push(...invResult.findings);
      warnings.push(...invResult.warnings);
    }

    const strict = isStrictMode(env);
    if (findings.length > 0) {
      logSemanticFinding({
        t: new Date().toISOString(),
        tool: toolName,
        strict,
        findings: findings.map((f) => ({ kind: f.kind, rule: f.rule, detail: safeSnippet(f.detail, 200) })),
      }, env);
    }

    return { findings, warnings, strict };
  } catch {
    return { findings: [], warnings: [], strict: false };
  }
}

function formatSemanticHookOutput(result, toolName = 'tool') {
  if (!result) return {};
  const { findings = [], warnings = [], strict = false } = result;
  if (!findings.length && !warnings.length) return {};

  const parts = [];
  if (findings.length) {
    const summary = findings.slice(0, 4).map((f) => `[${f.rule}] ${f.detail}`).join('; ');
    parts.push(`ThumbGate semantic check (${strict ? 'strict block' : 'report-only'}): ${toolName} returned a suspicious or failing result (${summary}). Re-check the outcome before treating this step as complete.`);
  }
  if (warnings.length) {
    parts.push(`ThumbGate invariant config warning: ${warnings.join(' ')}`);
  }

  const additionalContext = parts.join(' ');
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext,
    },
  };
  if (strict && findings.length > 0) {
    out.decision = 'block';
    out.reason = `ThumbGate semantic check blocked ${toolName}: ${findings[0].rule} (${findings[0].detail})`;
  }
  return out;
}

function runCli(stdinText, env = process.env) {
  try {
    const input = String(stdinText || '').trim() ? JSON.parse(stdinText) : {};
    const toolName = String(input.tool_name || 'tool');
    return formatSemanticHookOutput(checkToolResultSemantics(input, env), toolName);
  } catch {
    return {};
  }
}

module.exports = {
  checkToolResultSemantics,
  formatSemanticHookOutput,
  loadProjectInvariants,
  resolveJsonPath,
  runCli,
  SEMANTIC_LOG,
};

if (require.main === module) {
  let text = '';
  try { text = fs.readFileSync(0, 'utf8'); } catch { text = ''; }
  process.stdout.write(`${JSON.stringify(runCli(text))}\n`);
}
