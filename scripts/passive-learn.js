'use strict';

// ---------------------------------------------------------------------------
// passive-learn — learn from session outcomes with no thumb, and warn before a repeat.
// Design: docs/designs/2026-12-10-passive-learning-foresight.md (read its "Implementation decisions").
//
// Reads Claude Code transcripts of the current project (plus this project's audit-trail and
// feedback-log rows), turns outcomes (failed commands, declined tool calls, reverts, corrections,
// person-made gate overrides, thumbs-down) into fingerprints, and shows up to 3 "foresight" lines at
// session start for fingerprints that recurred in 2+ sessions. Deterministic: no model call, nothing in
// the gate hot path, no free text stored or injected, and no write to the lesson or feedback logs.
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;
const RETENTION_DAYS = 90;
const MIN_SESSIONS = 2;
const HALF_LIFE_DAYS = 14;
const TOP_N = 3;
const KEEP_ENTRIES = 10;
const SHOWN_RETIRE = 5;
const READ_CAP_BYTES = 8 * 1024 * 1024;
const SCAN_BUDGET_MS = 2000;
const MAX_FILES = 50;
const LIVE_SESSION_MS = 2 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const RESCAN_MS = 60 * 60 * 1000;
const REVERT_WINDOW_CALLS = 20;
const PART_RE = /^[a-z0-9._-]{1,24}$/;
const CLASS_FIRST_WORDS = new Set(['git', 'npm', 'pnpm', 'yarn', 'gh', 'docker', 'cargo', 'go', 'make', 'node', 'npx', 'pip', 'python', 'pytest']);
const CUES = ['stop', "don't", 'do not', 'wrong', 'undo', 'revert', 'i said', 'i told you', "that's not"];
const CUE_WORDS = new Set(['stop', 'wrong', 'undo', 'revert', 'said', 'told', 'that', 'dont', 'not']);
const REJECTION_PHRASES = [
  "doesn't want to proceed with this tool use",
  'request interrupted by user for tool use',
  "the user doesn't want to take this action",
];
const ERROR_CLASSES = [
  ['test', /\b\d+ (tests? )?failed|\bFAIL\b|AssertionError/],
  ['build', /error TS\d+|SyntaxError|Cannot find module|build failed|npm ERR!/i],
  ['missing', /command not found|No such file|ENOENT|not found/i],
  ['permission', /permission denied|EACCES|403|401|authentication failed/i],
];
const SUGGESTIONS = {
  'tool-failure': 'check the previous error and run the smallest command that reproduces it before retrying',
  rejected: 'ask before running this kind of call; a person declined it in earlier sessions',
  revert: 'state your plan for the folder before editing; edits there were reverted before',
  correction: 'you corrected this before; confirm the approach first',
  override: 'review whether the rule is too strict',
  thumb: 'a thumbs-down on this recurred; re-read the lesson before acting',
};

function enabled(env = process.env) { return String(env.THUMBGATE_FORESIGHT || '').trim() !== '0'; }

// ---- small fs helpers ------------------------------------------------------

function safeName(s) { return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80); }
function passiveDir(feedbackDir, projectKey) { return path.join(feedbackDir, 'passive', safeName(projectKey)); }
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJsonl(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return rows;
}
function takeLock(lockFile, now = Date.now()) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  try { const st = fs.statSync(lockFile); if (now - st.mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lockFile); } catch { /* no lock */ }
  try { return fs.openSync(lockFile, 'wx'); } catch { return null; }
}
function dropLock(fd, lockFile) { try { fs.closeSync(fd); } catch { /* closed */ } try { fs.unlinkSync(lockFile); } catch { /* gone */ } }

// ---- project identity ------------------------------------------------------

function git(cwd, args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch { return ''; }
}

// null when there is no repository or no real project: a home-folder session is never scanned.
function projectContext(cwd = process.cwd()) {
  const toplevel = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!toplevel) return null;
  let projectKey = '';
  try { projectKey = require('./project-identity').resolveLocalProject(cwd).projectKey; } catch { return null; }
  if (!projectKey || projectKey === 'unassigned') return null;
  let real = toplevel;
  try { real = fs.realpathSync(toplevel); } catch { /* keep as is */ }
  return { projectKey, toplevel: real, commonDir: git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']) };
}

