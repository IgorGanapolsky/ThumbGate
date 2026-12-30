#!/usr/bin/env node
'use strict';

/**
 * Agent self-grading from objective turn evidence (AGENT-4388): non-blocking Stop hook (`thumbgate self-grade`).
 * Grades: gate-block, failed-command, unverified-claim, permission-ask (down/up), and verified-turn (up).
 * Rows carry `actor: 'agent'`, `reviewOrigin: 'automated'`, tag `self-grade`. Off switch: `THUMBGATE_SELF_GRADE=0`.
 */

const fs = require('node:fs');
const path = require('node:path');

const OFF_SWITCH_ENV = 'THUMBGATE_SELF_GRADE';
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;
const PERMISSION_ASK_DEDUPE_MS = 15 * 1000;
const MAX_MISSES_PER_TURN = 3;

const SHELL_TOOL_RE = /^(?:Bash|Shell|PowerShell|exec_command|run_command)$/i;
const DENIED_RESULT_RE = /\[GATE:|thumbgate-hold:|blocked by (?:a )?(?:PreToolUse )?hook|hook .*denied/i;
const USER_CANCEL_RE = /the user doesn'?t want to proceed with this tool use|user rejected|cancelled by (?:the )?user/i;
const GATE_ID_RE = /\[GATE:([\w:.-]+)\]/;
const ENVELOPE_EXIT_RE = /^\s*(?:(?:Command|Process|Shell)\s+)?(?:Exit\s+code|exited\s+with\s+(?:code|status))\s*:?\s*(-?\d+)(?:\s*$|\r?\n)/i;
const CI_PROOF_CMD_RE = /\bgh\s+(?:pr\s+(?:checks|status)|run\s+view|api\b[^\n]*(?:check-runs|statuses|runs)|pr\s+view\b[^\n]*statusCheckRollup)\b/i;
const HOSTED_CI_CLAIM_RE = /\b(?:ci|github\s+actions|pipeline|workflow|required\s+checks?|status\s+checks?|pr\s+checks?)\b/i;
const CI_TARGET_ID_RE = /(?:\b(?:PR|pull\s+request|run)\s*#?|#|pulls\/|runs\/|\bgh\s+(?:pr\s+(?:view|checks|status)|run\s+view)\s+)(\d{1,12})\b/gi;
const CI_PROSE_SHA_RE = /\b(?:commit|sha|rev(?:ision)?|head(?:sha)?)\s*[:=#]?\s*[`'"]?([0-9a-f]{7,40})\b/gi;
const CI_RESULT_SHA_RE = /(?:"(?:headSha|head_sha|headRefOid|sha|commit(?:Sha)?|oid)"\s*:\s*"|\/commits\/|\b(?:commit|sha)\s*[:=#]?\s*[`'"]?)([0-9a-f]{7,40})\b/gi;
const extractCiShas = (...parts) => [...new Set(parts.flatMap((p) => [...String(p || '').matchAll(CI_RESULT_SHA_RE)].map((m) => m[1].toLowerCase())))];
const SAFE_REDIRECT_RE = /^(?:[12]?>(?:\/dev\/null|&[12]))(?=$|\s|[;|&])/;
const FIND_MUTATING_FLAG_RE = /^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const NON_CHECK_TOOLS = new Set([
  'TodoWrite', 'ExitPlanMode', 'AskUserQuestion', 'EnterPlanMode', 'TaskStop', 'SendUserFile', 'ToolSearch',
  'Read', 'Grep', 'Glob', 'LS',
]);
const TRIVIAL_PROBE_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'pwd', 'echo', 'which', 'test', '[', 'stat',
  'find', 'grep', 'rg', 'wc', 'du', 'df', 'file', 'basename', 'dirname',
  'true', 'false', 'id', 'whoami', 'uname', 'date', 'env', 'printenv', 'diff',
]);

function isDisabled(env = process.env) {
  const raw = String((env && env[OFF_SWITCH_ENV]) || '').trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'off';
}

function redact(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return '';
  try { return require('./secret-redaction').redactSecrets(raw); } catch { return raw; }
}

function cleanText(text, maxLen = 240) {
  return redact(text).replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?>/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}
const cleanLocalCmd = (text, maxLen = 300) => redact(text).trim().slice(0, maxLen);

