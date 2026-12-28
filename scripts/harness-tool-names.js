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
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function hasShellApplyPatchHeredoc(cmd) {
  return typeof cmd === 'string' && cmd.includes('<<')
    && cmd.split(/[;&|\n]/).some((s) => /^apply_?patch[ \t]*(?:\d+)?<</.test(s.trimStart()));
}

function makeDirTrie() {
  const roots = new Map();
  const step = (n, s) => (!s || s === '.' ? n : s === '..' ? (n.p || n) : (n.c.get(s) || (n.c.set(s, { r: n.r, p: n, s, c: new Map(), v: null }), n.c.get(s))));
  const fromAbs = (abs) => {
    const norm = path.resolve(abs);
    const { root } = path.parse(norm);
    let n = roots.get(root) || (roots.set(root, { r: root, p: null, s: '', c: new Map(), v: null }), roots.get(root));
    for (const s of norm.slice(root.length).split(path.sep)) n = step(n, s);
    return (n.v = norm, n);
  };
  const cd = (n, t) => {
    if (path.isAbsolute(t)) return fromAbs(t);
    for (const s of (path.sep === '\\' ? t.split(/[\\/]/) : t.split('/'))) n = step(n, s);
    return n;
  };
  const toPath = (n) => {
    if (n.v !== null) return n.v;
    const segs = [];
    let cur = n;
    while (cur.p && cur.v === null) { segs.push(cur.s); cur = cur.p; }
    const pre = cur.v ?? cur.r;
    return (n.v = segs.length ? pre + (pre.endsWith(path.sep) ? '' : path.sep) + segs.reverse().join(path.sep) : pre);
  };
  return { fromAbs, cd, toPath };
}

function readWord(str, i, stopOp) {
  let w = '';
  let q = '';
  while (i < str.length) {
    const c = str[i];
    if (q === "'") { if (c === "'") q = ''; else w += c; i += 1; continue; }
    if (q === '"') {
      if (c === '"') { q = ''; i += 1; }
      else if (c === '\\' && /["\\$`]/.test(str[i + 1] || '')) { w += str[i + 1]; i += 2; }
      else { w += c; i += 1; }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '<' || c === '>' || (stopOp && /[;&|()]/.test(c))) break;
    if (c === "'" || c === '"') { q = c; i += 1; continue; }
    if (c === '\\' && i + 1 < str.length) { w += str[i + 1]; i += 2; continue; }
    w += c; i += 1;
  }
  return q ? null : { w, i };
}

function parseCdTarget(seg) {
  if (!/^cd(?:[ \t]|$)/.test(seg)) return null;
  let i = 2, raw = null, flags = true;
  while (i < seg.length) {
    while (seg[i] === ' ' || seg[i] === '\t') i += 1;
    if (i >= seg.length) break;
    const t = readWord(seg, i, false);
    if (!t) return null;
    if (seg[t.i] === '<' || seg[t.i] === '>') { if (t.w && !/^\d+$/.test(t.w)) raw = t.w; break; }
    i = t.i;
    if (flags && /^-(?:[LP]+|-)$/.test(t.w)) { if (t.w === '--') flags = false; continue; }
    raw = t.w; break;
  }
  if (raw === null) return os.homedir();
  if (!raw || raw === '-') return null;
  const exp = raw
    .replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, () => os.homedir())
    .replace(/^\$\{?CODEX_HOME(?::-[^}]*)?\}?(?=\/|$)/, codexHome);
  return exp.includes('$') ? null : exp;
}

