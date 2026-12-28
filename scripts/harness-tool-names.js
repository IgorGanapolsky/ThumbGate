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

const MAX_CANDIDATE_DIRS = 32;

function hasShellApplyPatchHeredoc(command) {
  if (typeof command !== 'string' || !command.includes('<<')) return false;
  return command.split(/[;&|\n]/).some((segment) => /^apply_?patch[ \t]*<</.test(segment.trimStart()));
}

function parseCdTarget(segment) {
  if (segment === 'cd') return os.homedir();
  if (!/^cd[ \t]+/.test(segment)) return null;
  let rawDir = segment.slice(2).trim();
  let hadFlag = false;
  while (/^-(?:[LP]+|-)(?:[ \t]+|$)/.test(rawDir)) {
    hadFlag = true;
    const stop = rawDir.startsWith('--');
    rawDir = rawDir.replace(/^-(?:[LP]+|-)[ \t]*/, '');
    if (stop) break;
  }
  if (!rawDir) return hadFlag ? os.homedir() : null;
  if (
    (rawDir.startsWith('"') && rawDir.endsWith('"') && rawDir.length >= 2) ||
    (rawDir.startsWith("'") && rawDir.endsWith("'") && rawDir.length >= 2)
  ) {
    rawDir = rawDir.slice(1, -1);
  }
  if (!rawDir || rawDir === '-' || /["']/.test(rawDir)) return null;
  const expanded = rawDir
    .replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, () => os.homedir())
    .replace(/^\$\{?CODEX_HOME(?::-[^}]*)?\}?(?=\/|$)/, () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  if (expanded.includes('$')) return null;
  return expanded;
}

function parseHeredocDelimiter(segment) {
  for (let idx = segment.indexOf('<<'); idx !== -1; idx = segment.indexOf('<<', idx + 2)) {
    if (idx > 0 && segment[idx - 1] === '<') continue;
    if (segment[idx + 2] === '<') continue;
    const rest = segment.slice(idx + 2);
    const match = /^(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([^\s;&|<>'"]+))(?=$|[\s;&|<>])/.exec(rest);
    if (!match) return null;
    return {
      stripTabs: match[1] === '-',
      delim: match[2] || match[3] || match[4],
    };
  }
  return null;
}

function addCandidateDir(dirs, dir, baseCwd) {
  if (dirs.has(dir)) return;
  if (dirs.size >= MAX_CANDIDATE_DIRS) {
    for (const existing of dirs) {
      if (existing !== baseCwd) {
        dirs.delete(existing);
        break;
      }
    }
  }
  dirs.add(dir);
}

function analyzeShellPatches(command, cwd) {
  const baseCwd = cwd || process.cwd();
  const empty = { cwds: [baseCwd], primaryCwd: cwd, patches: [], needsFallback: false };
  if (typeof command !== 'string' || !command.includes('<<')) return empty;

  let activeDirs = new Set([baseCwd]);
  let chainEntryDirs = new Set([baseCwd]);
  const orSuccessDirs = new Set();
  let inPipe = false;
  const pendingHeredocs = [];
  const patches = [];
  const allPatchCwds = new Set([baseCwd]);
  let primaryCwd = undefined;
  let needsFallback = false;

  const lines = command.split('\n');
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx];
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (pendingHeredocs.length > 0) {
      const current = pendingHeredocs[0];
      const candidate = current.stripTabs ? lineNoCr.replace(/^\t+/, '') : lineNoCr;
      if (candidate === current.delim) {
        const done = pendingHeredocs.shift();
        if (done.isApplyPatch) patches.push(done);
      } else if (current.isApplyPatch) {
        current.lines.push(rawLine);
      }
      continue;
    }

    if (!lineNoCr.trim()) continue;

    const parts = lineNoCr.split(/(\|\||&&|[;&|])/);
    for (let i = 0; i < parts.length; i += 2) {
      const seg = parts[i].trim();
      const hasExplicitOp = i + 1 < parts.length;
      const nextOp = hasExplicitOp ? parts[i + 1] : '\n';

      if (!seg) {
        if (hasExplicitOp && nextOp !== ';') {
          inPipe = nextOp === '|';
        }
        continue;
      }

      const isApplyPatch = /^apply_?patch[ \t]*<</.test(seg);
      const heredoc = seg.includes('<<') ? parseHeredocDelimiter(seg) : null;
      if (isApplyPatch) {
        const snapshot = [...activeDirs];
        for (const d of snapshot) allPatchCwds.add(d);
        if (primaryCwd === undefined) {
          primaryCwd = snapshot[snapshot.length - 1];
        }
        if (heredoc) {
          pendingHeredocs.push({ ...heredoc, isApplyPatch: true, dirs: snapshot, lines: [] });
        } else {
          needsFallback = true;
        }
      } else if (heredoc) {
        pendingHeredocs.push({ ...heredoc, isApplyPatch: false, dirs: [], lines: [] });
      }

      const dir = parseCdTarget(seg);
      if (dir) {
        if (nextOp === '|' || nextOp === '&') {
          // LHS of a pipe or backgrounded cd runs in a subshell and never changes the parent cwd.
        } else if (nextOp === '||') {
          // If this cd succeeds (including under lastpipe/zsh), it skips the || RHS and rejoins on the next && / ; / \n.
          for (const d of activeDirs) addCandidateDir(orSuccessDirs, path.resolve(d, dir), baseCwd);
          for (const d of chainEntryDirs) addCandidateDir(activeDirs, d, baseCwd);
          chainEntryDirs = new Set(activeDirs);
        } else if (nextOp === '&&' && !inPipe) {
          const nextDirs = new Set();
          for (const d of activeDirs) addCandidateDir(nextDirs, path.resolve(d, dir), baseCwd);
          for (const d of orSuccessDirs) addCandidateDir(nextDirs, d, baseCwd);
          orSuccessDirs.clear();
          activeDirs = nextDirs;
        } else {
          // `;`, `\n`, or last-in-pipeline `| cd` (lastpipe/zsh vs bash subshell): retain both failure/subshell and target dirs.
          const resolved = [...activeDirs].map((d) => path.resolve(d, dir));
          if (nextOp === ';' || nextOp === '\n') {
            for (const d of chainEntryDirs) addCandidateDir(activeDirs, d, baseCwd);
          }
          for (const d of orSuccessDirs) addCandidateDir(activeDirs, d, baseCwd);
          orSuccessDirs.clear();
          for (const d of resolved) addCandidateDir(activeDirs, d, baseCwd);
          if (nextOp === ';' || nextOp === '\n') chainEntryDirs = new Set(activeDirs);
        }
      } else if (nextOp === '||') {
        for (const d of chainEntryDirs) addCandidateDir(activeDirs, d, baseCwd);
        chainEntryDirs = new Set(activeDirs);
      } else if (nextOp === '&&') {
        if (orSuccessDirs.size > 0) {
          for (const d of orSuccessDirs) addCandidateDir(activeDirs, d, baseCwd);
          orSuccessDirs.clear();
        }
      } else if (nextOp === ';' || nextOp === '\n' || nextOp === '&') {
        for (const d of chainEntryDirs) addCandidateDir(activeDirs, d, baseCwd);
        for (const d of orSuccessDirs) addCandidateDir(activeDirs, d, baseCwd);
        orSuccessDirs.clear();
        chainEntryDirs = new Set(activeDirs);
      }

      inPipe = nextOp === '|';
    }
  }

  while (pendingHeredocs.length > 0) {
    const done = pendingHeredocs.shift();
    if (done.isApplyPatch) patches.push(done);
  }

  return {
    cwds: [...allPatchCwds],
    primaryCwd: primaryCwd !== undefined ? (primaryCwd === baseCwd ? cwd : primaryCwd) : cwd,
    patches,
    needsFallback,
  };
}

function shellPatchCwds(command, cwd) {
  return analyzeShellPatches(command, cwd).cwds;
}

function shellPatchCwd(command, cwd) {
  return analyzeShellPatches(command, cwd).primaryCwd;
}

function parsePatchSections(patch) {
  const sections = [];
  let open = [];
  for (const line of patch.split('\n')) {
    const header = PATCH_FILE_LINE.exec(line.trim());
    if (header) {
      const section = { rawFile: header[1], added: [], text: [line] };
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
  return sections;
}

function applyPatchInput(toolInput, cwd) {
  const patch = patchText(toolInput);
  const parsed = parsePatchSections(patch);
  if (!parsed.length) return null;
  const baseDir = cwd || process.cwd();
  const sections = parsed.map((section) => ({
    file: path.resolve(baseDir, section.rawFile),
    added: section.added.join('\n'),
    text: section.text.join('\n'),
  }));
  const files = [...new Set(sections.map((section) => section.file))];
  return {
    file_path: files[0],
    file_paths: files,
    new_string: parsed.flatMap((section) => section.added).join('\n'),
    // Rules that match content read the patch text, removed and context lines included.
    patch_text: patch,
    sections,
  };
}

function shellApplyPatchInput(command, cwd) {
  if (!hasShellApplyPatchHeredoc(command)) return null;
  const plan = analyzeShellPatches(command, cwd);
  const files = [];
  const seenFiles = new Set();
  const sections = [];
  const added = [];
  const collect = (patchTextStr, cwds) => {
    const parsed = parsePatchSections(patchTextStr);
    for (const section of parsed) {
      const addedStr = section.added.join('\n');
      const textStr = section.text.join('\n');
      added.push(...section.added);
      for (const dir of cwds) {
        const file = path.resolve(dir, section.rawFile);
        if (!seenFiles.has(file)) {
          seenFiles.add(file);
          files.push(file);
        }
        sections.push({ file, added: addedStr, text: textStr });
      }
    }
  };
  for (const patch of plan.patches) {
    collect(patch.lines.join('\n'), patch.dirs);
  }
  if (plan.needsFallback || !plan.patches.length) {
    collect(command, plan.cwds);
  }
  if (!files.length) return null;
  return {
    file_path: files[0],
    file_paths: files,
    new_string: added.join('\n'),
    patch_text: command,
    sections,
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