// Checkout folders of this repository (main plus sibling worktrees), so their transcripts feed one shared project cache.
function worktreeRoots(ctx) {
  const roots = new Set([ctx.toplevel]);
  for (const line of git(ctx.toplevel, ['worktree', 'list', '--porcelain']).split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    let p = line.slice(9).trim();
    try { p = fs.realpathSync(p); } catch { /* keep as is */ }
    if (p) roots.add(p);
  }
  return [...roots];
}

function encodeProjectDir(p) { return String(p).replace(/[^a-zA-Z0-9]/g, '-'); }
function claudeProjectsRoot(env = process.env) { return env.THUMBGATE_CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'); }

function insideProject(cwd, ctx, cache) {
  if (!cwd || typeof cwd !== 'string') return false;
  if (cache.has(cwd)) return cache.get(cwd);
  const lexical = cwd === ctx.toplevel || cwd.startsWith(ctx.toplevel + path.sep);
  let ok = lexical;
  if (ctx.commonDir) {
    // Repository identity decides: a nested repository or submodule is a different project, and a sibling worktree is the same one.
    const theirs = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    ok = theirs ? theirs === ctx.commonDir : lexical; // a folder that no longer exists falls back to the path check
  }
  cache.set(cwd, ok);
  return ok;
}

// ---- incremental reader ----------------------------------------------------

// Reads new complete lines from `offset`, at most `cap` bytes. A file that shrank restarts at 0.
function readNewLines(file, fileState = {}, cap = READ_CAP_BYTES) {
  let st;
  try { st = fs.statSync(file); } catch { return { lines: [], offset: fileState.offset || 0, size: 0, mtimeMs: 0 }; }
  let offset = fileState.offset || 0;
  if (st.size < offset) offset = 0;
  if (st.size === offset) return { lines: [], offset, size: st.size, mtimeMs: st.mtimeMs };
  const want = Math.min(cap, st.size - offset);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(file, 'r');
  let got = 0;
  try { got = fs.readSync(fd, buf, 0, want, offset); } finally { fs.closeSync(fd); }
  let bytes = buf.subarray(0, got);
  let skip = Boolean(fileState.skip) && st.size >= (fileState.offset || 0);
  if (skip) { // inside an oversized record: drop bytes up to its terminating newline
    const nl = bytes.indexOf(10);
    if (nl < 0) return { lines: [], offset: offset + got, skip: true, size: st.size, mtimeMs: st.mtimeMs };
    offset += nl + 1; bytes = bytes.subarray(nl + 1); skip = false;
  }
  const lastNl = bytes.lastIndexOf(10);
  if (lastNl < 0) {
    // A record longer than the whole read cap can never complete: skip it through its newline so later events are read.
    if (bytes.length >= cap) return { lines: [], offset: offset + bytes.length, skip: true, size: st.size, mtimeMs: st.mtimeMs };
    return { lines: [], offset, size: st.size, mtimeMs: st.mtimeMs };
  }
  return { lines: bytes.subarray(0, lastNl).toString('utf8').split('\n').filter((l) => l.trim()), offset: offset + lastNl + 1, size: st.size, mtimeMs: st.mtimeMs };
}

// ---- fingerprints ----------------------------------------------------------

function part(raw) {
  const p = String(raw == null ? '' : raw).toLowerCase().trim().replace(/[\s/]+/g, '.').replace(/_/g, '-').slice(0, 24);
  return PART_RE.test(p) ? p : '';
}
function fingerprint(kind, ...parts) {
  const cleaned = parts.map(part);
  return cleaned.some((p) => !p) ? '' : `${kind}:${cleaned.join(':')}`;
}

// First word, plus the second for well-known tools; env assignments and `cd x &&` prefixes skipped.
function commandClass(command) {
  let c = String(command || '').trim();
  c = c.replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, '');
  const first = c.split(/&&|\|\||;|\|/)[0].trim().split(/\s+/).filter(Boolean);
  while (first.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(first[0])) first.shift();
  if (!first.length) return '';
  const w1 = first[0].replace(/^.*\//, '');
  if (CLASS_FIRST_WORDS.has(w1) && first[1] && /^[a-z][a-z0-9-]*$/i.test(first[1])) return `${w1} ${first[1]}`;
  return w1;
}

function resultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  return '';
}
function errorClass(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length && /^exit code \d+/i.test(lines[0])) lines.shift();
  const head = lines.slice(0, 5).join('\n');
  for (const [name, re] of ERROR_CLASSES) if (re.test(head)) return name;
  return 'other';
}