function scanShellLine(line, qs) {
  const segs = [];
  let start = 0, hds = [], unparsed = false;
  const push = (end, op) => { segs.push({ text: line.slice(start, end).trim(), op, hds, unparsed }); hds = []; unparsed = false; };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (qs.q) { if (qs.q === '"' && c === '\\' && i + 1 < line.length) i += 1; else if (c === qs.q) qs.q = ''; continue; }
    if (c === '\\' && i + 1 < line.length) { i += 1; continue; }
    if (c === "'" || c === '"') { qs.q = c; continue; }
    if (c === '#' && (i === start || /[\s;&|()]/.test(line[i - 1]))) { push(i, '\n'); return segs; }
    if (c === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') { unparsed = true; i += 2; continue; }
      let d = i;
      while (d > start && line[d - 1] >= '0' && line[d - 1] <= '9') d -= 1;
      const fd = d < i && (d === start || /[\s;&|<>()]/.test(line[d - 1])) ? Number(line.slice(d, i)) : 0;
      let j = i + 2;
      const strip = line[j] === '-';
      if (strip) j += 1;
      while (line[j] === ' ' || line[j] === '\t') j += 1;
      const t = readWord(line, j, true);
      if (t && t.w) { hds.push({ delim: t.w, strip, fd }); i = t.i - 1; } else { unparsed = true; i += 1; }
      continue;
    }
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

function analyzeShellPatches(cmd, cwd) {
  const baseCwd = cwd || process.cwd();
  if (typeof cmd !== 'string' || !cmd.includes('<<')) return { cwds: [baseCwd], primaryCwd: cwd, patches: [], fallback: false };
  const trie = makeDirTrie();
  const base = trie.fromAbs(baseCwd);
  let active = new Set([base]), chain = null, orOk = new Set(), last = base, over = false, inPipe = false, firstLast = null, fallback = false;
  const qs = { q: '' }, pending = [], patches = [], all = new Set([base]);
  const extra = () => [base, trie.fromAbs(codexHome()), trie.fromAbs(os.homedir())];
  const flushChain = () => { if (chain) { active = mergeSets(chain, active); chain = null; } };
  const flushOr = () => { if (orOk.size) { active = mergeSets(active, orOk); orOk = new Set(); } };
  const resolveCd = (dir) => {
    if (path.isAbsolute(dir)) return { nodes: new Set([trie.fromAbs(dir)]), over: false, abs: true };
    if (active.size <= MAX_REL_FANOUT) {
      const nodes = new Set();
      for (const n of active) nodes.add(trie.cd(n, dir));
      return { nodes, over: false, abs: false };
    }
    return { nodes: new Set([trie.cd(base, dir), trie.cd(last, dir)]), over: true, abs: false };
  };
  const mat = (set, cons) => [...(cons ? new Set([...set, ...extra()]) : set)].map(trie.toPath);

  for (const rawLine of cmd.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (pending.length) {
      const cur = pending[0];
      if ((cur.strip ? line.replace(/^\t+/, '') : line) === cur.delim) { if (pending.shift().patch) patches.push(cur); }
      else if (cur.patch) cur.lines.push(rawLine);
      continue;
    }
    if (!qs.q && !line.trim()) continue;
    const segs = scanShellLine(line, qs);
    for (let s = 0; s < segs.length; s += 1) {
      const { text, op, hds, unparsed } = segs[s];
      if (!text) { if (s < segs.length - 1 && op !== ';') inPipe = op === '|'; continue; }
      if (/^apply_?patch(?:[ \t]|<<|$)/.test(text) && (hds.length || unparsed)) {
        const dirs = mat(active, over);
        for (const n of active) all.add(n);
        if (over) for (const n of extra()) all.add(n);
        if (!firstLast) firstLast = last;
        let stdinIdx = -1;
        for (let k = 0; k < hds.length; k += 1) if (hds[k].fd === 0) stdinIdx = k;
        for (let k = 0; k < hds.length; k += 1) pending.push({ ...hds[k], patch: k === stdinIdx, dirs, lines: [] });
        if (stdinIdx < 0 || unparsed) fallback = true;
      } else {
        for (const hd of hds) pending.push({ ...hd, patch: false, dirs: [], lines: [] });
      }
      const dir = parseCdTarget(text);
      if (dir) {
        if (op !== '|' && op !== '&') {
          const r = resolveCd(dir);
          if (r.over) over = true;
          if (op === '||') { orOk = mergeSets(orOk, r.nodes); flushChain(); }
          else if (op === '&&' && !inPipe) {
            if (!r.over && r.abs && !orOk.size) over = false;
            if (!chain) chain = active;
            active = mergeSets(r.nodes, orOk);
            orOk = new Set();
            last = trie.cd(last, dir);
          } else {
            if (op === ';' || op === '\n') flushChain();
            flushOr();
            active = mergeSets(active, r.nodes);
            last = trie.cd(last, dir);
          }
        }
      } else {
        if (op === '||' || op === ';' || op === '\n' || op === '&') flushChain();
        if (op === '&&' || op === ';' || op === '\n' || op === '&') flushOr();
      }
      inPipe = op === '|';
    }
  }
  while (pending.length) { const done = pending.shift(); if (done.patch) patches.push(done); }
  const primary = firstLast ? trie.toPath(firstLast) : null;
  return { cwds: mat(all, false), primaryCwd: primary && primary !== trie.toPath(base) ? primary : cwd, patches, fallback };
}

function shellPatchCwds(command, cwd) { return analyzeShellPatches(command, cwd).cwds; }
function shellPatchCwd(command, cwd) { return analyzeShellPatches(command, cwd).primaryCwd; }

function buildPatchResult(blocks, rawPatch) {
  const files = [], seen = new Set(), sections = [], added = [];
  for (const { text, cwds } of blocks) {
    const parsed = [];
    let open = [];
    for (const line of text.split('\n')) {
      const m = PATCH_FILE_LINE.exec(line.trim());
      if (m) { const s = { rawFile: m[1], added: [], text: [line] }; parsed.push(s); open = /^\s/.test(line) ? [...open, s] : [s]; }
      else for (const s of open) { s.text.push(line); if (line.startsWith('+')) s.added.push(line.slice(1)); }
    }
    for (const s of parsed) {
      const addedStr = s.added.join('\n'), textStr = s.text.join('\n');
      for (const l of s.added) added.push(l);
      for (const dir of cwds) {
        const file = path.resolve(dir, s.rawFile);
        if (!seen.has(file)) { seen.add(file); files.push(file); }
        sections.push({ file, added: addedStr, text: textStr });
      }
    }
  }
  return files.length ? { file_path: files[0], file_paths: files, new_string: added.join('\n'), patch_text: rawPatch, sections } : null;
}

function applyPatchInput(toolInput, cwd) {
  const patch = patchText(toolInput);
  return buildPatchResult([{ text: patch, cwds: [cwd || process.cwd()] }], patch);
}

function shellApplyPatchInput(command, cwd) {
  if (!hasShellApplyPatchHeredoc(command)) return null;
  const plan = analyzeShellPatches(command, cwd);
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
