'use strict';

/**
 * A bare 👍 says "that was right" but not what. Without more, ThumbGate saved nothing reusable
 * ("Reusable memory: not created", 2026-11-30 field report). The Claude Code transcript already holds what was
 * approved: the person's last request and the agent's answer to it. This turns that turn into a one-line pattern.
 */
const fs = require('node:fs');
const { normalizeCommandValue } = require('./harness-tool-names');
const { collectTurns } = require('./claim-gate-stop');
const { redactSecrets } = require('./secret-redaction');

const TAIL_BYTES = 2 * 1024 * 1024;
// Feedback on the last answer, not a new request: never the turn that was approved.
const THUMBS_ONLY_RE = /^\s*(?:👍|:\+1:|\+1|thumbs?[\s-]*up|ty|thanks?|thank\s+you|great|nice|perfect|good(?:\s+job)?|lgtm)[\s!.]*$/iu;
// A confirmation ("yes", "ok, do it") can start real work; that turn is kept, described by the request it confirmed.
const CONFIRM_RE = /^\s*(?:yes|yep|yeah|y|ok(?:ay)?|sure|go\s+ahead|do\s+it|proceed)[\s!.,]*(?:do\s+it|go\s+ahead|please)?[\s!.]*$/iu;

// An answer that only acknowledges ("Understood.", "Got it") did no work worth keeping as a pattern.
const ACK_ONLY_RE = /^\s*(?:understood|got\s+it|noted|ok(?:ay)?|sure|will\s+do|thanks?(?:\s+you)?|you'?re\s+welcome|glad\s+(?:it|that)\s+helped)[\s!.,]*$/iu;

// Messages the harness or another agent slips in as a "user" turn (field report 14 Dec 2026: a subagent hand-back was
// rated as if the person had typed it). They are part of the turn the person's real message started, not a request.
const AGENT_PROMPT_RE = /^\s*(?:another\s+claude\s+session\s+sent\s+a\s+message|\[subagent\s+hand-?back\]|subagent\s+report\s*:|\[system\s+notification|stop\s+hook\s+feedback|<agent-message|<task-notification|<system-reminder|<relay\b|<coordinator-relay)/i;
// ThumbGate's own tools never earn credit for the work a thumb praises.
const OWN_TOOL_RE = /thumbgate/i;

/** Fold agent and hook messages into the typed request they arrived under; drop ThumbGate's own tool calls. */
function personTurns(turns) {
  const out = [];
  for (const turn of turns) {
    const prev = out[out.length - 1];
    if (prev && AGENT_PROMPT_RE.test(turn.prompt || '')) {
      prev.text.push(...turn.text);
      prev.calls.push(...turn.calls);
      prev.tools.push(...turn.tools);
      prev.replyId = turn.replyId || prev.replyId;
      prev.sessionId = prev.sessionId || turn.sessionId;
      prev.lastTimestamp = turn.lastTimestamp || prev.lastTimestamp;
      continue;
    }
    out.push({ ...turn, text: [...turn.text], calls: [...turn.calls], tools: [...turn.tools] });
  }
  return out.map((t) => ({ ...t, calls: t.calls.filter((c) => !OWN_TOOL_RE.test(c.name)), tools: t.tools.filter((n) => !OWN_TOOL_RE.test(n)) }));
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // a partial first line
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

const oneLine = (text, max) => {
  const flat = redactSecrets(String(text || '')).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : flat;
};

/** The approved turn: the last one with an answer whose request was not itself feedback (👍, thanks). */
function approvedTurn(entries, before = null) {
  const cutoff = Number.isFinite(before) ? before : null;
  const turns = personTurns(collectTurns(entries))
    .filter((t) => t.text.length || t.calls.length)
    .filter((t) => cutoff === null || !t.timestamp || Date.parse(t.timestamp) < cutoff);
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (THUMBS_ONLY_RE.test(turns[i].prompt || '')) continue;
    if (CONFIRM_RE.test(turns[i].prompt || '') && !turns[i].calls.length && turns[i].text.every((t) => ACK_ONLY_RE.test(t))) continue;
    // "yes" after a question: the work is this turn's, the request is the one before it.
    const asked = CONFIRM_RE.test(turns[i].prompt || '') && i > 0 ? `${turns[i - 1].prompt} (confirmed: ${turns[i].prompt.trim()})` : turns[i].prompt;
    return { ...turns[i], asked };
  }
  return null;
}

const CODEX_SHELL = /^(exec_command|shell_command|shell|local_shell|exec)$/;
// A command given as a list is written the way the hook records it, wrapper included, so a hold can match the two.
const shellText = (c) => (Array.isArray(c) || typeof c === 'string' ? normalizeCommandValue(c) : '');

/**
 * One Codex tool call as the calls ThumbGate's Codex hook records, so a thumb can be tied to the action it rates:
 * a shell command is "Bash", and a patch is one "Edit" per file. A shell wrapper whose command is not in the log
 * (Codex's "exec" code tool) is a "Bash" call with no command: a hold treats it as any command of the turn.
 */
function codexCalls(item) {
  let args = {};
  try { args = JSON.parse(item.arguments || '{}'); } catch { /* a patch is plain text, below */ }
  if (item.name === 'apply_patch') {
    const patch = String(item.input || args.input || args.patch || '');
    // The same headers the hook reads, so a renamed file is named under both of its paths.
    const files = [...new Set([...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim()))];
    return files.map((file) => ({ type: 'tool_use', name: 'Edit', input: { file_path: file } }));
  }
  if (item.type === 'local_shell_call' || CODEX_SHELL.test(item.name || '')) {
    const command = shellText(args.cmd ?? args.command ?? item.action?.command);
    return [{ type: 'tool_use', name: 'Bash', input: { command } }];
  }
  return [{ type: 'tool_use', name: item.name || 'tool', input: {} }];
}

/**
 * Codex writes its own session format. Without this, no turn was found in it, so a thumb typed in Codex never became
 * a lesson (29 Dec 2026, seen in a real Codex CLI run). Other lines pass through unchanged.
 */
function fromCodex(entries) {
  let sessionId = null;
  return entries.map((entry) => {
    const item = (entry && entry.payload) || {};
    if (entry.type === 'session_meta') sessionId = item.id || item.session_id || null;
    if (entry.type !== 'response_item') return entry;
    const { timestamp } = entry;
    if (item.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
      const content = (item.content || []).filter((c) => typeof c.text === 'string').map((c) => ({ type: 'text', text: c.text }));
      return { type: item.role, timestamp, sessionId, message: { id: item.id, content } };
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'local_shell_call') {
      return { type: 'assistant', timestamp, sessionId, message: { content: codexCalls(item) } };
    }
    return entry;
  });
}

function readEntries(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    return fromCodex(readTail(transcriptPath).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  } catch { return null; }
}

/**
 * The turn a thumb rates: the person's request and the agent's reply to it, plus the calls made in that turn.
 * null when there is no transcript to read (the caller cannot know the turn); empty request/reply when the
 * transcript has no answered turn before the thumb, which the capture refuses to turn into a lesson.
 * @returns {{request: string, reply: string, calls: Array<{name: string, summary: string}>}|null}
 */
function lastAnsweredTurn(entries, before = null) {
  const cutoff = Number.isFinite(before) ? before : null;
  const turns = personTurns(collectTurns(entries))
    .filter((t) => t.text.length || t.calls.length)
    .filter((t) => cutoff === null || !t.timestamp || Date.parse(t.timestamp) < cutoff);
  const turn = turns[turns.length - 1];
  return turn ? { ...turn, asked: turn.prompt } : null;
}

function ratedTurn(transcriptPath, { before = null, signal = 'up' } = {}) {
  const entries = readEntries(transcriptPath);
  if (!entries) return null;
  // A 👎 rates the reply right before it, even an acknowledgment; only a 👍 looks past those for a reusable pattern.
  const turn = signal === 'down' ? lastAnsweredTurn(entries, before) : approvedTurn(entries, before);
  if (!turn) return { request: '', reply: '', calls: [] };
  const tools = [...new Set(turn.calls.map((c) => c.name))].slice(0, 4).join(', ');
  return {
    request: oneLine(turn.asked, 160),
    reply: oneLine(turn.text[turn.text.length - 1] || '', 220),
    tools,
    calls: turn.calls,
    replyId: turn.replyId || null,
    sessionId: turn.sessionId || null,
  };
}

/** True when `command` was run in the rated turn (a thumb is about that turn, not an older command). */
function commandInTurn(turn, command) {
  const want = String(command || '').slice(0, 400).trim();
  return Boolean(want && turn && Array.isArray(turn.calls) && turn.calls.some((c) => String(c.summary || '').trim() === want));
}

function extractSkillTags(calls) {
  const tags = new Set();
  for (const call of Array.isArray(calls) ? calls : []) {
    if (!call || typeof call !== 'object') continue;
    const summary = String(call.summary || '').trim();
    if (call.name === 'Skill' && summary) {
      const name = summary.split(/\s+/)[0].replace(/[^a-zA-Z0-9._-]/g, '');
      if (name) tags.add(`skill:${name.toLowerCase()}`);
    }
    const skillMatch = summary.match(/(?:^|[/\\\s"'=])skills[/\\]([a-zA-Z0-9._-]+)[/\\]SKILL\.md\b/i);
    if (skillMatch && skillMatch[1]) tags.add(`skill:${skillMatch[1].toLowerCase()}`);
  }
  return [...tags].sort();
}

/**
 * @param {string} transcriptPath Claude Code session transcript (JSONL)
 * @returns {{whatWorked: string, context: string, tags: string[]}|null}
 */
function patternFromTranscript(transcriptPath, { before = null } = {}) {
  const turn = ratedTurn(transcriptPath, { before });
  if (!turn || !turn.request) return null;
  const hasCalls = Array.isArray(turn.calls) && turn.calls.length > 0;
  if (!hasCalls && (!turn.reply || ACK_ONLY_RE.test(turn.reply))) return null;
  const did = turn.reply || (turn.tools ? `used ${turn.tools}` : '');
  if (!did) return null;
  const tags = extractSkillTags(turn.calls);
  return {
    whatWorked: `When asked "${turn.request}": ${did}${turn.reply && turn.tools ? ` [tools: ${turn.tools}]` : ''}`,
    context: `Thumbs-up on "${turn.request}"`,
    tags,
  };
}

/** Claude Code keeps each session at ~/.claude/projects/<project path with every other character as '-'>/<id>.jsonl. */
function findTranscript({ sessionId, projectDir, home = null } = {}) {
  if (!sessionId || !/^[\w-]+$/.test(String(sessionId))) return null;
  const root = home ? require('node:path').join(home, '.claude', 'projects')
    : process.env.THUMBGATE_TRANSCRIPTS_DIR || require('node:path').join(require('node:os').homedir(), '.claude', 'projects');
  if (projectDir) {
    const direct = require('node:path').join(root, String(projectDir).replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  try {
    for (const dir of fs.readdirSync(root)) {
      const candidate = require('node:path').join(root, dir, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* no projects folder */ }
  return null;
}

// A thumbs-down that comes with words (six or more) about the agent's behaviour, and names none of the calls the rated
// reply made, is about the words and not about a command it happened to run (23 Dec 2026 report: a thumb on a handoff
// summary held the `claude -p` test the same reply ran). A bare "thumbs down" still rates the whole reply.
function thumbNamesNoCall(text, calls) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9_.\/-]{3,}/g) || [];
  if (words.length < 6 || !Array.isArray(calls) || !calls.length) return false;
  const said = new Set(words.flatMap((w) => [w, ...w.split(/[._\/-]+/)]));
  return !calls.some((call) => {
    const own = [String((call && call.name) || '').replace(/^.*__/, ''), ...String((call && call.summary) || '').split(/\s+/).slice(0, 8)];
    // Split a call's words the way the feedback's words are split, so a basename names its full path.
    return own.flatMap((w) => { const t = w.toLowerCase(); return [t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''), ...t.split(/[^a-z0-9]+/)]; })
      .some((t) => t.length >= 3 && said.has(t));
  });
}

module.exports = { thumbNamesNoCall, AGENT_PROMPT_RE, personTurns, patternFromTranscript, ratedTurn, commandInTurn, approvedTurn, findTranscript, THUMBS_ONLY_RE, CONFIRM_RE };
