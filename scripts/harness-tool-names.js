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
const MAX_SHELL_HEREDOC_DEPTH = 6;
const PROTECTED_DIR_RE = /(?:^|[\\/])(?:\.codex|\.claude|\.thumbgate(?:-compat)?|config|hooks|scripts)(?:[\\/]|$)/i;
const PROTECTED_REL_FILE_RE = /(?:hooks\.json|config\.toml|settings(?:\.local)?\.json|config\.json|thumbgate\.json|gate-state\.json|admin-overrides\.json|override-[^/\\]+\.json|secret-approvals\.(?:json|used)|governance-state[^/\\]*\.json|hook-[^/\\]+\.(?:js|sh)|\.codex|\.claude|\.thumbgate|config[\\/]gates|config[\\/](?:budget|enforcement|mcp-allowlists)\.json)/i;
const SHELL_PREFIX_KEYWORDS = new Set(['!', '{', 'then', 'do', 'else', 'elif', 'time']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'posh', 'source', '.']);
const EMPTY_DIR_STATE = Object.freeze({ nodes: null, left: null, right: null, over: false });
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
    if (!next) { next = makeNode(node.r, node, seg); node.c.set(seg, next); }
    return next;
  };
  const fromAbs = (abs) => {
    const norm = path.resolve(abs);
    const { root } = path.parse(norm);
    let node = roots.get(root);
    if (!node) { node = makeNode(root, null, ''); roots.set(root, node); }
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
    node.v = segs.length ? prefix + (prefix.endsWith(path.sep) ? '' : path.sep) + segs.reverse().join(path.sep) : prefix;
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
  } else if (ch >= '0' && ch <= '7') {
    let end = i;
    while (end < str.length && end < i + 3 && str[end] >= '0' && str[end] <= '7') end += 1;
    return { out: String.fromCharCode(parseInt(str.slice(i, end), 8) & 0xff), next: end };
  } else if (ch === 'c' && i + 1 < str.length) {
    return { out: String.fromCharCode(str.charCodeAt(i + 1) & 0x1f), next: i + 2 };
  }
  return { out: `\\${ch}`, next: i + 1 };
}

