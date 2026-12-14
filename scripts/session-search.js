'use strict';

// Search past sessions: the transcript layer of agent memory.
//
// Anthropic's agent-memory research (Nov 2026) keeps raw transcripts as the bottom layer: too big to load, but
// searchable when the agent needs to know what happened last time. ThumbGate already searches its lessons and
// feedback (`thumbgate lessons <query>`). This searches the Claude Code transcripts themselves for this project and,
// for each matching session, lists the ThumbGate lessons that session was shown.
//
// Read-only and local. Snippets are secret-redacted and short. Only this project's sessions are read unless
// --all-projects is passed, and folders excluded from ThumbGate are never read.
//
//   thumbgate sessions <query> [--all-projects] [--limit N] [--json]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILES = 300;
const MAX_BYTES = 8 * 1024 * 1024;
const SNIPPET = 160;

function transcriptRoot(env = process.env) {
  return env.THUMBGATE_TRANSCRIPTS_DIR
    || path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
}

function projectDirName(cwd) {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function terms(query) {
  return String(query || '').toLowerCase().split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 1).slice(0, 8);
}

function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const length = Math.min(fs.fstatSync(fd).size, MAX_BYTES);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, 0);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Text items from one transcript: what the person typed, what the agent said, what it ran or edited. */
function sessionItems(file) {
  const items = [];
  for (const line of readHead(file).split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || entry.isSidechain || entry.isMeta) continue;
    const role = entry.type;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content : []);
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        if (role === 'user' && block.text.trimStart().startsWith('<')) continue; // injected, not the person
        items.push({ role, text: block.text, at: entry.timestamp || null });
      } else if (role === 'assistant' && block.type === 'tool_use' && block.input) {
        const input = block.input;
        const text = [input.command, input.file_path, input.path, input.pattern, input.description].filter((v) => typeof v === 'string').join(' ');
        if (text) items.push({ role: 'tool', tool: block.name || 'tool', text, at: entry.timestamp || null });
      }
    }
  }
  return items;
}

function snippet(text, term) {
  const { redactSecrets } = require('./secret-redaction');
  // Redact the whole text first: cropping before redaction can cut off the prefix (password=, sk-...) a pattern needs.
  const flat = redactSecrets(String(text)).replace(/\s+/g, ' ');
  const at = Math.max(0, flat.toLowerCase().indexOf(term) - 40);
  const cut = flat.slice(at, at + SNIPPET);
  return `${at > 0 ? '…' : ''}${cut}${at + SNIPPET < flat.length ? '…' : ''}`;
}

function listSessionFiles({ cwd, env, allProjects }) {
  const root = transcriptRoot(env);
  const { isExcludedTranscriptDir } = require('./feedback-store-registry');
  let dirs = [];
  if (allProjects) {
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name)); } catch { /* none */ }
  } else {
    dirs = [path.join(root, projectDirName(cwd))];
  }
  const files = [];
  for (const dir of dirs) {
    if (isExcludedTranscriptDir(dir, env)) continue;
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      try { files.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch { /* gone */ }
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES);
}

function lessonsShown(feedbackDir, sessionId, byId) {
  if (!feedbackDir) return [];
  const { sessionLessonIds } = require('./compaction-carryover');
  return sessionLessonIds(feedbackDir, sessionId).slice(0, 5).map((id) => {
    const l = byId.get(id);
    return { id, title: l ? String(l.title || l.content || '').slice(0, 100) : '' };
  });
}

/** Sessions whose transcript mentions every query term, best first. */
function searchSessions({ query, cwd = process.cwd(), env = process.env, limit = 5, allProjects = false, feedbackDir = null, rows = [] } = {}) {
  const want = terms(query);
  if (want.length === 0) return { query: String(query || ''), sessions: [], scanned: 0 };
  const byId = new Map((rows || []).filter((r) => r && r.id).map((r) => [String(r.id), r]));
  const files = listSessionFiles({ cwd, env, allProjects });
  const sessions = [];
  for (const { file, mtime } of files) {
    const items = sessionItems(file);
    const hits = items.filter((it) => {
      const t = it.text.toLowerCase();
      return want.every((w) => t.includes(w));
    });
    if (hits.length === 0) continue;
    const sessionId = path.basename(file, '.jsonl');
    sessions.push({
      sessionId,
      project: path.basename(path.dirname(file)),
      lastActive: new Date(mtime).toISOString(),
      matches: hits.length,
      snippets: hits.slice(0, 3).map((h) => ({ role: h.role === 'tool' ? `ran ${h.tool}` : h.role, at: h.at, text: snippet(h.text, want[0]) })),
      lessonsShown: lessonsShown(feedbackDir, sessionId, byId),
    });
  }
  sessions.sort((a, b) => b.matches - a.matches || b.lastActive.localeCompare(a.lastActive));
  return { query: String(query), scanned: files.length, sessions: sessions.slice(0, Math.max(1, limit)) };
}

function format(result) {
  if (!result.query.trim()) return 'Usage: thumbgate sessions <query> [--all-projects] [--limit N] [--json]';
  const lines = [`Past sessions matching "${result.query}": ${result.sessions.length} (of ${result.scanned} read)`];
  for (const s of result.sessions) {
    lines.push('', `${s.lastActive.slice(0, 16).replace('T', ' ')}  session ${s.sessionId.slice(0, 8)}  ${s.matches} matches${s.project ? `  (${s.project})` : ''}`);
    for (const sn of s.snippets) lines.push(`  ${sn.role}: ${sn.text}`);
    if (s.lessonsShown.length) lines.push(`  lessons shown: ${s.lessonsShown.map((l) => l.title || l.id).join(' | ')}`);
  }
  return lines.join('\n');
}

function run({ argv = [], cwd = process.cwd(), env = process.env } = {}) {
  const query = [];
  let limit = 5;
  let json = false;
  let allProjects = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--all-projects') allProjects = true;
    else if (a === '--limit') { limit = Number(argv[i + 1]) || limit; i += 1; }
    else if (a.startsWith('--limit=')) limit = Number(a.slice(8)) || limit;
    else if (!a.startsWith('--')) query.push(a);
  }
  const { resolveFeedbackDir } = require('./feedback-paths');
  const feedbackDir = resolveFeedbackDir({ cwd, feedbackDir: env.THUMBGATE_FEEDBACK_DIR || undefined });
  let rows = [];
  try { rows = require('./project-catalog').readProjectRows(feedbackDir, 'memory-log.jsonl'); } catch { /* no lessons yet */ }
  const result = searchSessions({ query: query.join(' '), cwd, env, limit, allProjects, feedbackDir, rows });
  return json ? JSON.stringify(result, null, 2) : format(result);
}

module.exports = { projectDirName, sessionItems, searchSessions, format, run };