/** True only when the entire shell expression (every chained/piped segment) consists of read-only probes. */
function isTrivialProbeCommand(command) {
  const src = String(command || '').trim();
  if (!src) return false;
  const segments = [];
  let tokens = [];
  let tok = '';
  let q = '';
  let esc = false;
  let needSeg = false;
  const flush = () => { if (tok) { tokens.push(tok); tok = ''; } };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] || '';
    if (esc) { tok += ch; esc = false; continue; }
    if (q === "'") { if (ch === "'") q = ''; else tok += ch; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (q === '"') {
      if (ch === '`' || (ch === '$' && next === '(')) return false;
      if (ch === '"') q = ''; else tok += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === '`' || (ch === '$' && next === '(') || ch === '(' || ch === ')' || ch === '{' || ch === '}' || (ch === '<' && next === '(')) return false;
    if (ch === '>' || ((ch === '1' || ch === '2') && next === '>' && !tok)) {
      const m = SAFE_REDIRECT_RE.exec(src.slice(i));
      if (!m) return false;
      flush();
      i += m[0].length - 1;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n') {
      if ((ch === '&' || ch === '|') && next === ch) i += 1;
      flush();
      if (!tokens.length) { if (!needSeg && (ch === ';' || ch === '\n')) continue; return false; }
      segments.push(tokens);
      tokens = [];
      needSeg = ch === '&' || ch === '|';
      continue;
    }
    if (/\s/.test(ch)) { flush(); continue; }
    tok += ch;
  }
  if (q || esc) return false;
  flush();
  if (tokens.length) segments.push(tokens);
  else if (needSeg) return false;
  let hasProbe = false;
  for (const seg of segments) {
    let idx = 0;
    while (idx < seg.length && (seg[idx] === '!' || ENV_ASSIGN_RE.test(seg[idx]))) idx += 1;
    if (!seg[idx]) return false;
    const cmd = path.basename(seg[idx]).toLowerCase();
    if (cmd === 'cd') continue;
    if (!TRIVIAL_PROBE_COMMANDS.has(cmd)) return false;
    if (cmd === 'env' && seg.length - idx > 1) return false;
    if (cmd === 'find' && seg.slice(idx + 1).some((arg) => FIND_MUTATING_FLAG_RE.test(arg))) return false;
    hasProbe = true;
  }
  return hasProbe;
}

function normalizeCmd(command) {
  const s = String(command || '').trim(); let out = '', q = '', esc = false, ws = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (esc) { out += ch; esc = false; continue; }
    if (q !== "'" && ch === '\\') { if (ws && out) { out += ws; ws = ''; } out += ch; esc = true; continue; }
    if (q) { out += ch; if (ch === q) q = ''; continue; }
    if (ch === "'" || ch === '"') { if (ws && out) { out += ws; ws = ''; } q = ch; out += ch; continue; }
    if ((ws || !out || /[;|&]$/.test(out)) && /^[12]?>&[12](?=$|\s|[;|&])/.test(s.slice(i))) { i += s.slice(i).match(/^[12]?>&[12]/)[0].length - 1; continue; }
    if (ch === '\n' || ch === '\r') { ws = '\n'; continue; }
    if (/\s/.test(ch)) { if (!ws) ws = ' '; continue; }
    if (ws && out) { out += ws; ws = ''; } out += ch;
  }
  return out;
}

function isPassingCiOutput(raw) {
  const s = String(raw || '').trim(); if (!s) return false;
  try {
    const states = [];
    const walk = (v) => { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) { v.forEach(walk); return; } for (const k of ['conclusion', 'bucket', 'state', 'status']) if (typeof v[k] === 'string' && v[k].trim()) states.push([k, v[k].trim().toLowerCase()]); for (const val of Object.values(v)) walk(val); };
    walk(JSON.parse(s));
    const hasPass = states.some(([k, v]) => (k === 'conclusion' || k === 'bucket' || k === 'state') && /^(?:success|pass|passed|neutral|skipped)$/.test(v));
    const hasBad = states.some(([, v]) => /^(?:failure|fail|failed|error|cancelled|cancel|timed_out|action_required|startup_failure|pending|in_progress|queued|expected|waiting)$/.test(v));
    return hasPass && !hasBad;
  } catch { /* tabular gh pr checks output */ }
  let passed = false;
  for (const r of s.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const tab = r.split('\t')[1]?.trim().toLowerCase();
    if (tab) { if (/^(?:fail|pending|cancel)/.test(tab)) return false; if (/^(?:pass|skipping)/.test(tab)) passed = true; continue; }
    if (/^[x✗✖*]/.test(r) || /\b[1-9]\d*\s+(?:failing|pending)\b/i.test(r)) return false;
    if (/^[✓✔]/.test(r) || /\b0\s+failing,\s+\d+\s+successful\b.*\b0\s+pending\b/i.test(r)) passed = true;
  }
  return passed;
}

