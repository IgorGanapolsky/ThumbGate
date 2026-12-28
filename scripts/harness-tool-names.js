'use strict';

const os = require('node:os');
const path = require('node:path');

/**
 * Harness tool names -> canonical gate-engine names.
 *
 * Policy gates match Claude Code's vocabulary (Bash, Write, Edit, MultiEdit). Other
 * harnesses use their own: Cline's .clinerules instructs the agent to gate-check
 * `execute_command`, `write_to_file`, `replace_in_file` and `browser_action`.
 * Forwarding those through unchanged meant every gate silently missed — a strict
 * `gate_check` on `{tool_name: "execute_command", command: "rm -rf /"}` returned ALLOW,
 * which is precisely the scenario the adapter advertises as protected.
 *
 * Argument keys differ too: Cline writes use `path`, Claude Code uses `file_path`.
 */

const TOOL_NAME_MAP = new Map(Object.entries({
  // Cline / Roo Code
  execute_command: 'Bash',
  write_to_file: 'Write',
  replace_in_file: 'Edit',
  apply_diff: 'Edit',
  insert_content: 'Edit',
  search_and_replace: 'Edit',
  // OpenCode / Codex / Windows / generic MCP
  bash: 'Bash',
  shell: 'Bash',
  shell_command: 'Bash',
  exec_command: 'Bash',
  local_shell: 'Bash',
  'container.exec': 'Bash',
  powershell: 'Bash',
  pwsh: 'Bash',
  terminal: 'Bash',
  run_command: 'Bash',
  edit_file: 'Edit',
  write_file: 'Write',
  create_file: 'Write',
  str_replace_editor: 'Edit',
  // Cursor
  run_terminal_cmd: 'Bash',
}));

const ARG_KEY_MAP = new Map(Object.entries({
  path: 'file_path',
  filePath: 'file_path',
  target_file: 'file_path',
  cmd: 'command',
  shell_command: 'command',
  diff: 'new_string',
}));

function canonicalizeToolName(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return raw;
  return TOOL_NAME_MAP.get(raw) || TOOL_NAME_MAP.get(raw.toLowerCase()) || raw;
}