function correctionWords(text) {
  const seen = [];
  for (const w of String(text).toLowerCase().replace(/[‘’]/g, "'").split(/[^a-z]+/)) {
    if (w.length < 4 || w.length > 16 || CUE_WORDS.has(w)) continue;
    let stop = false;
    try { stop = require('./lesson-effect').TEXT_STOP.has(w); } catch { /* no stop list */ }
    if (stop || seen.includes(w)) continue;
    seen.push(w);
    if (seen.length === 3) break;
  }
  return seen.sort();
}
function isCorrectionText(text) {
  const t = String(text).replace(/[‘’]/g, "'").trim().toLowerCase();
  return t.length > 0 && t.length < 400 && CUES.some((cue) => t === cue || t.startsWith(`${cue} `) || t.startsWith(`${cue},`) || t.startsWith(`${cue}.`) || t.startsWith(`${cue}!`));
}
function personText(event) {
  if (!event || event.type !== 'user' || event.isSidechain || event.isMeta) return '';
  const c = event.message && event.message.content;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c) && c.length && c.every((b) => b && b.type === 'text')) text = c.map((b) => b.text || '').join('\n');
  if (!text || /<system-reminder|<command-|<local-command/.test(text)) return '';
  return text;
}

// A short hash of a resolved path: lets a revert find the edit of the same file without storing the path.
function fileKey(file, toplevel) {
  return require('node:crypto').createHash('sha1').update(path.resolve(toplevel || '/', String(file))).digest('hex').slice(0, 10);
}