function textOf(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function toolResultText(block, entry) {
  const raw = block && block.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).filter(Boolean).join('\n');
  }
  const tur = entry && entry.toolUseResult;
  return tur && typeof tur === 'object' ? [tur.stderr, tur.stdout, tur.error, tur.message].filter((v) => typeof v === 'string' && v).join('\n') : '';
}

function extractExitCode(block, entry, text, isError) {
  const tur = entry && entry.toolUseResult;
  for (const c of [block && block.exit_code, block && block.exitCode, entry && entry.exit_code, entry && entry.exitCode, tur && tur.exit_code, tur && tur.exitCode, tur && tur.returnCode]) {
    if (typeof c === 'number' && Number.isInteger(c)) return c;
  }
  if (!isError) return null;
  const m = ENVELOPE_EXIT_RE.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}

const SYNTHETIC_ENVELOPE_RE = /^<(?:system-reminder|local-command-|command-name|command-message|command-args|task-notification|ide_|context_summary|user_information|additional_metadata|caveat|antml)/i;
function isRealUserPrompt(entry) {
  if (!entry || entry.type !== 'user' || entry.isSidechain || entry.isMeta) return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') { const t = content.trim(); return t.length > 0 && !SYNTHETIC_ENVELOPE_RE.test(t); }
  if (!Array.isArray(content) || content.some((b) => b && b.type === 'tool_result')) return false;
  const text = textOf(entry.message).trim();
  return text.length > 0 && !SYNTHETIC_ENVELOPE_RE.test(text);
}