function formatCommandArgvToken(item) {
  const text = String(item ?? '');
  if (!text) return '""';
  if (!/[\s"'|&;<>()`\\]/.test(text)) return text;
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function normalizeCommandValue(value) {
  if (!Array.isArray(value)) return value;
  return value.map((item) => formatCommandArgvToken(item)).join(' ');
}

function canonicalizeToolInput(toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return toolInput || {};
  const out = {};
  for (const [key, value] of Object.entries(toolInput)) {
    const canonicalKey = ARG_KEY_MAP.get(key) || key;
    if (key !== canonicalKey && (value === undefined || toolInput[canonicalKey] !== undefined)) continue;
    if (out[canonicalKey] !== undefined) continue;
    out[canonicalKey] = canonicalKey === 'command' ? normalizeCommandValue(value) : value;
  }
  return out;
}

// Codex reports every file edit as apply_patch, with the patch text in `command`. Gates read file paths, so hand them
// the files the patch names (absolute, from the session's folder) and the lines it adds, per file and together.
// Codex trims a header line before reading it, so leading Unicode/ASCII space does not hide one.
const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): ([^\r\n]+)$/;

function patchText(toolInput) {
  const value = toolInput?.command ?? toolInput?.input ?? toolInput?.patch;
  const patch = Array.isArray(value) ? value.find((item) => String(item).includes('*** ')) : value;
  return typeof patch === 'string' ? patch : '';
}

const MAX_REL_FANOUT = 64;
const MAX_CWD_SECTION_EXPANSION = 2048;
const MAX_PRIORITY_ENTRIES = 16;
const MAX_STATE_CLONE_BUDGET = 16384;
const PROTECTED_DIR_RE = /(?:^|[\\/])(?:\.codex|\.claude|\.thumbgate(?:-compat)?|config|hooks|scripts)(?:[\\/]|$)/i;
const PROTECTED_REL_FILE_RE = /(?:hooks\.json|config\.toml|settings(?:\.local)?\.json|config\.json|thumbgate\.json|gate-state\.json|admin-overrides\.json|override-[^/\\]+\.json|secret-approvals\.(?:json|used)|governance-state[^/\\]*\.json|hook-[^/\\]+\.(?:js|sh)|\.codex|\.claude|\.thumbgate|config[\\/]gates|config[\\/](?:budget|enforcement|mcp-allowlists)\.json)/i;
const SHELL_PREFIX_KEYWORDS = new Set(['!', '{', 'then', 'do', 'else', 'elif', 'time']);
const ANSI_C_ESCAPES = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function stripLeadingTabs(str) {
  let i = 0;
  while (i < str.length && str[i] === '\t') i += 1;
  return i ? str.slice(i) : str;
}

function hasTrailingOddBackslash(str) {
  let count = 0;
  for (let i = str.length - 1; i >= 0 && str[i] === '\\'; i -= 1) count += 1;
  return (count & 1) === 1;
}

function makeDirTrie() {
  const roots = new Map();
  const makeNode = (r, p, s) => ({ r, p, s, c: new Map(), v: null });
  const step = (node, seg) => {
    if (!seg || seg === '.') return node;
    if (seg === '..') return node.p || node;
    let next = node.c.get(seg);
    if (!next) {
      next = makeNode(node.r, node, seg);
      node.c.set(seg, next);
    }
    return next;
  };
  const fromAbs = (abs) => {
    const norm = path.resolve(abs);
    const { root } = path.parse(norm);
    let node = roots.get(root);
    if (!node) {
      node = makeNode(root, null, '');
      roots.set(root, node);
    }
    for (const seg of norm.slice(root.length).split(path.sep)) node = step(node, seg);
    node.v = norm;
    return node;
  };
  const cd = (node, target) => {
    if (path.isAbsolute(target)) return fromAbs(target);
    let cur = node;
    for (const seg of (path.sep === '\\' ? target.split(/[\\/]/) : target.split('/'))) cur = step(cur, seg);
    return cur;
  };
  const toPath = (node) => {
    if (node.v !== null) return node.v;
    const segs = [];
    let cur = node;
    while (cur.p && cur.v === null) { segs.push(cur.s); cur = cur.p; }
    const prefix = cur.v !== null ? cur.v : cur.r;
    const sep = prefix.endsWith(path.sep) ? '' : path.sep;
    node.v = segs.length ? prefix + sep + segs.reverse().join(path.sep) : prefix;
    return node.v;
  };
  return { fromAbs, cd, toPath };
}

function decodeAnsiCEscape(str, i) {
  const ch = str[i];
  if (Object.prototype.hasOwnProperty.call(ANSI_C_ESCAPES, ch)) return { out: ANSI_C_ESCAPES[ch], next: i + 1 };
  if (ch === 'x' || ch === 'u' || ch === 'U') {
    const limit = i + 1 + (ch === 'x' ? 2 : ch === 'u' ? 4 : 8);
    let end = i + 1;
    while (end < str.length && end < limit && /[0-9a-fA-F]/.test(str[end])) end += 1;
    if (end > i + 1) {
      const code = parseInt(str.slice(i + 1, end), 16);
      if (ch === 'x') return { out: String.fromCharCode(code), next: end };
      if (code <= 0x10ffff) return { out: String.fromCodePoint(code), next: end };
    }
    return { out: `\\${ch}`, next: i + 1 };
  }
  if (ch >= '0' && ch <= '7') {
    let end = i;
    while (end < str.length && end < i + 3 && str[end] >= '0' && str[end] <= '7') end += 1;
    return { out: String.fromCharCode(parseInt(str.slice(i, end), 8) & 0xff), next: end };
  }
  if (ch === 'c' && i + 1 < str.length) return { out: String.fromCharCode(str.charCodeAt(i + 1) & 0x1f), next: i + 2 };
  return { out: `\\${ch}`, next: i + 1 };
}

function readWord(str, i, stopOp) {
  let w = '';
  let q = '';
  let quoted = false;
  while (i < str.length) {
    const c = str[i];
    if (q === "'") {
      if (c === "'") q = '';
      else w += c;
      i += 1;
      continue;
    }
    if (q === '"') {
      if (c === '"') { q = ''; i += 1; }
      else if (c === '\\' && i + 1 < str.length && /["\\$`]/.test(str[i + 1])) { w += str[i + 1]; i += 2; }
      else { w += c; i += 1; }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '<' || c === '>' || (stopOp && /[;&|()]/.test(c))) break;
    if (c === '$' && str[i + 1] === "'") {
      quoted = true;
      i += 2;
      let closed = false;
      while (i < str.length) {
        if (str[i] === "'") { closed = true; i += 1; break; }
        if (str[i] === '\\') {
          if (i + 1 >= str.length) return null;
          const esc = decodeAnsiCEscape(str, i + 1);
          w += esc.out;
          i = esc.next;
        } else { w += str[i]; i += 1; }
      }
      if (!closed) return null;
      continue;
    }
    if (c === '$' && str[i + 1] === '"') { quoted = true; q = '"'; i += 2; continue; }
    if (c === "'" || c === '"') { quoted = true; q = c; i += 1; continue; }
    if (c === '\\' && i + 1 < str.length) { quoted = true; w += str[i + 1]; i += 2; continue; }
    w += c;
    i += 1;
  }
  return q ? null : { w, i, quoted };
}

function skipRedirOp(str, i) {
  let j = i;
  while (j < str.length && str[j] >= '0' && str[j] <= '9') j += 1;
  if (j < str.length && (str[j] === '<' || str[j] === '>')) {
    const ch = str[j];
    if (ch === '<' && str[j + 1] === '<' && (str[j + 2] === '<' || str[j + 2] === '-')) return j + 3;
    if ((ch === '<' && /[&<>]/.test(str[j + 1] || '')) || (ch === '>' && /[&>|]/.test(str[j + 1] || ''))) return j + 2;
    return j + 1;
  }
  if (str[i] === '&' && str[i + 1] === '>') return str[i + 2] === '>' ? i + 3 : i + 2;
  return -1;
}

function extractCommandWords(seg) {
  const words = [];
  let i = 0;
  while (i < seg.length) {
    while (i < seg.length && (seg[i] === ' ' || seg[i] === '\t')) i += 1;
    if (i >= seg.length) break;
    const afterRedir = skipRedirOp(seg, i);
    if (afterRedir > i) {
      i = afterRedir;
      while (i < seg.length && (seg[i] === ' ' || seg[i] === '\t')) i += 1;
      const target = i < seg.length ? readWord(seg, i, true) : null;
      if (!target || target.i <= i) break;
      i = target.i;
      continue;
    }
    const rawStart = i;
    const token = readWord(seg, i, true);
    if (!token || token.i <= i) break;
    words.push({ w: token.w, raw: seg.slice(rawStart, token.i), quoted: token.quoted });
    i = token.i;
  }
  return words;
}

function findCommandWord(words) {
  let idx = 0;
  while (idx < words.length) {
    const cur = words[idx];
    if (!cur.quoted && SHELL_PREFIX_KEYWORDS.has(cur.w)) {
      idx += 1;
      if (cur.w === 'time' && idx < words.length && words[idx].w === '-p') idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur.raw)) { idx += 1; continue; }
    if (cur.w === 'command' || cur.w === 'builtin') {
      idx += 1;
      while (idx < words.length && words[idx].w.startsWith('-')) {
        const flag = words[idx].w;
        if (flag === '-v' || flag === '-V') return null;
        idx += 1;
        if (flag === '--') break;
      }
      continue;
    }
    if (cur.w === 'exec') {
      idx += 1;
      while (idx < words.length && words[idx].w.startsWith('-')) {
        const flag = words[idx].w;
        idx += flag === '-a' ? 2 : 1;
        if (flag === '--') break;
      }
      continue;
    }
    if (cur.w === 'env') {
      idx += 1;
      while (idx < words.length) {
        const arg = words[idx];
        if (arg.w === '--') { idx += 1; break; }
        if (arg.w === '-u' || arg.w === '-C' || arg.w === '-S') { idx += 2; continue; }
        if (arg.w.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg.raw)) { idx += 1; continue; }
        break;
      }
      continue;
    }
    break;
  }
  return idx < words.length ? { cmd: words[idx].w, args: words.slice(idx + 1) } : null;
}

function isApplyPatchCommand(parsedCmd) {
  if (!parsedCmd) return false;
  const cmd = parsedCmd.cmd;
  const base = cmd.slice(Math.max(cmd.lastIndexOf('/'), cmd.lastIndexOf('\\')) + 1);
  return base === 'apply_patch' || base === 'applypatch';
}

function parseCdTargetFromCommand(parsedCmd) {
  if (!parsedCmd || parsedCmd.cmd !== 'cd') return null;
  let raw = null;
  let flags = true;
  for (const arg of parsedCmd.args) {
    if (flags && /^-(?:[LPe@]+|-)$/.test(arg.w)) {
      if (arg.w === '--') flags = false;
      continue;
    }
    raw = arg.w;
    break;
  }
  if (raw === null) return os.homedir();
  if (!raw || raw === '-') return null;
  const exp = raw
    .replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, () => os.homedir())
    .replace(/^\$\{?CODEX_HOME(?::?[-=][^}]*)?\}?(?=\/|$)/, codexHome);
  return exp.includes('$') ? null : exp;
}