// Turns parsed transcript events into signals. `carry` ({calls, pending, edits}) persists across chunks.
function extractSignals(events, { sessionId = '', carry = { calls: 0, pending: {}, edits: [] }, toplevel = '' } = {}) {
  const out = [];
  const emit = (kind, fp, ev, sid) => { if (fp && sid) out.push({ kind, fingerprint: fp, sessionId: sid, at: Date.parse(ev.timestamp) || 0 }); };
  const rel = (file) => {
    if (typeof file !== 'string') return '';
    const r = toplevel && file.startsWith(toplevel + path.sep) ? file.slice(toplevel.length + 1) : (path.isAbsolute(file) ? '' : file);
    if (!r) return '';
    const dirs = path.dirname(r).split(path.sep).filter((d) => d && d !== '.').slice(0, 2); // folders only, never the file name
    return dirs.length ? dirs.join('/') : 'root';
  };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const sid = ev.sessionId || sessionId;
    const content = ev.message && ev.message.content;
    if (ev.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (!b || b.type !== 'tool_use') continue;
        carry.calls += 1;
        const input = b.input || {};
        // Only normalized metadata is kept (never the raw command or full path), because `carry` is persisted in state.json.
        carry.pending[b.id] = { name: b.name, cls: b.name === 'Bash' && typeof input.command === 'string' ? commandClass(input.command) : '', folder: input.file_path ? rel(input.file_path) : '' };
        const keys = Object.keys(carry.pending);
        if (keys.length > 60) delete carry.pending[keys[0]];
        if ((b.name === 'Edit' || b.name === 'Write' || b.name === 'MultiEdit') && input.file_path) carry.edits.push({ call: carry.calls, key: fileKey(input.file_path, toplevel), folder: rel(input.file_path) });
        if (carry.edits.length > 40) carry.edits.shift();
        if (b.name === 'Bash' && typeof input.command === 'string') {
          const m = /^\s*git\s+(revert|reset\s+--hard|checkout\s+--\s+(\S+)|restore\s+(?!--staged)(\S+))/.exec(input.command.replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, ''));
          if (m) {
            const recent = carry.edits.filter((e) => carry.calls - e.call <= REVERT_WINDOW_CALLS);
            const target = m[2] || m[3];
            const pool = target ? recent.filter((e) => e.key === fileKey(target, toplevel)) : recent;
            const last = pool[pool.length - 1];
            if (last) emit('revert', fingerprint('revert', last.folder), ev, sid);
          }
        }
      }
    } else if (ev.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        if (!b || b.type !== 'tool_result') continue;
        const call = carry.pending[b.tool_use_id];
        if (!call) continue;
        delete carry.pending[b.tool_use_id]; // a finished call is never kept
        const text = resultText(b);
        const lower = text.toLowerCase();
        if (REJECTION_PHRASES.some((p) => lower.includes(p))) {
          const third = call.name === 'Bash' ? call.cls : call.folder;
          emit('rejected', fingerprint('rejected', call.name, third) || fingerprint('rejected', call.name), ev, sid);
        } else if (call.name === 'Bash' && b.is_error === true) {
          emit('tool-failure', fingerprint('fail', call.cls, errorClass(text)), ev, sid);
        }
      }
    }
    const text = personText(ev);
    if (text && isCorrectionText(text)) {
      const words = correctionWords(text);
      if (words.length >= 2 && !require('./secret-redaction').containsSecret(words.join(' '))) emit('correction', `correct:${words.join('.')}`, ev, sid);
    }
  }
  return out;
}

// ---- prediction ------------------------------------------------------------

function wordsOf(fp) { return fp.startsWith('correct:') ? fp.slice(8).split('.') : []; }
// Single-link grouping of correction fingerprints that share 2+ words; first-seen fingerprint represents the group.
function canonicalizer(fingerprints) {
  const reps = [];
  const map = new Map();
  for (const fp of fingerprints) {
    if (map.has(fp)) continue;
    if (!fp.startsWith('correct:')) { map.set(fp, fp); continue; }
    const w = wordsOf(fp);
    const rep = reps.find((r) => wordsOf(r).filter((x) => w.includes(x)).length >= 2);
    if (rep) map.set(fp, rep); else { reps.push(fp); map.set(fp, fp); }
  }
  return (fp) => map.get(fp) || fp;
}

// Read-only probe commands that routinely exit non-zero when probing missing files/matches (e.g. `ls`, `grep`, `test`).
// Reporting "ls failed in 49 of 397 recent sessions" adds prompt noise without actionable signal (field report 2026-12-23).
const TRIVIAL_PROBE_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'pwd', 'echo', 'which', 'test', '[', 'stat',
  'find', 'grep', 'rg', 'wc', 'du', 'df', 'file', 'basename', 'dirname',
  'true', 'false', 'id', 'whoami', 'uname', 'date', 'env', 'printenv',
]);

function kindOf(fp) { const k = fp.split(':')[0]; return k === 'fail' ? 'tool-failure' : k === 'correct' ? 'correction' : k; }
function isTrivialForesight(fp) {
  if (kindOf(fp) !== 'tool-failure') return false;
  if (fp.endsWith(':test')) return true; // red tests are normal in test-first work
  const cmd = String(fp.split(':')[1] || '').split('.')[0].toLowerCase();
  return TRIVIAL_PROBE_COMMANDS.has(cmd);
}

