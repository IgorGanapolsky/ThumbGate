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

function hasShellApplyPatchHeredoc(command) {
  if (typeof command !== 'string' || !command.includes('<<')) return false;
  return command.split(/[;&|\n]/).some((segment) => /^apply_?patch[ \t]*<</.test(segment.trimStart()));
}

function shellPatchCwd(command, cwd) {
  if (typeof command !== 'string' || !command.includes('<<')) return cwd;
  const parts = command.split(/(\|\||&&|[;&|\n])/);
  for (let i = 0; i + 2 < parts.length; i += 2) {
    const prev = parts[i].trim();
    if (!/^cd[ \t]+/.test(prev)) continue;
    let j = i + 2;
    let carriesCwd = parts[i + 1] === '&&' || parts[i + 1] === ';' || parts[i + 1] === '\n';
    while (carriesCwd && j < parts.length && parts[j].trim() === '') {
      if (j + 2 >= parts.length) {
        carriesCwd = false;
        break;
      }
      const nextOp = parts[j + 1];
      carriesCwd = nextOp === ';' || nextOp === '\n';
      j += 2;
    }
    if (!carriesCwd || j >= parts.length) continue;
    if (!/^apply_?patch[ \t]*<</.test(parts[j].trim())) continue;
    let rawDir = prev.slice(2).trim();
    if (
      (rawDir.startsWith('"') && rawDir.endsWith('"') && rawDir.length >= 2) ||
      (rawDir.startsWith("'") && rawDir.endsWith("'") && rawDir.length >= 2)
    ) {
      rawDir = rawDir.slice(1, -1);
    }
    if (!rawDir || /["']/.test(rawDir)) continue;
    const dir = rawDir
      .replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, () => os.homedir())
      .replace(/^\$\{?CODEX_HOME\}?(?=\/|$)/, () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    return path.resolve(cwd || process.cwd(), dir);
  }
  return cwd;
}

function applyPatchInput(toolInput, cwd) {
  const sections = [];
  let open = [];
  const patch = patchText(toolInput);
  for (const line of patch.split('\n')) {
    const header = PATCH_FILE_LINE.exec(line.trim());
    const targetFile = header ? header[1].trimEnd() : '';
    if (targetFile) {
      const section = { file: path.resolve(cwd || process.cwd(), targetFile), added: [], text: [line] };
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
  hasShellApplyPatchHeredoc,
  shellPatchCwd,
  patchText,
  canonicalizeToolCall,
  canonicalizeToolName,
  canonicalizeToolInput,
  normalizeCommandValue,
  TOOL_NAME_MAP,
  ARG_KEY_MAP,
};
