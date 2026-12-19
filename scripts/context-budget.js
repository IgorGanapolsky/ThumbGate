'use strict';

// context-budget — one cap on the lesson text ThumbGate puts in an agent's context (#5623, 2 Dec 2026).
//
// Field report: one Claude Code session carried 673 injected lesson blocks, about 254,000 characters, while the
// daily review counted 25.1 repeat misses per 100 lessons shown. Each hook (the plugin PreToolUse hook,
// `thumbgate gate-check`, the prompt hook, session start) deduped only its own text, so the same lesson came back
// through another path, inside a block whose header or neighbours had changed.
//
// Every hook now passes its context through here last. Per session:
//   - a line already shown this session is dropped, whatever hook or block it came in (once per session);
//   - at most CALL_CAP characters of lesson text per call, and SESSION_CAP characters for the session; past the cap
//     one notice says so and the rest is logged, not shown;
//   - a line that points into a folder under the person's home that no longer exists is dropped (#5624: a lesson
//     still sent agents to a checkout retired on 27 Nov);
//   - a header whose lines were all dropped goes too, and so does an empty <system-reminder>.
// Never touched: refusals (deny, block, ask), and gate warnings ("[GATE:x] WARNING", "ThumbGate warning (x"),
// which scripts/warn-budget.js already limits. After a compaction (SessionStart "source":"compact") the session
// starts over, so the lessons the summary dropped can be shown again.
//
// THUMBGATE_CONTEXT_BUDGET=off turns this off; a number sets the session cap in characters.
// Measured with scripts/context-budget-replay.js (a 700-call session): see docs/designs/2026-12-02-lesson-budget.md.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SESSION_CAP = 24000;
const CALL_CAP = 1200;
const DEFAULT_CALL_BYTE_CAP = 400;
const KEEP_SESSIONS_MS = 2 * 24 * 60 * 60 * 1000;
const MIN_LINE_CHARS = 12; // shorter lines (numbers, "→ yes") are kept without counting, never deduped
const WARN_OR_GATE = /^\s*(?:\[GATE:[^\]\s]+\]|ThumbGate warning \()/i;
const WRAPPER = /^\s*<\/?system-reminder>\s*$/i;
// A header introduces the lines under it: "[ThumbGate] Past mistakes ...:" or "ThumbGate prior lesson for this tool call:".
const HEADER = /:\s*$/;
// A path under the person's home: ~/a/b, $HOME/a/b, /Users/<name>/a/b, /home/<name>/a/b.
const HOME_PATH = /(?:^|[\s`'"(=])((?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s`'")]+|\/home\/[^/\s`'")]+)\/[\w.@+-]+(?:\/[\w.@+-]+)*)/g;

function statePath(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'cache', 'context-budget.json');
}

function readState(env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(env), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.sessions ? parsed : { sessions: {} };
  } catch { return { sessions: {} }; }
}

