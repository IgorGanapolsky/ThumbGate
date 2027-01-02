'use strict';

/**
 * Kiro hook adapters: a PreToolUse gate, a Prompt Submit thumbs capture, and a steering export.
 *
 * Kiro runs command hooks from `.kiro/hooks/*.json` (https://kiro.dev/docs/hooks/). A PreToolUse command gets
 * `{hook_event_name, cwd, session_id, tool_name, tool_input}` on stdin; a non-zero exit blocks the tool call
 * and stderr goes to the agent. A Prompt Submit command gets the typed prompt in the USER_PROMPT variable;
 * on exit 0 its stdout is added to the agent's context.
 *
 * The gate reuses the Claude-shaped engine through the same verdict mapping as the Pax adapter.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PKG_ROOT = path.resolve(__dirname, '..');
const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

const SHELL_TOOL = /^(?:shell|bash|execute_?bash|run_?command|run_in_terminal)$/i;
const WRITE_TOOL = /^(?:fs_?write|write|write_?file|create_?file)$/i;
const EDIT_TOOL = /^(?:str_?replace|edit|edit_?file|fs_?edit)$/i;
const READ_TOOL = /^(?:fs_?read|read|read_?file|read_?code)$/i;

function str(v) { return v === undefined || v === null ? '' : String(v); }

function obj(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  return {};
}

function firstOf(a, keys) {
  for (const k of keys) if (a[k] !== undefined && a[k] !== null) return str(a[k]);
  return '';
}

/** Map one Kiro tool call onto the Claude tool shape the gates understand. Unknown tools keep their own name. */
function kiroToolToClaude(toolName, toolInput) {
  const name = str(toolName);
  const a = obj(toolInput);
  if (SHELL_TOOL.test(name)) return { tool_name: 'Bash', tool_input: { command: firstOf(a, ['command', 'cmd']) } };
  const file = firstOf(a, ['path', 'file_path', 'filePath', 'target']);
  if (WRITE_TOOL.test(name)) return { tool_name: 'Write', tool_input: { file_path: file, content: firstOf(a, ['content', 'file_text', 'text', 'new_str', 'new_string', 'newStr']) } };
  if (EDIT_TOOL.test(name)) {
    return { tool_name: 'Edit', tool_input: { file_path: file, old_string: firstOf(a, ['old_str', 'old_string', 'oldStr']), new_string: firstOf(a, ['new_str', 'new_string', 'newStr']) } };
  }
  if (READ_TOOL.test(name)) return { tool_name: 'Read', tool_input: { file_path: file } };
  return { tool_name: name, tool_input: a };
}

const HOST_EVENTS_FILE = 'host-events.jsonl';

/** One line per Kiro capture or gate check, so `thumbgate compass` can say whether Kiro is wired and firing. Never throws. */
function recordHostEvent(cwd, event) {
  try {
    const { resolveFeedbackDir } = require('./feedback-paths');
    const dir = resolveFeedbackDir({ cwd: cwd || process.cwd() });
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, HOST_EVENTS_FILE), `${JSON.stringify({ at: new Date().toISOString(), host: 'kiro', ...event })}\n`);
  } catch { /* counting never changes a decision */ }
}

/** Counts for one host from host-events.jsonl: { captures, gateChecks, blocks }. */
function hostCounts(feedbackDir, host = 'kiro') {
  const counts = { captures: 0, gateChecks: 0, blocks: 0 };
  let text = '';
  try { text = fs.readFileSync(path.join(feedbackDir, HOST_EVENTS_FILE), 'utf8'); } catch { return counts; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.host !== host) continue;
    if (row.kind === 'capture') counts.captures += 1;
    if (row.kind === 'gate') { counts.gateChecks += 1; if (row.decision === 'deny') counts.blocks += 1; }
  }
  return counts;
}

function failClosed(err) {
  const msg = err && err.message ? err.message : String(err || 'error');
  return {
    exitCode: EXIT_BLOCK,
    decision: 'deny',
    stderr: `ThumbGate could not check this tool call (${msg}), so it was blocked. Retry once; if it keeps failing, ask the person to run \`thumbgate doctor\` in their own terminal.\n`,
  };
}

// Best effort, not a sandbox: the person owns the hook file and the CLI (init) rewrites it; the agent should not.
// Any write or edit under .kiro/hooks (paths normalised against cwd, so ../ and ./ tricks resolve) is denied with no
// content exception. A shell command that names .kiro and either mutates files or runs an interpreter or a git
// restore is denied too.
function decodeAnsiCEscapes(text) {
  return text
    .replace(/\\U([0-9a-fA-F]{1,8})/g, (_, h) => {
      const cp = parseInt(h, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\u([0-9a-fA-F]{1,4})/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{1,2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\([A-Za-z0-9._/-])/g, '$1');
}

function endsWithUnescapedDollar(str, endIdx = str.length) {
  if (endIdx <= 0 || str[endIdx - 1] !== '$') return false;
  let bs = 0;
  for (let k = endIdx - 2; k >= 0 && str[k] === '\\'; k -= 1) bs += 1;
  return bs % 2 === 0;
}

function stripLineContinuations(cmd) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < cmd.length) { out += ch + cmd[++i]; continue; }
      if (ch === "'") inAnsiC = false;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '\\' && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
      i += cmd[i + 1] === '\r' ? 2 : 1;
      continue;
    }
    if (!inSingle && !inDouble && ch === "'" && endsWithUnescapedDollar(out)) {
      inAnsiC = true;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && ch === '\\' && i + 1 < cmd.length) {
      out += ch + cmd[++i];
      continue;
    }
    out += ch;
  }
  return out;
}