// rows: [{kind, fingerprint, sessionId, at}]; sessions: [{sessionId, at}]. Pure.
function buildForesight(rows, sessions, { now = Date.now(), halfLifeDays = HALF_LIFE_DAYS, windowDays = WINDOW_DAYS, minSessions = MIN_SESSIONS, topN = KEEP_ENTRIES } = {}) {
  const sessionAt = new Map();
  for (const s of sessions || []) sessionAt.set(s.sessionId, s.at);
  const start = now - windowDays * DAY_MS;
  const inWindow = new Set();
  for (const [id, at] of sessionAt) if (at >= start && at <= now) inWindow.add(id);
  const canon = canonicalizer(rows.map((r) => r.fingerprint));
  const groups = new Map();
  for (const r of rows) {
    const at = sessionAt.has(r.sessionId) ? sessionAt.get(r.sessionId) : r.at;
    if (!(at >= start && at <= now)) continue;
    const key = canon(r.fingerprint);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(r.sessionId, Math.max(at, groups.get(key).get(r.sessionId) || 0));
    inWindow.add(r.sessionId);
  }
  const entries = [];
  for (const [fp, byId] of groups) {
    const kind = kindOf(fp);
    if (byId.size < minSessions) continue;
    if (isTrivialForesight(fp)) continue;
    let score = 0; let first = Infinity; let last = 0;
    for (const at of byId.values()) { score += 0.5 ** (Math.max(0, now - at) / DAY_MS / halfLifeDays); first = Math.min(first, at); last = Math.max(last, at); }
    entries.push({ fingerprint: fp, kind, sessions: byId.size, window: 0, firstSeen: first, lastSeen: last, score: Math.round(score * 1000) / 1000 });
  }
  entries.sort((a, b) => b.score - a.score || b.lastSeen - a.lastSeen || (a.fingerprint < b.fingerprint ? -1 : 1));
  const top = entries.slice(0, topN);
  for (const e of top) e.window = inWindow.size;
  return top;
}

function display(s) { return String(s).replace(/\./g, ' '); }
function formatLine(entry) {
  const p = entry.fingerprint.split(':');
  const ratio = `in ${entry.sessions} of ${Math.max(entry.window, entry.sessions)} recent sessions`;
  let what; let detail = '';
  switch (entry.kind) {
    case 'tool-failure': what = `${display(p[1])} failed`; detail = ` (error class: ${p[2]})`; break;
    case 'rejected': what = `a ${p[1]} call was declined`; break;
    case 'revert': what = `edits under ${p[1].replace(/\./g, '/')} were reverted`; break;
    case 'correction': what = `you corrected "${display(entry.fingerprint.slice(8))}"`; break;
    case 'override': what = `gate ${p[1]} was overridden by a person`; break;
    default: what = `a thumbs-down on ${display(p[1] || 'this')}`;
  }
  return `${what} ${ratio}${detail}. Suggested first step: ${SUGGESTIONS[entry.kind] || SUGGESTIONS.thumb}.`;
}

// ---- shown counting (session-start owns shown.json; the scan never writes it) -------------

function visibleEntries(entries, shown) {
  return (entries || []).filter((e) => {
    if (isTrivialForesight(e.fingerprint)) return false;
    const s = shown && shown[e.fingerprint];
    const count = s && !(e.lastSeen > Date.parse(s.resetAt || 0)) ? s.count || 0 : 0;
    return count < SHOWN_RETIRE;
  });
}

// Lines for the session-start reminder. Reads two small files, never a transcript.
function foresightLines(feedbackDir, projectKey, { source = '', record = true, env = process.env } = {}) {
  if (!enabled(env) || !feedbackDir || !projectKey || source === 'compact') return [];
  const dir = passiveDir(feedbackDir, projectKey);
  const cache = readJson(path.join(dir, 'foresight.json'), null);
  if (!cache || !Array.isArray(cache.entries)) return [];
  const shown = readJson(path.join(dir, 'shown.json'), {});
  const show = visibleEntries(cache.entries, shown).slice(0, TOP_N);
  if (!show.length) return [];
  if (record && source === 'startup') {
    for (const e of show) {
      const prev = shown[e.fingerprint];
      const base = prev && !(e.lastSeen > Date.parse(prev.resetAt || 0)) ? prev.count || 0 : 0;
      shown[e.fingerprint] = { count: base + 1, resetAt: new Date(e.lastSeen).toISOString() };
    }
    try { writeAtomic(path.join(dir, 'shown.json'), JSON.stringify(shown)); } catch { /* best effort */ }
  }
  return ['ThumbGate foresight (predictions from past sessions in this project, not rules; THUMBGATE_FORESIGHT=0 turns off):']
    .concat(show.map((e, i) => `  ${i + 1}. ${formatLine(e)}`));
}