function parseLeadingFd(line, start, pos, defaultFd) {
  let d = pos;
  while (d > start && line[d - 1] >= '0' && line[d - 1] <= '9') d -= 1;
  return d < pos && (d === start || /[\s;&|<>()]/.test(line[d - 1])) ? Number(line.slice(d, pos)) : defaultFd;
}

function scanShellLine(line, qs) {
  const segs = [];
  let start = 0;
  let hds = [];
  let redirs = [];
  let unparsed = false;
  let unparsedHeredoc = false;
  let closingSubshell = false;
  const push = (end, op) => {
    segs.push({
      kind: closingSubshell ? 'subshell_close' : 'cmd',
      text: line.slice(start, end).trim(),
      op,
      hds,
      redirs,
      unparsed,
      unparsedHeredoc,
    });
    hds = [];
    redirs = [];
    unparsed = false;
    unparsedHeredoc = false;
    closingSubshell = false;
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (qs.q) {
      if ((qs.q === '"' || qs.q === "$'") && c === '\\' && i + 1 < line.length) i += 1;
      else if ((qs.q === "$'" && c === "'") || c === qs.q) qs.q = '';
      continue;
    }
    if (c === '\\' && i + 1 < line.length) { i += 1; continue; }
    if (c === '$' && line[i + 1] === "'") { qs.q = "$'"; i += 1; continue; }
    if (c === '$' && line[i + 1] === '"') { qs.q = '"'; i += 1; continue; }
    if (c === "'" || c === '"') { qs.q = c; continue; }
    if (c === '#' && (i === start || /[\s;&|()]/.test(line[i - 1]))) { push(i, '\n'); return segs; }
    if (c === '<' && line[i + 1] === '<') {
      const fd = parseLeadingFd(line, start, i, 0);
      if (line[i + 2] === '<') { redirs.push({ type: 'unknown', fd }); unparsed = true; i += 2; continue; }
      let j = i + 2;
      const strip = line[j] === '-';
      if (strip) j += 1;
      while (line[j] === ' ' || line[j] === '\t') j += 1;
      const t = readWord(line, j, true);
      if (t && t.w && !t.w.includes('\n') && !t.w.includes('\r')) {
        redirs.push({ type: 'heredoc', fd, idx: hds.length });
        hds.push({ delim: t.w, strip, fd, quoted: t.quoted });
        i = t.i - 1;
      } else {
        redirs.push({ type: 'unknown', fd });
        unparsed = true;
        unparsedHeredoc = true;
        i = t && t.i > i + 1 ? t.i - 1 : i + 1;
      }
      continue;
    }
    if (c === '<' && line[i + 1] === '&') {
      const dst = parseLeadingFd(line, start, i, 0);
      let j = i + 2;
      while (line[j] === ' ' || line[j] === '\t') j += 1;
      const t = readWord(line, j, true);
      if (t && t.w) {
        const dup = /^(\d+)(-)?$/.exec(t.w);
        if (dup) redirs.push({ type: 'dup', dst, src: Number(dup[1]), move: Boolean(dup[2]) });
        else if (t.w === '-') redirs.push({ type: 'close', fd: dst });
        else redirs.push({ type: 'unknown', fd: dst });
        i = t.i - 1;
      } else {
        redirs.push({ type: 'unknown', fd: dst });
        i += 1;
      }
      continue;
    }
    if (c === '(') {
      if (line.slice(start, i).trim() || hds.length || redirs.length || closingSubshell) push(i, '(');
      segs.push({ kind: 'subshell_open', text: '', op: '(', hds: [], redirs: [], unparsed: false, unparsedHeredoc: false });
      start = i + 1;
      continue;
    }
    if (c === ')') { push(i, ')'); closingSubshell = true; start = i + 1; continue; }
    if ((c === '&' && (line[i - 1] === '>' || line[i - 1] === '<' || line[i + 1] === '>')) || (c === '|' && line[i - 1] === '>')) continue;
    if (c === '|' || c === '&' || c === ';') {
      const op = line[i + 1] === c && c !== ';' ? c + c : c;
      push(i, op);
      i += op.length - 1;
      start = i + 1;
    }
  }
  push(line.length, qs.q ? '' : '\n');
  return segs;
}