function tokenizeShellWords(cmd) {
  const words = [];
  let unclosed = false;
  for (let i = 0, tok = '', ch; i <= cmd.length; i += 1) {
    if (!(ch = cmd[i]) || /[\s;|&<>()]/.test(ch)) {
      if (tok) words.push(tok);
      tok = '';
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '"') {
      ch = cmd[++i];
    }
    if (ch === '$' && cmd[i + 1] === "'") {
      i += 1;
      let body = '';
      for (i += 1; i < cmd.length && cmd[i] !== "'"; i += 1) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) body += cmd[i++] + cmd[i];
        else body += cmd[i];
      }
      if (i >= cmd.length) { unclosed = true; break; }
      tok += decodeAnsiCEscapes(body);
      continue;
    }
    if (ch === "'" || ch === '"') {
      for (i += 1; i < cmd.length && cmd[i] !== ch; i += 1) {
        tok += ch === '"' && cmd[i] === '\\' && i + 1 < cmd.length ? cmd[i++] + cmd[i] : cmd[i];
      }
      if (i >= cmd.length) { unclosed = true; break; }
    } else {
      tok += ch === '\\' && i + 1 < cmd.length ? ch + cmd[++i] : ch;
    }
  }
  return { words, unclosed };
}

function hasParamExpansionModifier(cmd) {
  for (let pos = cmd.indexOf('${'); pos >= 0; pos = cmd.indexOf('${', pos + 2)) {
    let j = pos + 2;
    for (; j < cmd.length && cmd[j] !== '}' && cmd[j] !== '\n'; j += 1) {
      if ('#%/:'.includes(cmd[j])) return true;
    }
    if (j > pos + 2) pos = j - 2;
  }
  return false;
}