// ---- scan ------------------------------------------------------------------

function appendSignals(file, rows) {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
}

function scanProject({ cwd = process.cwd(), feedbackDir, claudeProjectsDir = claudeProjectsRoot(), now = Date.now(), budgetMs = SCAN_BUDGET_MS, maxFiles = MAX_FILES } = {}) {
  const result = { ran: false, reason: '', files: 0, newSignals: 0, perKind: {}, skipped: { noSession: 0 } };
  const ctx = projectContext(cwd);
  if (!ctx) { result.reason = 'no-project'; return result; }
  if (!feedbackDir) { result.reason = 'no-feedback-dir'; return result; }
  const dir = passiveDir(feedbackDir, ctx.projectKey);
  const lockFile = path.join(dir, 'scan.lock');
  const lock = takeLock(lockFile, now);
  if (lock == null) { result.reason = 'locked'; return result; }
  const started = Date.now();
  try {
    result.ran = true;
    const stateFile = path.join(dir, 'state.json');
    const state = readJson(stateFile, { files: {}, sessions: [], finishedAt: 0 });
    state.files = state.files || {};
    const sessions = new Map((state.sessions || []).map((s) => [s.sessionId, s.at]));
    const signalsFile = path.join(dir, 'signals.jsonl');
    const existing = readJsonl(signalsFile);
    const keys = new Set(existing.map((r) => `${r.sessionId}|${r.kind}|${r.fingerprint}`));
    const fresh = [];
    const take = (row) => {
      const key = `${row.sessionId}|${row.kind}|${row.fingerprint}`;
      if (keys.has(key)) return;
      keys.add(key); fresh.push(row);
      result.perKind[row.kind] = (result.perKind[row.kind] || 0) + 1;
    };
    const noteSession = (id, at) => { if (id && at && (!sessions.has(id) || at < sessions.get(id))) sessions.set(id, at); };
    const budgetLeft = () => Date.now() - started < budgetMs;

    // transcripts
    const cwdCache = new Map();
    let candidates = [];
    const prefixes = worktreeRoots(ctx).map(encodeProjectDir);
    try {
      for (const name of fs.readdirSync(claudeProjectsDir)) {
        if (!prefixes.some((p) => name.startsWith(p))) continue;
        const d = path.join(claudeProjectsDir, name);
        for (const f of fs.readdirSync(d)) if (f.endsWith('.jsonl')) {
          const full = path.join(d, f);
          let st; try { st = fs.statSync(full); } catch { continue; }
          candidates.push({ full, mtimeMs: st.mtimeMs, size: st.size, base: f.slice(0, -6) });
        }
      }
    } catch { /* no transcripts yet */ }
    // The per-run limit counts only files that still have unread bytes, so finished files cannot starve older sessions.
    const unread = (c) => { const known = state.files[c.full]; return !known || known.offset !== c.size; };
    candidates = candidates.filter((c) => now - c.mtimeMs > LIVE_SESSION_MS && unread(c)).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
    for (const c of candidates) {
      if (!budgetLeft()) break;
      const fs0 = state.files[c.full] || { offset: 0, ok: null, carry: { calls: 0, pending: {}, edits: [] } };
      const chunk = readNewLines(c.full, fs0);
      if (chunk.offset === 0 && fs0.offset > 0) { fs0.carry = { calls: 0, pending: {}, edits: [] }; }
      const events = [];
      for (const line of chunk.lines) { try { events.push(JSON.parse(line)); } catch { /* skip */ } }
      if (fs0.ok == null) {
        const first = events.find((e) => e && typeof e.cwd === 'string');
        fs0.ok = first ? insideProject(first.cwd, ctx, cwdCache) : null;
      }
      if (fs0.ok === false) { state.files[c.full] = { ...fs0, offset: chunk.offset, skip: chunk.skip }; continue; }
      if (fs0.ok === null && events.length) { fs0.ok = false; state.files[c.full] = { ...fs0, offset: chunk.offset, skip: chunk.skip }; continue; }
      result.files += 1;
      const carry = fs0.carry || { calls: 0, pending: {}, edits: [] };
      for (const ev of events) { const t = Date.parse(ev && ev.timestamp); if (t) noteSession((ev.sessionId) || c.base, t); }
      for (const row of extractSignals(events, { sessionId: c.base, carry, toplevel: ctx.toplevel })) take(row);
      state.files[c.full] = { offset: chunk.offset, skip: chunk.skip, ok: fs0.ok, carry };
    }

    // audit trail (person-made overrides) and feedback log (thumbs-down), same incremental reader
    const { matchesProject } = require('./project-identity');
    const { isHumanOverride } = require('./self-improve');
    const { specificTags } = require('./lesson-effect');
    for (const [name, handler] of [
      ['audit-trail.jsonl', (row) => {
        if (!isHumanOverride(row) || !row.sessionId) { if (isHumanOverride(row)) result.skipped.noSession += 1; return; }
        const fp = fingerprint('override', row.override.gateId);
        noteSession(row.sessionId, Date.parse(row.timestamp));
        take({ kind: 'override', fingerprint: fp, sessionId: row.sessionId, at: Date.parse(row.timestamp) || 0 });
      }],
      ['feedback-log.jsonl', (row) => {
        const neg = row && (row.signal === 'negative' || row.signal === 'down' || row.feedback === 'down');
        if (!neg) return;
        if (!row.sessionId) { result.skipped.noSession += 1; return; }
        const tag = specificTags(row.tags)[0];
        const fp = tag ? fingerprint('thumb', tag) : '';
        const at = Date.parse(row.timestamp || row.createdAt || '') || 0;
        noteSession(row.sessionId, at);
        take({ kind: 'thumb', fingerprint: fp, sessionId: row.sessionId, at });
      }],
    ]) {
      if (!budgetLeft()) break;
      const file = path.join(feedbackDir, name);
      const prior = state.files[file] || { offset: 0 };
      const chunk = readNewLines(file, prior);
      for (const line of chunk.lines) {
        let row; try { row = JSON.parse(line); } catch { continue; }
        try { if (matchesProject(row, ctx.projectKey)) handler(row); } catch { /* skip row */ }
      }
      state.files[file] = { offset: chunk.offset, skip: chunk.skip };
    }

    appendSignals(signalsFile, fresh.filter((r) => r.fingerprint));
    result.newSignals = fresh.filter((r) => r.fingerprint).length;

    // retention
    const cutoff = now - RETENTION_DAYS * DAY_MS;
    const all = existing.concat(fresh.filter((r) => r.fingerprint));
    const kept = all.filter((r) => !r.at || r.at >= cutoff);
    if (kept.length !== all.length) writeAtomic(signalsFile, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
    const sessionList = [...sessions].map(([sessionId, at]) => ({ sessionId, at })).filter((s) => s.at >= cutoff).sort((a, b) => a.at - b.at);
    state.sessions = sessionList;
    state.finishedAt = now;
    writeAtomic(stateFile, JSON.stringify(state));
    writeAtomic(path.join(dir, 'foresight.json'), JSON.stringify({ builtAt: now, entries: buildForesight(kept, sessionList, { now }) }));
  } finally {
    dropLock(lock, lockFile);
  }
  return result;
}

// ---- session-start helpers -------------------------------------------------

function scanDue(feedbackDir, projectKey, now = Date.now()) {
  const dir = passiveDir(feedbackDir, projectKey);
  const finished = (readJson(path.join(dir, 'state.json'), {}) || {}).finishedAt || 0;
  const attempted = (readJson(path.join(dir, 'attempt.json'), {}) || {}).attemptedAt || 0;
  return now - Math.max(finished, attempted) >= RESCAN_MS;
}

function startScanInBackground(cliPath, { feedbackDir, projectKey, env = process.env } = {}) {
  if (feedbackDir && projectKey) {
    try { writeAtomic(path.join(passiveDir(feedbackDir, projectKey), 'attempt.json'), JSON.stringify({ attemptedAt: Date.now() })); } catch { /* best effort */ }
  }
  const child = spawn(process.execPath, [cliPath, 'foresight', '--scan', '--quiet'], { stdio: 'ignore', detached: true, env, cwd: process.cwd() });
  child.unref();
  return child.pid;
}

// One call for session start: lines to show, and a detached scan when one is due. Never throws.
function sessionStartLines({ cliPath, cwd = process.cwd(), source = '', env = process.env } = {}) {
  try {
    if (!enabled(env) || source === 'compact') return [];
    const { getFeedbackPaths } = require('./feedback-loop');
    const feedbackDir = getFeedbackPaths().FEEDBACK_DIR;
    const ctx = projectContext(cwd);
    if (!ctx) return [];
    const lines = foresightLines(feedbackDir, ctx.projectKey, { source, env });
    if (cliPath && scanDue(feedbackDir, ctx.projectKey)) startScanInBackground(cliPath, { feedbackDir, projectKey: ctx.projectKey, env });
    return lines;
  } catch { return []; }
}

// ---- command ---------------------------------------------------------------

function main(argv = []) {
  const { getFeedbackPaths } = require('./feedback-loop');
  const feedbackDir = getFeedbackPaths().FEEDBACK_DIR;
  const json = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  const ctx = projectContext(process.cwd());
  if (!ctx) { if (!quiet) console.log('ThumbGate foresight: not inside a git project, nothing to do.'); return 0; }
  const dir = passiveDir(feedbackDir, ctx.projectKey);
  if (argv.includes('--reset')) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (!quiet) console.log('ThumbGate foresight: stored signals for this project were deleted.');
    return 0;
  }
  if (argv.includes('--eval')) {
    const evalMod = require('./passive-learn-eval');
    const report = evalMod.evaluateStore(dir);
    console.log(json ? JSON.stringify(report, null, 2) : evalMod.formatReport(report));
    return 0;
  }
  let scan = null;
  if (argv.includes('--scan')) scan = scanProject({ cwd: process.cwd(), feedbackDir });
  if (quiet) return 0;
  const cache = readJson(path.join(dir, 'foresight.json'), { entries: [] });
  const signals = readJsonl(path.join(dir, 'signals.jsonl'));
  const perKind = {};
  for (const r of signals) perKind[r.kind] = (perKind[r.kind] || 0) + 1;
  if (json) { console.log(JSON.stringify({ projectKey: ctx.projectKey, scan, perKind, entries: cache.entries }, null, 2)); return 0; }
  const lines = foresightLines(feedbackDir, ctx.projectKey, { record: false });
  console.log(lines.length ? lines.join('\n') : 'ThumbGate foresight: nothing has repeated across sessions yet. Run `thumbgate foresight --scan` to read recent sessions.');
  console.log(`Signals stored: ${signals.length} (${Object.entries(perKind).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}).`);
  return 0;
}

module.exports = {
  insideProject,
  enabled, projectContext, encodeProjectDir, readNewLines, part, fingerprint, commandClass, errorClass, correctionWords, isCorrectionText,
  extractSignals, canonicalizer, kindOf, buildForesight, formatLine, visibleEntries, foresightLines, scanProject, scanDue,
  startScanInBackground, sessionStartLines, passiveDir, readJsonl, main,
  REJECTION_PHRASES, CONSTANTS: { WINDOW_DAYS, RETENTION_DAYS, MIN_SESSIONS, HALF_LIFE_DAYS, TOP_N, SHOWN_RETIRE, DAY_MS },
};