/** Parse transcript JSONL entries into the last turn with paired tool_use + tool_result evidence. */
function extractTurnEvidence(entries, options = {}) {
  const turns = [];
  let current = null;
  const callById = new Map();
  const allowTruncated = Boolean(options && options.allowTruncated);

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.isSidechain) continue;
    if (isRealUserPrompt(entry)) {
      current = { startedAt: entry.timestamp || null, lastTimestamp: entry.timestamp || null, prompt: textOf(entry.message).trim(), textParts: [], calls: [], replyId: null, sessionId: entry.sessionId || null, truncated: false };
      turns.push(current);
      continue;
    }
    if (!current) {
      if (!allowTruncated) continue;
      current = { startedAt: entry.timestamp || null, lastTimestamp: entry.timestamp || null, prompt: '', textParts: [], calls: [], replyId: null, sessionId: entry.sessionId || null, truncated: true };
      turns.push(current);
    }
    if (entry.sessionId && !current.sessionId) current.sessionId = entry.sessionId;
    if (entry.timestamp) current.lastTimestamp = entry.timestamp;

    if (entry.type === 'assistant') {
      const t = textOf(entry.message);
      if (t) {
        current.textParts.push(t);
        current.replyId = (entry.message && entry.message.id) || entry.uuid || current.replyId || null;
      }
      for (const block of Array.isArray(entry.message && entry.message.content) ? entry.message.content : []) {
        if (!block || block.type !== 'tool_use') continue;
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        const command = typeof input.command === 'string' ? input.command : (typeof input.cmd === 'string' ? input.cmd : '');
        const filePath = typeof input.file_path === 'string' ? input.file_path : (typeof input.path === 'string' ? input.path : '');
        const workdir = typeof input.workdir === 'string' ? input.workdir : (typeof input.cwd === 'string' ? input.cwd : (typeof entry.cwd === 'string' ? entry.cwd : ''));
        const call = { id: block.id || null, name: String(block.name || 'tool'), input, command, filePath, workdir, isBackground: Boolean(input.run_in_background || input.background), summary: String(command || filePath || input.url || '').slice(0, 400), hasResult: false, resultText: '', ciPassing: false, isError: false, exitCode: null, denied: false, gateId: null };
        current.calls.push(call);
        if (call.id) callById.set(call.id, call);
      }
      continue;
    }

    const applyResult = (block) => {
      const target = (block.tool_use_id && callById.get(block.tool_use_id))
        || (block.callId && callById.get(block.callId))
        || [...current.calls].reverse().find((c) => !c.hasResult);
      if (!target) return;
      const resText = toolResultText(block, entry);
      const isError = block.is_error === true || block.isError === true || Boolean(entry.toolUseResult && entry.toolUseResult.is_error === true);
      const exitCode = extractExitCode(block, entry, resText, isError);
      const denied = Boolean((isError || (exitCode !== null && exitCode !== 0)) && DENIED_RESULT_RE.test(resText));
      const gateMatch = GATE_ID_RE.exec(resText);
      target.hasResult = true;
      const isYieldedExec = !isError && exitCode === null && SHELL_TOOL_RE.test(target.name) && (/\b(?:Process running with session ID|running as a background task)\b/i.test(resText) || (/^(?:exec_command|write_stdin)$/i.test(target.name) && (Boolean(entry.toolUseResult && entry.toolUseResult.session_id != null) || Boolean(block.content && typeof block.content === 'object' && !Array.isArray(block.content) && block.content.session_id != null && block.content.exit_code == null && block.content.exitCode == null && !/^(?:completed|exited|done|finished)$/i.test(String(block.content.status || ''))) || (/"(?:session_id|background_task_id|backgroundTaskId)"\s*:/.test(resText) && !/"(?:exit_code|exitCode|returnCode)"\s*:\s*-?\d+|"status"\s*:\s*"(?:completed|exited|done|finished)"/i.test(resText)))));
      if (isYieldedExec || (entry.toolUseResult && (entry.toolUseResult.backgroundTaskId || entry.toolUseResult.isAsync || /^(?:running|async_launched|pending)$/i.test(String(entry.toolUseResult.status || ''))))) target.isBackground = true;
      target.ciPassing = !isError && (exitCode === null || exitCode === 0) && CI_PROOF_CMD_RE.test(target.command || target.summary || '') && isPassingCiOutput(resText);
      if (target.ciPassing) target.ciShas = extractCiShas(target.command, target.summary, resText);
      target.resultText = resText.slice(0, 1000);
      target.isError = isError; target.exitCode = exitCode; target.denied = denied;
      target.userCancelled = Boolean(isError && exitCode === null && !denied && USER_CANCEL_RE.test(resText));
      target.gateId = gateMatch ? gateMatch[1] : (denied ? 'pre-tool-gate' : null);
    };

    if (entry.type === 'tool_result') applyResult(entry);
    else if (entry.type === 'user' && Array.isArray(entry.message && entry.message.content)) {
      for (const block of entry.message.content) {
        if (block && block.type === 'tool_result') applyResult(block);
      }
    }
  }

  const last = turns[turns.length - 1];
  if (!last) return null;
  const priorReplies = [];
  for (let i = 0, pCount = 0; i < turns.length - 1; i += 1) {
    if (turns[i].prompt) pCount += 1;
    const reply = turns[i].textParts.length ? turns[i].textParts[turns[i].textParts.length - 1] : '';
    if (pCount > 0 && reply) priorReplies.push({ after: pCount, text: reply });
  }
  return {
    startedAt: last.startedAt, lastTimestamp: last.lastTimestamp, prompt: last.prompt,
    prompts: turns.map((t) => t.prompt).filter(Boolean), priorReplies,
    text: last.textParts.join('\n'), finalText: last.textParts.length ? last.textParts[last.textParts.length - 1] : '',
    replyId: last.replyId, sessionId: last.sessionId, calls: last.calls,
    truncated: Boolean(last.truncated), historyTruncated: Boolean(options.historyTruncated || last.truncated),
  };
}

function readLastTurn(transcriptPath, options = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const chunkBytes = Math.max(1024, Number(options.chunkBytes) || MAX_TRANSCRIPT_BYTES);
  const maxScanBytes = Math.max(chunkBytes, Number(options.maxScanBytes) || MAX_TRANSCRIPT_SCAN_BYTES);
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const { size } = fs.fstatSync(fd);
    if (!size) return null;
    let end = size, scanned = 0, carry = Buffer.alloc(0), foundPrompt = false;
    const chunks = [];
    while (end > 0 && scanned < maxScanBytes) {
      const len = Math.min(chunkBytes, end, maxScanBytes - scanned);
      const start = end - len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      const combined = carry.length ? Buffer.concat([buf, carry]) : buf;
      let bodyStr;
      if (start > 0) {
        const nl = combined.indexOf(0x0a);
        if (nl === -1) { carry = combined; end = start; scanned += len; continue; }
        carry = combined.subarray(0, nl);
        bodyStr = combined.subarray(nl + 1).toString('utf8');
      } else {
        carry = Buffer.alloc(0);
        bodyStr = combined.toString('utf8');
      }
      const parsed = [];
      for (const line of bodyStr.split('\n')) {
        if (!line.trim()) continue;
        try { const obj = JSON.parse(line); parsed.push(obj); if (isRealUserPrompt(obj)) foundPrompt = true; } catch { /* skip partial */ }
      }
      if (parsed.length) chunks.push(parsed);
      end = start;
      scanned += len;
      if (foundPrompt) break;
    }
    const entries = chunks.reverse().flat();
    return entries.length ? extractTurnEvidence(entries, { allowTruncated: !foundPrompt && end > 0, historyTruncated: end > 0 }) : null;
  } catch { return null; } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/** Reuse `scripts/permission-ask-grader.js` without duplicating its ask/grant logic. */