function mergeSets(a, b) {
  if (!b || !b.size || a === b) return a;
  if (!a || !a.size) return b;
  const [sm, bg] = a.size < b.size ? [a, b] : [b, a];
  for (const x of sm) bg.add(x);
  return bg;
}

function resolvePatchHeredocSelection(hds, redirs, unparsed) {
  const fdMap = new Map();
  for (const r of redirs) {
    if (r.type === 'heredoc') fdMap.set(r.fd, r.idx);
    else if (r.type === 'dup') {
      fdMap.set(r.dst, fdMap.has(r.src) ? fdMap.get(r.src) : 'unknown');
      if (r.move) fdMap.delete(r.src);
    } else if (r.type === 'close') fdMap.delete(r.fd);
    else if (r.type === 'unknown') fdMap.set(r.fd, 'unknown');
  }
  const stdinRef = fdMap.get(0);
  if (typeof stdinRef === 'number') return { stdinIdx: stdinRef, inspectAll: false, needsFallback: unparsed };
  return { stdinIdx: -1, inspectAll: true, needsFallback: true };
}

function analyzeShellPatches(cmd, cwd) {
  const baseCwd = cwd || process.cwd();
  if (typeof cmd !== 'string' || !cmd.includes('<<')) {
    return { cwds: [baseCwd], primaryCwd: cwd, patches: [], fallback: false, hasApplyPatch: false };
  }
  const trie = makeDirTrie();
  const base = trie.fromAbs(baseCwd);
  const emptyState = () => ({ nodes: new Set(), over: false, matCache: null });
  const isEmpty = (st) => !st || (!st.nodes.size && !st.over);
  const all = new Set([base]);
  const addedSetsToAll = new WeakSet();
  const mergeState = (a, b) => {
    if (isEmpty(b)) return a;
    if (isEmpty(a)) return b;
    const merged = mergeSets(a.nodes, b.nodes);
    addedSetsToAll.delete(merged);
    return { nodes: merged, over: a.over || b.over, matCache: null };
  };
  let cloneBudget = MAX_STATE_CLONE_BUDGET;
  const copyState = (st, lastNode) => {
    if (isEmpty(st)) return emptyState();
    if (st.nodes.size <= cloneBudget) {
      cloneBudget -= st.nodes.size;
      return { nodes: new Set(st.nodes), over: st.over, matCache: null };
    }
    return { nodes: new Set([base, lastNode]), over: true, matCache: null };
  };

  let active = { nodes: new Set([base]), over: false, matCache: null };
  let okCarry = emptyState();
  let failCarry = emptyState();
  let savedFail = false;
  let savedOk = false;
  let last = base;
  let inPipe = false;
  let firstLast = null;
  let fallback = false;
  let hasApplyPatch = false;
  let pendingOuterPatchDirs = null;
  const subshellStack = [];
  const qs = { q: '' };
  const pending = [];
  let pendingHead = 0;
  const patches = [];
  const extraNodes = () => [base, trie.fromAbs(codexHome()), trie.fromAbs(os.homedir())];

  const mat = (st) => {
    if (st.matCache) return st.matCache;
    const source = st.over ? new Set([...st.nodes, ...extraNodes()]) : st.nodes;
    st.matCache = [...source].map(trie.toPath);
    return st.matCache;
  };
  const recordAll = (st) => {
    if (!addedSetsToAll.has(st.nodes)) {
      for (const n of st.nodes) all.add(n);
      addedSetsToAll.add(st.nodes);
    }
    if (st.over) for (const n of extraNodes()) all.add(n);
  };
  const resolveCd = (st, dir) => {
    if (path.isAbsolute(dir)) return { nodes: new Set([trie.fromAbs(dir)]), over: false, matCache: null };
    if (!st.over && st.nodes.size <= MAX_REL_FANOUT) {
      const nodes = new Set();
      for (const n of st.nodes) nodes.add(trie.cd(n, dir));
      return { nodes, over: false, matCache: null };
    }
    return { nodes: new Set([trie.cd(base, dir), trie.cd(last, dir)]), over: true, matCache: null };
  };
  const queueHeredocs = (hds, isPatchFn, dirs) => {
    for (let k = 0; k < hds.length; k += 1) {
      pending.push({ ...hds[k], patch: isPatchFn(k), dirs, lines: [], contLine: null });
    }
  };
  const queuePatchHeredocs = (hds, redirs, unparsed, dirs) => {
    const sel = resolvePatchHeredocSelection(hds, redirs, unparsed);
    queueHeredocs(hds, (k) => sel.inspectAll || k === sel.stdinIdx, dirs);
    if (sel.needsFallback) fallback = true;
  };
  const clearSaved = () => { savedFail = false; savedOk = false; };
  const applyNonCdOperator = (op) => {
    if (op === '&&') {
      if (!isEmpty(okCarry)) {
        if (!savedFail) failCarry = mergeState(failCarry, copyState(active, last));
        active = mergeState(active, okCarry);
        okCarry = emptyState();
        clearSaved();
      } else if (!savedFail) {
        failCarry = mergeState(failCarry, copyState(active, last));
        savedFail = true;
      }
    } else if (op === '||') {
      if (!isEmpty(failCarry)) {
        if (!savedOk) okCarry = mergeState(okCarry, copyState(active, last));
        active = mergeState(active, failCarry);
        failCarry = emptyState();
        clearSaved();
      } else if (!savedOk) {
        okCarry = mergeState(okCarry, copyState(active, last));
        savedOk = true;
      }
    } else if (op === ';' || op === '\n' || op === '&' || op === ')') {
      active = mergeState(mergeState(active, okCarry), failCarry);
      okCarry = emptyState();
      failCarry = emptyState();
      clearSaved();
    }
    inPipe = op === '|';
  };
  const consumeHeredocLine = (rawLine, line) => {
    const cur = pending[pendingHead];
    const finishCur = () => {
      pending[pendingHead] = null;
      pendingHead += 1;
      if (pendingHead === pending.length) { pending.length = 0; pendingHead = 0; }
      if (cur.patch) patches.push(cur);
    };
    if (cur.quoted) {
      const candidate = cur.strip ? stripLeadingTabs(line) : line;
      if (candidate === cur.delim) finishCur();
      else if (cur.patch) cur.lines.push(cur.strip ? stripLeadingTabs(rawLine) : rawLine);
      return;
    }
    if (cur.contLine !== null) {
      if (hasTrailingOddBackslash(line)) { cur.contLine += line.slice(0, -1); return; }
      const joined = cur.contLine + line;
      cur.contLine = null;
      if (cur.patch) cur.lines.push(joined);
      return;
    }
    const candidate = cur.strip ? stripLeadingTabs(line) : line;
    if (candidate === cur.delim) finishCur();
    else if (hasTrailingOddBackslash(candidate)) cur.contLine = candidate.slice(0, -1);
    else if (cur.patch) cur.lines.push(candidate);
  };

  for (const rawLine of cmd.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (pendingHead < pending.length) { consumeHeredocLine(rawLine, line); continue; }
    if (!qs.q && !line.trim()) continue;
    const segs = scanShellLine(line, qs);
    for (let s = 0; s < segs.length; s += 1) {
      const { kind, text, op, hds, redirs, unparsed, unparsedHeredoc } = segs[s];
      if (unparsedHeredoc) fallback = true;

      if (kind === 'subshell_open') {
        const subActive = copyState(active, last);
        subshellStack.push({ active, okCarry, failCarry, savedFail, savedOk, last, inPipe, patchDirs: pendingOuterPatchDirs });
        pendingOuterPatchDirs = null;
        active = subActive;
        okCarry = emptyState();
        failCarry = emptyState();
        clearSaved();
        inPipe = false;
        continue;
      }

      let closedPatchDirs = null;
      if (kind === 'subshell_close') {
        const frame = subshellStack.pop();
        if (frame) {
          ({ active, okCarry, failCarry, savedFail, savedOk, last, inPipe } = frame);
          closedPatchDirs = frame.patchDirs;
        }
        if (!text) {
          if (closedPatchDirs && (hds.length || unparsed)) {
            hasApplyPatch = true;
            if (!firstLast) firstLast = last;
            queuePatchHeredocs(hds, redirs, unparsed, closedPatchDirs);
          } else {
            queueHeredocs(hds, () => false, []);
          }
          applyNonCdOperator(op);
          continue;
        }
      }

      if (!text && !hds.length && !redirs.length) {
        if (s < segs.length - 1 && op !== ';') inPipe = op === '|';
        continue;
      }

      const parsedCmd = text ? findCommandWord(extractCommandWords(text)) : null;
      if (isApplyPatchCommand(parsedCmd)) {
        const dirs = mat(active);
        recordAll(active);
        const hasInputRedir = hds.length > 0 || unparsed || redirs.some((r) => r.type === 'dup' || r.type === 'unknown');
        if (hasInputRedir) {
          hasApplyPatch = true;
          if (!firstLast) firstLast = last;
          queuePatchHeredocs(hds, redirs, unparsed, dirs);
        } else {
          if (op === '(') pendingOuterPatchDirs = dirs;
          else if (subshellStack.length) {
            const top = subshellStack[subshellStack.length - 1];
            top.patchDirs = top.patchDirs ? [...new Set([...top.patchDirs, ...dirs])] : dirs;
          }
          queueHeredocs(hds, () => false, []);
        }
      } else if (closedPatchDirs && (hds.length || unparsed)) {
        hasApplyPatch = true;
        if (!firstLast) firstLast = last;
        queuePatchHeredocs(hds, redirs, unparsed, closedPatchDirs);
      } else {
        queueHeredocs(hds, () => false, []);
      }

      const dir = parseCdTargetFromCommand(parsedCmd);
      if (dir && op !== '|' && op !== '&' && op !== '(') {
        const r = resolveCd(active, dir);
        const okC = inPipe ? mergeState(copyState(active, last), r) : r;
        if (op === '||') {
          okCarry = mergeState(okCarry, okC);
          active = mergeState(failCarry, active);
          failCarry = emptyState();
        } else if (op === '&&') {
          if (!savedFail) failCarry = mergeState(failCarry, active);
          active = mergeState(okCarry, okC);
          okCarry = emptyState();
          last = trie.cd(last, dir);
        } else {
          active = mergeState(mergeState(mergeState(active, okC), okCarry), failCarry);
          okCarry = emptyState();
          failCarry = emptyState();
          last = trie.cd(last, dir);
        }
        clearSaved();
        inPipe = false;
      } else if (op !== '(') {
        applyNonCdOperator(op);
      }
    }
  }

  while (pendingHead < pending.length) {
    const done = pending[pendingHead];
    pending[pendingHead] = null;
    pendingHead += 1;
    if (done.contLine !== null && done.patch) done.lines.push(done.contLine);
    if (done.patch) patches.push(done);
  }
  const primary = firstLast ? trie.toPath(firstLast) : null;
  return {
    cwds: [...all].map(trie.toPath),
    primaryCwd: primary && primary !== trie.toPath(base) ? primary : cwd,
    patches,
    fallback,
    hasApplyPatch,
  };
}

