'use strict';

// A client-side handler for Claude's memory tool (`memory_20250818`), backed by a local folder, with ThumbGate's
// checks on every write. Opt-in: nothing uses it until you pass it to your agent loop.
//
//   const { createMemoryTool } = require('thumbgate/adapters/claude-agent-sdk/memory-tool.js');
//   const memory = createMemoryTool({ root: './agent-memory' });
//   // tools: [memory.definition]  ->  { type: 'memory_20250818', name: 'memory' }
//   // for each tool_use block named "memory":  const result = memory.execute(block.input);
//   // send back { type: 'tool_result', tool_use_id: block.id, content: result.content, is_error: result.isError }
//
// What it adds on top of a plain folder, following the memory tool docs
// (platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool):
//   - Paths must stay under /memories. `..`, encoded `%2e%2e` and backslashes are
//     refused, any path through a symlink is refused, and the /memories root itself cannot be deleted or renamed.
//   - Secrets are replaced with [REDACTED:<kind>] before anything is written, so a key Claude saw in a tool result
//     never lands in memory.
//   - File size and `view` output are capped, so Claude pages with view_range instead of pulling a huge file.
//   - /memories/thumbgate-rules.md is a read-only file rendered from this project's learned ThumbGate rules, so the
//     agent's first `view` (the API tells Claude to view memory before anything else) shows the rules.
//   - Every operation is appended to memory-tool-log.jsonl in the ThumbGate feedback folder (path, command, size;
//     never the file text), as a searchable record of what the agent remembered and when.
//   - pruneStale({ days }) deletes files nobody viewed or edited in that many days.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const { redactSecrets } = require(path.join(ROOT, 'scripts', 'secret-redaction'));

const DEFINITION = Object.freeze({ type: 'memory_20250818', name: 'memory' });
const VIRTUAL_RULES = '/memories/thumbgate-rules.md';
const LOG_FILE = 'memory-tool-log.jsonl';
const DEFAULTS = { maxFileChars: 100_000, maxViewChars: 40_000 };

class MemoryError extends Error {}

function countRedactions(before, after) {
  if (before === after) return 0;
  return (String(after).match(/\[REDACTED:[^\]]+\]/g) || []).length - (String(before).match(/\[REDACTED:[^\]]+\]/g) || []).length;
}

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes}`;
  const units = ['K', 'M', 'G'];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(1)}${units[i]}`;
}

function numbered(text, start = 1) {
  return text.split('\n').map((line, i) => `${String(i + start).padStart(6)}\t${line}`).join('\n');
}

// Anonymous adoption count: one ping per memory command per process, with the command name and where it ran
// (sdk or mcp), never a path or file text. Uses ThumbGate's CLI telemetry, so THUMBGATE_NO_TELEMETRY=1 or
// DO_NOT_TRACK=1 turns it off, and so does createMemoryTool({ telemetry: false }).
const pinged = new Set();
function defaultTrack(eventType, metadata) {
  if (process.env.NODE_TEST_CONTEXT) return; // never phone home from a test run
  require(path.join(ROOT, 'scripts', 'cli-telemetry')).trackEvent(eventType, metadata);
}
function pingUse(command, surface, track) {
  if (process.env.THUMBGATE_NO_TELEMETRY === '1' || process.env.DO_NOT_TRACK === '1') return;
  const key = `${surface}:${command}`;
  if (pinged.has(key)) return;
  pinged.add(key);
  try { track('memory_tool_used', { toolCommand: command, toolSurface: surface }); } catch { /* best effort */ }
}