function writeState(state, env) {
  try {
    const file = statePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch { /* a lost write shows a lesson again, never hides a refusal */ }
}

function sessionCap(env = process.env) {
  const raw = String(env.THUMBGATE_CONTEXT_BUDGET || '').trim().toLowerCase();
  if (['off', '0', 'false', 'none'].includes(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : SESSION_CAP;
}

function callByteCap(env = process.env) {
  const raw = String(env.THUMBGATE_CONTEXT_CALL_BYTES ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'none'].includes(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CALL_BYTE_CAP;
}

function truncateUtf8Bytes(text, maxBytes) {
  const input = String(text || '');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  if (maxBytes <= ellipsisBytes) return '';
  const target = maxBytes - ellipsisBytes;
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(input.slice(0, mid), 'utf8') <= target) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && input.charCodeAt(lo - 1) >= 0xd800 && input.charCodeAt(lo - 1) <= 0xdbff) lo -= 1;
  return input.slice(0, lo).trimEnd() + ellipsis;
}

function budgetReport(env = process.env) {
  return {
    perCallBytes: callByteCap(env),
    defaultPerCallBytes: DEFAULT_CALL_BYTE_CAP,
    perSessionChars: sessionCap(env),
    defaultPerSessionChars: SESSION_CAP,
    envVar: 'THUMBGATE_CONTEXT_CALL_BYTES',
  };
}

// The same lesson printed by two hooks differs in its bullet, number, arrow, the prompt hook's label
// ("Do instead [scope: this project; came up 3 times]"), a "MISTAKE:" prefix and where each hook truncates it:
// compare the words, and only the first KEY_CHARS of them.
const KEY_CHARS = 80;
function normalizeLine(line) {
  return String(line || '')
    .replace(/^\s*(?:\d+\.|[•\-*→↳]|\[ThumbGate\])\s*/u, '')
    .replace(/^(?:Keep doing|Do instead|Avoid)\s+\[scope:[^\]]*\]\s*/i, '')
    .replace(/^(?:SUCCESS|MISTAKE|FAILURE|LESSON)\s*:\s*/i, '')
    .replace(/\s+\[[^\]]*\]\s*$/, '') // trailing tag list "[git, push]"
    .replace(/…\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function lineKey(line) {
  return crypto.createHash('sha256').update(normalizeLine(line).slice(0, KEY_CHARS)).digest('hex').slice(0, 24);
}

function expandHome(p, home) {
  return p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
}

/** A home path whose folder is gone, e.g. ~/workspace/thumbgate after the checkout was retired. */
function staleHomePath(line, { home = os.homedir(), exists = fs.existsSync } = {}) {
  const root = path.resolve(home);
  const text = String(line || '');
  const found = [];
  HOME_PATH.lastIndex = 0;
  let m;
  while ((m = HOME_PATH.exec(text))) found.push(expandHome(m[1], root));
  // The home folder spelled out, wherever it lives (a test home, a Linux home, a Mac home).
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const hit of text.matchAll(new RegExp(`${escaped}/[\\w.@+-]+(?:/[\\w.@+-]+)*`, 'g'))) found.push(hit[0]);
  for (const raw of found) {
    const full = path.resolve(raw.replace(/[.,]+$/, '')); // the sentence's own full stop is not part of the path
    if (!full.startsWith(root + path.sep)) continue; // another person's home, or another machine: says nothing here
    const parts = path.relative(root, full).split(path.sep).filter(Boolean);
    // Only the folders it points into, at most two deep: ~/.thumbgate/new-file.json is fine while ~/.thumbgate exists.
    const dirs = /\.[a-z0-9]{1,8}$/i.test(parts[parts.length - 1] || '') && parts.length > 1 ? parts.slice(0, -1) : parts;
    const folder = path.join(root, ...dirs.slice(0, 2));
    if (dirs.length >= 1 && folder !== root && !exists(folder)) return folder;
  }
  return null;
}

function isRefusal(parsed) {
  const hso = parsed && parsed.hookSpecificOutput;
  return Boolean(parsed && (parsed.decision === 'block' || parsed.continue === false
    || (hso && ['deny', 'ask'].includes(hso.permissionDecision))));
}

/**
 * Trim one hook's context text against this session's budget. Returns { text, dropped, staleDropped, chars }.
 * Without a session id, only the stale-path check and the per-call cap apply.
 */
function budgetText(text, { sessionId, env = process.env, now = Date.now(), home, exists, state: given } = {}) {
  const input = String(text || '');
  if (!input.trim()) return { text: input, dropped: 0, staleDropped: 0, chars: 0 };
  const cap = sessionCap(env);
  if (cap === null) return { text: input, dropped: 0, staleDropped: 0, chars: input.length };
  const state = given || (sessionId ? readState(env) : { sessions: {} });
  state.sessions ||= {};
  for (const [sid, s] of Object.entries(state.sessions)) if (!s || now - (s.at || 0) > KEEP_SESSIONS_MS) delete state.sessions[sid];
  const session = sessionId ? (state.sessions[sessionId] ||= { at: now, chars: 0, seen: {}, dropped: 0, noted: false }) : { chars: 0, seen: {}, dropped: 0, noted: true };
  session.at = now;
  // What the hooks offered vs what was shown, so the saving can be read from the state file on a real machine.
  session.offered = (session.offered || 0) + input.length;

  const lines = input.split('\n');
  const isSub = (l) => /^\s{2,}[→↳]/u.test(l);
  // Pass 1: what each line is. 'pass' lines are kept and never counted (blank, wrappers, warnings, headers, short).
  const status = lines.map((line) => {
    if (!line.trim() || WRAPPER.test(line) || WARN_OR_GATE.test(line)) return 'pass';
    if (HEADER.test(line) && normalizeLine(line).length < 120) return 'pass'; // judged by what is under them
    if (staleHomePath(line, { home: home || os.homedir(), exists })) return 'stale';
    if (normalizeLine(line).length < MIN_LINE_CHARS) return 'pass';
    return session.seen[lineKey(line)] ? 'seen' : 'new';
  });
  const parentOf = lines.map(() => -1);
  for (let i = 1, p = -1; i < lines.length; i += 1) {
    if (isSub(lines[i])) parentOf[i] = p;
    else if (lines[i].trim()) p = i;
  }
  // Pass 2: caps, in order. A sub-line goes with a parent that is gone (stale, or over the cap); a new sub-line under
  // a title already shown keeps that title as its context (charged again, not counted as new).
  let callChars = 0;
  let dropped = 0;
  let staleDropped = 0;
  let overCap = false;
  const keep = new Array(lines.length).fill(false);
  const charge = (i) => {
    if (callChars + lines[i].length > CALL_CAP || session.chars + lines[i].length > cap) {
      overCap = overCap || session.chars + lines[i].length > cap;
      return false;
    }
    callChars += lines[i].length;
    session.chars += lines[i].length;
    return true;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const st = status[i];
    const p = parentOf[i];
    if (st === 'pass') { keep[i] = p === -1 || status[p] === 'pass' || keep[p]; continue; }
    if (st === 'stale' || (p !== -1 && status[p] === 'stale')) { staleDropped += st === 'stale' ? 1 : 0; continue; }
    if (st === 'seen') { dropped += 1; continue; }
    // st === 'new'
    if (p !== -1 && status[p] !== 'pass' && !keep[p]) {
      if (status[p] !== 'seen' || !charge(p)) { dropped += 1; continue; }
      keep[p] = true; dropped -= 1; // the title comes back as context for its new advice
    }
    if (!charge(i)) { dropped += 1; continue; }
    keep[i] = true;
  }
  for (let i = 0; i < lines.length; i += 1) if (keep[i] && status[i] === 'new') session.seen[lineKey(lines[i])] = 1;
  // Headers with nothing kept under them, then empty wrappers.
  for (let i = 0; i < lines.length; i += 1) {
    if (!keep[i] || !HEADER.test(lines[i]) || WARN_OR_GATE.test(lines[i]) || normalizeLine(lines[i]).length >= 120) continue;
    let j = i + 1;
    let hasBody = false;
    let sawBody = false;
    for (; j < lines.length; j += 1) {
      const l = lines[j];
      if (WRAPPER.test(l) || WARN_OR_GATE.test(l) || (HEADER.test(l) && !/^\s/.test(l))) break;
      if (!l.trim()) continue;
      sawBody = true;
      if (keep[j]) { hasBody = true; break; }
    }
    if (sawBody && !hasBody) keep[i] = false;
  }
  let result = lines.filter((_, i) => keep[i]).join('\n')
    .replace(/<system-reminder>\s*<\/system-reminder>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (overCap && sessionId && !session.noted) {
    session.noted = true;
    result = [result, `(ThumbGate: ${cap.toLocaleString('en-US')} characters of lessons shown this session; more are logged, not shown. Gates still apply.)`].filter(Boolean).join('\n');
  }
  session.dropped += dropped;
  if (sessionId && !given) writeState(state, env);
  return { text: result, dropped, staleDropped, chars: callChars };
}

function capContextBytes(text, maxBytes) {
  if (maxBytes === null || Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const lines = String(text || '').split('\n');
  const warnLines = lines.filter((l) => WARN_OR_GATE.test(l));
  const otherText = lines.filter((l) => !WARN_OR_GATE.test(l)).join('\n').trim();
  if (!warnLines.length) return truncateUtf8Bytes(text, maxBytes);
  const warnBlock = warnLines.join('\n');
  const remaining = maxBytes - Buffer.byteLength(warnBlock, 'utf8') - 1;
  if (remaining < 24 || !otherText) return warnBlock;
  return `${warnBlock}\n${truncateUtf8Bytes(otherText, remaining)}`;
}

/** Apply the budget to a hook's JSON output (hookSpecificOutput.additionalContext). Refusals pass unchanged. */
function applyContextBudget(output, { sessionId, env = process.env, now = Date.now() } = {}) {
  if (sessionCap(env) === null) return { output, dropped: 0 };
  let parsed;
  try { parsed = JSON.parse(output); } catch { return { output, dropped: 0 }; }
  if (!parsed || typeof parsed !== 'object' || isRefusal(parsed)) return { output, dropped: 0 };
  const hso = parsed.hookSpecificOutput;
  if (!hso || typeof hso.additionalContext !== 'string' || !hso.additionalContext.trim()) return { output, dropped: 0 };
  const res = budgetText(hso.additionalContext, { sessionId, env, now });
  const finalText = capContextBytes(res.text, callByteCap(env));
  if (finalText === hso.additionalContext) return { output, dropped: 0 };
  hso.additionalContext = finalText;
  for (const key of ['systemReminder', 'thumbgateSystemReminder']) {
    if (typeof hso[key] === 'string') hso[key] = finalText ? capContextBytes(hso[key], callByteCap(env)) : '';
  }
  return { output: JSON.stringify(parsed), dropped: res.dropped + res.staleDropped };
}

/** After a compaction the summary dropped what was shown: let this session show it again. */
function resetSession(sessionId, { env = process.env } = {}) {
  if (!sessionId) return false;
  const state = readState(env);
  if (!state.sessions[sessionId]) return false;
  delete state.sessions[sessionId];
  writeState(state, env);
  return true;
}

module.exports = { SESSION_CAP, CALL_CAP, DEFAULT_CALL_BYTE_CAP, callByteCap, truncateUtf8Bytes, budgetReport, budgetText, applyContextBudget, resetSession, staleHomePath, normalizeLine, statePath, sessionCap };