function hasShellApplyPatchHeredoc(cmd) {
  return typeof cmd === 'string' && cmd.includes('<<') && analyzeShellPatches(cmd, '').hasApplyPatch;
}

function shellPatchCwds(command, cwd) { return analyzeShellPatches(command, cwd).cwds; }
function shellPatchCwd(command, cwd) { return analyzeShellPatches(command, cwd).primaryCwd; }

function selectPriorityDirs(cwds) {
  const codexDir = path.resolve(codexHome());
  const homeDir = path.resolve(os.homedir());
  const selected = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir || seen.has(dir) || selected.length >= MAX_PRIORITY_ENTRIES) return;
    seen.add(dir);
    selected.push(dir);
  };
  const cwdSet = new Set(cwds);
  add(cwds[0]);
  if (cwdSet.has(codexDir)) add(codexDir);
  if (cwdSet.has(homeDir)) add(homeDir);
  for (const dir of cwds) {
    const pfx = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (dir === codexDir || codexDir.startsWith(pfx)) add(dir);
  }
  const codexPfx = codexDir.endsWith(path.sep) ? codexDir : `${codexDir}${path.sep}`;
  for (const dir of cwds) {
    if (dir.startsWith(codexPfx) || PROTECTED_DIR_RE.test(dir)) add(dir);
  }
  return selected;
}