function readWord(str, i, stopOp) {
  let w = '';
  let q = '';
  let quoted = false;
  while (i < str.length) {
    const c = str[i];
    if (q === "'") { if (c === "'") q = ''; else w += c; i += 1; continue; }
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
  return str[i] === '&' && str[i + 1] === '>' ? (str[i + 2] === '>' ? i + 3 : i + 2) : -1;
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
  let negated = false;
  while (idx < words.length) {
    const cur = words[idx];
    if (!cur.quoted && SHELL_PREFIX_KEYWORDS.has(cur.w)) {
      if (cur.w === '!') negated = !negated;
      idx += cur.w === 'time' && words[idx + 1]?.w === '-p' ? 2 : 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur.raw)) { idx += 1; continue; }
    if (cur.w === 'command' || cur.w === 'builtin' || cur.w === 'exec') {
      const isExec = cur.w === 'exec';
      idx += 1;
      while (idx < words.length && words[idx].w.startsWith('-')) {
        const flag = words[idx].w;
        if (!isExec && (flag === '-v' || flag === '-V')) return null;
        idx += isExec && flag === '-a' ? 2 : 1;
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
  if (idx < words.length) return { cmd: words[idx].w, args: words.slice(idx + 1), negated };
  return negated ? { cmd: '', args: [], negated: true } : null;
}

function commandBasename(parsedCmd) {
  const cmd = parsedCmd?.cmd || '';
  return cmd ? cmd.slice(Math.max(cmd.lastIndexOf('/'), cmd.lastIndexOf('\\')) + 1) : '';
}

function isApplyPatchCommand(parsedCmd) {
  const base = commandBasename(parsedCmd);
  return base === 'apply_patch' || base === 'applypatch';
}

function isShellInterpreter(parsedCmd) { return SHELL_INTERPRETERS.has(commandBasename(parsedCmd)); }

function parseCdTargetFromCommand(parsedCmd) {
  if (!parsedCmd || parsedCmd.cmd !== 'cd') return null;
  let raw = null;
  let flags = true;
  for (const arg of parsedCmd.args) {
    if (flags && /^-(?:[LPe@]+|-)$/.test(arg.w)) { if (arg.w === '--') flags = false; continue; }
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
    segs.push({ kind: closingSubshell ? 'subshell_close' : 'cmd', text: line.slice(start, end).trim(), op, hds, redirs, unparsed, unparsedHeredoc });
    hds = []; redirs = []; unparsed = false; unparsedHeredoc = false; closingSubshell = false;
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (qs.q) {
      if ((qs.q === '"' || qs.q === "$'") && c === '\\' && i + 1 < line.length) i += 1;
      else if ((qs.q === "$'" && c === "'") || c === qs.q) qs.q = '';
      continue;
    }
    if (c === '\\' && i + 1 < line.length) { i += 1; continue; }
    if (c === '$' && (line[i + 1] === "'" || line[i + 1] === '"')) { qs.q = line[i + 1] === "'" ? "$'" : '"'; i += 1; continue; }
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
        unparsed = true; unparsedHeredoc = true;
        i = t && t.i > i + 1 ? t.i - 1 : i + 1;
      }
      continue;
    }
    if ((c === '<' || c === '>') && line[i + 1] === '&' && line[i - 1] !== '<' && line[i - 1] !== '>') {
      const dst = parseLeadingFd(line, start, i, c === '<' ? 0 : 1);
      let j = i + 2;
      while (line[j] === ' ' || line[j] === '\t') j += 1;
      const t = readWord(line, j, true);
      if (t && t.w) {
        const dup = /^(\d+)(-)?$/.exec(t.w);
        if (dup) redirs.push({ type: 'dup', dst, src: Number(dup[1]), move: Boolean(dup[2]) });
        else if (t.w === '-') redirs.push({ type: 'close', fd: dst });
        else redirs.push({ type: 'unknown', fd: dst });
        i = t.i - 1;
      } else { redirs.push({ type: 'unknown', fd: dst }); i += 1; }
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

const makeLeafState = (nodes, over = false) => ({ nodes, left: null, right: null, over });

function mergeDirState(a, b) {
  if (!b || b === EMPTY_DIR_STATE) return a;
  if (!a || a === EMPTY_DIR_STATE || a === b) return b;
  if (a.nodes && b.nodes) {
    const [sm, bg] = a.nodes.size < b.nodes.size ? [a.nodes, b.nodes] : [b.nodes, a.nodes];
    let added = 0;
    for (const n of sm) if (!bg.has(n)) added += 1;
    if (added === 0 && a.over === b.over) return bg === a.nodes ? a : b;
    if (bg.size + added <= MAX_REL_FANOUT) {
      const nodes = new Set(bg);
      for (const n of sm) nodes.add(n);
      return makeLeafState(nodes, a.over || b.over);
    }
  }
  return { nodes: null, left: a, right: b, over: a.over || b.over };
}

function collectDirNodes(root, extraNodesFn, limit = Infinity) {
  if (!root || root === EMPTY_DIR_STATE) return [];
  const out = new Set();
  const seen = new Set();
  const stack = [root];
  let steps = 0;
  const maxSteps = Number.isFinite(limit) ? limit * 4 + 64 : Infinity;
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || cur === EMPTY_DIR_STATE || seen.has(cur)) continue;
    seen.add(cur);
    if ((steps += 1) > maxSteps) return null;
    if (cur.nodes) {
      for (const n of cur.nodes) { out.add(n); if (out.size > limit) return null; }
    } else stack.push(cur.right, cur.left);
  }
  if (root.over) for (const n of extraNodesFn()) { out.add(n); if (out.size > limit) return null; }
  return [...out];
}

const hasStdinRedir = (hds, redirs, unparsed) => hds.length > 0 || unparsed
  || redirs.some((r) => (r.type === 'dup' && r.dst === 0) || (r.type === 'unknown' && r.fd === 0));

function resolvePatchHeredocSelection(hds, redirs, unparsed) {
  const fdMap = new Map();
  for (const r of redirs) {
    if (r.type === 'heredoc') fdMap.set(r.fd, r.idx);
    else if (r.type === 'dup') { fdMap.set(r.dst, fdMap.has(r.src) ? fdMap.get(r.src) : 'unknown'); if (r.move) fdMap.delete(r.src); }
    else if (r.type === 'close') fdMap.delete(r.fd);
    else if (r.type === 'unknown') fdMap.set(r.fd, 'unknown');
  }
  const stdinRef = fdMap.get(0);
  return typeof stdinRef === 'number'
    ? { stdinIdx: stdinRef, inspectAll: false, needsFallback: unparsed }
    : { stdinIdx: -1, inspectAll: true, needsFallback: true };
}

function analyzeShellPatches(cmd, cwd, opts = null) {
  const baseCwd = cwd || process.cwd();
  const depth = opts ? opts.depth : 0;
  if (typeof cmd !== 'string' || (!cmd.includes('<<') && (!depth || (!cmd.includes('apply_patch') && !cmd.includes('applypatch'))))) {
    return { getAllCwds: () => [baseCwd], primaryCwd: cwd, patches: [], fallback: false, hasApplyPatch: false, firstLast: null, allState: EMPTY_DIR_STATE };
  }
  const trie = opts ? opts.trie : makeDirTrie();
  const base = opts ? opts.baseNode : trie.fromAbs(baseCwd);
  const extraNodes = () => [base, trie.fromAbs(codexHome()), trie.fromAbs(os.homedir())];

  let active = opts ? opts.initState : makeLeafState(new Set([base]));
  let allState = opts ? EMPTY_DIR_STATE : makeLeafState(new Set([base]));
  let okCarry = EMPTY_DIR_STATE;
  let failCarry = EMPTY_DIR_STATE;
  let savedFail = false;
  let savedOk = false;
  let last = opts ? opts.initLast : base;
  let inPipe = false;
  let pipeNegated = false;
  let firstLast = null;
  let fallback = false;
  let hasApplyPatch = false;
  const pendingOuter = { patchRef: null, shellRef: null };
  const subshellStack = [];
  const qs = { q: '' };
  const pending = [];
  let pendingHead = 0;
  const patches = [];

  const resolveCd = (st, dir) => {
    if (path.isAbsolute(dir)) return makeLeafState(new Set([trie.fromAbs(dir)]));
    if (!st.over && st.nodes) {
      const nodes = new Set();
      for (const n of st.nodes) nodes.add(trie.cd(n, dir));
      return makeLeafState(nodes);
    }
    return makeLeafState(new Set([trie.cd(base, dir), trie.cd(last, dir)]), true);
  };
  const queueHeredocs = (hds, roleFn, dirState, primaryNode) => {
    for (let k = 0; k < hds.length; k += 1) pending.push({ ...hds[k], role: roleFn(k), dirState, primaryNode, lines: [], contLine: null });
  };
  const queueIgnore = (hds) => queueHeredocs(hds, () => 'ignore', EMPTY_DIR_STATE, last);
  const queueSelected = (hds, redirs, unparsed, role, dirState, primaryNode) => {
    const sel = resolvePatchHeredocSelection(hds, redirs, unparsed);
    queueHeredocs(hds, (k) => (sel.inspectAll || k === sel.stdinIdx ? role : 'ignore'), dirState, primaryNode);
    if (role === 'patch' && sel.needsFallback) fallback = true;
  };
  const queueClosed = (closedPatch, closedShell, hds, redirs, unparsed) => {
    if (closedPatch && hasStdinRedir(hds, redirs, unparsed)) {
      hasApplyPatch = true;
      if (!firstLast) firstLast = closedPatch.primary;
      allState = mergeDirState(allState, closedPatch.state);
      queueSelected(hds, redirs, unparsed, 'patch', closedPatch.state, closedPatch.primary);
      return true;
    }
    if (closedShell && hasStdinRedir(hds, redirs, unparsed)) {
      queueSelected(hds, redirs, unparsed, 'shell', closedShell.state, closedShell.primary);
      return true;
    }
    return false;
  };
  const recordSubshellRef = (key, op) => {
    if (op === '(') pendingOuter[key] = { state: active, primary: last };
    else if (subshellStack.length) {
      const top = subshellStack[subshellStack.length - 1];
      top[key] = top[key] ? { state: mergeDirState(top[key].state, active), primary: top[key].primary } : { state: active, primary: last };
    }
  };
  const commitHeredoc = (cur) => {
    if (cur.role === 'patch') { patches.push(cur); return; }
    if (cur.role !== 'shell' || !cur.lines.length) return;
    const body = cur.lines.join('\n');
    const mentionsPatch = body.includes('apply_patch') || body.includes('applypatch');
    if (!body.includes('<<') && !mentionsPatch) return;
    if (depth >= MAX_SHELL_HEREDOC_DEPTH) {
      if (mentionsPatch) {
        const failClosed = mergeDirState(cur.dirState, makeLeafState(new Set([base, cur.primaryNode]), true));
        hasApplyPatch = true;
        if (!firstLast) firstLast = cur.primaryNode;
        allState = mergeDirState(allState, failClosed);
        patches.push({ ...cur, role: 'patch', dirState: failClosed });
        fallback = true;
      }
      return;
    }
    const sub = analyzeShellPatches(body, baseCwd, { trie, baseNode: base, initState: cur.dirState, initLast: cur.primaryNode, depth: depth + 1 });
    if (!sub.hasApplyPatch) return;
    hasApplyPatch = true;
    if (!firstLast && sub.firstLast) firstLast = sub.firstLast;
    allState = mergeDirState(allState, sub.allState);
    for (const p of sub.patches) patches.push(p);
    if (sub.fallback) { fallback = true; patches.push({ lines: cur.lines, dirState: sub.allState, primaryNode: cur.primaryNode }); }
  };
  const clearSaved = () => { savedFail = false; savedOk = false; };
  const applyNonCdOperator = (op) => {
    if (op === '&&') {
      if (okCarry !== EMPTY_DIR_STATE) {
        if (!savedFail) failCarry = mergeDirState(failCarry, active);
        active = mergeDirState(active, okCarry); okCarry = EMPTY_DIR_STATE; clearSaved();
      } else if (!savedFail) { failCarry = mergeDirState(failCarry, active); savedFail = true; }
    } else if (op === '||') {
      if (failCarry !== EMPTY_DIR_STATE) {
        if (!savedOk) okCarry = mergeDirState(okCarry, active);
        active = mergeDirState(active, failCarry); failCarry = EMPTY_DIR_STATE; clearSaved();
      } else if (!savedOk) { okCarry = mergeDirState(okCarry, active); savedOk = true; }
    } else if (op === ';' || op === '\n' || op === '&' || op === ')') {
      active = mergeDirState(mergeDirState(active, okCarry), failCarry);
      okCarry = EMPTY_DIR_STATE; failCarry = EMPTY_DIR_STATE; clearSaved();
    }
    inPipe = op === '|';
    if (!inPipe) pipeNegated = false;
  };
  const consumeHeredocLine = (rawLine, line) => {
    const cur = pending[pendingHead];
    const keep = cur.role !== 'ignore';
    const finishCur = () => {
      pending[pendingHead] = null;
      if ((pendingHead += 1) === pending.length) { pending.length = 0; pendingHead = 0; }
      commitHeredoc(cur);
    };
    if (cur.quoted) {
      const cand = cur.strip ? stripLeadingTabs(line) : line;
      if (cand === cur.delim) finishCur();
      else if (keep) cur.lines.push(cur.strip ? stripLeadingTabs(rawLine) : rawLine);
      return;
    }
    if (cur.contLine !== null) {
      if (hasTrailingOddBackslash(line)) { cur.contLine += line.slice(0, -1); return; }
      if (keep) cur.lines.push(cur.contLine + line);
      cur.contLine = null;
      return;
    }
    const cand = cur.strip ? stripLeadingTabs(line) : line;
    if (cand === cur.delim) finishCur();
    else if (hasTrailingOddBackslash(cand)) cur.contLine = cand.slice(0, -1);
    else if (keep) cur.lines.push(cand);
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
        subshellStack.push({ active, okCarry, failCarry, savedFail, savedOk, last, inPipe, pipeNegated, ...pendingOuter });
        pendingOuter.patchRef = null; pendingOuter.shellRef = null;
        okCarry = EMPTY_DIR_STATE; failCarry = EMPTY_DIR_STATE; clearSaved(); inPipe = false; pipeNegated = false;
        continue;
      }
      let closedPatch = null;
      let closedShell = null;
      if (kind === 'subshell_close') {
        const frame = subshellStack.pop();
        if (frame) {
          ({ active, okCarry, failCarry, savedFail, savedOk, last, inPipe, pipeNegated } = frame);
          closedPatch = frame.patchRef; closedShell = frame.shellRef;
        }
        if (!text) {
          if (!queueClosed(closedPatch, closedShell, hds, redirs, unparsed)) queueIgnore(hds);
          applyNonCdOperator(op);
          continue;
        }
      }
      if (!text && !hds.length && !redirs.length) {
        if (s < segs.length - 1 && op !== ';') { inPipe = op === '|'; if (!inPipe) pipeNegated = false; }
        continue;
      }
      const parsedCmd = text ? findCommandWord(extractCommandWords(text)) : null;
      const stdinRedir = hasStdinRedir(hds, redirs, unparsed);
      if (isApplyPatchCommand(parsedCmd)) {
        allState = mergeDirState(allState, active);
        if (stdinRedir) {
          hasApplyPatch = true;
          if (!firstLast) firstLast = last;
          queueSelected(hds, redirs, unparsed, 'patch', active, last);
        } else {
          if (op === '(' || subshellStack.length) recordSubshellRef('patchRef', op);
          else if (depth > 0 && cmd.includes('*** ')) { hasApplyPatch = true; if (!firstLast) firstLast = last; fallback = true; }
          queueIgnore(hds);
        }
      } else if (isShellInterpreter(parsedCmd)) {
        if (stdinRedir) queueSelected(hds, redirs, unparsed, 'shell', active, last);
        else { recordSubshellRef('shellRef', op); queueIgnore(hds); }
      } else if (!queueClosed(closedPatch, closedShell, hds, redirs, unparsed)) {
        const baseCmd = commandBasename(parsedCmd);
        if (op === '|' && hds.length && s + 1 < segs.length && (baseCmd === 'cat' || baseCmd === 'tee')) {
          const nextSeg = segs[s + 1];
          const nextCmd = nextSeg.text ? findCommandWord(extractCommandWords(nextSeg.text)) : null;
          const nextHasIn = hasStdinRedir(nextSeg.hds, nextSeg.redirs, nextSeg.unparsed);
          if (!nextHasIn && isApplyPatchCommand(nextCmd)) {
            hasApplyPatch = true; if (!firstLast) firstLast = last; allState = mergeDirState(allState, active);
            queueSelected(hds, redirs, unparsed, 'patch', active, last);
          } else if (!nextHasIn && isShellInterpreter(nextCmd)) queueSelected(hds, redirs, unparsed, 'shell', active, last);
          else queueIgnore(hds);
        } else queueIgnore(hds);
      }

      const dir = parseCdTargetFromCommand(parsedCmd);
      if (dir && op !== '|' && op !== '&' && op !== '(') {
        const isNeg = Boolean(inPipe ? pipeNegated : parsedCmd.negated);
        const r = resolveCd(active, dir);
        const okC = inPipe ? mergeDirState(active, r) : r;
        const [succ, fail] = isNeg ? [active, okC] : [okC, active];
        if (op === '||') {
          okCarry = mergeDirState(okCarry, succ); active = mergeDirState(failCarry, fail); failCarry = EMPTY_DIR_STATE;
          if (isNeg) last = trie.cd(last, dir);
        } else if (op === '&&') {
          if (isNeg || !savedFail) failCarry = mergeDirState(failCarry, fail);
          active = mergeDirState(okCarry, succ); okCarry = EMPTY_DIR_STATE;
          if (!isNeg) last = trie.cd(last, dir);
        } else {
          active = mergeDirState(mergeDirState(mergeDirState(active, okC), okCarry), failCarry);
          okCarry = EMPTY_DIR_STATE; failCarry = EMPTY_DIR_STATE; last = trie.cd(last, dir);
        }
        clearSaved(); inPipe = false; pipeNegated = false;
      } else if (op !== '(') {
        if (!inPipe && parsedCmd && parsedCmd.negated) pipeNegated = true;
        applyNonCdOperator(op);
      } else if (!inPipe && parsedCmd && parsedCmd.negated) pipeNegated = true;
    }
  }
  while (pendingHead < pending.length) {
    const done = pending[pendingHead];
    pending[pendingHead] = null;
    pendingHead += 1;
    if (done.contLine !== null && done.role !== 'ignore') done.lines.push(done.contLine);
    commitHeredoc(done);
  }
  const primary = firstLast ? trie.toPath(firstLast) : null;
  let allCwdsCache = null;
  return {
    getAllCwds: () => (allCwdsCache || (allCwdsCache = collectDirNodes(allState, extraNodes, Infinity).map(trie.toPath))),
    resolveDirState: (st, limit) => { const nodes = collectDirNodes(st, extraNodes, limit); return nodes ? nodes.map(trie.toPath) : null; },
    toPath: trie.toPath,
    baseNode: base,
    allState,
    firstLast,
    primaryCwd: primary && primary !== trie.toPath(base) ? primary : cwd,
    patches,
    fallback,
    hasApplyPatch,
  };
}

