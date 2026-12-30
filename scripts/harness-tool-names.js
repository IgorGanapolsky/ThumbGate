'use strict';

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
  // Grok Build (its hooks send these names, not Bash/Edit/Write)
  run_terminal_command: 'Bash',
  search_replace: 'Edit',
  hashline_edit: 'Edit',
  write: 'Write',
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
// Codex trims a header line before reading it, so leading space does not hide one.
const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): ([^\r\n]+)$/;

// Linear O(N) scan for shell `cd <dir> && apply_patch <<` invocations (replaces polynomial regexes, CodeQL #716/#717).
function isApplyPatchHeredocSegment(segment) {
  const trimmed = segment.trim();
  const rest = trimmed.startsWith('apply_patch')
    ? trimmed.slice(11)
    : trimmed.startsWith('applypatch')
      ? trimmed.slice(10)
      : null;
  if (rest === null || rest.length === 0) return false;
  if (!rest.startsWith('<<') && !/^[ \t]/.test(rest)) return false;
  return rest.trimStart().startsWith('<<');
}

function parseShellCdSegment(segment) {
  const trimmed = segment.trim();
  if (!trimmed.startsWith('cd')) return null;
  const after = trimmed.slice(2);
  if (!after || !/^[ \t]/.test(after)) return null;
  const raw = after.trim();
  if (!raw) return null;
  if ((raw[0] === '"' || raw[0] === "'") && raw.length >= 2 && raw[raw.length - 1] === raw[0]) {
    const inner = raw.slice(1, -1);
    return inner && !inner.includes(raw[0]) ? inner : null;
  }
  return raw.includes('"') || raw.includes("'") ? null : raw;
}

function scanShellApplyPatch(command) {
  const text = String(command || '');
  let hasPatch = false;
  let prevCd = null;
  let prevSep = null;
  let segStart = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const ch = i < text.length ? text[i] : '\n';
    let sep = null;
    let adv = 0;
    if (ch === '\n' || ch === ';') { sep = ch; adv = 1; }
    else if (ch === '&') { sep = text[i + 1] === '&' ? '&&' : '&'; adv = sep.length; }
    else if (ch === '|') { sep = text[i + 1] === '|' ? '||' : '|'; adv = sep.length; }
    if (!sep) continue;
    const segment = text.slice(segStart, i);
    const trimmed = segment.trim();
    if (trimmed) {
      if (isApplyPatchHeredocSegment(trimmed)) {
        hasPatch = true;
        if (prevCd && (prevSep === '&&' || prevSep === ';' || prevSep === '\n')) {
          return { hasPatch: true, cdTarget: prevCd };
        }
      }
      prevCd = parseShellCdSegment(trimmed);
      prevSep = sep;
    } else if (sep !== '\n') {
      prevCd = null;
      prevSep = sep;
    }
    segStart = i + adv;
    i += adv - 1;
  }
  return { hasPatch, cdTarget: null };
}

function patchText(toolInput) {
  const value = toolInput?.command ?? toolInput?.input ?? toolInput?.patch;
  const patch = Array.isArray(value) ? value.find((item) => String(item).includes('*** ')) : value;
  return typeof patch === 'string' ? patch : '';
}

function applyPatchInput(toolInput, cwd) {
  const sections = [];
  let open = [];
  const patch = patchText(toolInput);
  for (const line of patch.split('\n')) {
    const header = PATCH_FILE_LINE.exec(line.trim());
    if (header) {
      const section = { file: path.resolve(cwd || process.cwd(), header[1]), added: [], text: [line] };
      sections.push(section);
      // An indented header may be plain context to Codex, so the lines after it still count for the file before it too.
      open = /^\s/.test(line) ? [...open, section] : [section];
    } else {
      for (const section of open) {
        section.text.push(line);
        if (line.startsWith('+')) section.added.push(line.slice(1));
      }
    }
  }
  if (!sections.length) return null;
  const files = [...new Set(sections.map((section) => section.file))];
  return {
    file_path: files[0],
    file_paths: files,
    new_string: sections.flatMap((section) => section.added).join('\n'),
    // Rules that match content read the patch text, removed and context lines included.
    patch_text: patch,
    sections: sections.map((section) => ({ file: section.file, added: section.added.join('\n'), text: section.text.join('\n') })),
  };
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
  patchText,
  scanShellApplyPatch,
  canonicalizeToolCall,
  canonicalizeToolName,
  canonicalizeToolInput,
  normalizeCommandValue,
  TOOL_NAME_MAP,
  ARG_KEY_MAP,
};