function buildPatchResult(blocks, rawPatch) {
  const files = [];
  const seen = new Set();
  const sections = [];
  const added = [];
  const addFile = (file) => { if (!seen.has(file)) { seen.add(file); files.push(file); } };
  for (const { text, cwds } of blocks) {
    const parsed = [];
    let open = [];
    for (const line of text.split('\n')) {
      const m = PATCH_FILE_LINE.exec(line.trim());
      if (m) {
        const s = { rawFile: m[1], added: [], text: [line] };
        parsed.push(s);
        open = /^\s/.test(line) ? [...open, s] : [s];
      } else {
        for (const s of open) {
          s.text.push(line);
          if (line.startsWith('+')) s.added.push(line.slice(1));
        }
      }
    }
    const relSections = [];
    for (const s of parsed) {
      const addedStr = s.added.join('\n');
      const textStr = s.text.join('\n');
      for (const l of s.added) added.push(l);
      if (path.isAbsolute(s.rawFile) || cwds.length <= 1) {
        const file = path.resolve(cwds[0] || process.cwd(), s.rawFile);
        addFile(file);
        sections.push({ file, added: addedStr, text: textStr });
      } else {
        relSections.push({ rawFile: s.rawFile, addedStr, textStr });
      }
    }
    if (!relSections.length) continue;
    if (cwds.length * relSections.length <= MAX_CWD_SECTION_EXPANSION) {
      for (const s of relSections) {
        for (const dir of cwds) {
          const file = path.resolve(dir, s.rawFile);
          addFile(file);
          sections.push({ file, added: s.addedStr, text: s.textStr });
        }
      }
      continue;
    }
    const priorityDirs = selectPriorityDirs(cwds);
    const priorityRelFiles = [];
    const seenNormRel = new Set();
    for (const s of relSections) {
      const normRel = path.normalize(s.rawFile);
      if (!seenNormRel.has(normRel)) {
        seenNormRel.add(normRel);
        if (priorityRelFiles.length < MAX_PRIORITY_ENTRIES && PROTECTED_REL_FILE_RE.test(normRel)) priorityRelFiles.push(normRel);
        for (const dir of priorityDirs) addFile(path.resolve(dir, normRel));
      }
      const primaryFile = path.resolve(priorityDirs[0] || cwds[0], s.rawFile);
      addFile(primaryFile);
      sections.push({ file: primaryFile, added: s.addedStr, text: s.textStr });
    }
    for (const rawFile of priorityRelFiles) {
      for (const dir of cwds) addFile(path.resolve(dir, rawFile));
    }
  }
  return files.length ? { file_path: files[0], file_paths: files, new_string: added.join('\n'), patch_text: rawPatch, sections } : null;
}