function hasShellApplyPatchHeredoc(cmd) { return typeof cmd === 'string' && cmd.includes('<<') && analyzeShellPatches(cmd, '').hasApplyPatch; }
function shellPatchCwds(command, cwd) { return analyzeShellPatches(command, cwd).getAllCwds(); }
function shellPatchCwd(command, cwd) { return analyzeShellPatches(command, cwd).primaryCwd; }

function selectPriorityDirs(cwds) {
  const codexDir = path.resolve(codexHome());
  const homeDir = path.resolve(os.homedir());
  const selected = [];
  const seen = new Set();
  const add = (dir) => { if (dir && !seen.has(dir) && selected.length < MAX_PRIORITY_ENTRIES) { seen.add(dir); selected.push(dir); } };
  const cwdSet = new Set(cwds);
  add(cwds[0]);
  if (cwdSet.has(codexDir)) add(codexDir);
  if (cwdSet.has(homeDir)) add(homeDir);
  for (const dir of cwds) { if (dir === codexDir || codexDir.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)) add(dir); }
  const codexPfx = codexDir.endsWith(path.sep) ? codexDir : `${codexDir}${path.sep}`;
  for (const dir of cwds) { if (dir.startsWith(codexPfx) || PROTECTED_DIR_RE.test(dir)) add(dir); }
  return selected;
}