function hasKiroVarAssignment(surface) {
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let ansiBuf = '';
  let assignBuf = '';
  let assignStart = -1;
  let parenDepth = 0;
  for (let i = 0; i < surface.length; i += 1) {
    const ch = surface[i];
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < surface.length) { ansiBuf += ch + surface[++i]; continue; }
      if (ch === "'") {
        inAnsiC = false;
        if (assignStart >= 0) assignBuf += decodeAnsiCEscapes(ansiBuf);
        ansiBuf = '';
      } else ansiBuf += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else if (assignStart >= 0) assignBuf += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < surface.length) {
        const nx = surface[++i];
        if (assignStart >= 0) assignBuf += /[$`"\\]/.test(nx) ? nx : (nx === '\n' ? '' : `\\${nx}`);
        continue;
      }
      if (ch === '"') inDouble = false;
      else if (assignStart >= 0) assignBuf += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < surface.length) {
      const nx = surface[++i];
      if (assignStart >= 0) assignBuf += nx;
      continue;
    }
    if (ch === "'" && endsWithUnescapedDollar(surface, i)) { inAnsiC = true; ansiBuf = ''; if (assignStart >= 0) assignBuf = assignBuf.slice(0, -1); continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; if (assignStart >= 0 && endsWithUnescapedDollar(surface, i)) assignBuf = assignBuf.slice(0, -1); continue; }
    if (assignStart >= 0) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (parenDepth === 0 && /[\s;|&]/.test(ch)) {
        if (/\.kiro/i.test(assignBuf)) return true;
        assignStart = -1;
        assignBuf = '';
        continue;
      }
      assignBuf += ch;
      continue;
    }
    if ((i === 0 || /[\s;|&(]/.test(surface[i - 1])) && /[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < surface.length && /[A-Za-z0-9_]/.test(surface[j])) j += 1;
      if (surface[j] === '[') {
        let b = 1;
        for (j += 1; j < surface.length && b > 0; j += 1) {
          if (surface[j] === '[') b += 1;
          else if (surface[j] === ']') b -= 1;
        }
      }
      if (surface[j] === '+') j += 1;
      if (surface[j] === '=') {
        assignStart = i;
        assignBuf = '';
        i = j;
        parenDepth = 0;
      }
    }
  }
  return assignStart >= 0 && /\.kiro/i.test(assignBuf);
}

function tokenAssignsKiroVar(words) {
  return words.some((rw) => {
    const w = rw.replace(/\\([A-Za-z0-9._/-])/g, '$1');
    const eq = w.indexOf('=');
    return eq > 0 && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?$/.test(w.slice(0, eq)) && /\.kiro/i.test(w.slice(eq + 1));
  });
}

function hasUnescapedKiroTargetIndirection(cmd, dequoted, words = []) {
  const kiroAtBoundary = /(?:^|[\s\\/='"`({,:><+]|(?:^|\s)-[a-zA-Z]*[CDoO])\.kiro(?=$|[\s\\/'"`),};:<>|&])/i;
  const surfaces = [cmd, dequoted];
  if (!surfaces.some((s) => kiroAtBoundary.test(s))) return false;
  if (surfaces.some((s) => /\|&?\s*(?:ba|z|da|k|a)?sh\b|\b(?:ba|z|da|k|a)?sh(?:\s+(?:[-+][^\s;|&]*\s+)*?-[a-bd-z]*c[a-z]*\b|\s*<<<)|\b(?:python(?:\d+(?:\.\d+)*)?\s+(?:-[^\s;|&]*\s+)*?(?:-[a-zA-Z]*c\b|--command\b)|node\s+(?:-[^\s;|&]*\s+)*?(?:-[a-zA-Z]*[ep]\b|--(?:eval|print)(?:=|\b))|perl\s+(?:-[^\s;|&]*\s+)*?-[a-zA-Z0-9]*[eE]\b|ruby\s+(?:-[^\s;|&]*\s+)*?-[a-zA-Z0-9]*e\b|eval|source)\b/i.test(s))) return true;
  const hasDotDot = surfaces.some((s) => /(?:^|[\s\\/'"$=({,;])(?:\.|\\\.)(?:\.|\\\.)(?:$|[\s\\/'"`),;:|&])/.test(s));
  const hasVarOrSub = /[$`]/.test(cmd);
  const hasHooksOrBareKiro = surfaces.some((s) => /\bhooks\b|\.kiro(?:[\\/]?(?=$|[\s;|&'"`<>},)])|[\\/]+[*?[\]{}])/i.test(s));
  const hasPathManip = (hasParamExpansionModifier(cmd) || /\b(?:dirname|realpath|readlink)\b/i.test(cmd)) && (hasVarOrSub || /\|/.test(cmd));
  const assignsKiroVar = hasKiroVarAssignment(cmd) || tokenAssignsKiroVar(words);
  if (hasPathManip || (hasDotDot && hasVarOrSub) || (assignsKiroVar && hasVarOrSub)) return true;
  if (/\b(?:read|mapfile|readarray)\b|\bprintf\s+-[a-zA-Z]*v/i.test(dequoted) && hasVarOrSub) return true;
  const rawSegs = splitShellSegments(stripUnquotedComments(cmd)).map((s) => s.seg);
  let sawKiroCd = false;
  let sawKiroEnv = false;
  for (const rawSeg of rawSegs) {
    const segWords = tokenizeShellWords(rawSeg).words;
    const seg = segWords.join(' ').replace(/\\([A-Za-z0-9._/-])/g, '$1');
    const hasKiro = kiroAtBoundary.test(seg) || kiroAtBoundary.test(rawSeg);
    const isCd = /\b(?:cd|pushd)\b/i.test(seg);
    const isEnvC = (/\benv\b/.test(seg) && /(?:^|\s)(?:-[A-Za-z]*C|--chdir(?:=|\b))/.test(seg))
      || (/\bsudo\b/.test(seg) && /(?:^|\s)(?:-[A-Za-z]*D|--chdir(?:=|\b))/.test(seg));
    const isFindExec = /\bfind\b/.test(seg) && /\s-exec(?:dir)?\b/i.test(seg);
    const segDotDot = /(?:^|[\s\\/'"$=({,;])(?:\.|\\\.)(?:\.|\\\.)(?:$|[\s\\/'"`),;:|&])/.test(seg)
      || /(?:^|[\s\\/'"$=({,;])(?:\.|\\\.)(?:\.|\\\.)(?:$|[\s\\/'"`),;:|&])/.test(rawSeg);
    const segHooksOrBare = /\bhooks\b|\.kiro(?:[\\/]?(?=$|[\s;|&'"`<>},)])|[\\/]+[*?[\]{}])/i.test(seg);
    const segVarOrSub = /[$`]/.test(rawSeg);
    if (hasKiro && (isCd || isEnvC || isFindExec) && (segDotDot || segHooksOrBare || segVarOrSub || /\{\}/.test(rawSeg))) {
      return true;
    }
    if ((sawKiroCd && isCd) || (sawKiroEnv && isEnvC) || ((sawKiroCd || sawKiroEnv) && (segDotDot || segHooksOrBare || segVarOrSub))) return true;
    if (hasKiro && isCd) sawKiroCd = true;
    if (hasKiro && isEnvC) sawKiroEnv = true;
  }
  const hasLoop = /\b(?:for|select|while|until)\b/.test(dequoted);
  const doIdx = dequoted.search(/\bdo\b/);
  const loopBody = doIdx >= 0 ? dequoted.slice(doIdx) : dequoted;
  const hasUnsafeLoopVar = hasVarOrSub && (/\$[^\s;|&"']*[/\\*?[\]{}$]/.test(loopBody)
    || (cmd.match(/\$/g) || []).length > 1
    || /(?:^|[\s;|&(])(?:export\s+|local\s+|declare\s+)?[A-Za-z_]\w*=/.test(dequoted));
  if ((/\bxargs\b/.test(dequoted) && (hasDotDot || hasHooksOrBareKiro || hasVarOrSub || /(?:^|\s)-[Ii]|--replace|\{\}/.test(dequoted)))
    || (hasLoop && (hasDotDot || hasHooksOrBareKiro || hasUnsafeLoopVar))) {
    return true;
  }
  return false;
}

function shellNamesKiroHooks(cmd) {
  const normRaw = stripLineContinuations(cmd);
  const { words, unclosed } = tokenizeShellWords(normRaw);
  if (unclosed) return /\.kiro/i.test(decodeAnsiCEscapes(normRaw.replace(/["']/g, '')));
  const dequoted = words.join(' ').replace(/\\([A-Za-z0-9._/-])/g, '$1');
  if (hasUnescapedKiroTargetIndirection(normRaw, dequoted, words)) return true;
  return words.some((rawWord) => {
    const w = rawWord.replace(/\\([A-Za-z0-9._/-])/g, '$1');
    return [...w.matchAll(/(?:^-[a-zA-Z]*[CDoO]|^|[\s\\/='"`({,:><+])\.kiro(?=$|[\s\\/'"`),};:])/gi)].some((m) => {
      const t = w.slice(m.index + m[0].length), p = t[0] === '/' || t[0] === '\\' ? t.slice(1).split(/[\\/]/) : [];
      return !p[0] || /^(?:hooks|\.\.?)(?:$|[\s'"`),;:\\])/i.test(p[0]) || /[*?[\]{}$`\\]/.test(p[0]) || p.some((s) => /^\.\.(?:$|[\s'"`),;:\\])|[}{$`]|\\\./.test(s));
    });
  });
}
const SHELL_MUTATION_RE = /(^|[\s;|&('"`\\])(?:(?:~|[A-Za-z]:)?[\\/]{0,2}(?:[^\s;|&'"`\\/]+[\\/]+){0,12}(?:\.?s?bin|System32)[\\/]+(?:\.[\\/]+)*|\.{1,2}[\\/])?(?:(?:rm|mv|cp|tee|truncate|dd|install|ln|chmod|unlink|rmdir|find)(?:\.exe)?(?![\w./-])|sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z0-9]*(?:i|[eE])|python(?:\d+(?:\.\d+)*)?\s+(?:-[a-zA-Z]*c|--command)|node\s+(?:-[a-zA-Z]*[ep]|--(?:eval|print))|ruby\s+-[a-zA-Z0-9]*e|git\s+(clean|checkout|restore|reset|stash))\b|>>?\s*\S*\.kiro/;
const SHELL_REDIRECT_TARGET_RE = /(?:^|[\s;|&('"`\]])(?:\d*>>?|<>)\s*(?!&\d)([^\s;|&()]+)/g;
function unsafeRedirectHit(cmd) {
  for (const m of cmd.matchAll(SHELL_REDIRECT_TARGET_RE)) {
    const raw = m[1];
    if (raw === '/dev/null') continue;
    const dec = decodeAnsiCEscapes(raw.replace(/^(['"])(.*)\1$/, '$2').replace(/["']/g, ''));
    if (tokenizeShellWords(stripLineContinuations(cmd)).unclosed || /(?:\.kiro|(?:^|\/)hooks(?:\/|$)|\.\.|[$`*?[\]{}])/i.test(dec)) return m;
  }
  return null;
}
function commandStartAfterWrappers(words) {
  let idx = 0;
  let wrapper = '';
  while (idx < words.length) {
    const w = words[idx].replace(/\\([A-Za-z0-9._/-])/g, '$1');
    if (wrapper === 'env' && /^[A-Za-z_]\w*(?:\[.*\])?\+?=/.test(w)) { idx += 1; continue; }
    if (/^[A-Za-z_]\w*(?:\[.*\])?\+?=/.test(w) || /^(?:if|then|elif|else|do|!)$/.test(w)) { idx += 1; wrapper = ''; continue; }
    if (w === 'env' || w === 'exec' || w === 'sudo') { idx += 1; wrapper = w; continue; }
    if (/^(?:command|builtin|time|nohup)$/.test(w)) { idx += 1; wrapper = 'cmd'; continue; }
    if (wrapper && w === '--') { idx += 1; wrapper = ''; continue; }
    if (wrapper === 'cmd' && /^-[pvV]+$/.test(w)) { idx += 1; continue; }
    if (wrapper === 'exec') {
      if (w === '-a') { idx += 2; continue; }
      if (/^-[cl]+$|^-[cl]*a.+$/.test(w)) { idx += 1; continue; }
    }
    if (wrapper === 'sudo') {
      if (/^-[ugpChrtTDUR]$|^--(?:user|group|prompt|host|role|type|chdir|close-from|other-user|chroot)$/.test(w)) { idx += 2; continue; }
      if (w.startsWith('-')) { idx += 1; continue; }
    }
    if (wrapper === 'env') {
      if (w === '--split-string' || /^--split-string=/.test(w) || /^-[iv0-]*S/.test(w)) {
        const inline = w.startsWith('--split-string=') ? w.slice(15)
          : (/^-[iv0-]*S.+$/.test(w) ? w.slice(w.indexOf('S') + 1) : (words[idx + 1] || ''));
        const restIdx = (w === '--split-string' || /^-[iv0-]*S$/.test(w)) ? idx + 2 : idx + 1;
        return { idx: -1, inline, restIdx };
      }
      if (w === '-u' || w === '-C' || w === '-P' || w === '-a' || w === '--chdir' || w === '--unset' || w === '--argv0') { idx += 2; continue; }
      if (w === '-' || w.startsWith('-')) { idx += 1; continue; }
    }
    break;
  }
  return { idx, inline: '', restIdx: idx };
}
function isUnsafeJsonToolArgs(rest) {
  let posCount = 0;
  let skipVal = false;
  for (const rw of rest) {
    if (skipVal) { skipVal = false; continue; }
    if (rw === '--indent') { skipVal = true; continue; }
    if (/^--(?:sort-keys|no-ensure-ascii|json-lines|tab|no-indent|compact|indent=\d+)$/.test(rw)) continue;
    if (rw.startsWith('-')) return true;
    posCount += 1;
    if (posCount > 1) return true;
  }
  return skipVal;
}
function interpreterMutates(kind, args, isPiped) {
  let hasScriptFile = false;
  let readStdin = false;
  let skipNext = false;
  const valRe = kind === 'py' ? /^(?:-[WXQ]|--check-hash-based-pycs)$/
    : (kind === 'node' ? /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|input-type|env-file(?:-if-exists)?))$/
      : (kind === 'perl' ? /^-[IM]$/ : (kind === 'sh' ? /^(?:[-+][a-zA-Z]*[oO]|--(?:rcfile|init-file))$/ : /^-[rIEKCF]$/)));
  for (let ai = 0; ai < args.length; ai += 1) {
    const w = args[ai];
    if (skipNext) { skipNext = false; continue; }
    if (w === '-') return isPiped;
    if (w === '--') { if (readStdin) return isPiped; break; }
    if (kind === 'sh') {
      if (/^-[a-zA-Z]*c/.test(w)) return true;
      if (/^-[a-zA-Z]*s/.test(w)) readStdin = true;
    }
    if (valRe.test(w)) { skipNext = true; continue; }
    if (kind === 'py') {
      if (/^-[a-zA-Z]*c/.test(w) || w === '--command') return true;
      if (w === '-m' || /^-[a-zA-Z]*m/.test(w)) {
        const mod = w === '-m' ? (args[ai + 1] || '') : w.slice(w.indexOf('m') + 1);
        if (mod !== 'json.tool') return true;
        return isUnsafeJsonToolArgs(w === '-m' ? args.slice(ai + 2) : args.slice(ai + 1));
      }
    } else if (kind === 'sh') {
      if (/^[-+][a-zA-Z]+$/.test(w) && readStdin) continue;
      if (/^\+[a-zA-Z]+$/.test(w)) continue;
    } else if (kind === 'node') {
      if (/^-[a-zA-Z]*[ep]/.test(w) || /^--(?:eval|print)(?:=|$)/.test(w)) return true;
    } else if (kind === 'perl') {
      if (/^-[a-zA-Z0-9]*[eE]/.test(w)) return true;
    } else if (/^-[a-zA-Z0-9]*e/.test(w)) {
      return true;
    }
    if (!w.startsWith('-')) { if (readStdin) continue; hasScriptFile = true; break; }
  }
  return isPiped && (readStdin || !hasScriptFile);
}
function stripUnquotedComments(str) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let inComment = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inComment) {
      if (ch === '\n' || ch === '\r') { inComment = false; out += ch; }
      continue;
    }
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < str.length) { out += ch + str[++i]; continue; }
      if (ch === "'") inAnsiC = false;
      out += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      out += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < str.length) { out += ch + str[++i]; continue; }
      if (ch === '"') inDouble = false;
      out += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) { out += ch + str[++i]; continue; }
    if (ch === "'" && endsWithUnescapedDollar(out)) { inAnsiC = true; out += ch; continue; }
    if (ch === "'") { inSingle = true; out += ch; continue; }
    if (ch === '"') { inDouble = true; out += ch; continue; }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(str[i - 1]))) { inComment = true; continue; }
    out += ch;
  }
  return out;
}
function splitShellSegments(norm) {
  const out = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let prevPipe = false;
  let paramDepth = 0;
  let afterParamCmdSub = false;
  const pipeStack = [];
  const activePipe = () => (pipeStack.length ? pipeStack[pipeStack.length - 1].effectivePipe : false);
  for (let i = 0; i <= norm.length; i += 1) {
    const ch = norm[i];
    if (i === norm.length) {
      if (start < i) { const seg = norm.slice(start, i); if (seg.trim()) out.push({ seg, isPiped: prevPipe }); }
      break;
    }
    if (inAnsiC) {
      if (ch === '\\' && i + 1 < norm.length) { i += 1; continue; }
      if (ch === "'") inAnsiC = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < norm.length) { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && i + 1 < norm.length) { i += 1; continue; }
    if (ch === "'" && endsWithUnescapedDollar(norm, i)) { inAnsiC = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    const isCmdSub = ch === '(' && endsWithUnescapedDollar(norm, i);
    if (ch === '{' && endsWithUnescapedDollar(norm, i)) { paramDepth += 1; continue; }
    if (paramDepth > 0) {
      if (ch === '}') {
        paramDepth -= 1;
        if (afterParamCmdSub && paramDepth === 0 && !/\s/.test(norm.slice(start, i))) start = i + 1;
        if (paramDepth === 0) afterParamCmdSub = false;
        continue;
      }
      if (!isCmdSub) continue;
    }
    if (/[;\n\r|&(){}]/.test(ch)) {
      const segPipe = prevPipe;
      const emitEnd = isCmdSub ? i - 1 : i;
      if (start < emitEnd) {
        const seg = norm.slice(start, emitEnd);
        if (seg.trim()) { out.push({ seg, isPiped: prevPipe }); prevPipe = activePipe(); }
      }
      if (ch === '|') {
        if (norm[i + 1] === '|') { i += 1; prevPipe = activePipe(); }
        else { prevPipe = true; if (norm[i + 1] === '&') i += 1; }
      } else if (ch === '(' || ch === '{') {
        pipeStack.push(isCmdSub ? { effectivePipe: false, restorePipe: segPipe, prevParamDepth: paramDepth } : { effectivePipe: segPipe, restorePipe: null, prevParamDepth: 0 });
        if (isCmdSub) { prevPipe = false; paramDepth = 0; }
      } else if (ch === ')' || ch === '}') {
        const top = pipeStack.length ? pipeStack.pop() : null;
        prevPipe = top && top.restorePipe !== null ? top.restorePipe : activePipe();
        if (top && top.prevParamDepth) { paramDepth = top.prevParamDepth; afterParamCmdSub = true; }
      } else {
        prevPipe = activePipe();
      }
      start = i + 1;
    }
  }
  return out;
}
function findStructuredShellMutation(cmd) {
  const norm = stripUnquotedComments(stripLineContinuations(cmd));
  for (const { seg, isPiped } of splitShellSegments(norm)) {
    let effWords = tokenizeShellWords(seg).words;
    for (let depth = 0; depth < 8; depth += 1) {
      const start = commandStartAfterWrappers(effWords);
      if (start.idx >= 0) { effWords = effWords.slice(start.idx); break; }
      effWords = tokenizeShellWords(start.inline.replace(/\\(["\\])/g, '$1')).words.concat(effWords.slice(start.restIdx));
    }
    const head = (effWords[0] || '').replace(/\\([A-Za-z0-9._/-])/g, '$1');
    const args = effWords.slice(1).map((w) => w.replace(/\\([A-Za-z0-9._/-])/g, '$1'));
    if (/^(?:[\w./-]*\/)?(?:ba|z|da|k|a)?sh$/i.test(head) && (seg.includes('<<') || interpreterMutates('sh', args, isPiped))) return `${head} inline`;
    if (/^(?:[\w./-]*\/)?(?:g|m)?awk$/i.test(head) && args.some((w) => /^-[a-zA-Z]*i/.test(w) || /^--include(?:=|$)/.test(w))) return `${head} -i`;
    if (/^(?:[\w./-]*\/)?curl$/i.test(head) && args.some((w) => /^-[a-zA-Z]*[oO]/.test(w) || /^--(?:output(?:-dir)?|remote-name(?:-all)?)(?:=|$)/.test(w))) return `${head} -o`;
    if (/^(?:[\w./-]*\/)?python(?:\d+(?:\.\d+)*)?$/i.test(head) && (seg.includes('<<') || interpreterMutates('py', args, isPiped))) return `${head} inline`;
    if (/^(?:[\w./-]*\/)?(node|perl|ruby)$/i.test(head) && (seg.includes('<<') || interpreterMutates(head.replace(/^.*\//, '').toLowerCase(), args, isPiped))) return `${head} inline`;
  }
  return '';
}
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-kiro-hooks]: this would change or remove the ThumbGate hooks in .kiro/hooks. '
  + 'Leave them as they are. If the person wants a change, tell them what to edit.';

/** Deny reason when a Kiro call would rewrite or delete the ThumbGate hooks, else null. */
function selfProtectReason(toolName, toolInput, cwd = process.cwd()) {
  const mapped = kiroToolToClaude(toolName, toolInput);
  const a = mapped.tool_input;
  if (mapped.tool_name === 'Bash') {
    const c = str(a.command);
    const strippedNullRedirects = c.replace(/\d*>>?\s*\/dev\/null\b/g, '');
    const hit = shellNamesKiroHooks(c) && (SHELL_MUTATION_RE.exec(c) || unsafeRedirectHit(strippedNullRedirects));
    const structuredHit = !hit && shellNamesKiroHooks(c) ? findStructuredShellMutation(c) : '';
    // Plain single-line reads and read-only pipelines (grep/rg/find/cat | grep) cannot change the hooks, whatever words
    // their patterns hold. Anything chained (; & or a new line) stays refused so the shared checker cannot be fooled.
    if ((!hit && !structuredHit) || (!/[;&\n\r]/.test(c) && require('./read-only-calls').isInertReadCall('Bash', { command: c }))) return null;
    const matched = structuredHit || (hit[2] || hit[0]).trim();
    return `${SELF_PROTECT_REASON} Matched: "${matched}" in a shell command that names .kiro.`;
  }
  if (mapped.tool_name === 'Write' || mapped.tool_name === 'Edit') {
    const raw = str(a.file_path).replace(/\\/g, '/');
    if (!raw) return null;
    const abs = path.posix.normalize(raw.startsWith('/') ? raw : `${str(cwd).replace(/\\/g, '/')}/${raw}`);
    return /(^|\/)\.kiro(\/hooks(\/|$)|$)/i.test(abs) ? SELF_PROTECT_REASON : null;
  }
  return null;
}

/** "PreToolUse", "preToolUse", "pre_tool_use" and "Pre Tool Use" all name the same event. */
function eventKey(name) { return str(name).toLowerCase().replace(/[^a-z]/g, ''); }

/** Run the gate for one Kiro PreToolUse payload (stdin text). Never throws. */
async function runKiroGate(stdinText) {
  let payload;
  try {
    payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
  } catch (err) {
    recordHostEvent(process.cwd(), { kind: 'gate', decision: 'deny', error: true });
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  if (payload.hook_event_name && eventKey(payload.hook_event_name) !== 'pretooluse') return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  if (!str(payload.tool_name).trim()) recordHostEvent(payload.cwd, { kind: 'gate', decision: 'deny', error: true });
  if (!str(payload.tool_name).trim()) return failClosed(new Error('hook payload has no tool_name'));
  try {
    const cwd = str(payload.cwd) || process.cwd();
    const guard = selfProtectReason(payload.tool_name, payload.tool_input, cwd);
    if (guard) {
      recordHostEvent(cwd, { kind: 'gate', decision: 'deny', guard: 'self-protect' });
      try {
        const m = kiroToolToClaude(payload.tool_name, payload.tool_input);
        require('./audit-trail').recordAuditEvent({ cwd, toolName: m.tool_name, toolInput: m.tool_input, sessionId: payload.session_id ? String(payload.session_id) : null, host: 'kiro', decision: 'refused', enforcedDecision: 'deny', gateId: 'self-protect-kiro-hooks', message: guard, source: 'security-baseline' });
      } catch { /* counting never changes a decision */ }
      return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    }
    const input = {
      ...kiroToolToClaude(payload.tool_name, payload.tool_input),
      cwd,
      thumbgate_host: 'kiro',
      ...(payload.session_id ? { session_id: String(payload.session_id) } : {}),
    };
    const { runAsync, rememberAllowedShellCommand } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    const { verdictToPax, finalVerdict } = require('./pax-hook-gate');
    const engineOut = await runAsync(input, { recordAllowed: false });
    const out = verdictToPax(finalVerdict(engineOut, input, { host: 'kiro' }));
    if (out.exitCode !== EXIT_BLOCK) rememberAllowedShellCommand(input, engineOut);
    recordHostEvent(cwd, { kind: 'gate', decision: out.decision });
    return out;
  } catch (err) {
    recordHostEvent(payload && payload.cwd, { kind: 'gate', decision: 'deny', error: true });
    return failClosed(err);
  }
}

// "+1" and "-1" count only as the whole prompt: "-1 is wrong, use index 0" is a normal message.
const PLUS_MINUS_ONLY = /^\s*(?:\+1|-1)[\s.!]*$/;
function isExplicitThumb(text, signal) {
  if (!signal || !signal.explicit) return false;
  if (/^\s*[+-]1/.test(text)) return PLUS_MINUS_ONLY.test(text);
  return true;
}

// Person-typed recovery prompts (override, protected-file approval, break glass): the shared handler in hook-auto-capture validates them strictly, so forward every candidate and show its answer.
const OVERRIDE_PROMPT = /^\s*(?:thumbgate\s+)?(?:approve\b|break[\s-]?glass\b|(?:an?\s+|the\s+)?(?:admin(?:istrator)?\s+)?(?:override|unblock)\b)/i;
const BARE_DOWN = /^\s*(?:👎|:-1:|-1|thumbs?\s*down)[\s.!]*$/i;
const BARE_UP = /^\s*(?:👍|:\+1:|\+1|thumbs?\s*up)[\s.!]*$/i;
// The CLI, not the capture_feedback MCP tool: the hook runs through `thumbgate`, so it is there even when Kiro has no ThumbGate tools.
const saveReason = (signal, flag, what) => `thumbgate capture --feedback=${signal} --context="<what happened>" --${flag}="<${what}>"`;

/**
 * Prompt Submit: store a typed thumbs up or down exactly like Claude Code's capture, and on a bare thumb
 * add one line to the agent's context saying how to save the reason. Returns the text for stdout (may be empty).
 */
function runKiroCapture({ prompt, sessionId = '', cwd = process.cwd(), cli = path.join(PKG_ROOT, 'bin', 'cli.js'), spawn = spawnSync } = {}) {
  const text = str(prompt);
  if (!text.trim()) return { exitCode: EXIT_ALLOW, stdout: '' };
  const { classifyPrompt } = require('./kiro-thumbs-loop');
  const signal = classifyPrompt(text);
  // "go ahead" and similar release a thumbs-down hold; the shared capture handler owns that, so forward them too.
  let release = false;
  try { release = require('./send-gate').isReleasePrompt(text); } catch { release = false; }
  const thumb = isExplicitThumb(text, signal);
  // "admin override, go ahead" and "override <id> for 1h: <reason>" are recovery prompts the shared handler grants; forward them and show its answer.
  const override = OVERRIDE_PROMPT.test(text);
  if (!thumb && !release && !override) return { exitCode: EXIT_ALLOW, stdout: '' };
  const input = JSON.stringify({ prompt: text, cwd, hook_event_name: 'UserPromptSubmit', thumbgate_host: 'kiro', ...(sessionId ? { session_id: String(sessionId) } : {}) });
  const child = spawn(process.execPath, [cli, 'hook-auto-capture'], { input, cwd, env: process.env, encoding: 'utf8', timeout: 14000 });
  if (override && !thumb) return { exitCode: EXIT_ALLOW, stdout: str(child && child.stdout) };
  if (!thumb) return { exitCode: EXIT_ALLOW, stdout: '' };
  if (!child || child.error || child.signal || child.status !== 0) {
    return { exitCode: EXIT_ALLOW, stdout: `ThumbGate could not store that thumbs ${signal.signal}. Tell the person it was not saved.\n` };
  }
  recordHostEvent(cwd, { kind: 'capture', signal: signal.signal });
  const ack = `ThumbGate stored a thumbs ${signal.signal}.`;
  if (BARE_DOWN.test(text)) {
    return { exitCode: EXIT_ALLOW, stdout: `${ack} Ask the person one short question: "What should I do instead?" Then save the answer by running: ${saveReason('down', 'what-to-change', 'what to do instead')}\n` };
  }
  if (BARE_UP.test(text)) {
    return { exitCode: EXIT_ALLOW, stdout: `${ack} If you know what earned it, save that by running: ${saveReason('up', 'what-worked', 'what to keep doing')}\n` };
  }
  return { exitCode: EXIT_ALLOW, stdout: `${ack}\n` };
}

const STEERING_HEADER = ['---', 'inclusion: always', '---', '', '# ThumbGate lessons', '',
  'Generated by `thumbgate kiro-sync-steering` from stored thumbs. Do not edit; it is rewritten.', ''];

/** Build the steering text from searchLessons() results. Pure, so it can be tested without a store. */
function buildSteering(results = [], { limit = 20 } = {}) {
  // The SQLite backend returns flat records (signal, context, whatToChange) instead of nested `lesson` objects.
  const rows = results.filter(Boolean).map((r) => (r.lesson ? r : {
    ...r,
    lesson: { howToAvoid: r.whatToChange, whatWorked: r.whatWorked, summary: r.context || r.title },
    tags: [...(r.tags || []), ...(/^(?:negative|down)$/i.test(r.signal || '') ? ['negative'] : [])],
  })).filter((r) => r.lesson && (r.lesson.howToAvoid || r.lesson.whatWorked || r.lesson.summary)).slice(0, limit);
  const isDown = (r) => (r.tags || []).includes('negative') || /^MISTAKE/i.test(r.title || '');
  const down = rows.filter(isDown);
  const up = rows.filter((r) => !isDown(r));
  const line = (r, key) => `- ${str(r.lesson[key] || r.lesson.summary || r.title).replace(/\s+/g, ' ').replace(/^[#>*\-\s]+/, '').trim().slice(0, 200)}`;
  const out = [...STEERING_HEADER];
  out.push('## Do not repeat', '');
  out.push(...(down.length ? down.map((r) => line(r, 'howToAvoid')) : ['- (none yet)']), '');
  out.push('## Keep doing', '');
  out.push(...(up.length ? up.map((r) => line(r, 'whatWorked')) : ['- (none yet)']), '');
  return out.join('\n');
}

/** Write `.kiro/steering/thumbgate-lessons.md` (project) or the user-level file with `home`. */
function syncSteering({ projectDir = process.cwd(), home = false, limit = 20 } = {}) {
  const { searchLessons } = require('./lesson-search');
  // A shared feedback store holds several projects: export only this project's lessons into its steering file.
  const scope = home ? {} : { projectKey: require('./project-identity').resolveLocalProject(projectDir).projectKey };
  const result = searchLessons('', { limit, ...scope });
  const base = home ? path.join(os.homedir(), '.kiro') : path.join(projectDir, '.kiro');
  const file = path.join(base, 'steering', 'thumbgate-lessons.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildSteering(result.results || [], { limit }));
  return { file, count: (result.results || []).length };
}

const KIRO_HOOKS = {
  version: 'v1',
  hooks: [
    // Per kiro.dev/docs/hooks, `timeout` and `enabled` sit on the hook entry, beside `action`. The prompt trigger is
    // UserPromptSubmit: that wire string is in kiro-cli 3.14.0 (checked with `strings`); the docs only say "Prompt Submit".
    { name: 'ThumbGate gate check', trigger: 'PreToolUse', action: { type: 'command', command: 'thumbgate kiro-gate' }, timeout: 20, enabled: true },
    { name: 'ThumbGate thumbs capture', trigger: 'UserPromptSubmit', action: { type: 'command', command: 'thumbgate kiro-capture' }, timeout: 20, enabled: true },
  ],
};

module.exports = { selfProtectReason, isExplicitThumb, hostCounts, recordHostEvent, EXIT_ALLOW, EXIT_BLOCK, KIRO_HOOKS, kiroToolToClaude, runKiroGate, runKiroCapture, buildSteering, syncSteering };