function applyPatchInput(toolInput, cwd) {
  const patch = patchText(toolInput);
  return buildPatchResult([{ text: patch, cwds: [cwd || process.cwd()] }], patch);
}

function shellApplyPatchInput(command, cwd) {
  if (typeof command !== 'string' || !command.includes('<<')) return null;
  const plan = analyzeShellPatches(command, cwd);
  if (!plan.hasApplyPatch) return null;
  const blocks = plan.patches.map((p) => ({ text: p.lines.join('\n'), cwds: p.dirs }));
  if (plan.fallback || !blocks.length) blocks.push({ text: command, cwds: plan.cwds });
  return buildPatchResult(blocks, command);
}

function canonicalizeToolCall(toolName, toolInput, { cwd } = {}) {
  const patched = String(toolName || '').trim() === 'apply_patch' ? applyPatchInput(toolInput, cwd) : null;
  if (patched) return { toolName: 'Edit', toolInput: patched };
  return {
    toolName: canonicalizeToolName(toolName),
    toolInput: canonicalizeToolInput(toolInput),
  };
}

module.exports = {
  applyPatchInput,
  shellApplyPatchInput,
  hasShellApplyPatchHeredoc,
  shellPatchCwd,
  shellPatchCwds,
  patchText,
  canonicalizeToolCall,
  canonicalizeToolName,
  canonicalizeToolInput,
  normalizeCommandValue,
  TOOL_NAME_MAP,
  ARG_KEY_MAP,
};