function buildPatchResult(blocks, rawPatch, getAllCwds) {
  const files = [];
  const seen = new Set();
  const sections = [];
  const added = [];
  const addFile = (file) => { if (!seen.has(file)) { seen.add(file); files.push(file); } };
  let remBudget = MAX_CWD_SECTION_EXPANSION;
  let allCwds = null;
  let allPriorityDirs = null;
  const overflowSeenRel = new Set();
  const overflowPriorityRels = [];
  for (const block of blocks) {
    const parsed = [];
    let open = [];
    for (const line of block.text.split('\n')) {
      const m = PATCH_FILE_LINE.exec(line.trim());
      if (m) { const s = { rawFile: m[1], added: [], text: [line] }; parsed.push(s); open = /^\s/.test(line) ? [...open, s] : [s]; }
      else for (const s of open) { s.text.push(line); if (line.startsWith('+')) s.added.push(line.slice(1)); }
    }
    const relSections = [];
    for (const s of parsed) {
      const addedStr = s.added.join('\n');
      const textStr = s.text.join('\n');
      for (const l of s.added) added.push(l);
      if (path.isAbsolute(s.rawFile)) { const file = path.resolve(s.rawFile); addFile(file); sections.push({ file, added: addedStr, text: textStr }); }
      else relSections.push({ rawFile: s.rawFile, addedStr, textStr });
    }
    if (!relSections.length) continue;
    const singleDir = block.cwds && block.cwds.length <= 1 ? (block.cwds[0] || process.cwd()) : (block.singleCwd ? block.singleCwd() : null);
    if (singleDir) {
      for (const s of relSections) { const file = path.resolve(singleDir, s.rawFile); addFile(file); sections.push({ file, added: s.addedStr, text: s.textStr }); }
      continue;
    }
    const cap = Math.floor(remBudget / relSections.length);
    const cwds = block.cwds ? (block.cwds.length <= cap ? block.cwds : null) : (cap >= 1 ? block.resolveCwds(cap) : null);
    if (cwds) {
      remBudget -= cwds.length * relSections.length;
      for (const s of relSections) for (const dir of cwds) { const file = path.resolve(dir, s.rawFile); addFile(file); sections.push({ file, added: s.addedStr, text: s.textStr }); }
      continue;
    }
    remBudget = 0;
    if (!allCwds) { allCwds = getAllCwds ? getAllCwds() : (block.cwds || []); allPriorityDirs = selectPriorityDirs(allCwds); }
    const primaryDir = (block.primaryCwd ? block.primaryCwd() : block.cwds?.[0]) || allPriorityDirs[0] || allCwds[0] || process.cwd();
    for (const s of relSections) {
      const normRel = path.normalize(s.rawFile);
      if (!overflowSeenRel.has(normRel)) {
        overflowSeenRel.add(normRel);
        if (overflowPriorityRels.length < MAX_PRIORITY_ENTRIES && PROTECTED_REL_FILE_RE.test(normRel)) overflowPriorityRels.push(normRel);
        for (const dir of allPriorityDirs) addFile(path.resolve(dir, normRel));
      }
      const primaryFile = path.resolve(primaryDir, s.rawFile);
      addFile(primaryFile);
      sections.push({ file: primaryFile, added: s.addedStr, text: s.textStr });
    }
  }
  if (overflowPriorityRels.length && allCwds) {
    for (const rawFile of overflowPriorityRels) for (const dir of allCwds) addFile(path.resolve(dir, rawFile));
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
  const makeBlock = (text, dirState, primaryNode) => ({
    text,
    singleCwd: () => (!dirState.over && dirState.nodes && dirState.nodes.size === 1 ? plan.toPath(dirState.nodes.values().next().value) : null),
    resolveCwds: (limit) => plan.resolveDirState(dirState, limit),
    primaryCwd: () => plan.toPath(primaryNode || plan.baseNode),
  });
  const blocks = plan.patches.map((p) => makeBlock(p.lines.join('\n'), p.dirState, p.primaryNode));
  if (plan.fallback || !blocks.length) blocks.push(makeBlock(command, plan.allState, plan.baseNode));
  return buildPatchResult(blocks, command, plan.getAllCwds);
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