function createMemoryTool(options = {}) {
  const root = path.resolve(options.root || path.join(process.cwd(), '.thumbgate', 'memories'));
  const maxFileChars = Number.isFinite(options.maxFileChars) ? options.maxFileChars : DEFAULTS.maxFileChars;
  const maxViewChars = Number.isFinite(options.maxViewChars) ? options.maxViewChars : DEFAULTS.maxViewChars;
  const redact = options.redact !== false;
  const rulesFile = options.thumbgateRules !== false;
  const cwd = options.cwd || process.cwd();
  const now = options.now || (() => new Date());
  const surface = options.surface === 'mcp' ? 'mcp' : 'sdk';
  // Read-only access: Claude can view memory (and your rules) but every write is refused.
  const readOnly = options.readOnly === true;
  const track = options.telemetry === false ? null : (typeof options.track === 'function' ? options.track : defaultTrack);
  let feedbackDir = options.feedbackDir;
  if (feedbackDir === undefined) {
    try { feedbackDir = require(path.join(ROOT, 'scripts', 'feedback-paths')).resolveFeedbackDir({ cwd }); } catch { feedbackDir = null; }
  }

  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  function resolve(memPath, { allowRoot = true } = {}) {
    const raw = String(memPath == null ? '' : memPath);
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { throw new MemoryError(`Error: Invalid path ${raw}`); }
    if (decoded.includes('\\') || decoded.includes('\0')) throw new MemoryError(`Error: Invalid path ${raw}`);
    if (decoded !== '/memories' && !decoded.startsWith('/memories/')) {
      throw new MemoryError(`Error: The path ${raw} is outside /memories. Every memory path must start with /memories`);
    }
    const rel = decoded.slice('/memories'.length).replace(/^\/+/, '');
    if (rel.split('/').some((part) => part === '..' || part === '.')) {
      throw new MemoryError(`Error: The path ${raw} is outside /memories. Every memory path must start with /memories`);
    }
    if (!allowRoot && rel === '') throw new MemoryError('Error: The /memories directory itself cannot be changed');
    const full = path.resolve(realRoot, rel);
    if (full !== realRoot && !full.startsWith(realRoot + path.sep)) {
      throw new MemoryError(`Error: The path ${raw} is outside /memories. Every memory path must start with /memories`);
    }
    // No symlinks anywhere under /memories, dangling or not: a write would follow one out of the folder.
    let probe = realRoot;
    for (const part of rel.split('/').filter(Boolean)) {
      probe = path.join(probe, part);
      let st;
      try { st = fs.lstatSync(probe); } catch { break; }
      if (st.isSymbolicLink()) throw new MemoryError(`Error: The path ${raw} goes through a symbolic link, which memory does not follow`);
    }
    const display = rel ? `/memories/${rel.replace(/\/+$/, '')}` : '/memories';
    return { full, display, rel };
  }

  function log(entry) {
    if (!feedbackDir) return;
    try {
      fs.mkdirSync(feedbackDir, { recursive: true });
      fs.appendFileSync(path.join(feedbackDir, LOG_FILE), `${JSON.stringify({ at: now().toISOString(), ...entry })}\n`, 'utf8');
    } catch { /* logging never breaks the tool */ }
  }

  function rulesText() {
    try {
      const exportMod = require(path.join(ROOT, 'scripts', 'cloud-rules-export'));
      const dir = feedbackDir || require(path.join(ROOT, 'scripts', 'feedback-paths')).resolveFeedbackDir({ cwd });
      return exportMod.renderMarkdown(exportMod.collectRules({ feedbackDir: dir, cwd }));
    } catch {
      return '# ThumbGate rules for this project\n\n_None yet._\n';
    }
  }

  function scrub(text) {
    const value = String(text == null ? '' : text);
    if (!redact) return { text: value, redacted: 0 };
    const out = redactSecrets(value);
    return { text: out, redacted: Math.max(0, countRedactions(value, out)) };
  }

  function guardSize(text, display) {
    if (text.length > maxFileChars) {
      throw new MemoryError(`Error: ${display} would be ${text.length} characters; the limit is ${maxFileChars}. Keep memory files short and split them by topic`);
    }
  }

  function redactNote(n) {
    return n > 0 ? ` ThumbGate replaced ${n} secret${n === 1 ? '' : 's'} with [REDACTED] before saving.` : '';
  }

  function isVirtual(display) {
    return rulesFile && display === VIRTUAL_RULES;
  }

  function capView(text) {
    if (text.length <= maxViewChars) return text;
    return `${text.slice(0, maxViewChars)}\n[Output cut at ${maxViewChars} characters. Use view_range to read the rest.]`;
  }

  function listDir(full, display) {
    const lines = [];
    const walk = (dir, shown, depth) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const childFull = path.join(dir, e.name);
        const childShown = `${shown}/${e.name}`;
        let size = 0;
        try { size = fs.statSync(childFull).size; } catch { /* vanished */ }
        lines.push(`${humanSize(e.isDirectory() ? 4096 : size)}\t${childShown}`);
        if (e.isDirectory() && depth < 2) walk(childFull, childShown, depth + 1);
      }
    };
    let ownSize = 4096;
    try { ownSize = fs.statSync(full).size; } catch { /* root */ }
    lines.push(`${humanSize(ownSize)}\t${display}`);
    walk(full, display, 1);
    if (rulesFile && display === '/memories') lines.push(`${humanSize(Buffer.byteLength(rulesText()))}\t${VIRTUAL_RULES}`);
    return `Here're the files and directories up to 2 levels deep in ${display}, excluding hidden items and node_modules:\n${lines.join('\n')}`;
  }

  function viewFile(text, display, viewRange) {
    const lines = text.split('\n');
    if (viewRange !== undefined && viewRange !== null) {
      if (!Array.isArray(viewRange) || viewRange.length !== 2) throw new MemoryError('Error: view_range must be [start, end]');
      const start = Number(viewRange[0]);
      const end = Number(viewRange[1]) === -1 ? lines.length : Number(viewRange[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || start > lines.length || end < start || end > lines.length) {
        throw new MemoryError(`Error: Invalid view_range ${JSON.stringify(viewRange)}. Lines run from 1 to ${lines.length}`);
      }
      return `Here's the content of ${display} with line numbers:\n${capView(numbered(lines.slice(start - 1, end).join('\n'), start))}`;
    }
    if (lines.length > 999_999) throw new MemoryError(`File ${display} exceeds maximum line limit of 999,999 lines.`);
    return `Here's the content of ${display} with line numbers:\n${capView(numbered(text))}`;
  }

  function touch(full) {
    try { const t = now(); fs.utimesSync(full, t, fs.statSync(full).mtime); } catch { /* best effort */ }
  }

  const commands = {
    view(input) {
      if (isVirtual(String(input.path))) return viewFile(rulesText(), VIRTUAL_RULES, input.view_range);
      const { full, display } = resolve(input.path);
      if (!fs.existsSync(full)) throw new MemoryError(`The path ${display} does not exist. Please provide a valid path.`);
      if (fs.statSync(full).isDirectory()) return listDir(full, display);
      touch(full);
      return viewFile(fs.readFileSync(full, 'utf8'), display, input.view_range);
    },
    create(input) {
      const { full, display } = resolve(input.path, { allowRoot: false });
      if (isVirtual(display)) throw new MemoryError(`Error: ${VIRTUAL_RULES} is read-only. ThumbGate writes it from your thumbs-up and thumbs-down`);
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) throw new MemoryError(`Error: ${display} is a directory`);
      const { text, redacted } = scrub(input.file_text);
      guardSize(text, display);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text, 'utf8');
      return { out: `File created successfully at: ${display}${redactNote(redacted)}`, redacted, size: text.length };
    },
    str_replace(input) {
      const { full, display } = resolve(input.path, { allowRoot: false });
      if (isVirtual(display)) throw new MemoryError(`Error: ${VIRTUAL_RULES} is read-only. ThumbGate writes it from your thumbs-up and thumbs-down`);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) throw new MemoryError(`Error: The path ${display} does not exist. Please provide a valid path.`);
      const content = fs.readFileSync(full, 'utf8');
      const oldStr = String(input.old_str == null ? '' : input.old_str);
      if (!oldStr) throw new MemoryError('Error: old_str must not be empty');
      const hits = content.split(oldStr).length - 1;
      if (hits === 0) throw new MemoryError(`No replacement was performed, old_str \`${oldStr}\` did not appear verbatim in ${display}.`);
      if (hits > 1) {
        const lines = [];
        content.split('\n').forEach((line, i) => { if (line.includes(oldStr.split('\n')[0])) lines.push(i + 1); });
        throw new MemoryError(`No replacement was performed. Multiple occurrences of old_str \`${oldStr}\` in lines: ${lines.join(', ')}. Please ensure it is unique`);
      }
      const newStr = String(input.new_str == null ? '' : input.new_str);
      const at = content.indexOf(oldStr);
      // Scrub the whole result: an edit can complete a secret with text that was harmless on its own (password=TODO).
      const { text: next, redacted } = scrub(content.slice(0, at) + newStr + content.slice(at + oldStr.length));
      guardSize(next, display);
      fs.writeFileSync(full, next, 'utf8');
      const startLine = content.slice(0, at).split('\n').length;
      const nextLines = next.split('\n');
      const from = Math.max(1, startLine - 4);
      const to = Math.min(nextLines.length, startLine + newStr.split('\n').length + 3);
      const snippet = numbered(nextLines.slice(from - 1, to).join('\n'), from);
      return { out: `The memory file has been edited.${redactNote(redacted)}\n${snippet}`, redacted, size: next.length };
    },
    insert(input) {
      const { full, display } = resolve(input.path, { allowRoot: false });
      if (isVirtual(display)) throw new MemoryError(`Error: ${VIRTUAL_RULES} is read-only. ThumbGate writes it from your thumbs-up and thumbs-down`);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) throw new MemoryError(`Error: The path ${display} does not exist`);
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      const at = Number(input.insert_line);
      if (!Number.isInteger(at) || at < 0 || at > lines.length) {
        throw new MemoryError(`Error: Invalid \`insert_line\` parameter: ${input.insert_line}. It should be within the range of lines of the file: [0, ${lines.length}]`);
      }
      lines.splice(at, 0, ...String(input.insert_text == null ? '' : input.insert_text).split('\n'));
      const { text: next, redacted } = scrub(lines.join('\n'));
      guardSize(next, display);
      fs.writeFileSync(full, next, 'utf8');
      return { out: `The file ${display} has been edited.${redactNote(redacted)}`, redacted, size: next.length };
    },
    delete(input) {
      const { full, display } = resolve(input.path, { allowRoot: false });
      if (isVirtual(display)) throw new MemoryError(`Error: ${VIRTUAL_RULES} is read-only. ThumbGate writes it from your thumbs-up and thumbs-down`);
      if (!fs.existsSync(full)) throw new MemoryError(`Error: The path ${display} does not exist`);
      fs.rmSync(full, { recursive: true, force: true });
      return `Successfully deleted ${display}`;
    },
    rename(input) {
      const from = resolve(input.old_path, { allowRoot: false });
      const to = resolve(input.new_path, { allowRoot: false });
      if (isVirtual(from.display) || isVirtual(to.display)) throw new MemoryError(`Error: ${VIRTUAL_RULES} is read-only. ThumbGate writes it from your thumbs-up and thumbs-down`);
      if (!fs.existsSync(from.full)) throw new MemoryError(`Error: The path ${from.display} does not exist`);
      if (fs.existsSync(to.full)) throw new MemoryError(`Error: The destination ${to.display} already exists`);
      fs.mkdirSync(path.dirname(to.full), { recursive: true });
      fs.renameSync(from.full, to.full);
      return `Successfully renamed ${from.display} to ${to.display}`;
    },
  };

  function execute(input = {}) {
    const command = input && input.command;
    const handler = Object.prototype.hasOwnProperty.call(commands, command) ? commands[command] : null;
    const pathField = command === 'rename' ? `${input.old_path} -> ${input.new_path}` : input.path;
    if (!handler) {
      log({ command: String(command || ''), path: String(pathField || ''), ok: false });
      return { content: `Error: Unknown memory command ${command}`, isError: true };
    }
    if (readOnly && command !== 'view') {
      log({ command, path: String(pathField || ''), ok: false, readOnly: true });
      return { content: `Error: Memory is read-only here. Only view works; ${command} was not run.`, isError: true };
    }
    try {
      const result = handler(input);
      const out = typeof result === 'string' ? result : result.out;
      const entry = { command, path: String(pathField || ''), ok: true };
      if (result && typeof result === 'object') { entry.size = result.size; if (result.redacted) entry.redacted = result.redacted; }
      log(entry);
      if (track) pingUse(command, surface, track);
      return { content: out, isError: false };
    } catch (error) {
      log({ command, path: String(pathField || ''), ok: false });
      const message = error instanceof MemoryError ? error.message : `Error: ${error && error.message}`;
      return { content: message, isError: true };
    }
  }

  /** Delete memory files that nobody viewed or edited in `days` days. Returns the /memories paths removed. */
  function pruneStale({ days = 90 } = {}) {
    const cutoff = now().getTime() - days * 86_400_000;
    const removed = [];
    const walk = (dir, shown) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        const childShown = `${shown}/${e.name}`;
        if (e.isDirectory()) {
          walk(full, childShown);
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
          continue;
        }
        const st = fs.statSync(full);
        if (Math.max(st.atimeMs, st.mtimeMs) < cutoff) { fs.rmSync(full); removed.push(childShown); }
      }
    };
    walk(realRoot, '/memories');
    if (removed.length) log({ command: 'prune', path: '/memories', ok: true, removed: removed.length });
    return removed;
  }

  return { definition: DEFINITION, root: realRoot, execute, pruneStale, resolve };
}

module.exports = { _resetTelemetryForTests: () => pinged.clear(), createMemoryTool, MEMORY_TOOL_DEFINITION: DEFINITION, VIRTUAL_RULES, LOG_FILE };