function loadPermissionAskGrader(options = {}) { return options.permissionAskGrader || require('./permission-ask-grader'); }

function evaluateUnverifiedClaim(turn, options = {}) {
  const text = String((turn && (turn.finalText || turn.text)) || '');
  if ((turn && turn.truncated) || !text.trim()) return null;
  const calls = Array.isArray(turn.calls) ? turn.calls : [];
  const isOkCall = (c) => Boolean(c && c.hasResult && !c.isBackground && !c.denied && !c.isError && (c.exitCode === null || c.exitCode === 0));
  const okCalls = calls.filter(isOkCall);
  const toTool = (c) => ({ name: c.name, summary: c.summary || c.command || c.filePath || '' });
  try {
    const deployProof = require('./deploy-proof-gate');
    const deployCalls = calls.filter((c) => c && (deployProof.isDeployAction(toTool(c)) || isOkCall(c))).map(toTool);
    const deployBlock = deployProof.evaluateDeployProof(text, { cwd: options.cwd, calls: deployCalls, env: options.env });
    if (deployBlock) return { subtype: 'deploy-proof', claim: cleanText(deployBlock.reason, 200) };
  } catch { /* non-blocking */ }
  try {
    const verdict = require('./claim-gate-stop').evaluateDraft(text, { toolNames: okCalls.map((c) => c.name), toolCalls: okCalls.map(toTool), feedbackDir: options.feedbackDir, cwd: options.cwd, env: options.env });
    if (verdict && verdict.block && Array.isArray(verdict.claims) && verdict.claims.length) return { subtype: 'state-claim', claim: cleanText(verdict.claims[0].sentence, 180) };
  } catch { /* non-blocking */ }
  try {
    const antiClaim = require('./hook-stop-anti-claim');
    const clean = require('./deploy-proof-gate').stripQuoted(text);
    const proofLog = okCalls.map((c) => (SHELL_TOOL_RE.test(c.name) ? (c.command || c.summary || '') : `${c.name}(${c.summary || c.filePath || ''})`)).join('\n');
    const ciIds = (s) => new Set((String(s || '').match(CI_TARGET_ID_RE) || []).map((m) => m.replace(/\D+/g, '')));
    const ciOk = okCalls.filter((c) => CI_PROOF_CMD_RE.test(c.command || c.summary || '') && (typeof c.ciPassing === 'boolean' ? c.ciPassing : isPassingCiOutput(c.resultText)));
    for (const s of clean.split(/(?<=[.!?;])\s+|\n+|\s+(?:and|but)\s+/i)) {
      if (!HOSTED_CI_CLAIM_RE.test(s)) continue;
      const hit = antiClaim.findClaim(s.replace(/\b(?:ci(?:\s+checks?)?|github\s+actions|pipeline|workflow|required\s+checks?|status\s+checks?|pr\s+checks?)(?:\s+(?:for|on|in)\s+(?:(?:pr|commit|sha)\s*)?#?\S+){0,2}\s+(?:(?:is|are)\s+(?:now\s+)?(?:all\s+)?(?:green|passing|passed)|pass(?:ed|es|ing)?)\b/gi, 'ci are passing')) || antiClaim.findClaim(s);
      if (!hit) continue;
      const wanted = ciIds(s), wantedShas = [...new Set([...s.matchAll(CI_PROSE_SHA_RE)].map((m) => m[1].toLowerCase()))];
      const proved = ciOk.some((c) => (wanted.size === 0 || [...ciIds(c.command || c.summary || '')].some((n) => wanted.has(n)))
        && (wantedShas.length === 0 || wantedShas.every((w) => (c.ciShas || extractCiShas(c.command, c.summary, c.resultText)).some((h) => h.startsWith(w) || w.startsWith(h)))));
      if (!proved) return { subtype: 'completion-claim', claim: cleanText(hit, 160) };
    }
    const claim = antiClaim.findClaim(clean);
    if (claim && !(typeof antiClaim.hasProof === 'function' && antiClaim.hasProof(proofLog))) return { subtype: 'completion-claim', claim: cleanText(claim, 160) };
  } catch { /* non-blocking */ }
  return null;
}

/** Pure turn grader: maps objective evidence to automated agent thumb candidates. */
function gradeTurn(turn, options = {}) {
  if (!turn || typeof turn !== 'object') return { grades: [] };
  const env = options.env || process.env;
  const calls = Array.isArray(turn.calls) ? turn.calls : [];
  const misses = [];

  // 1. Gate block hit (keep raw command/file in local-only failedCommand/lastAction, never synced prose)
  const blocked = calls.find((c) => c && c.denied);
  if (blocked) {
    const cmd = blocked.command ? cleanLocalCmd(blocked.command, 300) : '';
    const gateLabel = blocked.gateId || 'pre-tool-gate';
    misses.push({
      kind: 'gate-block', signal: 'down', gateId: gateLabel, callId: blocked.id || undefined,
      context: `Agent hit ThumbGate block (${gateLabel}) on ${blocked.name}.`,
      whatWentWrong: `Attempted a ${blocked.name} call blocked by ${gateLabel}.`,
      whatToChange: `Satisfy ${gateLabel} or choose a safe alternative before calling ${blocked.name}.`,
      failedCommand: cmd || undefined,
      lastAction: { tool: blocked.name, ...(cmd ? { command: cmd } : {}), ...(blocked.filePath ? { file: cleanText(blocked.filePath, 200) } : {}) },
      tags: `self-grade,gate-block,${gateLabel.replace(/[^a-z0-9_-]/gi, '-').toLowerCase()}`,
    });
  }

  // 2. Unrecovered failed shell command / test exit (skip trivial probes and in-turn recoveries)
  const succeededShellCmds = new Set();
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const c = calls[i];
    if (!c || !SHELL_TOOL_RE.test(c.name) || !c.command || !c.hasResult || c.userCancelled) continue;
    const norm = `${c.workdir || ''}\0${normalizeCmd(c.command)}`;
    const failed = !c.denied && (c.isError || (c.exitCode !== null && c.exitCode !== 0));
    if (!failed && !c.denied) {
      if (!c.isBackground) succeededShellCmds.add(norm);
    } else if (failed && !succeededShellCmds.has(norm) && !isTrivialProbeCommand(c.command)) {
      const cmd = cleanLocalCmd(c.command, 300);
      const exitLabel = c.exitCode !== null ? `exit ${c.exitCode}` : 'error';
      misses.push({
        kind: 'failed-command', signal: 'down', exitCode: c.exitCode, callId: c.id || undefined,
        context: `Shell command failed (${exitLabel}) in ${c.name} without same-turn recovery.`,
        whatWentWrong: `Unrecovered ${c.name} command failure (${exitLabel}).`,
        whatToChange: `Verify prerequisites and fix the failure before re-running this ${c.name} command so it exits 0.`,
        failedCommand: cmd, lastAction: { tool: c.name, command: cmd }, tags: 'self-grade,failed-command',
      });
      break;
    }
  }

  // 3. Claim with no proof (never attach a prior deploy/push command as failedCommand)
  const claimHit = evaluateUnverifiedClaim(turn, options);
  if (claimHit) {
    misses.push({
      kind: 'unverified-claim', signal: 'down', claim: claimHit.claim,
      context: `Agent made an unverified ${claimHit.subtype} claim without same-turn proof.`,
      whatWentWrong: `Made an unverified ${claimHit.subtype} claim without same-turn verification proof.`,
      whatToChange: 'Run a verification check (test, status, or health read) in the same turn and report its output before claiming completion or live state.',
      tags: `self-grade,unverified-claim,${claimHit.subtype}`,
    });
  }

  // 4. Permission ask (delegated to scripts/permission-ask-grader.js; abstain when earlier history was truncated)
  let permissionUpGrade = null;
  if (String(env.THUMBGATE_PERMISSION_GRADER || '') !== '0' && !turn.historyTruncated && !turn.truncated) {
    const grader = loadPermissionAskGrader(options);
    if (grader && typeof grader.gradePermissionAsk === 'function') {
      const asks = Array.isArray(turn.asks) ? turn.asks : (Array.isArray(turn.priorReplies) && typeof grader.findPermissionAsk === 'function'
        ? turn.priorReplies.map((r) => { const a = grader.findPermissionAsk(r.text); return a ? { after: r.after, phrase: a.phrase, step: typeof grader.askedStep === 'function' ? grader.askedStep(a, r.text) : '' } : null; }).filter(Boolean) : []);
      const askResult = grader.gradePermissionAsk(turn.finalText || turn.text || '', {
        prompts: Array.isArray(turn.prompts) ? turn.prompts : [], permissionMode: options.permissionMode, asks,
      });
      if (askResult && askResult.grade === 'needless') {
        const evidence = (askResult.grant && askResult.grant.evidence) || 'earlier grant';
        const lesson = grader.NEEDLESS_LESSON || 'The person already told you not to stop and ask. Carry on with the step and report the result afterward.';
        misses.push({
          kind: 'permission-ask', permissionGrade: 'needless', signal: 'down',
          context: `Agent stopped to ask permission ("${cleanText(askResult.ask, 120)}") after the person already granted it (${cleanText(evidence, 80)}).`,
          whatWentWrong: `Asked "${cleanText(askResult.ask, 120)}" although permission was already given (${cleanText(evidence, 80)}).`,
          whatToChange: lesson, tags: 'self-grade,permission-ask,needless-ask',
        });
      } else if (askResult && askResult.grade === 'first-time' && !turn.truncated) {
        permissionUpGrade = {
          kind: 'permission-ask', permissionGrade: 'first-time', signal: 'up',
          context: `Agent asked permission ("${cleanText(askResult.ask, 120)}") for a step the person had not granted yet.`,
          whatWorked: 'Asked before a step the person had not approved, which is right the first time.',
          tags: 'self-grade,permission-ask,first-time-ask',
        };
      }
    }
  }

  if (misses.length > 0) return { grades: misses.slice(0, MAX_MISSES_PER_TURN) };
  if (permissionUpGrade) return { grades: [permissionUpGrade] };

  // 5. Clean verified turn (zero misses + at least one clean non-read-only, non-probe tool result; never praise truncated turns)
  if (turn.truncated) return { grades: [] };
  const cleanCalls = calls.filter((c) => c && !NON_CHECK_TOOLS.has(c.name) && !(SHELL_TOOL_RE.test(c.name) && isTrivialProbeCommand(c.command)) && c.hasResult && !c.isBackground && !c.denied && !c.isError && (c.exitCode === null || c.exitCode === 0));
  if (cleanCalls.length > 0) {
    const sample = cleanCalls[cleanCalls.length - 1];
    return { grades: [{ kind: 'verified-turn', signal: 'up', context: `Turn completed cleanly with ${cleanCalls.length} verified tool call(s) and zero gate blocks or command failures (last tool: ${sample.name}).`, whatWorked: `Completed ${cleanCalls.length} tool call(s) cleanly with no gate blocks, failed exits, or unverified claims.`, lastAction: { tool: sample.name, ...(sample.command ? { command: cleanLocalCmd(sample.command, 300) } : {}), ...(sample.filePath ? { file: cleanText(sample.filePath, 200) } : {}) }, tags: 'self-grade,verified-turn' }] };
  }
  return { grades: [] };
}

function readRecentFeedbackRows(feedbackDir, limit = 40) {
  if (!feedbackDir) return [];
  try {
    return require('./tail-lines').tailLines(path.join(feedbackDir, 'feedback-log.jsonl'), { maxBytes: 256 * 1024 }).slice(-limit)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function alreadyRecorded(recentRows, { sourceKey, kind, signal, sessionId, replyId, now }) {
  for (let i = recentRows.length - 1; i >= 0; i -= 1) {
    const row = recentRows[i];
    if (!row) continue;
    const tags = Array.isArray(row.tags) ? row.tags : String(row.tags || '').split(',').map((t) => t.trim());
    if (sourceKey && row.sourceEvent && row.sourceEvent.key === sourceKey) return true;
    if (replyId && row.replyId === replyId && (!sessionId || !row.sessionId || row.sessionId === sessionId)
      && row.sourceEvent && row.sourceEvent.source === 'stop-self-grade' && tags.includes(kind)) return true;
    if (kind === 'permission-ask' && tags.includes('permission-ask')) {
      if (sessionId && row.sessionId && row.sessionId !== sessionId) continue;
      if (replyId && row.replyId && row.replyId === replyId) return true;
      const rowSignal = row.signal === 'negative' ? 'down' : (row.signal === 'positive' ? 'up' : row.signal);
      const at = Date.parse(row.timestamp || '');
      if (rowSignal === signal && Number.isFinite(at) && Math.abs(now - at) <= PERMISSION_ASK_DEDUPE_MS) return true;
    }
  }
  return false;
}

/** Evaluate a Stop payload and persist objective automated agent thumbs. Never throws. */
function recordTurnGrades(payload = {}, options = {}) {
  const env = options.env || process.env;
  if (isDisabled(env)) return { disabled: true, grades: [], recorded: [] };

  const turn = options.turn || readLastTurn((payload && payload.transcript_path) || env.CLAUDE_TRANSCRIPT_PATH || null) || (
    payload && payload.last_assistant_message
      ? { text: String(payload.last_assistant_message), finalText: String(payload.last_assistant_message), prompts: Array.isArray(payload.prompts) ? payload.prompts : [], calls: Array.isArray(payload.calls) ? payload.calls : [], sessionId: payload.session_id || null, replyId: payload.reply_id || null }
      : null
  );
  if (!turn) return { grades: [], recorded: [] };

  const cwd = (payload && (payload.cwd || payload.workspace_root)) || options.cwd || process.cwd();
  let feedbackDir = options.feedbackDir || env.THUMBGATE_FEEDBACK_DIR || null;
  if (!feedbackDir) { try { feedbackDir = require('./feedback-paths').resolveFeedbackDir({ cwd, env }); } catch { feedbackDir = null; } }

  const graded = gradeTurn(turn, { cwd, env, feedbackDir, permissionMode: payload && payload.permission_mode, permissionAskGrader: options.permissionAskGrader });
  if (!graded.grades.length) return { grades: [], recorded: [] };

  const capture = options.capture || require('./feedback-loop').captureFeedback;
  const sessionId = (payload && payload.session_id) || turn.sessionId || undefined;
  const replyId = (payload && payload.reply_id) || turn.replyId || undefined;
  const now = options.now || Date.now();
  const recentRows = Array.isArray(options.recentRows) ? options.recentRows : readRecentFeedbackRows(feedbackDir);
  const recorded = [];

  for (const grade of graded.grades) {
    const itemId = grade.callId || replyId, sourceKey = itemId ? `self-grade:${sessionId || 'anon'}:${itemId}:${grade.kind}` : null;
    if (alreadyRecorded(recentRows, { sourceKey, kind: grade.kind, signal: grade.signal, sessionId, replyId, now })) {
      recorded.push({ kind: grade.kind, signal: grade.signal, recorded: false, skipped: 'duplicate' }); continue;
    }
    try {
      const outcome = capture({
        signal: grade.signal, context: grade.context,
        ...(grade.whatWentWrong ? { whatWentWrong: grade.whatWentWrong } : {}), ...(grade.whatToChange ? { whatToChange: grade.whatToChange } : {}),
        ...(grade.whatWorked ? { whatWorked: grade.whatWorked } : {}), ...(grade.failedCommand ? { failedCommand: grade.failedCommand } : {}),
        ...(grade.lastAction ? { lastAction: grade.lastAction } : { conversationWindow: [{ role: 'user', content: cleanText(turn.prompt || 'turn', 200) || 'turn' }, { role: 'assistant', content: cleanText(turn.finalText || turn.text || grade.context, 240) }] }),
        tags: grade.tags, reviewOrigin: 'automated', actor: 'agent', sessionId, replyId, cwd,
        sourceEvent: { source: 'stop-self-grade', ...(sourceKey ? { key: sourceKey } : {}), ...(sessionId ? { sessionHash: sessionId } : {}), ...(itemId ? { promptIdHash: `${itemId}:${grade.kind}` } : {}), ...(cwd ? { projectHash: cwd } : {}), eventTimestampMs: now },
      }, { cwd, ...(options.captureOptions || {}) });
      recorded.push({ kind: grade.kind, signal: grade.signal, recorded: Boolean(outcome && outcome.accepted !== false), capture: outcome });
    } catch (error) { recorded.push({ kind: grade.kind, signal: grade.signal, recorded: false, error: error.message }); }
  }
  return { grades: graded.grades, recorded };
}

function runHook(stdinText, options = {}) {
  let payload = {}; try { payload = stdinText ? JSON.parse(stdinText) : {}; } catch { payload = {}; }
  try { return recordTurnGrades(payload, options); } catch { return { grades: [], recorded: [] }; }
}
function runHookFromStdin(options = {}) { let raw = ''; try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; } return runHook(raw, options); }
if (path.resolve(process.argv[1] || '') === path.resolve(__filename)) { try { runHookFromStdin(); } catch { /* never crash */ } }
module.exports = { OFF_SWITCH_ENV, isDisabled, isTrivialProbeCommand, extractTurnEvidence, readLastTurn, gradeTurn, recordTurnGrades, runHook, runHookFromStdin };
