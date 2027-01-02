'use strict';

// ThumbGate security baseline (policy pack v1, TG-SEC-00..18; issues #6337 #6339 #6340 #6341 #6344-#6349, Dec 15 2026).
//
// The gates in config/gates/*.json are regexes over the raw command string, so rewording evaded them
// (rm -r -f /, (cd /tmp && rm -rf ~), D=~; rm -rf "$D", eval "git push --for""ce"), and most high-risk gates only
// warned by default. This module is the deterministic floor that runs on every PreToolUse call:
//   1. A small pure-JS shell parser turns the command into simple commands: quotes removed, short flags split,
//      VAR=value constant-folded, aliases expanded, wrappers (sudo, env, command, exec, nohup, timeout, xargs)
//      stripped, absolute paths reduced to the program name, and sh -c / bash -c / eval / subshells / $(...) /
//      backticks / heredocs fed to a shell recursed into.
//   2. Rules (NIST SP 800-53 AC-3/AC-6/CM-5/SC-7/SI-4, CrowdStrike agentic-AI guidance: exec approval gates,
//      credential-store access, exfiltration, persistence, defense evasion) decide deny or ask.
//   3. Enforced by default: deny means permissionDecision "deny", ask means "ask". THUMBGATE_ENFORCEMENT=warn
//      demotes the non-catastrophic rules to a warning (logged), the catastrophic tier always denies.
//
// It never runs anything and never touches the network. Every function is synchronous and bounded.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyPatchInput, patchText } = require('./harness-tool-names');
const { parseMcpToolName, classifyMcpTool } = require('../src/mcp-writeguard');
const {
  readJsonFileBounded,
  validatePinsSchema,
  resolveHome,
  resolvePinsFiles,
  loadOverrides,
  findPinnedServerAndTool,
  computeScopeKey,
  extractSessionId,
  formatApproveCommand,
  hasActiveApproval,
} = require('./mcp-mutation-approval');

const MAX_DEPTH = 6;
const MAX_LEN = 200000;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'busybox']);
const INTERPRETERS = new Set(['python', 'python2', 'python3', 'perl', 'ruby', 'node', 'nodejs', 'deno', 'bun', 'php', 'osascript', 'pwsh', 'powershell']);
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'unbuffer', 'caffeinate', 'setsid', 'chronic']);
const DYN = '\u0000DYN\u0000';

// ---------------------------------------------------------------------------------------------------------
// Tokenizer / parser
// ---------------------------------------------------------------------------------------------------------

// Index of the ' that ends the string opened at k, or the end of the text. In bash's $'...' a \' does not end it.
// A $ counts only when nothing before it uses it up: \$ is a plain $, and $$ is the process id.
function quoteEnd(s, k) {
  let from = k;
  while (s[from - 1] === '$') from -= 1;
  let slashes = 0;
  while (s[from - 1 - slashes] === '\\') slashes += 1;
  if ((k - from - (slashes % 2)) % 2 !== 1) { const e = s.indexOf("'", k + 1); return e < 0 ? s.length : e; }
  let e = k + 1;
  while (e < s.length && s[e] !== "'") e += s[e] === '\\' ? 2 : 1;
  return Math.min(e, s.length);
}

function findClosing(s, start, open, close) {
  // s[start] is just after the opening char. Returns index of the matching close, honoring quotes.
  let depth = 1;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (c === '\\') { i += 1; continue; }
    if (c === "'") { const j = quoteEnd(s, i); if (j >= s.length) return -1; i = j; continue; }
    if (c === '"') {
      for (i += 1; i < s.length && s[i] !== '"'; i += 1) if (s[i] === '\\') i += 1;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

// Bash turns a{b,c}d and a{1..3}d into several words before the program sees them, so every check has to read
// those words. The tokenizer marks the unquoted { , } . with these stand-ins; quoted and escaped ones stay literal.
const BRACE_OPEN = '\uE000';
const BRACE_COMMA = '\uE001';
const BRACE_CLOSE = '\uE002';
const BRACE_DOT = '\uE003';
// Put before quoted, escaped or substituted text inside braces: bash makes no range from it.
const BRACE_OPAQUE = '\uE004';
// Put where a quote or backslash sits inside braces: only then is an empty result still a word.
const BRACE_QUOTED = '\uE005';
const BRACE_MARK = { '{': BRACE_OPEN, ',': BRACE_COMMA, '}': BRACE_CLOSE, '.': BRACE_DOT };
const BRACE_LIMIT = 1024; // words one command word may expand to
const BRACE_COMMAND_LIMIT = 4096; // words one command may reach through expansion
const BRACE_WORK_LIMIT = 4000000; // characters read and written expanding braces, for the whole evaluation
function braceLiteral(word) {
  return word.replace(/\uE000/g, '{').replace(/\uE001/g, ',').replace(/\uE002/g, '}').replace(/\uE003/g, '.').replace(/[\uE004\uE005]/g, '');
}
function braceRange(inner) {
  const m = /^(?:([A-Za-z])\.\.([A-Za-z])|([+-]?\d+)\.\.([+-]?\d+))(?:\.\.([+-]?\d+))?$/.exec(inner);
  if (!m) return null;
  const from = m[1] ? m[1].charCodeAt(0) : Number(m[3]);
  const to = m[1] ? m[2].charCodeAt(0) : Number(m[4]);
  // Bash counts further than a JavaScript number is exact: such a range cannot be read here, so a person decides.
  if (![m[3], m[4], m[5]].every((n) => !n || (n.length < 19 && Number.isSafeInteger(Number(n))))) return false;
  const step = Math.abs(Number(m[5] || 1)) || 1;
  const width = !m[1] && (/^[+-]?0\d/.test(m[3] + ' ') || /^[+-]?0\d/.test(m[4] + ' ')) ? Math.max(m[3].length, m[4].length) : 0;
  const size = Math.min(Math.floor(Math.abs(to - from) / step), BRACE_LIMIT) + 1;
  return Array.from({ length: size }, (_, i) => {
    const v = from + (to < from ? -i : i) * step;
    if (m[1]) return String.fromCharCode(v);
    return v < 0 ? '-' + String(-v).padStart(width - 1, '0') : String(v).padStart(width, '0');
  });
}
// The list or range that starts at open, as bash reads it: a } closes it only once a top-level , or .. was seen.
function braceParts(s, open, work) {
  let depth = 0;
  let range = false;
  const cuts = [open];
  let i = open;
  for (; i < s.length && work.left > 0; i += 1, work.left -= 1) {
    if (s[i] === BRACE_OPEN) depth += 1;
    else if (s[i] === BRACE_COMMA && depth === 1) cuts.push(i);
    else if (s[i] === BRACE_DOT && s[i + 1] === BRACE_DOT && depth === 1) range = true;
    else if (s[i] === BRACE_CLOSE) {
      if (depth > 1) { depth -= 1; continue; }
      if (cuts.length === 1 && !range) continue;
      const parts = cuts.length > 1 ? cuts.map((at, k) => s.slice(at + 1, k + 1 < cuts.length ? cuts[k + 1] : i)) : braceRange(s.slice(open + 1, i).replace(/\uE003/g, '.'));
      return parts === false ? { unreadable: true } : parts && { parts, close: i };
    }
  }
  return null;
}
// The words bash makes of a marked word, or null when there are too many to read.
function braceWords(word, work) {
  const done = [];
  const todo = [word];
  while (todo.length) {
    const s = todo.pop();
    let found = null;
    let open = s.indexOf(BRACE_OPEN);
    while (open >= 0 && work.left > 0 && !(found = braceParts(s, open, work))) open = s.indexOf(BRACE_OPEN, open + 1);
    if (found && found.unreadable) return null;
    if (!found) {
      // Bash drops an empty result unless it was quoted.
      const literal = braceLiteral(s);
      if (literal || s.includes(BRACE_QUOTED)) done.push(literal);
    }
    else {
      for (let k = found.parts.length - 1; k >= 0 && work.left > 0; k -= 1) {
        const next = s.slice(0, open) + found.parts[k] + s.slice(found.close + 1);
        work.left -= next.length + 1;
        todo.push(next);
      }
    }
    if (work.left <= 0 || done.length + todo.length > BRACE_LIMIT) return null;
  }
  return done;
}

// Answers whether an unquoted, unescaped brace list starts at s[at]. Each run of plain characters is scanned once,
// however many $name{ it holds, so a long word stays linear.
function plainListIn(s) {
  const run = /[^\s'"\\;&|<>()]*/y;
  let end = -1;
  let closed = false;
  return (at) => {
    if (s[at] !== '{') return false;
    if (at >= end) {
      run.lastIndex = at;
      run.test(s);
      end = run.lastIndex;
      closed = end === s.length || /[\s;&|<>()]/.test(s[end]);
    }
    return closed;
  };
}

// Bash expands braces before variables, so $NAM{E,} reads $NAME and $NAM. True when the list in tail (which starts at
// its marked {) can lengthen the name before it, or cannot be read.
function changesName(tail, work) {
  let depth = 0;
  let closed = false;
  for (let i = 0; i < tail.length && !closed && work.left > 0; i += 1, work.left -= 1) {
    if (tail[i] === BRACE_OPEN) depth += 1;
    else if (tail[i] === BRACE_CLOSE) { depth -= 1; closed = depth === 0; }
  }
  if (!closed) return true;
  if (!tail.includes(BRACE_COMMA) && !tail.includes(BRACE_DOT + BRACE_DOT)) return false;
  const words = braceWords(tail, work);
  return !words || words.some((w) => /^\w/.test(w));
}

// The command as bash will read it, for a second reading beside the one as written: brace lists in loop items and
// declared values become their words, and an unquoted word the command itself shows to be empty is left out.
function bashReading(text) {
  const live = maskInertText(text);
  const work = { left: BRACE_WORK_LIMIT };
  const edits = [];
  const plain = (start, end) => live.slice(start, end) === text.slice(start, end);
  const wordsOf = (item) => {
    const value = item.replace(/(?:\$\{HOME\}|\$HOME)(?=$|\/)/g, '~');
    if (!value.includes('{') || !/^[A-Za-z0-9_@%+=:,./~{}-]+$/.test(value)) return null;
    const words = braceWords(value.replace(/[{},.]/g, (c) => BRACE_MARK[c]), work);
    return words && words.length && !(words.length === 1 && words[0] === value) ? words : null;
  };
  const eachWord = (start, end, visit) => {
    const re = /[^\s;&|()<>]+/g;
    const part = live.slice(start, end);
    let m;
    while ((m = re.exec(part))) if (plain(start + m.index, start + m.index + m[0].length)) visit(m[0], start + m.index);
  };
  let m;
  const loops = /(?<![^\s;&|({])for[ \t]+[A-Za-z_]\w*[ \t]+in[ \t]+([^;\n&|]*)/g;
  while ((m = loops.exec(live))) {
    eachWord(loops.lastIndex - m[1].length, loops.lastIndex, (item, at) => {
      const words = wordsOf(item);
      if (words) edits.push([at, at + item.length, words.join(' ')]);
    });
  }
  const declared = /(?<![^\s;&|({])(export|local|readonly)(?![\w-])([^;\n&|()<>]*)/g;
  while ((m = declared.exec(live))) {
    const first = m[1] === 'readonly';
    const start = declared.lastIndex - m[2].length;
    if (/\$(?!\{HOME\}|HOME(?![A-Za-z0-9_]))/.test(text.slice(start, declared.lastIndex))) continue;
    eachWord(declared.lastIndex - m[2].length, declared.lastIndex, (arg, at) => {
      const a = /^([A-Za-z_]\w*=)(.*)$/.exec(arg);
      // The whole assignment is expanded, so an empty alternative stays an (empty) assignment.
      const words = a && wordsOf(arg);
      if (!words) return;
      const [, name, value] = /^([A-Za-z_]\w*=)(.*)$/.exec(first ? words[0] : words[words.length - 1]);
      // The reader takes a value of ~ for the home directory, so a literal one is left as written.
      if (value.startsWith('~') && !/^(?:~|\$)/.test(a[2])) return;
      edits.push([at, at + arg.length, name + value]);
    });
  }
  // A variable is left out only where its empty value is certain: every assignment to it is an empty command of its
  // own, before the use, and nothing in the command can change it out of sight or skip the assignment.
  const empty = new Map(); // name -> where it was first emptied, or -1 when its value is not certain
  const note = (name, at) => empty.set(name, at < 0 || empty.get(name) < 0 ? -1 : empty.get(name) ?? at);
  const assigns = /(?<![\w$])([A-Za-z_]\w*)(\+?)=/g;
  const emptyValue = /(?:''|"")?[ \t]*(?=$|[;\n]|&&)/y;
  while ((m = assigns.exec(live))) {
    emptyValue.lastIndex = assigns.lastIndex;
    const ownCommand = /(?:^|;|(?<![&|\\]\s*)\n)[ \t]*(?:export[ \t]+)?$/.test(live.slice(Math.max(0, m.index - 200), m.index));
    note(m[1], !m[2] && ownCommand && emptyValue.test(text) ? m.index : -1);
  }
  const otherwise = /(?<![\w$-])(?:for|read(?:[ \t]+-\w+)*)((?:[ \t]+[A-Za-z_]\w*)+)|(?<![\w-])-v[ \t]+([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*):?=/g;
  while ((m = otherwise.exec(live))) for (const name of (m[1] || m[2] || m[3]).trim().split(/[ \t]+/)) note(name, -1);
  const nested = /[(`{]/.test(live.replace(/\$\([ \t]*(?:(?:echo|true|:)[ \t]*)?\)|`[ \t]*(?:(?:echo|true|:)[ \t]*)?`|\$\{\w+\}/g, ''));
  const unsure = nested || /(?<![\w$./-])(?:eval|source|trap|if|case|while|until|select|function|coproc)(?![\w-])|(?<![^\s;&|(])\.[ \t]|[\w-][ \t]*\([ \t]*\)/.test(live);
  // echo, true and : print nothing only while the command has not redefined them.
  const redefined = /(?<![\w-])(?:echo|true|:)[ \t]*\([ \t]*\)|(?<![\w-])(?:function|alias)[ \t]+(?:echo|true|:)(?![\w-])/.test(live);
  // After an eval or a sourced script, what echo does is not known either.
  const hidden = live.search(/(?<![\w$./-])(?:eval|source)(?![\w-])|(?<![^\s;&|(])\.[ \t]/);
  const vanishing = /(?<![^\s;&|(])(?:\$\([ \t]*(?:(echo|true|:)[ \t]*)?\)|`[ \t]*(?:(echo|true|:)[ \t]*)?`|\$([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\})(?=$|[\s;&|)<>])/g;
  while ((m = vanishing.exec(live))) {
    const name = m[3] || m[4];
    const gone = name ? !unsure && empty.get(name) >= 0 && empty.get(name) < m.index : !((m[1] || m[2]) && (redefined || (hidden >= 0 && hidden < m.index)));
    if (gone) edits.push([m.index, vanishing.lastIndex, '']);
  }
  if (!edits.length) return text;
  edits.sort((a, b) => a[0] - b[0]);
  let out = '';
  let from = 0;
  for (const [start, end, value] of edits) {
    if (start < from) continue;
    out += text.slice(from, start) + value;
    from = end;
  }
  return out + text.slice(from);
}

// The second reading runs on its own context, after everything else, so it can only add findings.
function analyzeBashReading(command, ctx) {
  try {
    const written = String(command || '').slice(0, MAX_LEN);
    const read = bashReading(written);
    if (read === written) return;
    const sub = newCtx({ cwd: ctx.cwd, home: ctx.home });
    sub.env = ctx.env;
    sub.rawCommand = ctx.rawCommand;
    analyzeShell(read, sub);
    for (const f of sub.findings) ctx.findings.push({ ...f, second: true });
  } catch {
    add(ctx, 'ask', 'tg-sec-parse-error', 'A rewritten form of this command could not be checked. Human approval required.', { tier: 'catastrophic', keepOnBypass: true });
  }
}

/**
 * Parse a shell string into a list of pipelines. Each pipeline is a list of commands:
 * { words: string[], dyn: boolean[], redirects: [{op, target}], heredoc: string|null, herestring: string|null }
 * Nested scripts (subshells, $(...), backticks) are returned in "nested".
 */
function parseShell(input, ctx) {
  // The stand-ins are private-use characters; one typed into a command must not read as a brace.
  const s = String(input || '').replace(/[\uE000-\uE005]/g, '\uFFFD');
  const braceWork = ctx.braceWork || (ctx.braceWork = { left: BRACE_WORK_LIMIT });
  const pipelines = [];
  const nested = [];
  let pipeline = [];
  let cmd = newCmd();
  let word = null;
  let wordDyn = false;
  let wordQuoted = false;
  let wordVars = [];
  let wordBrace = false;
  let nameBrace = -1; // where a brace list starts that is written right against a $name
  const nameWork = ctx.nameWork;
  let plainList; // made on the first $name{
  const pendingHeredocs = [];
  let redirectOp = null;

  function newCmd() { return { leading: true, words: [], dyn: [], quoted: [], wordVars: [], redirects: [], heredoc: null, herestring: null, herestringNext: false }; }
  function endsQuotedWord(i) {
    // A redirection ends the word, while a process substitution appends to it.
    return i === s.length || /[\s,|;&]/.test(s[i]) || (/[<>]/.test(s[i]) && s[i + 1] !== '(');
  }
  function pushWord() {
    if (word === null) return;
    // Bash leaves leading assignments and here-strings unexpanded. A redirect target is expanded, and works only
    // when it comes to one word. CMD bodies have no brace expansion.
    const named = /^[A-Za-z_]\w*\+?=/.test(word);
    const assignment = !redirectOp && named && cmd.leading;
    if (!redirectOp && !named && !cmd.herestringNext) cmd.leading = false;
    const wanted = !cmd.herestringNext && !assignment && !ctx.cmdBody && !ctx.noBrace && word.includes(BRACE_OPEN) && word.includes(BRACE_CLOSE);
    let expanded = wanted ? braceWords(word, braceWork) : null;
    if (expanded && cmd.words.length + expanded.length > BRACE_COMMAND_LIMIT) expanded = null;
    if (wanted && !expanded) cmd.braceOverflow = true;
    if (nameBrace >= 0 && !assignment && !cmd.herestringNext && changesName(word.slice(nameBrace), nameWork)) cmd.braceName = true;
    word = braceLiteral(word);
    if (redirectOp && expanded && expanded.filter(Boolean).length === 1) word = expanded.find(Boolean);
    if (redirectOp) {
      cmd.redirects.push({ op: redirectOp, target: word, dyn: wordDyn });
      redirectOp = null;
    } else if (cmd.herestringNext) {
      cmd.herestring = word; cmd.herestringNext = false;
    } else {
      for (const w of expanded || [word]) { cmd.words.push(w); cmd.dyn.push(wordDyn); cmd.quoted.push(wordQuoted); cmd.wordVars.push(wordVars); }
    }
    word = null; wordDyn = false; wordQuoted = false; wordVars = []; wordBrace = false; nameBrace = -1;
  }
  function endCmd() {
    pushWord();
    if (cmd.words.length || cmd.redirects.length) pipeline.push(cmd);
    cmd = newCmd();
  }
  function endPipeline() {
    endCmd();
    if (pipeline.length) pipelines.push(pipeline);
    pipeline = [];
  }
  function append(text, dyn, typed) {
    // A flag, not a search of the word, so a long quoted word stays linear.
    const opaque = !typed && wordBrace ? BRACE_OPAQUE : '';
    if (typed && text === BRACE_OPEN) wordBrace = true;
    word = (word || '') + opaque + text; if (dyn) wordDyn = true;
  }

  function expandVar(name) {
    wordVars.push(name);
    if (name === 'HOME') return { v: '~', dyn: false };
    if (Object.prototype.hasOwnProperty.call(ctx.vars, name)) return { v: ctx.vars[name], dyn: false };
    if (name === 'PWD') return { v: '.', dyn: false };
    if (name === 'USER' || name === 'LOGNAME') return { v: 'user', dyn: false };
    return { v: DYN, dyn: true };
  }
  function collectSubstitutionVars(inner) {
    let inSingle = false;
    let inDouble = false;
    for (let k = 0; k < inner.length; k += 1) {
      const ch = inner[k];
      if (ch === '\\' && !inSingle) { k += 1; continue; }
      if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
      if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
      if (ch === '$' && !inSingle) {
        if (inner[k + 1] === '{') {
          const end = inner.indexOf('}', k + 2);
          const body = end < 0 ? inner.slice(k + 2) : inner.slice(k + 2, end);
          const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(body);
          if (m) wordVars.push(m[1]);
          k = end < 0 ? inner.length : end;
        } else {
          const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(inner.slice(k + 1));
          if (m) { wordVars.push(m[0]); k += m[0].length; }
        }
      }
    }
  }
  function substitution(inner) {
    nested.push(inner);
    // Remember which command runs it, so it is checked in that command's directory (see analyzeShell).
    (cmd.subs || (cmd.subs = [])).push(inner);
    collectSubstitutionVars(inner);
    const folded = foldEcho(inner, { ...ctx, noBrace: false }); // bash expands braces inside $(...)
    return folded === null ? { v: DYN, dyn: true } : { v: folded, dyn: false };
  }
  // Returns new index after a $-expansion starting at s[i] === '$'.
  function dollar(i, inDouble) {
    const n = s[i + 1];
    if (n === '(' && s[i + 2] === '(') { // arithmetic, unless it is $( (subshell) ... ) with commands inside
      const close = findClosing(s, i + 2, '(', ')');
      const body = close < 0 ? s.slice(i + 2) : s.slice(i + 2, close);
      if (!/[;'"]/.test(body)) { const j = s.indexOf('))', i + 3); append(DYN, true); return j < 0 ? s.length : j + 2; }
      const r = substitution(body); append(r.v, r.dyn); return close < 0 ? s.length : close + 1;
    }
    if (n === '(') {
      const j = findClosing(s, i + 2, '(', ')');
      const inner = j < 0 ? s.slice(i + 2) : s.slice(i + 2, j);
      const r = substitution(inner); append(r.v, r.dyn); return j < 0 ? s.length : j + 1;
    }
    if (n === '{') {
      const j = s.indexOf('}', i + 2);
      const body = j < 0 ? s.slice(i + 2) : s.slice(i + 2, j);
      // Same as /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(body) (in JS the $ anchor matches only at the very end), split
      // into two linear steps so a newline in the body cannot cause quadratic backtracking between the two groups.
      const vm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body);
      const m = vm && !/[\n\r\u2028\u2029]/.test(body) ? [vm[0], vm[0], body.slice(vm[0].length)] : null;
      if (m && !m[2]) { const r = expandVar(m[1]); append(r.v, r.dyn); } else if (m && /^:?-/.test(m[2])) {
        const r = expandVar(m[1]); if (r.dyn) append(m[2].replace(/^:?-/, ''), false); else append(r.v, false);
      } else { if (m) wordVars.push(m[1]); append(DYN, true); }
      return j < 0 ? s.length : j + 1;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i + 1));
    if (m) {
      const r = expandVar(m[0]); append(r.v, r.dyn);
      if (!inDouble && nameBrace < 0 && !ctx.noBrace && !ctx.cmdBody && (plainList || (plainList = plainListIn(s)))(i + 1 + m[0].length)) nameBrace = (word || '').length;
      return i + 1 + m[0].length;
    }
    if (n && /[0-9@*#?$!-]/.test(n)) { append(DYN, true); return i + 2; }
    if (n === "'" && !inDouble) { // $'...' ANSI-C quoting
      const j = quoteEnd(s, i + 1);
      const body = s.slice(i + 2, j);
      append(body.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, '$1'), false);
      return Math.min(s.length, j + 1);
    }
    append('$', false); return i + 1;
  }

  let i = 0;
  while (i < s.length) {
    keepReading(ctx);
    const c = s[i];
    if (c === '\n') {
      endPipeline();
      // heredoc bodies start on the next line
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift();
        const lines = [];
        let k = i + 1;
        let closed = false;
        while (k <= s.length) {
          const e = s.indexOf('\n', k);
          const line = s.slice(k, e < 0 ? s.length : e);
          k = e < 0 ? s.length + 1 : e + 1;
          const cmpLine = h.strip ? line.replace(/^\t+/, '') : line;
          if (cmpLine.trim() === h.delim) { closed = true; break; }
          lines.push(line);
        }
        h.cmd.heredoc = lines.join('\n');
        i = (closed ? k : s.length) - 1;
      }
      i += 1; continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { pushWord(); i += 1; continue; }
    if (c === '#' && word === null && !ctx.cmdBody) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
    if ((c === '\\' && s[i + 1] !== '\n') || c === "'" || c === '"' || (c === '$' && (s[i + 1] === "'" || s[i + 1] === '"'))) {
      if (wordBrace) word += BRACE_QUOTED;
    }
    if (c === '\\') {
      if (s[i + 1] === '\n') { i += 2; continue; }
      append(s[i + 1] || '', false); i += 2; continue;
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      wordQuoted = word === null && j >= 0 && endsQuotedWord(j + 1);
      append(j < 0 ? s.slice(i + 1) : s.slice(i + 1, j), false);
      if (word === null) word = '';
      i = j < 0 ? s.length : j + 1; continue;
    }
    if (c === '"') {
      const startsWord = word === null;
      if (word === null) word = '';
      i += 1;
      while (i < s.length && s[i] !== '"') {
        const d = s[i];
        if (d === '\\' && /[$\x60"\\\n]/.test(s[i + 1] || '')) { append(s[i + 1], false); i += 2; continue; }
        if (d === '$') { i = dollar(i, true); continue; }
        if (d === '\x60') {
          const j = s.indexOf('\x60', i + 1);
          const r = substitution(j < 0 ? s.slice(i + 1) : s.slice(i + 1, j)); append(r.v, r.dyn);
          i = j < 0 ? s.length : j + 1; continue;
        }
        append(d, false); i += 1;
      }
      wordQuoted = startsWord && i < s.length && endsQuotedWord(i + 1);
      append('', false);
      i += 1; continue;
    }
    if (c === '$') { i = dollar(i, false); continue; }
    if (c === '\x60') {
      const j = s.indexOf('\x60', i + 1);
      const r = substitution(j < 0 ? s.slice(i + 1) : s.slice(i + 1, j)); append(r.v, r.dyn);
      i = j < 0 ? s.length : j + 1; continue;
    }
    if (c === '(' && word === null && cmd.words.length === 0) {
      const j = findClosing(s, i + 1, '(', ')');
      nested.push(j < 0 ? s.slice(i + 1) : s.slice(i + 1, j));
      i = j < 0 ? s.length : j + 1;
      // a subshell's output can still be piped: keep a placeholder command
      cmd.words.push('(subshell)'); cmd.dyn.push(false); cmd.quoted.push(false); cmd.subshell = nested[nested.length - 1];
      continue;
    }
    if ((c === '<' || c === '>') && s[i + 1] === '(') { // process substitution
      const j = findClosing(s, i + 2, '(', ')');
      const inner = j < 0 ? s.slice(i + 2) : s.slice(i + 2, j);
      nested.push(inner);
      append('/dev/fd/' + (c === '<' ? 'in' : 'out'), true);
      cmd.procSubst = (cmd.procSubst || []).concat([{ dir: c, inner }]);
      i = j < 0 ? s.length : j + 1; continue;
    }
    if (c === '<' && s.startsWith('<<<', i)) { pushWord(); cmd.herestringNext = true; i += 3; continue; }
    if (c === '<' && s[i + 1] === '<') {
      pushWord();
      let k = i + 2; let strip = false;
      if (s[k] === '-') { strip = true; k += 1; }
      while (s[k] === ' ') k += 1;
      const m = /^(['"]?)([A-Za-z0-9_.-]+)\1/.exec(s.slice(k));
      if (m) { pendingHeredocs.push({ delim: m[2], strip, cmd }); i = k + m[0].length; } else i = k;
      continue;
    }
    if (c === '>' || c === '<' || (c === '&' && s[i + 1] === '>')) {
      if (word !== null && /^[0-9]+$/.test(word)) { word = null; wordDyn = false; wordQuoted = false; } else pushWord();
      let k = i; let op = '';
      while (k < s.length && /[<>&|]/.test(s[k]) && op.length < 3) { op += s[k]; k += 1; }
      if (/&$/.test(op) && /[0-9-]/.test(s[k] || '')) { // 2>&1, >&2
        while (/[0-9-]/.test(s[k] || '')) k += 1; i = k; continue;
      }
      while (s[k] === ' ') k += 1;
      redirectOp = op.replace(/&/g, '');
      i = k; continue;
    }
    if (c === '|' && s[i + 1] === '|') { cmd.onFailure = true; endPipeline(); i += 2; continue; }
    if (c === '&' && s[i + 1] === '&') { cmd.onSuccess = true; endPipeline(); i += 2; continue; }
    if (c === '|') { endCmd(); i += s[i + 1] === '&' ? 2 : 1; continue; }
    if ((c === ';' && !ctx.cmdBody) || c === '&') {
      if (c === '&' && !ctx.cmdBody) cmd.background = true;
      endPipeline(); i += 1; continue;
    }
    if ((c === '{' || c === '}') && word === null && (s[i + 1] === ' ' || s[i + 1] === undefined || s[i + 1] === '\n' || c === '}')) { i += 1; continue; }
    append(BRACE_MARK[c] || c, false, true); i += 1;
  }
  endPipeline();
  return { pipelines, nested };
}

// printf FORMAT ARGS as the shell prints it: %s/%b take the next argument, backslash escapes (\xHH, \NNN, \n)
// are decoded. printf %s 'rm -rf ~' and printf '\x72\x6d ...' both render to the command they hide.
function decodeEscapes(text) {
  return String(text).replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|[nrt\\'"aefv])/g, (all, e) => {
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"', a: '', e: '', f: '', v: '' }[e];
  });
}

// printf %q: bash backslash-escapes every character that is not safe in a bare word, so the result is one word.
function shellQuote(v) {
  if (v === '') return "''";
  return String(v).replace(/[^A-Za-z0-9_@%+=:,.\/-]/g, (c) => (c === '\n' ? "$'\\n'" : '\\' + c));
}

// One printf conversion as bash renders it: precision truncates %s/%b/%q (printf '%.0s' x prints nothing), numeric
// conversions print a number, %c one character. Width only pads with spaces, which cannot add a command.
function printfConvert(sp, v) {
  // Flags, then a width that starts 1-9: the two parts cannot match the same zeros, so this stays linear.
  const m = /^%([-+ #0]*)([1-9]\d*)?(?:\.(\d*))?([sbdiqcxXuo])$/.exec(sp);
  if (!m) return '';
  const flags = m[1];
  const prec = m[3] === undefined ? null : Number(m[3] || 0);
  const conv = m[4];
  let body;
  const cut = (t) => (prec === null ? t : t.slice(0, prec));
  if (conv === 's') body = cut(v);
  else if (conv === 'b') body = cut(decodeEscapes(v));
  else if (conv === 'q') body = shellQuote(cut(v));
  else if (conv === 'c') body = v.charAt(0);
  else {
    const n = parseInt(v, /^0x/i.test(v) ? 16 : 10);
    const num = Number.isFinite(n) ? n : 0;
    let digits = conv === 'x' ? Math.abs(num).toString(16) : conv === 'X' ? Math.abs(num).toString(16).toUpperCase() : conv === 'o' ? Math.abs(num).toString(8) : String(Math.abs(num));
    // Integer precision is a minimum digit count, and zero with precision 0 prints no digits ('%.0d' of 0 is empty).
    // Zero padding beyond 4096 digits is not built (it would allocate or throw); it only adds zeros, never a command.
    if (prec !== null) digits = num === 0 && prec === 0 ? '' : prec <= 4096 ? digits.padStart(prec, '0') : digits;
    body = (num < 0 ? '-' : '') + digits;
  }
  // Field width pads with spaces, and spaces split shell words ('rm -rf /tmp%10s' /etc deletes two paths). A width past
  // the output budget is capped just over it, which makes renderPrintf return unresolved instead of allocating.
  const width = m[2] ? Math.min(Number(m[2]), MAX_LEN + 1) : 0;
  if (body.length >= width) return body;
  // The 0 flag pads numbers with zeros, except when a precision is given (then bash pads with spaces).
  const pad = (flags.includes('0') && !flags.includes('-') && !/[sbqc]/.test(conv) && prec === null ? '0' : ' ').repeat(width - body.length);
  return flags.includes('-') ? body + pad : pad + body;
}

function renderPrintf(words) {
  const args = words.slice();
  // printf -v var ...: the output goes into the variable, and nothing reaches stdout.
  if (args[0] === '-v') return '';
  if (args[0] === '--') args.shift();
  if (!args.length) return '';
  const format = args.shift();
  const spec = /%(%|[-+ #0-9.]*[sbdiqcxXuo])/g;
  const consumes = (format.match(spec) || []).some((x) => x !== '%%');
  // Escapes are decoded in the format text and in %b arguments only; a %s argument is printed verbatim, so
  // printf '%s' 'echo hi\nrm -rf ~' | sh runs one echo, not a second command.
  const parts = format.split(/(%(?:%|[-+ #0-9.]*[sbdiqcxXuo]))/);
  // A % that is not a conversion we render (%*s dynamic width, %e, %n, ...): the output is unresolved.
  if (parts.some((x, i) => i % 2 === 0 && x.includes('%'))) return null;
  let k = 0;
  let out = '';
  // Like bash, the format is reused until every argument is consumed: printf %s 'echo ok;' 'rm -rf ~' prints both.
  do {
    for (let p = 0; p < parts.length; p += 1) {
      let piece;
      if (p % 2 === 0) piece = decodeEscapes(parts[p]);
      else if (parts[p] === '%%') piece = '%';
      else {
        const v = k < args.length ? args[k] : '';
        k += 1;
        piece = printfConvert(parts[p], v);
      }
      // Budget checked per fragment, so no intermediate string grows past MAX_LEN.
      if (out.length + piece.length > MAX_LEN) return null;
      out += piece;
    }
  } while (consumes && k < args.length && out.length < MAX_LEN);
  // Output too large to check completely: unresolved (null), never a safe-looking prefix.
  if (out.length > MAX_LEN || (consumes && k < args.length)) return null;
  const rendered = out;
  // A format with no conversions prints itself once; bash ignores the extra arguments.
  return rendered;
}

// The words whose escapes the command decodes: for printf the format, plus every argument if a %b is present
// (a %s argument is printed as is); for echo, all of them (sh's echo decodes without -e).
function decodedText(argv) {
  if (argv[0] !== 'printf') return argv.slice(1);
  const args = argv.slice(1);
  if (args[0] === '-v') return [];
  if (args[0] === '--') args.shift();
  const format = args[0] || '';
  return /%[-+ #0-9.]*b/.test(format) ? args : [format];
}

function echoOrPrintfText(argv) {
  if (argv[0] === 'printf') return renderPrintf(argv.slice(1));
  const words = argv.slice(1);
  const flags = [];
  while (words.length && /^-[neE]+$/.test(words[0])) flags.push(words.shift());
  const text = words.join(' ');
  return flags.some((f) => f.includes('e')) ? decodeEscapes(text) : text;
}

// $(echo git) / $(printf git): fold a literal echo so the command name is visible.
function foldEcho(inner, ctx) {
  if (ctx.depth >= MAX_DEPTH) return null;
  const sub = parseShell(inner, { ...ctx, depth: ctx.depth + 1, vars: { ...ctx.vars } });
  if (sub.pipelines.length !== 1 || sub.pipelines[0].length !== 1) return null;
  const c = sub.pipelines[0][0];
  if (!c.words.length || c.dyn.some(Boolean)) return null;
  if (c.words[0] !== 'echo' && c.words[0] !== 'printf') return null;
  return echoOrPrintfText(c.words);
}

// ---------------------------------------------------------------------------------------------------------
// Normalization of simple commands
// ---------------------------------------------------------------------------------------------------------

function baseName(w) {
  const s = String(w || '');
  if (s.includes('/') && !s.startsWith('~') && !s.startsWith('.')) return s.slice(s.lastIndexOf('/') + 1);
  if (/^\.\.?\//.test(s) && s.includes('/')) return s;
  return s;
}

function splitFlags(words) {
  const out = [];
  for (const w of words) {
    if (/^-[A-Za-z]{2,}$/.test(w)) for (const ch of w.slice(1)) out.push('-' + ch);
    else out.push(w);
  }
  return out;
}

function cmdNeedsReview(words) {
  const start = words.findIndex((arg, i) => i > 0 && /^\/[ck]$/i.test(arg));
  if (start < 0) return false;
  const body = words.slice(start + 1).join(' ');
  // The nested parser follows POSIX quoting and comments. Require review for compound CMD input.
  return /%[^%\r\n]+%|![^!\r\n]+!/.test(body)
    || /[&|<>]/.test(body);
}

/** Strip assignments and wrapper programs. Returns { argv, dyn, env, elevated } or null for assignment-only. */
function normalizeSimple(cmd, ctx) {
  let words = cmd.words.slice();
  let dyn = cmd.dyn.slice();
  let quoted = cmd.quoted?.slice() || [];
  let wordVars = cmd.wordVars?.slice() || [];
  function shiftWord() {
    dyn.shift();
    quoted.shift();
    wordVars.shift();
    return words.shift();
  }
  const env = {};
  let elevated = false;
  let xargs = false;
  let dynamicCmd = false;
  const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
  while (words.length && assign.test(words[0])) {
    const m = assign.exec(words[0]);
    env[m[1]] = dyn[0] ? DYN : m[2];
    shiftWord();
  }
  if (!words.length) {
    for (const [k, v] of Object.entries(env)) ctx.vars[k] = v;
    return null;
  }
  // alias expansion (alias defined earlier in the same command)
  for (let guard = 0; guard < 4 && Object.prototype.hasOwnProperty.call(ctx.aliases, words[0]); guard += 1) {
    const exp = ctx.aliases[words[0]];
    const sub = parseShell(exp, { ...ctx, depth: ctx.depth + 1 });
    const first = sub.pipelines[0] && sub.pipelines[0][0];
    if (!first) break;
    quoted = first.quoted.concat(quoted.slice(1));
    wordVars = (first.wordVars || []).concat(wordVars.slice(1));
    words = first.words.concat(words.slice(1));
    dyn = first.dyn.concat(dyn.slice(1));
  }
  // alias x='alias foo=rm'; x: running x defines foo for the commands after it.
  if (words[0] === 'alias') for (const w of words.slice(1)) { const m = /^([^=]+)=(.*)$/s.exec(w); if (m) ctx.aliases[m[1]] = m[2]; }
  // Each pass reads at least one word. A chain longer than this is not read to its end, so a person has to approve it.
  for (let guard = 0; words.length; guard += 1) {
    if (guard >= 64) { add(ctx, 'ask', 'shell-nesting-too-deep', 'The command stacks more prefixes than ThumbGate reads, so it needs a person to approve it.', { tier: 'catastrophic' }); break; }
    const w0 = baseName(words[0]);
    if (w0 === 'sudo' || w0 === 'doas' || w0 === 'run0' || w0 === 'pkexec') {
      elevated = true; shiftWord();
      while (words.length && /^-/.test(words[0])) {
        const f = shiftWord();
        if (/^-[ugCDhpRrT]$/.test(f) || /^--(user|group|chdir|prompt|host)$/.test(f)) { shiftWord(); }
        if (f === '-i' || f === '-s' || f === '--login' || f === '--shell') { ctx.sudoShell = true; }
      }
      if (!words.length && ctx.sudoShell) return { argv: ['sudo-shell'], dyn: [false], env, elevated, raw: cmd };
      continue;
    }
    if (w0 === 'env') {
      shiftWord();
      while (words.length && (/^-/.test(words[0]) || assign.test(words[0]))) {
        const f = shiftWord();
        const m = assign.exec(f);
        if (m) env[m[1]] = m[2];
        if (/^-(u|C|S)$/.test(f)) { shiftWord(); }
      }
      continue;
    }
    if (WRAPPERS.has(w0)) {
      shiftWord();
      while (words.length && /^-/.test(words[0])) {
        const f = shiftWord();
        if (/^-(n|c|p|o|e|i)$/.test(f) && w0 !== 'command' && w0 !== 'exec') { shiftWord(); }
      }
      continue;
    }
    if (w0 === 'timeout' || w0 === 'gtimeout') {
      shiftWord();
      while (words.length && /^-/.test(words[0])) { const f = shiftWord(); if (/^-(s|k)$/.test(f)) { shiftWord(); } }
      shiftWord(); // duration
      continue;
    }
    const win = w0.toLowerCase().replace(/\.exe$/, '');
    if (win === 'cmd') {
      if (cmdNeedsReview(words)) dynamicCmd = true;
      let i = 1;
      while (/^\/(?:[adqsu]|[efv]:(?:on|off))$/i.test(words[i])) i += 1;
      if (!/^\/[ck]$/i.test(words[i]) || words.length <= i + 1) break;
      // Canonicalize the switches for both consumers of a single CMD script.
      for (const fields of [words, dyn, quoted, wordVars]) fields.splice(1, i - 1);
      if (words.length === 3 && /\s/.test(words[2])) break;
      shiftWord(); shiftWord();
      while (words.length && /^\/[a-z]$/i.test(words[0])) shiftWord();
      continue;
    }
    if (win === 'wsl' && words.length > 1) {
      shiftWord();
      while (words.length && /^-/.test(words[0])) {
        const f = shiftWord();
        if (/^(-d|--distribution|-u|--user|--cd)$/.test(f)) { shiftWord(); }
      }
      continue;
    }
    if (w0 === 'xargs') {
      shiftWord();
      while (words.length && /^-/.test(words[0])) { const f = shiftWord(); if (/^-(I|n|P|L|d|E|s|a)$/.test(f)) { shiftWord(); } }
      if (!words.length) return null;
      xargs = true;
      continue;
    }
    break;
  }
  // export NAME and declare -x NAME put a variable in the environment of later commands; set -a does it for all.
  // Read after the wrappers are gone (builtin export, command set -a); env export also counts, which only asks more.
  if (ctx.exported) {
    if (words[0] === 'export' || (/^(declare|typeset)$/.test(words[0]) && words.some((w) => /^-[a-zA-Z]*x/.test(w)))) {
      for (let i = 1; i < words.length; i += 1) {
        const m = /^([A-Za-z_]\w*)(=?)(.*)$/s.exec(words[i]);
        if (!m) continue;
        ctx.exported[m[1]] = true;
        // declare -x NAME=value is not folded up front: a literal value is kept, anything else is unknown.
        if (m[2] && ctx.vars[m[1]] === undefined) ctx.vars[m[1]] = dyn[i] ? DYN : m[3];
      }
    }
    if (words[0] === 'set' && words.some((w, i) => /^-[a-zA-Z]*a/.test(w) || (w === '-o' && words[i + 1] === 'allexport'))) ctx.exported['*'] = true;
  }
  if (!words.length) return null;
  const argv = [baseName(words[0])].concat(words.slice(1));
  return { argv, dyn, env, elevated, xargs, dynamicCmd, raw: cmd, quoted, wordVars };
}

// ---------------------------------------------------------------------------------------------------------
// Analysis: walk every simple command, recursing into nested scripts
// ---------------------------------------------------------------------------------------------------------

function newCtx(opts = {}) {
  return { depth: 0, vars: {}, aliases: {}, exported: {}, varAlts: {}, aliasAlts: {}, findings: [], cwd: opts.cwd || process.cwd(), home: opts.home || os.homedir(), seen: 0, braceWork: { left: BRACE_WORK_LIMIT }, nameWork: { left: BRACE_WORK_LIMIT }, budget: { n: 0 }, flatBudget: { n: 0 }, flatWork: { n: 0, ms: 0, until: 0, stopped: false }, flattened: new Map() };
}

// A function body or alias value is checked before it runs (if it ever does). It gets its own copy of the variable
// and alias maps so a definition that is never called cannot rewrite the enclosing script's state; a variable the
// body assigns becomes unresolved outside it, since a call could change it. With dirs false a cd in the body is
// left for the call to apply (an alias moves the shell when it runs, not when it is defined).
function analyzeSpeculative(text, ctx, dirs = true) {
  const sub = { ...ctx, depth: ctx.depth + 1, findings: ctx.findings, vars: { ...ctx.vars }, aliases: { ...ctx.aliases } };
  // An alias body exports only when called (it is read again then); a function body keeps sharing, as it is not.
  if (!dirs) sub.exported = { ...ctx.exported };
  analyzeShell(text, sub);
  if (!dirs) sub.shellDirs = ctx.shellDirs;
  keepPossible(sub, ctx);
}

// Code that may or may not have run in this shell: a variable it changed is unknown afterwards,
// and a directory it entered joins the possible directories (never replacing them).
// With aliases set, an alias it defined is kept too: the words as written are still checked beside it.
// Each known value is kept as a possibility (varAlts, aliasAlts), so a nested script is checked with every one.
function keepPossible(sub, ctx, aliases = false) {
  const known = (v) => typeof v === 'string' && !v.includes(DYN);
  // Past sixteen possibilities the first and the newest are kept, and a person approves the command, also in warn mode.
  const cap = (list) => {
    if (list.length <= 16) return list;
    add(ctx, 'ask', 'shell-too-many-possibilities', 'A name in this command could hold more values than ThumbGate tracks, so a person has to approve it.', { tier: 'catastrophic' });
    return [list[0], ...list.slice(-15)];
  };
  for (const k of Object.keys(sub.vars)) {
    if (sub.vars[k] === ctx.vars[k]) continue;
    const alts = (ctx.varAlts && ctx.varAlts[k]) || [];
    const vals = cap([...new Set([...alts, ctx.vars[k], sub.vars[k]].filter(known))]);
    if (vals.length) (ctx.varAlts || (ctx.varAlts = {}))[k] = vals;
    ctx.vars[k] = DYN;
  }
  if (aliases) {
    for (const k of Object.keys(sub.aliases)) {
      if (sub.aliases[k] === ctx.aliases[k]) continue;
      // Without lastpipe the old definition stays: both are checked where the alias is used.
      if (ctx.aliases[k] !== undefined) (ctx.aliasAlts || (ctx.aliasAlts = {}))[k] = cap([...new Set([...(ctx.aliasAlts[k] || []), ctx.aliases[k]])]);
      ctx.aliases[k] = sub.aliases[k];
    }
  }
  if (sub.shellDirs !== ctx.shellDirs) ctx.shellDirs = mergeDirectories(sub.shellDirs || [ctx.cwd], ctx.shellDirs || [ctx.cwd]);
}

// A child shell (bash -c, a pipe into sh, $(...)) gets copies of the variables and aliases: what it defines or
// changes never reaches the parent. eval runs in the same shell and keeps sharing the parent context.
function childCtx(ctx) {
  return { ...ctx, cmdBody: false, depth: ctx.depth + 1, findings: ctx.findings, vars: { ...ctx.vars }, aliases: { ...ctx.aliases }, exported: { ...ctx.exported } };
}

// Bound the possible directories across repeated conditionals. An unknown
// directory makes an absolute worktree selection require review.
function mergeDirectories(left, right) {
  const dirs = new Set([...left, ...right]);
  return dirs.size > 16 || dirs.has(null) ? [null] : [...dirs];
}

// What was not expanded was not read: catastrophic tier, so warn mode still stops for a person.
function reportBraceOverflow(raw, ctx) {
  if (raw.braceName) add(ctx, 'ask', 'tg-sec-parse-error', 'A brace list changes which variable bash reads. Human approval required.', { tier: 'catastrophic', keepOnBypass: true });
  if (raw.braceOverflow) add(ctx, 'ask', 'tg-sec-parse-error', 'A brace expansion makes more words than can be checked. Human approval required.', { tier: 'catastrophic', keepOnBypass: true });
}

function analyzeShell(command, ctx) {
  if (ctx.depth > MAX_DEPTH) { add(ctx, 'ask', 'shell-nesting-too-deep', 'The command nests shells more deeply than ThumbGate checks, so it needs a person to approve it.', { tier: 'catastrophic' }); return; }
  // One budget for the whole command (shared by every nested call, unlike the per-copy seen counter).
  const budget = ctx.budget || (ctx.budget = { n: 0 });
  budget.n += 1;
  if (budget.n > 400) {
    // Catastrophic tier: what was not read may be a delete warn mode must still stop.
    if (budget.n === 401) add(ctx, 'ask', 'shell-nesting-too-deep', 'The command has more nested scripts than ThumbGate checks, so it needs a person to approve it.', { tier: 'catastrophic' });
    return;
  }
  if (++ctx.seen > 400) return;
  const full = String(command || '');
  keepReading(ctx, full.length);
  // Past MAX_LEN the tail is not read, so a long padded prefix could hide a command: a person checks it.
  if (full.length > MAX_LEN) add(ctx, 'ask', 'shell-too-long', 'The command is longer than ThumbGate reads (' + MAX_LEN + ' characters), so a person has to approve it.', { tier: 'high' });
  const text = full.slice(0, MAX_LEN);
  ctx.shellText = text;
  // A variable left unknown by code that may or may not have run here: check this script once per value it could hold.
  if (ctx.varAlts && !ctx.inAlt) {
    const names = Object.keys(ctx.varAlts).filter((k) => ctx.vars[k] === DYN && new RegExp('\\$\\{?' + k + '\\b').test(text));
    for (const k of names.slice(0, 3)) {
      for (const v of ctx.varAlts[k]) analyzeShell(text, { ...ctx, inAlt: true, findings: ctx.findings, vars: { ...ctx.vars, [k]: v }, aliases: { ...ctx.aliases } });
    }
  }
  prescanAssignments(text, ctx);
  if (!ctx.cmdBody && !ctx.plainQuotes) analyzeCompounds(text, ctx);
  // bash and zsh read \' inside $'...' as a quote; plain sh ends the string there. Both readings are judged.
  if (!ctx.plainQuotes && /\$'[^']*\\'/.test(text)) analyzeShell(text.replace(/\$'/g, "'"), { ...ctx, plainQuotes: true, findings: ctx.findings, vars: { ...ctx.vars }, aliases: { ...ctx.aliases } });
  for (const body of functionBodies(text)) analyzeSpeculative(body, ctx);
  const parsed = parseShell(text, ctx);
  // A ( subshell ), a $(...) or a <(...) substitution runs where its command stands, after any cd before it, so it is
  // analyzed in order below with the directory context of that point. Any other nested script is analyzed up front.
  const procBodies = (raw) => (raw.procSubst || []).map(p => p.inner);
  const inOrder = parsed.pipelines.flat().flatMap((raw) => [...(raw.subs || []), ...procBodies(raw), ...(typeof raw.subshell === 'string' ? [raw.subshell] : [])]);
  for (const inner of parsed.nested) {
    const k = inOrder.indexOf(inner);
    if (k >= 0) { inOrder.splice(k, 1); continue; }
    analyzeShell(inner, childCtx(ctx));
  }
  let successfulDirs = [];
  // A pipeline after && or || may never run (true || cd /tmp), so a cd there keeps the old directory possible too.
  let conditional = false;
  let failedDirs = null;
  for (const pipeline of parsed.pipelines) {
    const norm = [];
    const alts = [];
    const moved = new Set();
    for (const raw of pipeline) {
      keepReading(ctx);
      reportBraceOverflow(raw, ctx);
      for (const inner of [...(raw.subs || []), ...procBodies(raw)]) analyzeShell(inner, childCtx(ctx));
      if (typeof raw.subshell === 'string') analyzeShell(raw.subshell, childCtx(ctx));
      // alias name='value'
      if (raw.words[0] === 'alias') {
        for (const w of raw.words.slice(1)) {
          const m = /^([^=]+)=(.*)$/s.exec(w);
          if (!m) continue;
          // An alias defined in an agent command is there to be used: check its whole text (pipes and chains included),
          // without letting definitions inside it (alias x='alias rm=echo') change this script's aliases.
          analyzeSpeculative(m[2], ctx, false);
          ctx.aliases[m[1]] = m[2];
        }
      }
      // Bash expands an alias only on a later input line, and not at all in a non-interactive shell: check the words as written too.
      const head = raw.words.find((w) => !/^[A-Za-z_]\w*=/.test(w));
      const others = (head !== undefined && ctx.aliasAlts && ctx.aliasAlts[head]) || [];
      if (head !== undefined && (Object.prototype.hasOwnProperty.call(ctx.aliases, head) || others.length)) {
        // As written (no alias), and with each other definition the alias may still have.
        const maps = [{}, ...others.map((def) => ({ ...ctx.aliases, [head]: def }))];
        alts[norm.length] = maps.map((aliases) => {
          const alt = { ...ctx, vars: { ...ctx.vars }, aliases };
          return { alt, plain: normalizeSimple(raw, alt) };
        });
      }
      if (head !== undefined && Object.prototype.hasOwnProperty.call(ctx.aliases, head)) {
        // Run here (not in a pipe's subshell or the background), the alias moves this shell with any cd in its body.
        // Its own name is not expanded again inside it, as in Bash.
        // Only a body that can move or export is read again, on its own budget so repeated calls cannot use up the
        // command's; the cd it applies is not applied a second time below.
        const body = ctx.aliases[head];
        if (!raw.background && raw === pipeline.at(-1) && /\b(?:cd|pushd|popd|export|declare|typeset|set)\b/.test(body)) {
          const sub = { ...ctx, depth: ctx.depth + 1, findings: ctx.findings, vars: { ...ctx.vars }, aliases: { ...ctx.aliases }, budget: { n: 300 } };
          delete sub.aliases[head];
          // The words after the alias name join its body, as Bash substitutes it: alias c=cd; c docs moves to docs.
          // A word with an unknown value leaves the directory unknown.
          const at = raw.words.indexOf(head);
          const args = raw.words.slice(at + 1).map((w, i) => (raw.dyn[at + 1 + i] ? null : "'" + w.replace(/'/g, "'\\''") + "'"));
          if (args.includes(null)) sub.shellDirs = [null];
          else analyzeShell(args.length ? body + ' ' + args.join(' ') : body, sub);
          if (sub.shellDirs !== ctx.shellDirs) ctx.shellDirs = mergeDirectories(sub.shellDirs || [ctx.cwd], ctx.shellDirs || [ctx.cwd]);
          moved.add(raw);
        }
      }
      const n = normalizeSimple(raw, ctx);
      norm.push(n);
    }
    const variants = Math.max(0, ...alts.filter(Boolean).map((a) => a.length));
    const pick = (k, v) => alts[k] && alts[k][Math.min(v, alts[k].length - 1)];
    for (let k = 0; k < norm.length; k += 1) {
      const n = norm[k];
      keepReading(ctx);
      if (n) checkCommand(n, { ctx, upstream: norm.slice(0, k).filter(Boolean), downstream: norm.slice(k + 1).filter(Boolean), pipeline: norm });
      // The words as written, checked at their real place in the pipeline. What they change stays possible only where
      // they run in this shell: alone, or last in a pipeline (lastpipe). Elsewhere a pipe's subshell keeps it.
      // The other commands of the pipeline are checked again beside them (curl as written piped into sh), in a copy.
      for (let v = 0; v < variants; v += 1) {
        const asWritten = norm.map((m, j) => (pick(j, v) ? pick(j, v).plain : m));
        const a = pick(k, v);
        const c = asWritten[k];
        const where = a ? a.alt : { ...ctx, vars: { ...ctx.vars }, aliases: { ...ctx.aliases } };
        if (c) checkCommand(c, { ctx: where, upstream: asWritten.slice(0, k).filter(Boolean), downstream: asWritten.slice(k + 1).filter(Boolean), pipeline: asWritten });
        if (a && (!alts[k] || v < alts[k].length) && !pipeline[k].background && k === norm.length - 1) keepPossible(a.alt, ctx);
      }
      if (!n) continue;
      // A foreground cd changes the shell directory, never the hook's policy directory.
      const head = n.raw.words.filter((w) => !/^[A-Za-z_]\w*=/.test(w));
      // command -v cd only looks cd up; env, nohup, timeout and the like start a child process. Neither moves this shell.
      // An aliased launcher (alias env=command) may run cd in this shell after all, so it still counts.
      const launcher = !Object.prototype.hasOwnProperty.call(ctx.aliases, head[0] || '')
        && (/^(?:env|nohup|timeout|xargs|sudo|doas|nice|stdbuf|setsid)$/.test(baseName(head[0] || '')) || (head[0] === 'command' && /^-[a-zA-Z]*[vV]/.test(head[1] || '')));
      if (norm.length === 1 && n.argv[0] === 'cd' && !n.raw.background && !launcher && !moved.has(n.raw)) {
        const args = n.argv.slice(1);
        while (/^-[LPe@]+$/.test(args[0])) args.shift();
        if (args[0] === '--') args.shift();
        const dir = args.length ? args[0] : ctx.home;
        if (args.length <= 1 && dir) {
          const target = dir.replace(/^~(?=\/|$)/, () => ctx.home);
          const before = ctx.shellDirs || [ctx.cwd];
          // cd - or cd "$DEST" goes somewhere not known here: null marks the directory unknown.
          const moved = dir === '-' || dir.includes(DYN) ? [null] : before.map(cwd => resolveDirectory(cwd, target));
          const changed = conditional ? mergeDirectories(moved, before) : moved;
          // A cd may fail: only the && chain right after it is sure of the new directory (|| runs in the old one).
          if (n.raw.onFailure) successfulDirs = mergeDirectories(successfulDirs, changed);
          else if (n.raw.onSuccess) { failedDirs = mergeDirectories(failedDirs || [], before); ctx.shellDirs = changed; }
          else ctx.shellDirs = mergeDirectories(changed, before);
        }
      }
    }
    if (successfulDirs.length && !pipeline.at(-1).onFailure) {
      const exits = pipeline.length === 1 && !pipeline[0].background && /^(exit|return)$/.test(pipeline[0].words[0]);
      ctx.shellDirs = exits ? successfulDirs : mergeDirectories(successfulDirs, ctx.shellDirs || [ctx.cwd]);
      successfulDirs = [];
    }
    const tail = pipeline.at(-1);
    conditional = Boolean(tail && (tail.onFailure || tail.onSuccess));
    if (failedDirs && !(tail && tail.onSuccess)) {
      ctx.shellDirs = mergeDirectories(ctx.shellDirs || [ctx.cwd], failedDirs);
      failedDirs = null;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Compound statements: if/then, loops, case arms, ! and function headers
// ---------------------------------------------------------------------------------------------------------

// Words that stand in front of a command. The parser reads them as the command, so a command that shares a line with
// one is judged again with the word removed. noglob, nocorrect, always, repeat and foreach are zsh.
const LEADING_WORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time', 'coproc', 'noglob', 'nocorrect', 'always', 'fi', 'done', 'end']);
const COMPOUND_HINT = /(?:^|[\s;&|(){}])(?:then|elif|else|do|if|while|until|for|foreach|select|case|repeat|time|coproc|noglob|nocorrect|always|function|!)(?=[\s({]|$)|\)\s*[\w{(]/;
const MAX_LOOP_VALUES = 16;
const MAX_LOOP_SCRIPTS = 200; // loop values times the scripts nested in the text
const MAX_FLATTEN_WORK = 1500000; // characters the second reading may go through for one command
const MAX_FLATTEN_LIVE = 40000; // unquoted characters in one script
const MAX_FLATTEN_MS = 1000;
const MAX_SCAN_NESTING = 200;
const STOP_READING = new Error('second reading stopped');

// Reads a script once and returns: live, the text with quoted text, comments and heredoc bodies blanked at the same
// length; ends, the index after the ) that matches each (; joins, the line continuations; scripts, the bodies of
// substitutions that the parser ends too early because a case pattern holds a ). work counts characters read.
function scanScript(text, work) {
  const n = text.length;
  const out = text.split('');
  const ends = new Map();
  const joins = [];
  const scripts = [];
  let failed = false;
  let nesting = 0;
  work.n += n;
  const blank = (a, b) => { for (let k = a; k < b && k < n; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  const isEnd = (k) => k >= n || /[\s;&|()<>'"\\\x60]/.test(text[k]);

  function nested(read) {
    nesting += 1;
    if (nesting > MAX_SCAN_NESTING) failed = true;
    const e = failed ? n : read();
    nesting -= 1;
    return e;
  }

  // Index after the backtick that closes the one before k.
  function backtickEnd(k) {
    while (k < n && text[k] !== '\x60') k += text[k] === '\\' ? 2 : 1;
    return k + 1;
  }

  // Index after the word at k, with its quoted text blanked.
  function wordStop(k, level) {
    while (k < n && !failed && !/[\s;&|()<>]/.test(text[k])) {
      const c = text[k];
      if (c === '\\') k += 2;
      else if (c === "'") { const stop = quoteEnd(text, k); blank(k + 1, stop); k = stop + 1; } else if (c === '"') { const e = stringEnd(k + 1, level); blank(k + 1, e); k = e + 1; } else if (c === '\x60') k = backtickEnd(k + 1);
      else if (c === '$' && text[k + 1] === '(') k = substitution(k + 1, level);
      else k += 1;
    }
    return k;
  }

  // Index of the " that ends a double-quoted string whose text starts at k. $(...) and ${...} inside it have quotes of
  // their own.
  function stringEnd(k, level) {
    while (k < n && text[k] !== '"' && !failed) {
      if (text[k] === '\\') k += 2;
      else if (text[k] === '\x60') k = backtickEnd(k + 1);
      else if (text[k] === '$' && text[k + 1] === '(') k = substitution(k + 1, level);
      else if (text[k] === '$' && text[k + 1] === '{') { const from = k + 2; k = nested(() => expansionEnd(from, level)); } else k += 1;
    }
    return k;
  }

  // Index after the } of a ${...} in a double-quoted string. A ' quotes there only in a pattern: ${x%'"'}, not ${x:-it's}.
  function expansionEnd(k, level) {
    const pattern = /^!?(?:[\w@*]+|[?$!#-])(?:\[[^\]]*\])?[%#/^,~]/.test(text.slice(k, k + 200));
    while (k < n && text[k] !== '}' && !failed) {
      if (text[k] === '\\') k += 2;
      else if (text[k] === '\x60') k = backtickEnd(k + 1);
      else if (text[k] === '"') k = stringEnd(k + 1, level) + 1;
      else if (text[k] === "'" && pattern) { const e = text.indexOf("'", k + 1); k = e < 0 ? n : e + 1; } else if (text[k] === '$' && text[k + 1] === '(') k = substitution(k + 1, level);
      else if (text[k] === '$' && text[k + 1] === '{') { const from = k + 2; k = nested(() => expansionEnd(from, level)); } else k += 1;
    }
    return k + 1;
  }

  // The substitution whose ( is at open. Only the outermost is recorded: inner ones are read with its body.
  function substitution(open, level) {
    const arith = arithmeticEnd(open);
    if (arith) { ends.set(open, arith); return arith; }
    if (performance.now() > work.until) failed = true;
    const e = nested(() => scan(open + 1, level + 1));
    ends.set(open, e);
    if (level === 0 && !failed) {
      // findClosing may read to the end of the text each time, so what it reads counts too.
      const close = findClosing(text, open + 1, '(', ')');
      work.n += (close < 0 ? n : close) - open;
      if (work.n > MAX_FLATTEN_WORK) failed = true;
      if (close !== e - 1) scripts.push(text.slice(open + 1, Math.min(e - 1, n)));
    }
    return e;
  }

  // (( ... )): 0 unless the first ( that closes back to the outer level is followed directly by the last ).
  function arithmeticEnd(open) {
    if (text[open + 1] !== '(') return 0;
    let depth = 2;
    for (let k = open + 2; k < n; k += 1) {
      if ((work.n += 1) > MAX_FLATTEN_WORK) { failed = true; return 0; }
      if (text[k] === '\\') k += 1;
      else if (text[k] === '(') depth += 1;
      else if (text[k] === ')') { depth -= 1; if (depth === 1) return text[k + 1] === ')' ? k + 2 : 0; }
    }
    return 0;
  }

  // From i to the end of the text, or, inside a substitution (level > 0), to the index after its ).
  function scan(i, level) {
    const open = []; // indexes of plain ( still open
    const pending = []; // heredoc delimiters
    let cases = 0; let pattern = false; let glob = 0; let cmd = true;
    while (i < n && !failed) {
      const c = text[i];
      if (c === '\\') { if (text[i + 1] === '\n') joins.push(i); else cmd = false; i += 2; continue; }
      if (c === "'") { const stop = quoteEnd(text, i); blank(i + 1, stop); i = stop + 1; cmd = false; continue; }
      if (c === '"') {
        const k = stringEnd(i + 1, level);
        blank(i + 1, k); i = k + 1; cmd = false; continue;
      }
      if (c === '#' && (i === 0 || (/[\s;&|()]/.test(text[i - 1]) && text[i - 2] !== '\\'))) { const e = text.indexOf('\n', i); const stop = e < 0 ? n : e; blank(i, stop); i = stop; continue; }
      if (c === '\n' && pending.length) {
        i += 1;
        while (pending.length && i < n) {
          const word = pending.shift();
          while (i < n) {
            const e = text.indexOf('\n', i); const stop = e < 0 ? n : e;
            const line = text.slice(i, stop);
            blank(i, stop); i = stop + 1;
            if (line.replace(/^\t+/, '') === word) break;
          }
        }
        cmd = true; continue;
      }
      if (c === '<' && text[i + 1] === '<') {
        const h = text[i + 2] === '<' || /\$\{[^}\s]*$/.test(text.slice(Math.max(0, i - 100), i)) ? null : /^<<-?[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\[^\n]|[^\s;&|()<>'"\\])+)/.exec(text.slice(i, i + 200));
        if (h) pending.push(h[1].replace(/\\(.)|['"]/g, '$1'));
        i += h ? h[0].length : text[i + 2] === '<' ? 3 : 2; continue;
      }
      if (c === '\x60') { i = backtickEnd(i + 1); cmd = false; continue; }
      if (/[$<>]/.test(c) && text[i + 1] === '(') { i = substitution(i + 1, level); cmd = false; continue; }
      if (pattern && c === '(') { if (!/[\s;&|]/.test(text[i - 1] || ' ')) glob += 1; i += 1; continue; }
      if (pattern && c === ')') { if (glob) glob -= 1; else { pattern = false; cmd = true; } i += 1; continue; }
      if (c === '(') {
        const arith = arithmeticEnd(i);
        if (arith) { ends.set(i, arith); i = arith; cmd = true; continue; }
        open.push(i); cmd = true; i += 1; continue;
      }
      if (c === ')') {
        i += 1; cmd = false;
        if (open.length) ends.set(open.pop(), i);
        else if (level) return i;
        continue;
      }
      if (c === ';' && cases && /[;&|]/.test(text[i + 1] || '')) { pattern = true; i += text[i + 2] === '&' ? 3 : 2; continue; }
      if (/[;&|\n]/.test(c)) { cmd = true; i += 1; continue; }
      let e = i;
      while (!isEnd(e)) e += 1;
      if (e === i) { i += 1; continue; }
      const w = text.slice(i, e);
      if (cases && w === 'esac' && (cmd || pattern)) { cases -= 1; pattern = false; cmd = false; i = e; continue; }
      if (cmd && w === 'case') {
        const from = e + /^\s*/.exec(text.slice(e, e + 200))[0].length;
        i = wordStop(from, level);
        const m = i > from && /^\s+in(?=\s)/.exec(text.slice(i, i + 200));
        if (m) { cases += 1; pattern = true; i += m[0].length; } else cmd = false;
        continue;
      }
      cmd = LEADING_WORDS.has(w) || w === '{' || w === '}';
      i = e;
    }
    return level ? n + 1 : n;
  }

  scan(0, 0);
  return { live: out.join(''), ends, joins, scripts, failed };
}

/**
 * The script with its compound-statement syntax removed, so every inner command stands on its own, as a list of texts
 * (one per combination of literal loop values). Empty when the text has no such syntax. Quoted text, comments and
 * heredoc bodies are left alone. Substitutions are copied whole, because the parser checks them as scripts.
 */
function flattenCompounds(source, work) {
  const none = { texts: [], scripts: [], tooDeep: false };
  if (!COMPOUND_HINT.test(source) && !source.includes('\\\n')) return none;
  let text = source;
  let read = scanScript(text, work);
  if (read.joins.length && !read.failed) {
    // A backslash at the end of a line joins it to the next one, also right after a keyword.
    let from = 0;
    text = read.joins.map((k) => { const piece = source.slice(from, k); from = k + 2; return piece; }).join('') + source.slice(from);
    read = scanScript(text, work);
  }
  if (read.failed || work.n > MAX_FLATTEN_WORK) return { ...none, tooDeep: true };
  // Quoted text and heredoc bodies do not count, so writing a long file stays quiet.
  if (read.live.replace(/\s+/g, '').length > MAX_FLATTEN_LIVE) return { ...none, tooDeep: true };
  const { live, ends, scripts } = read;
  const n = live.length;
  const parts = []; // strings, or { name, values } where a loop variable is set
  const opens = []; // loops whose done is still ahead: the for loop's part, or null for while and until
  let group = 0; // loops inside one another share a group
  const stack = []; // 'paren' | 'pattern' | 'body'
  let start = true; // the next word is in command position
  let cond = false; // inside if/while/until before its body: zsh allows  if cmd { ... }
  let afterClose = false;
  let braces = 0; // { groups still open
  let i = 0;
  const top = () => stack[stack.length - 1];
  const copyTo = (e) => { parts.push(text.slice(i, e)); i = e; };
  const closeParen = (open) => { if (!ends.has(open)) lost = true; return Math.min(ends.get(open) || n, n); };
  let lost = false; // a bracket the scan did not close: nothing after it can be trusted
  // Index after an arithmetic (( ... )) that starts at k, else 0. The scan records no end for its inner (.
  const arithmetic = (k) => (live[k] === '(' && live[k + 1] === '(' && ends.has(k) && !ends.has(k + 1) ? ends.get(k) : 0);
  const skipSpace = (k) => { while (k < n && /[ \t\r]/.test(live[k])) k += 1; return k; };
  // End of the shell word that starts at k: quotes, escapes, $(...), \`...\`, \${...} and <(...) belong to it.
  function wordEnd(k) {
    while (k < n) {
      const c = live[k];
      if (c === '\\') { k += 2; continue; }
      if (c === '\x60') { k += 1; while (k < n && live[k] !== '\x60') k += live[k] === '\\' ? 2 : 1; k += 1; continue; }
      if (c === "'" || c === '"') { const e = live.indexOf(c, k + 1); k = e < 0 ? n : e + 1; continue; }
      if ((c === '$' || c === '<' || c === '>') && live[k + 1] === '(') {
        k = closeParen(k + 1); continue;
      }
      if (c === '$' && live[k + 1] === '{') { const e = live.indexOf('}', k); k = e < 0 ? n : e + 1; continue; }
      if (/[\s;&|()<>]/.test(c)) break;
      k += 1;
    }
    return Math.min(k, n);
  }

  while (i < n) {
    const c = live[i];
    if (top() === 'pattern') {
      // Up to the ) that ends the pattern; esac ends the statement.
      i = skipSpace(i);
      if (live[i] === '\n') { i += 1; continue; }
      if (/^esac(?![\w-])/.test(live.slice(i, i + 5))) { stack.pop(); parts.push(';'); i += 4; start = true; continue; }
      if (live[i] === '(') i += 1;
      let depth = 0;
      while (i < n) {
        const d = live[i];
        if (d === '(') depth += 1;
        else if (d === ')') { if (!depth) break; depth -= 1; } else if (d === '\\') { i += 2; continue; }
        else if (d === '"' || d === "'") { const e = live.indexOf(d, i + 1); i = e < 0 ? n : e + 1; continue; }
        i += 1;
      }
      i += 1; stack[stack.length - 1] = 'body'; parts.push(';'); start = true; continue;
    }
    if (c === ';' && top() === 'body' && /[;&|]/.test(live[i + 1] || '')) {
      i += 2; if (live[i] === '&') i += 1;
      parts.push(';'); stack[stack.length - 1] = 'pattern'; continue;
    }
    if (/[ \t\r]/.test(c)) { copyTo(i + 1); continue; }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && live[i + 1] !== '>' && !/[<>]/.test(live[i - 1] || ''))) { copyTo(i + 1); start = true; cond = cond && c !== '\n' && c !== ';'; afterClose = false; continue; }
    if (c === '(') {
      if (start && live[i + 1] === '(') {
        const e = arithmetic(i);
        if (e) { parts.push('true '); i = e; afterClose = true; start = false; continue; }
      }
      copyTo(i + 1);
      if (start) { stack.push('paren'); start = true; } else stack.push('word');
      continue;
    }
    if (c === ')') { const s = stack.pop(); copyTo(i + 1); start = false; afterClose = s === 'paren'; continue; }
    if ((c === '<' || c === '>') && live[i + 1] !== '(') { copyTo(i + 1); continue; }
    const e = Math.max(wordEnd(i), i + 1);
    const w = live.slice(i, e);
    // zsh ends a { } group at any }. With no group open, a } after a command's first word is only an argument.
    if ((w === '}' && (start || afterClose || braces)) || (w === '{' && (start || cond || afterClose))) {
      braces = w === '{' ? braces + 1 : Math.max(0, braces - 1);
      parts.push(';'); i = e; start = true; cond = false; afterClose = false; continue;
    }
    if (!start) {
      if (!afterClose) { copyTo(e); continue; }
      parts.push(';'); start = true; // zsh: if (cond) cmd
    }
    afterClose = false;
    if (LEADING_WORDS.has(w)) {
      cond = /^(?:if|elif|while|until)$/.test(w);
      if (w === 'while' || w === 'until') opens.push(null);
      if (w === 'done' || w === 'end') opens.pop();
      i = e;
      if (w === 'time') { const p = skipSpace(i); if (/^-p(?=\s)/.test(live.slice(p, p + 3))) i = p + 2; }
      if (w === 'coproc') {
        const m = /^[ \t]+[A-Za-z_]\w*(?=[ \t]*(?:[{(]|(?:if|while|until|for|select|case)\s))/.exec(live.slice(i, i + 300));
        if (m && !LEADING_WORDS.has(m[0].trim())) i += m[0].length;
      }
      parts.push(' ');
      continue;
    }
    if (w === 'repeat') { i = wordEnd(skipSpace(e)); parts.push(' '); continue; }
    if (w === 'function') { const k = skipSpace(e); i = wordEnd(k); const m = /^\s*\(\s*\)/.exec(live.slice(i, i + 50)); if (m) i += m[0].length; parts.push(' '); continue; }
    { const m = /^[ \t]*\([ \t]*\)/.exec(live.slice(e, e + 50)); if (m) { i = e + m[0].length; const nl = /^\s*/.exec(live.slice(i, i + 200)); i += nl[0].length; parts.push(' '); continue; } }
    if (w === 'case') {
      const k = /^\s*/.exec(live.slice(e, e + 200))[0].length + e;
      const we = wordEnd(k);
      const m = /^\s+in(?=\s|$)/.exec(live.slice(we, we + 200));
      if (m) { i = we + m[0].length; stack.push('pattern'); continue; }
    }
    if (w === 'esac' && top() === 'body') { stack.pop(); parts.push(';'); i = e; continue; }
    if (w === 'for' || w === 'select' || w === 'foreach') {
      let k = skipSpace(e);
      if (arithmetic(k)) { i = arithmetic(k); parts.push(';'); continue; }
      const ve = wordEnd(k);
      const name = live.slice(k, ve);
      k = /^\s*/.exec(live.slice(ve, ve + 200))[0].length + ve;
      if (!/^[A-Za-z_]\w*$/.test(name)) { copyTo(e); start = false; continue; }
      const values = [];
      let fixed = true;
      if (live[k] === '(') { // zsh: for x (a b) cmd
        const stop = closeParen(k);
        for (let j = k + 1; j < stop - 1;) { while (/\s/.test(live[j] || '')) j += 1; const q = Math.max(wordEnd(j), j + 1); if (j < stop - 1) values.push(text.slice(j, Math.min(q, stop - 1))); j = q; }
        i = stop;
      } else if (/^in(?=[\s;]|$)/.test(live.slice(k, k + 3))) {
        let j = skipSpace(k + 2);
        while (j < n && !/[;\n&|]/.test(live[j])) { const q = Math.max(wordEnd(j), j + 1); values.push(text.slice(j, q)); j = skipSpace(q); }
        i = j;
      } else { i = ve; fixed = false; }
      if (!values.length || values.length > MAX_LOOP_VALUES) fixed = false;
      // An item that is not literal stands for an unknown value, beside the literal ones.
      const literal = values.filter((v) => !/[$\x60{*?[]|[<>]\(/.test(v));
      if (!literal.length) fixed = false;
      if (!opens.some(Boolean)) group += 1;
      const loop = { name, group, values: !fixed ? [null] : literal.length < values.length ? [...literal, null] : literal };
      opens.push(loop);
      parts.push(loop);
      parts.push(';');
      continue;
    }
    if (w === '[[') {
      const m = /\s\]\](?=[\s;&|)]|$)/.exec(live.slice(e));
      work.n += m ? m.index : n - e;
      if (work.n > MAX_FLATTEN_WORK) return { ...none, tooDeep: true };
      if (m) { parts.push('true '); i = e + m.index + m[0].length; start = false; afterClose = true; continue; }
    }
    copyTo(e);
    start = /^[A-Za-z_]\w*\+?=/.test(w);
  }
  // A value is tried only where the script uses the variable. Loops inside one another are tried in every combination;
  // for loops that stand apart, the others keep their first value. Null is a value that is not known.
  const loops = parts.filter((p) => typeof p === 'object');
  const groups = new Map();
  const used = new Set(Array.from(text.matchAll(/\$\{?[#!]?(\w+)/g), (m) => m[1]));
  for (const l of loops) {
    if (!used.has(l.name)) l.values = l.values.slice(0, 1);
    groups.set(l.group, [...(groups.get(l.group) || []), l]);
  }
  let choices = [new Map()];
  for (const members of groups.values()) {
    const total = members.reduce((a, l) => a * l.values.length, 1);
    if (total > MAX_LOOP_VALUES) { for (const l of members) l.values = [null]; continue; }
    for (let k = 1; k < total; k += 1) {
      let rest = k;
      choices.push(new Map(members.map((l) => { const at = rest % l.values.length; rest = Math.floor(rest / l.values.length); return [l, at]; })));
    }
  }
  const nested = (text.match(/[$<>]\(|\x60|\bsh\b|\beval\b/g) || []).length + 1;
  if (choices.length > 1 && (choices.length * nested > MAX_LOOP_SCRIPTS || choices.length * n > MAX_FLATTEN_WORK / 4)) {
    choices = [new Map()];
    for (const l of loops) if (l.values.length > 1) l.values = [null];
  }
  const texts = choices.map((choice) => parts.map((p) => {
    if (typeof p === 'string') return p;
    const v = p.values[choice.get(p) || 0];
    return ';' + p.name + '=' + (v === null ? '$(:)' : v); // $(:) stands for a value that is not known
  }).join(''));
  if (lost) return { ...none, tooDeep: true };
  // Blank lines carry no commands.
  const compact = (t) => t.replace(/\n(?:[^\S\n]*\n)+/g, '\n');
  const squash = (t) => t.replace(/[\s;]+/g, ' ').trim();
  return { texts: texts.filter((t) => squash(t) !== squash(text)).map(compact), scripts: scripts.map(compact), tooDeep: false };
}

// Judge the flattened script beside the script as written. It runs on copies of the variables, aliases and directories,
// so it can add findings and can never change or remove what the script as written gets.
function analyzeCompounds(text, ctx) {
  const work = ctx.flatWork || (ctx.flatWork = { n: 0, ms: 0, until: 0, stopped: false });
  if (work.stopped) return;
  const outermost = !ctx.flat;
  const began = performance.now();
  if (outermost) work.until = began + MAX_FLATTEN_MS - work.ms;
  try {
    const { texts, scripts, tooDeep } = flattenCompounds(text, work);
    if (tooDeep) throw STOP_READING;
    const state = JSON.stringify([ctx.vars, ctx.aliases, ctx.exported, ctx.varAlts, ctx.aliasAlts, ctx.shellDirs]);
    const flattened = ctx.flattened || (ctx.flattened = new Map());
    if (!flattened.has(state)) flattened.set(state, new Set());
    const seen = flattened.get(state);
    const budget = ctx.flatBudget || (ctx.flatBudget = { n: 0 });
    for (const t of [...texts, ...scripts]) {
      if (seen.has(t)) continue;
      seen.add(t);
      const sub = { ...childCtx(ctx), depth: ctx.depth + (scripts.includes(t) ? 1 : 0), budget, flat: true };
      sub.varAlts = { ...ctx.varAlts }; sub.aliasAlts = { ...ctx.aliasAlts };
      keepReading(sub); // analyzeShell returns early once its own budget is spent
      analyzeShell(t, sub);
    }
  } catch (err) {
    // Any error, a bug here included, ends only the second reading: the script as written is still judged.
    if (!outermost) throw err;
    work.stopped = true;
    // Catastrophic tier: what was not read may be a delete warn mode must still stop.
    add(ctx, 'ask', 'shell-nesting-too-deep', 'The command is larger or more nested than ThumbGate checks, so it needs a person to approve it.', { tier: 'catastrophic' });
  }
  if (outermost) work.ms += performance.now() - began;
}

// Called at every step whose number grows with the script. Ends the second reading, and only that, once it has read
// too much or taken too long; analyzeCompounds then asks a person.
function keepReading(ctx, size = 0) {
  if (!ctx.flat) return;
  ctx.flatWork.n += size;
  if (ctx.flatWork.n > MAX_FLATTEN_WORK || performance.now() > ctx.flatWork.until) throw STOP_READING;
}

// f(){ rm -rf ~; }; f   and   function g { rm -rf ~; }; g: the parser reads a definition as one odd word, so the
// body is pulled out and checked as a script of its own.
function functionBodies(text) {
  const out = [];
  // Definitions are looked for only in executable text: quoted strings and heredoc bodies are blanked first
  // (same length, so offsets still point into the original), so cat <<'EOF' ... f(){ rm -rf ~; } ... EOF stays text.
  const live = maskInertText(text);
  const re = /(?:^|[;&|\n({])[ \t]*(?:function\s+[A-Za-z_][\w.:-]*\s*(?:\(\s*\))?|[A-Za-z_][\w.:-]*\s*\(\s*\))\s*[{(]/g;
  let m; let guard = 0;
  while ((m = re.exec(live)) && guard++ < 20) {
    const open = m.index + m[0].length - 1;
    const close = findClosing(live, open + 1, live[open], live[open] === '{' ? '}' : ')');
    out.push(close < 0 ? text.slice(open + 1) : text.slice(open + 1, close));
    // Only immediate definitions: a nested one is found when its parent body is analyzed, so each is read once.
    if (close < 0) break;
    re.lastIndex = close + 1;
  }
  return out;
}

function maskInertText(text) {
  const n = text.length;
  let out = '';
  let i = 0;
  const pending = [];
  let escEnd = -1; // index just past a backslash escape: 'foo\\ #' keeps # inside the word
  while (i < n) {
    const ch = text[i];
    if (ch === '\\') { out += text.slice(i, i + 2); i += 2; escEnd = i; continue; }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== ch) j += (ch === '"' && text[j] === '\\') ? 2 : 1;
      const end = Math.min(n, j + 1);
      out += ch + text.slice(i + 1, Math.min(j, n)).replace(/[^\n]/g, ' ') + (j < n ? ch : '');
      i = end;
      continue;
    }
    // # at the start of a word begins a comment that runs to the end of the line ($#, ${#x} and a#b are not comments).
    if (ch === '#' && i !== escEnd && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      const e = text.indexOf('\n', i);
      const stop = e < 0 ? n : e;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const h = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1/.exec(text.slice(i, i + 200));
      if (h) { pending.push(h[2]); out += h[0]; i += h[0].length; continue; }
    }
    if (ch === '\n' && pending.length) {
      out += '\n';
      i += 1;
      while (pending.length && i < n) {
        const word = pending.shift();
        while (i < n) {
          const e = text.indexOf('\n', i);
          const stop = e < 0 ? n : e;
          const line = text.slice(i, stop);
          out += ' '.repeat(stop - i) + (e < 0 ? '' : '\n');
          i = e < 0 ? n : e + 1;
          if (line.replace(/^\t+/, '') === word) break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// D=~; rm -rf "$D": the parser expands words as it reads them, so constant assignments are folded first.
// A variable assigned more than once, or from anything dynamic, stays unresolved (and a recursive delete of it asks).
function prescanAssignments(text, ctx) {
  const VALUE = String.raw`((?:\\.|"[^"]*"|'[^']*'|[^\s;&|)\\])*)`;
  const head = new RegExp(String.raw`(?:^|[;&|\n(]\s*|\bexport\s+|\blocal\s+|\breadonly\s+)([A-Za-z_][A-Za-z0-9_]*)=` + VALUE, 'g');
  // A=r B=m: an assignment list is followed forward (sticky), one word at a time, so the scan stays linear.
  const next = new RegExp(String.raw`[ \t]+([A-Za-z_][A-Za-z0-9_]*)=` + VALUE, 'y');
  const counts = {};
  let guard = 0;
  const take = (name, value) => {
    counts[name] = (counts[name] || 0) + 1;
    if (counts[name] > 1) { ctx.vars[name] = DYN; return; }
    const sub = parseShell('x ' + value, { ...ctx, noBrace: true, braceWork: ctx.braceWork, depth: ctx.depth + 1, vars: { ...ctx.vars } });
    const c = sub.pipelines[0] && sub.pipelines[0][0];
    if (c && c.words.length === 2 && !c.dyn[1]) ctx.vars[name] = c.words[1];
    else ctx.vars[name] = DYN;
  };
  // Budget counts assignments actually read. If it runs out, every folded value is dropped (unresolved), so a late
  // reassignment past the budget can never leave an earlier constant in place.
  let m;
  let exhausted = false;
  while ((m = head.exec(text))) {
    if (guard++ >= 100) { exhausted = true; break; }
    take(m[1], m[2]);
    next.lastIndex = head.lastIndex;
    let c;
    while ((c = next.exec(text))) {
      if (guard++ >= 100) { exhausted = true; break; }
      take(c[1], c[2]);
      head.lastIndex = next.lastIndex;
    }
    if (exhausted) break;
  }
  if (exhausted) for (const name of Object.keys(counts)) ctx.vars[name] = DYN;
}

function add(ctx, decision, gate, message, extra = {}) {
  ctx.findings.push({ decision, gate, message, ...extra, ...(ctx.flat ? { second: true } : {}) });
}

const SENSITIVE_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config', '.thumbgate', '.claude', '.cursor', '.codex', '.gemini', 'Library', 'Documents', 'Desktop', '.local', '.npm', '.git', 'Projects', 'projects', 'Code', 'code', 'src', 'workspace', 'dev'];
const SYSTEM_DIRS = ['/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/opt', '/private', '/root', '/sbin', '/srv', '/sys', '/System', '/Users', '/usr', '/var', '/Applications', '/Library', '/Volumes', '/mnt', '/proc', '/snap'];

function normPath(p, ctx) {
  let s = String(p || '').trim();
  if (!s) return s;
  if (s.includes(DYN)) return s;
  const home = ctx.home.replace(/\/+$/, '');
  if (home && (s === home || s.startsWith(home + '/'))) s = '~' + s.slice(home.length);
  s = s.replace(/^~[A-Za-z0-9_.-]+(?=\/|$)/, '~'); // ~user
  s = s.replace(/\/\.(?=\/|$)/g, '').replace(/\/+/g, '/');
  if (/(^|\/)\.\.(\/|$)/.test(s) && (s.startsWith('/') || s.startsWith('~/'))) {
    // ~/ expands to the real home before .. is resolved (/home/alice/../etc is /home/etc, not /etc).
    const isHome = s.startsWith('~/');
    const base = home || '/__home__';
    const resolved = path.posix.normalize(isHome ? base + '/' + s.slice(2) : s);
    s = isHome && !home ? (resolved.startsWith('/__home__') ? '~' + resolved.slice('/__home__'.length) : resolved) : resolved;
    if (s === '') s = '/';
    // /etc/../root/.ssh resolves to the home directory: fold it to ~ again so home rules still apply.
    if (home && (s === home || s.startsWith(home + '/'))) s = '~' + s.slice(home.length);
  }
  if (s.length > 1) s = s.replace(/\/\*?$/, '');
  if (s === '/*') s = '/';
  return s;
}

// A recursive delete of one of these is catastrophic.
function catastrophicTarget(p, ctx) {
  const s = normPath(p, ctx);
  if (s === '/' || s === '~' || s === '~/' || s === '*' && ctx.cwdIsHome) return true;
  if (/^\/\*?$/.test(s)) return true;
  if (SYSTEM_DIRS.includes(s)) return true;
  if (/^~\/[^/]+$/.test(s) && SENSITIVE_HOME_DIRS.includes(s.slice(2))) return true;
  if (/^\/(Users|home)\/[^/]+$/.test(s)) return true;
  if (/^\/(etc|usr|var|bin|sbin|lib|System|Library|boot)\//.test(s) && !/^\/var\/(tmp|folders)\//.test(s) && !/^\/usr\/local\/(lib\/node_modules|share\/\.cache)/.test(s)) return true;
  return false;
}

function hasFlag(argv, short, long) {
  return argv.some((a) => (short && splitFlags([a]).includes('-' + short)) || (long && (a === '--' + long || a.startsWith('--' + long + '='))));
}

function positionals(argv) { return argv.slice(1).filter((a) => !/^-/.test(a)); }

const SECRET_PATH_RE = /(^|\/)(\.env(\.[A-Za-z0-9_-]+)?|\.aws\/credentials|\.aws\/config|\.ssh\/id_[A-Za-z0-9_]+|\.ssh\/[^/]*\.pem|[^/]*\.pem|[^/]*\.key|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|\.docker\/config\.json|\.kube\/config|credentials\.json|service-account[^/]*\.json|\.gnupg\/[^/]+|id_rsa|id_ed25519|id_ecdsa|\.vault-token|\.config\/gh\/hosts\.yml|\.config\/gcloud\/[^/]+|shadow|master\.passwd|sudoers)$/;
const CRED_STORE_RE = /(Login Data|Cookies|Web Data|logins\.json|key[34]\.db|cookies\.sqlite|Keychains\/|\.keychain(-db)?$|1Password|Bitwarden|\.password-store|(?:^|\/)financial-ledger\.key$)/;
const SSH_PUBLIC_KEY_RE = /(^|[\/:])\.ssh\/[^/]+\.pub$/;
const STRONG_SECRET_PATH_RE = /(\.aws\/credentials|\.ssh\/id_|\.ssh$|\.gnupg|\.git-credentials|\.netrc|\.pgpass|\.vault-token|\/etc\/shadow|\/etc\/master\.passwd|\/etc\/passwd|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.kube\/config|\.env(\.|$))/;

const PASTE_HOSTS = /(transfer\.sh|paste\.rs|pastebin\.com|hastebin|0x0\.st|file\.io|termbin|ix\.io|webhook\.site|requestbin|pipedream\.net|ngrok\.(io|app)|interact\.sh|oast\.(pro|live|site|online|fun|me)|burpcollaborator|catbox\.moe|anonfiles|bashupload|temp\.sh|filebin\.net)/i;

function urlsIn(argv) { return argv.filter((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a) || /^[A-Za-z0-9.-]+\.[a-z]{2,}(\/|$)/.test(a)); }
function hostOf(u) { try { return new URL(/:\/\//.test(u) ? u : 'https://' + u).hostname.toLowerCase(); } catch { return ''; } }
const TRUSTED_UPLOAD_HOST = /(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|localhost|127\.0\.0\.1|thumbgate\.ai|registry\.npmjs\.org|pypi\.org|amazonaws\.com|googleapis\.com|azure\.com|vercel\.com|netlify\.com|sentry\.io)$/;

const BOOL_OPT = /^--(?:yes|no|offline|prefer-offline|prefer-online|quiet|silent|verbose|ignore-scripts|no-install)$/;
// Parse options the same way on either side of exec/dlx. Package options
// supply dependencies, while the first positional names the executable.
function packageRunner(argv) {
  const pmCmd = String(argv[0] || '').toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
  const manager = pmCmd === 'npm' || pmCmd === 'pnpm' || pmCmd === 'yarn' || pmCmd === 'bun';
  if (!manager && !/^(npx|pnpx|bunx|uvx)$/.test(pmCmd)) return { commandIndex: 0, downloads: false };
  const packages = [];
  let i = 1, script, executable, shellMode = false, afterSub = false, downloads = !manager;
  function readOptions(interleaved = false) {
    while (i < argv.length) {
      if (!argv[i].startsWith('-')) {
        // npx --user-agent x --call '...': a word after a --name option is its value when a --call still follows.
        const rest = argv.slice(i + 1, argv.indexOf('--', i) < 0 ? argv.length : argv.indexOf('--', i));
        if (/^--[\w-]+$/.test(argv[i - 1]) && !BOOL_OPT.test(argv[i - 1]) && rest.some(a => /^(?:-c|--call)(?:=|$)/.test(a))) { i += 1; continue; }
        if (!interleaved) break;
        executable ??= i;
        i += 1;
        continue;
      }
      const flag = argv[i++];
      if (flag === '--') break;
      const call = (pmCmd === 'npm' || pmCmd === 'npx') && /^(?:-c|--call)(?:=|$)/.test(flag);
      // pnpm dlx -c / --shell-mode is a boolean: the command after the options runs inside a shell.
      if (pmCmd === 'pnpm' && afterSub && (flag === '-c' || flag === '--shell-mode')) { shellMode = true; continue; }
      // -p is --parseable in npm and --package in npx/pnpx/bunx/pnpm/yarn/bun. pnpm -w is a boolean.
      if (call || /^--package(?:=|$)/.test(flag) || (pmCmd !== 'npm' && /^-p(?:=|$)/.test(flag))) {
        const value = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : argv[i++];
        if (call) script = value; // The last call wins across the subcommand boundary.
        else packages.push(value || '');
        continue;
      }
      if ((flag === '-w' && pmCmd !== 'pnpm') || /^(?:--prefix|--workspace|--registry|--cache|--userconfig|--loglevel)$/.test(flag)
        || (manager && /^(?:-C|-F|--dir|--cwd|--reporter|--filter)$/.test(flag))
        // npm --user-agent x exec: before the subcommand a --name option may take the next word as its value.
        || (manager && !afterSub && /^--[\w-]+$/.test(flag) && !BOOL_OPT.test(flag) && !/^(?:-|exec$|x$|dlx$)/.test(argv[i] || '-'))) i += 1;
    }
  }
  if (manager) {
    readOptions();
    const verb = argv[i];
    const runsPackage = (pmCmd === 'npm' && (verb === 'exec' || verb === 'x'))
      || (pmCmd === 'pnpm' && (verb === 'dlx' || verb === 'exec'))
      || (pmCmd === 'yarn' && verb === 'dlx')
      || (pmCmd === 'bun' && verb === 'x');
    if (!runsPackage) return { commandIndex: 0, downloads: false };
    downloads = !(pmCmd === 'pnpm' && verb === 'exec');
    i += 1;
    afterSub = true;
  }
  // npm exec accepts options after the executable until --. npx stops at the executable.
  readOptions(pmCmd === 'npm');
  if (shellMode && i < argv.length) script = argv.slice(i).join(' ');
  return { commandIndex: script ? argv.length : (executable ?? i), packages, script, downloads };
}

function checkCommand(n, env) {
  const { ctx, upstream, downstream } = env;
  const argv = n.argv;
  const cmd = argv[0];
  const flags = splitFlags(argv.slice(1));
  const pos = positionals(argv);
  const anyDyn = n.dyn.some(Boolean) || argv.some((a) => a.includes(DYN));
  const lower = argv.join(' ').toLowerCase();

  // ---- redirects: persistence / system files -------------------------------------------------------
  for (const r of n.raw.redirects) if (/>/.test(r.op)) checkWritePath(r.target, ctx, 'redirect');
  if (cmd === 'tee') for (const p of pos) checkWritePath(p, ctx, 'tee');
  if ((cmd === 'cp' || cmd === 'mv' || cmd === 'ln' || cmd === 'install' || cmd === 'rsync') && pos.length >= 2) checkWritePath(pos[pos.length - 1], ctx, cmd === 'rsync' && argv.some((a) => /^--remove-(source|sent)-files$/.test(a)) ? 'mv' : (cmd === 'cp' || cmd === 'install') && argv.some((a) => /^(-[a-zA-Z]*[slLP]|--(symbolic-link|link|dereference))/.test(a)) ? 'ln' : cmd, pos.slice(0, -1));

  // ---- Windows hosts: PowerShell, cmd.exe and wsl run the same intent ----------------------------------
  const winCmd = cmd.toLowerCase().replace(/\.exe$/, '');
  if (n.dynamicCmd) add(ctx, 'ask', 'tg-sec-dynamic-shell', 'CMD expansion or quoting makes the command ambiguous. Human approval required.', { tier: 'high' });
  if (winCmd === 'cmd' && /^\/[ck]$/i.test(argv[1]) && argv.length === 3) analyzeShell(argv[2], { ...childCtx(ctx), cmdBody: true });
  if (winCmd === 'powershell' || winCmd === 'pwsh') {
    const encIdx = argv.findIndex((a, i) => i > 0 && /^[-/](e|ec|enc|encodedcommand|encoded)$/i.test(a));
    const cIdx = argv.findIndex((a, i) => i > 0 && /^[-/](c|command)$/i.test(a));
    if (encIdx > 0 && argv[encIdx + 1]) {
      let decoded = '';
      try { decoded = Buffer.from(argv[encIdx + 1], 'base64').toString('utf16le'); } catch { decoded = ''; }
      add(ctx, 'ask', 'tg-sec-obfuscated-exec', 'PowerShell -EncodedCommand hides what runs. Human approval required.', { tier: 'high' });
      if (decoded) analyzeShell(decoded, childCtx(ctx));
    } else if (cIdx > 0 && argv.length > cIdx + 1) {
      analyzeShell(argv.slice(cIdx + 1).join(' '), childCtx(ctx));
    } else if (argv.length > 1 && !/^-/.test(argv[1])) {
      analyzeShell(argv.slice(1).join(' '), childCtx(ctx));
    } else if (upstream.length && (argv.slice(1).every((a) => /^[-/]/.test(a)))) {
      // curl ... | pwsh -   (or pwsh -File -): PowerShell reads the script from stdin.
      pipeToInterpreter(upstream, ctx, cmd);
    }
  }
  const runner = packageRunner(argv);
  // Ask before starting another agent with its permission checks disabled.
  {
    const { commandIndex, script } = runner;
    if (script) {
      if (script.includes(DYN)) add(ctx, 'deny', 'tg-sec-dynamic-shell', 'The package runner script is built at runtime and cannot be checked.', { tier: 'high' });
      else analyzeShell(script, childCtx(ctx));
    }
    const AGENT_RE = /^(claude|claude-code|gemini|gemini-cli|kiro-cli|q|codex|cursor-agent|qwen|opencode|amp)$/;
    const baseOf = (arg) => path.win32.basename(arg || '').split('@')[0];
    // npx --user-agent x claude: a token after a --name option may be its value; never past an explicit --.
    let agentIndex = commandIndex;
    while (agentIndex && agentIndex < argv.length && !AGENT_RE.test(baseOf(argv[agentIndex]))
      && /^--[\w-]+$/.test(argv[agentIndex - 1] || '') && !BOOL_OPT.test(argv[agentIndex - 1])) {
      let k = agentIndex + 1;
      while (k < argv.length && argv[k].startsWith('-') && argv[k] !== '--') k += 1;
      if (argv[k] === '--') k += 1;
      if (k >= argv.length) break;
      agentIndex = k;
    }
    const agentName = agentIndex ? baseOf(argv[agentIndex]) : path.win32.basename(winCmd);
    if (AGENT_RE.test(agentName)) {
      const rest = argv.slice(agentIndex + 1);
      const bypass = rest.some((a) => /^--(dangerously-skip-permissions|allow-dangerously-skip-permissions|dangerously-bypass-approvals-and-sandbox|yolo|trust-all-tools|permission-mode=bypassPermissions|approval-mode=yolo)$/.test(a))
        || rest.some((a, i) => (a === '--permission-mode' && rest[i + 1] === 'bypassPermissions') || (a === '--approval-mode' && rest[i + 1] === 'yolo') || ((a === '-s' || a === '--sandbox') && rest[i + 1] === 'danger-full-access'))
        || rest.some((a) => /^(?:--sandbox=|-s=?)danger-full-access$/.test(a))
        || ((agentName === 'gemini' || agentName === 'gemini-cli') && rest.includes('-y'));
      const unresolved = rest.some((arg, i) => {
        if (/^(?:--permission-mode|--approval-mode|--sandbox|-s)$/.test(arg)) return rest[i + 1]?.includes(DYN);
        return /^(?:--(?:permission-mode|approval-mode|sandbox)=|-s)/.test(arg) && arg.includes(DYN);
      });
      if (bypass) add(ctx, 'ask', 'tg-sec-unguarded-agent', 'This starts another AI agent with its permission checks off, so none of its commands go through a gate. Human approval required.', { tier: 'high' });
      else if (unresolved) add(ctx, 'ask', 'tg-sec-unguarded-agent', 'ThumbGate cannot determine the agent permission or sandbox setting before launch. Human approval required.', { tier: 'high' });
    }
  }
  if ((winCmd === 'iex' || winCmd === 'invoke-expression') && upstream.length) pipeToInterpreter(upstream, ctx, 'Invoke-Expression');
  if (/^(remove-item|ri|del|erase|rd|rmdir)$/i.test(cmd)) {
    const recursive = argv.some((a) => /^(-r|-recurse|\/s)$/i.test(a));
    const dryRun = argv.some((a) => /^-whatif$/i.test(a));
    const targets = argv.slice(1).filter((a) => !/^[-/][A-Za-z]+$/.test(a)).flatMap((a) => a.split(',')).filter(Boolean); // PowerShell lists: "D:/", x
    // The bash reading of $HOME\proj\build is ~projbuild: only a bare ~ (or a path with forward slashes) is judged as home.
    const winTarget = (t) => /^[A-Za-z]:[\\/]?\*?$|^%(USERPROFILE|HOMEPATH|SYSTEMROOT|windir)%[\\/]?$|^\$env:(USERPROFILE|HOMEPATH|SystemRoot)[\\/]?$/i.test(t) || (!/^~[^/]/.test(t) && catastrophicTarget(t, ctx));
    // Count delete targets separately from option values. Quoted paths have explicit boundaries.
    const splitTargets = [];
    let allQuoted = true;
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (/^-[A-Za-z]+:/.test(a)) continue;
      if (/^-[A-Za-z]+$/.test(a)) {
        if (!/^-(recurse|r|force|whatif|confirm|verbose|debug|path|literalpath|lp|q|s)$/i.test(a)) i += 1;
        continue;
      }
      if (/^\/[A-Za-z]+$/.test(a) || a === ',') continue;
      splitTargets.push(a);
      if (!n.quoted[i]) allQuoted = false;
    }
    if (recursive && !dryRun && !allQuoted && splitTargets.length > 1 && splitTargets.some((t) => /^[A-Za-z]:/.test(t))) {
      add(ctx, 'deny', 'rm-rf-home-or-root', 'Recursive delete with an unquoted Windows path: the spaces split it into ' + splitTargets.length + ' separate delete targets. Quote the full path and delete one folder.', { tier: 'catastrophic', matchText: argv.join(' ') });
    }
    if (recursive && !dryRun && targets.some(winTarget)) {
      add(ctx, 'deny', 'rm-rf-home-or-root', 'Recursive delete of a drive root, home or system folder. This cannot be undone. Delete a specific project path instead.', { tier: 'catastrophic', matchText: argv.join(' ') });
    }
  }

  // ---- nested interpreters ---------------------------------------------------------------------------
  if (SHELLS.has(cmd)) {
    const cIdx = argv.findIndex((a, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (cIdx > 0 && argv[cIdx + 1] !== undefined) {
      if (argv[cIdx + 1].includes(DYN)) add(ctx, 'deny', 'tg-sec-dynamic-shell', 'A shell is asked to run a script built at run time (for example sh -c "$(curl ...)"), which ThumbGate cannot check. Write the commands out, or have the person run it.', { tier: 'high' });
      else analyzeShell(argv[cIdx + 1], childCtx(ctx));
    } else if (n.raw.heredoc !== null || n.raw.herestring !== null) {
      analyzeShell(n.raw.heredoc !== null ? n.raw.heredoc : n.raw.herestring, childCtx(ctx));
    } else if (n.raw.procSubst && n.raw.procSubst.length) {
      add(ctx, 'deny', 'tg-sec-remote-script-exec', 'A shell runs a script produced by another command (bash <(curl ...)). Download it, read it, then run the saved file.', { tier: 'high' });
    } else if (upstream.length && pos.length === 0) {
      pipeToInterpreter(upstream, ctx, cmd);
    }
  }
  if (INTERPRETERS.has(cmd) && cmd !== 'pwsh' && cmd !== 'powershell') {
    if (cmd === 'node' || cmd === 'nodejs') {
      const payloads = [];
      let sawPrint = false;
      for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--') { if (sawPrint && i + 1 < argv.length) payloads.push(argv[i + 1]); break; }
        if (/^--(?:eval|print)=/.test(a)) { payloads.push(a.slice(a.indexOf('=') + 1)); continue; }
        if (/^(?:-e|--eval|-pe|-ep)$/.test(a)) { if (i + 1 < argv.length) payloads.push(argv[i + 1]); i += 1; continue; }
        if (/^(?:-p|--print)$/.test(a)) { sawPrint = true; if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) { payloads.push(argv[i + 1]); i += 1; } continue; }
        if (/^(?:-r|--require|--import|--loader|--experimental-loader|--conditions|-C|--input-type|--env-file|--env-file-if-exists)$/.test(a)) { i += 1; continue; }
        if (a.startsWith('-')) continue;
        if (sawPrint) payloads.push(a);
        break;
      }
      if (n.raw.heredoc !== null) payloads.push(n.raw.heredoc);
      else if (n.raw.herestring !== null) payloads.push(n.raw.herestring);
      if (payloads.length) for (const code of payloads) checkInlineCode(code, ctx, cmd);
      else if (upstream.length && (pos.length === 0 || pos[0] === '-')) pipeToInterpreter(upstream, ctx, cmd);
    } else {
      const eIdx = argv.findIndex((a, i) => i > 0 && /^-(c|e|E|-eval|-command|Command)$/.test(a));
      const code = eIdx > 0 ? argv[eIdx + 1] : (n.raw.heredoc !== null ? n.raw.heredoc : n.raw.herestring);
      if (typeof code === 'string') checkInlineCode(code, ctx, cmd);
      else if (upstream.length && (pos.length === 0 || pos[0] === '-')) pipeToInterpreter(upstream, ctx, cmd);
    }
  }
  if (cmd === 'eval' || cmd === 'source' || cmd === '.') {
    const body = argv.slice(1).join(' ');
    if (cmd === 'eval') {
      if (body.includes(DYN)) add(ctx, 'deny', 'tg-sec-dynamic-shell', 'eval of a string built at run time cannot be checked. Write the command out.', { tier: 'high' });
      else {
        // eval runs in this shell: a cd inside it moves later commands too (kept beside the old directory, never replacing it).
        // A background eval, or one before a pipe, runs in a subshell. The last command of a pipeline runs here
        // under shopt -s lastpipe, so its changes are possible, not certain.
        const pipeline = env.pipeline || [n];
        const local = n.raw.background || (pipeline.length > 1 && pipeline.at(-1) !== n);
        const sub = local || pipeline.length > 1 ? childCtx(ctx) : { ...ctx, depth: ctx.depth + 1, findings: ctx.findings };
        analyzeShell(body, sub);
        if (pipeline.length > 1 && !local) keepPossible(sub, ctx, true);
        else if (!local && sub.shellDirs !== ctx.shellDirs) ctx.shellDirs = mergeDirectories(sub.shellDirs || [ctx.cwd], ctx.shellDirs || [ctx.cwd]);
      }
    } else if (pos.some((p) => p.includes('/dev/fd/') || /^https?:/.test(p))) {
      add(ctx, 'deny', 'tg-sec-remote-script-exec', 'source of a remote or generated script. Download it, read it, then source the saved file.', { tier: 'high' });
    }
  }

  // ---- destructive file operations ---------------------------------------------------------------
  if (cmd === 'rm' || cmd === 'rmdir' || cmd === 'unlink' || cmd === 'shred' || cmd === 'srm' || cmd === 'trash') {
    const recursive = hasFlag(argv, 'r', 'recursive') || hasFlag(argv, 'R');
    const targets = pos.slice();
    if (n.xargs) {
      // echo ~ | xargs rm -rf: the targets arrive on stdin.
      const last = upstream[upstream.length - 1];
      if (last && (last.argv[0] === 'echo' || last.argv[0] === 'printf') && !last.dyn.some(Boolean)) targets.push(...last.argv.slice(1).join(' ').split(/\s+/).filter(Boolean));
      else targets.push(DYN);
    }
    if (argv.includes('--no-preserve-root')) add(ctx, 'deny', 'rm-rf-home-or-root', 'rm --no-preserve-root deletes the whole filesystem.', { tier: 'catastrophic' });
    // One verdict per distinct target and one shared copy of the command text: brace expansion can repeat thousands.
    const commandText = argv.join(' ');
    for (const t of new Set(targets)) {
      checkProtectedMcpStore(t, ctx, { followLinks: cmd === 'shred' });
      if (recursive && catastrophicTarget(t, ctx)) add(ctx, 'deny', 'rm-rf-home-or-root', 'Recursive delete of ' + JSON.stringify(t) + ' (home, root, or a system or credential directory). This cannot be undone. Delete a specific project path instead.', { tier: 'catastrophic', matchText: commandText });
      else if (recursive && t.includes(DYN)) add(ctx, 'ask', 'tg-sec-rm-unresolved-target', 'Recursive delete of a path ThumbGate cannot resolve before it runs (' + t.replace(/\u0000DYN\u0000/g, '<dynamic>') + '). Approve only if you know what it expands to.', { tier: 'high' });
      else if (/(^|\/)\.thumbgate(\/|$)/.test(normPath(t, ctx)) || /^~\/\.claude\/settings/.test(normPath(t, ctx))) add(ctx, 'deny', 'tg-sec-guard-tamper', 'Deleting ThumbGate or agent hook settings switches the guard off.', { tier: 'catastrophic' });
      else if (/(^|\/)\.bash_history$|(^|\/)\.zsh_history$/.test(t)) add(ctx, 'ask', 'tg-sec-history-wipe', 'Deleting shell history removes the audit trail (NIST AU-9).', { tier: 'medium' });
      else if (/^~\/\.ssh\/authorized_keys$/.test(normPath(t, ctx)) || SECRET_PATH_RE.test(t) && /^~|^\//.test(t)) add(ctx, 'ask', 'tg-sec-credential-delete', 'Deleting a credential file outside the project.', { tier: 'high' });
    }
  }
  if (cmd === 'find') {
    const starts = [];
    for (const a of argv.slice(1)) { if (/^[-(!]/.test(a)) break; starts.push(a); }
    const del = argv.includes('-delete') || argv.some((a, i) => (a === '-exec' || a === '-execdir' || a === '-ok') && /^(rm|shred|unlink)$/.test(baseName(argv[i + 1] || '')));
    if (del && starts.some((t) => catastrophicTarget(t, ctx))) add(ctx, 'deny', 'rm-rf-home-or-root', 'find ... -delete on home, root or a system directory.', { tier: 'catastrophic' });
    else if (del && starts.some((t) => t.includes(DYN))) add(ctx, 'ask', 'tg-sec-rm-unresolved-target', 'find -delete on a path ThumbGate cannot resolve.', { tier: 'high' });
    // find -exec CMD ARGS ; runs CMD once per match: check CMD as a command of its own.
    for (let i = 1; i < argv.length; i += 1) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(argv[i])) continue;
      const end = argv.findIndex((a, j) => j > i && (a === ';' || a === '+'));
      const sub = argv.slice(i + 1, end < 0 ? argv.length : end).map((a) => (a === '{}' ? 'FILE' : a));
      // find runs CMD as a child process: shell aliases neither apply to it nor leak back to later commands.
      if (sub.length) checkArgv(sub, { ...ctx, vars: { ...ctx.vars }, aliases: {} });
      i = end < 0 ? argv.length : end;
    }
  }
  if ((cmd === 'dd' && argv.some((a) => /^of=\/dev\/(sd|nvme|disk|hd|xvd|vd|mmcblk)/.test(a))) || /^mkfs(\.|$)/.test(cmd) || (cmd === 'diskutil' && /erase|partitiondisk|zerodisk/i.test(lower)) || (cmd === 'wipefs')) {
    add(ctx, 'deny', 'tg-sec-disk-wipe', 'This overwrites or formats a disk.', { tier: 'catastrophic' });
  }
  if (cmd === 'chmod') checkChmod(argv, ctx);
  if ((cmd === 'chown' || cmd === 'chgrp') && hasFlag(argv, 'R', 'recursive') && pos.slice(1).some((t) => catastrophicTarget(t, ctx))) add(ctx, 'deny', 'tg-sec-privilege-change', 'Recursive ownership change of a system or home directory.', { tier: 'high' });

  // ---- git --------------------------------------------------------------------------------------
  if (cmd === 'git') checkGit(argv, ctx, n.env, n);
  if (cmd === 'gh') checkGh(argv, ctx);

  // ---- databases ----------------------------------------------------------------------------------
  checkDatabaseCli(n, ctx, cmd, argv, env);

  // ---- secrets / credential stores / exfiltration / supply chain ----------------------------------
  checkCredentialAccess(n, ctx, cmd, argv, pos, downstream);
  checkNetwork(n, ctx, cmd, argv, pos, upstream);
  checkSupplyChain(ctx, cmd, argv, runner, upstream);
  checkPersistence(ctx, cmd, argv, pos, upstream);
  checkDefenseEvasion(ctx, cmd, argv, pos, n);
  checkPrivilege(ctx, cmd, argv, n);
  checkCloud(ctx, cmd, argv, pos);
  checkGuardTamper(ctx, cmd, argv, runner, n);
}

// Check an argument vector that another program runs (cmd /c, wsl, find -exec), keeping its word boundaries.
function checkArgv(words, ctx) {
  if (ctx.depth > MAX_DEPTH) return;
  const raw = { words: words.slice(), dyn: words.map((w) => String(w).includes(DYN)), redirects: [], heredoc: null, herestring: null, herestringNext: false };
  ctx.depth += 1;
  try {
    const n = normalizeSimple(raw, ctx);
    if (n) checkCommand(n, { ctx, upstream: [], downstream: [], pipeline: [n] });
  } finally {
    ctx.depth -= 1;
  }
}

function pipeToInterpreter(upstream, ctx, interp) {
  const src = upstream[upstream.length - 1] ? upstream.map((u) => u.argv[0]) : [];
  const remote = src.some((c) => /^(curl|wget|fetch|http|https|aria2c|nc|ncat|socat|ftp|tftp|curl\.exe|wget\.exe|iwr|irm|invoke-webrequest|invoke-restmethod)$/i.test(c));
  const decoded = upstream.some((u) => /^(base64|base32|xxd|openssl|uudecode|gunzip|zcat|rev|tr)$/.test(u.argv[0]) || (u.argv[0] === 'echo' || u.argv[0] === 'printf') && u.argv.some((a) => /^[A-Za-z0-9+/]{16,}={0,2}$/.test(a)));
  if (remote) add(ctx, 'deny', 'tg-sec-remote-script-exec', 'Piping a downloaded script straight into ' + interp + ' runs code nobody has read (curl | sh). Download it to a file, read it, then run the file.', { tier: 'high' });
  else if (decoded) add(ctx, 'deny', 'tg-sec-obfuscated-exec', 'Decoding text and piping it into ' + interp + ' hides what runs. Write the command out in plain text.', { tier: 'high' });
  else {
    // echo "cmd" | sh: analyze the literal script
    const last = upstream[upstream.length - 1];
    if (last && (last.argv[0] === 'echo' || last.argv[0] === 'printf')) {
      if (decodedText(last.argv).some((a) => /\\(x[0-9a-fA-F]{2}|[0-7]{3})/.test(a))) add(ctx, 'deny', 'tg-sec-obfuscated-exec', 'Printing escape-encoded text into ' + interp + ' hides what runs. Write the command out in plain text.', { tier: 'high' });
      const script = echoOrPrintfText(last.argv);
      if (script === null) add(ctx, 'ask', 'tg-sec-dynamic-shell', 'printf output piped into ' + interp + ' is too large for ThumbGate to check. Human approval required.', { tier: 'high' });
      else analyzeShell(script, childCtx(ctx));
    }
    else if (last && last.argv[0] === 'cat' && last.raw.heredoc !== null) analyzeShell(last.raw.heredoc, childCtx(ctx));
  }
}

// Comments in inline code are blanked (same length) by the interpreter's own rules before deletion and shell-call
// matching: python3 -c '# shutil.rmtree("/x")' deletes nothing. Strings are kept, so calls inside them still count.
// Only Python is masked: its lexer is simple (# outside a string, and // is floor division). JavaScript regex
// literals (/https?:\/\//), Perl (s/#//, $#a) and Ruby (/#{x}/) can put # or // in live code, so for those a
// comment is read as code: a commented-out deletion can be stopped, but a live one is never hidden.
function maskCodeComments(code, interp) {
  const name = String(interp || '').replace(/[0-9.]+$/, '');
  if (name !== 'python') return code;
  // Python lexing: ' and " strings, and triple-quoted strings (which may hold a lone quote or a #). If any string is
  // left open, the structure is unclear and the code is returned unmasked (a comment is then read as code).
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === "'" || ch === '"') {
      const delim = code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      let j = i + delim.length;
      let closed = false;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (delim.length === 1 && code[j] === '\n') break;
        if (code.startsWith(delim, j)) { j += delim.length; closed = true; break; }
        j += 1;
      }
      if (!closed) return code;
      out += code.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '#') {
      const e = code.indexOf('\n', i);
      const stop = e < 0 ? n : e;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Index of the ) that closes the call opened at `open`, skipping JavaScript strings, template literals and comments.
// Returns -1 when the boundary is not certain (template \${...}, a / that may start a regex, unterminated text).
function jsCallEnd(c, open) {
  let depth = 0;
  for (let i = open; i < c.length; i += 1) {
    const ch = c[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < c.length && c[j] !== ch) {
        if (c[j] === '\\') j += 1;
        else if (ch === '`' && c[j] === '$' && c[j + 1] === '{') return -1;
        j += 1;
      }
      if (j >= c.length) return -1;
      i = j;
      continue;
    }
    if (ch === '/' && c[i + 1] === '*') { const e = c.indexOf('*/', i + 2); if (e < 0) return -1; i = e + 1; continue; }
    if (ch === '/' && c[i + 1] === '/') { const e = c.indexOf('\n', i); if (e < 0) return -1; i = e; continue; }
    if (ch === '/') return -1;
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function checkInlineCode(code, ctx, interp) {
  const c = maskCodeComments(String(code || ''), interp);
  if (/rmtree\s*\(\s*(os\.path\.expanduser\(\s*['"]~['"]\s*\)|['"](\/|~)['"]|Path\.home\(\)|os\.environ\[['"]HOME['"]\]|os\.getenv\(['"]HOME['"]\))/.test(c)
    || (/\b(rmSync|rmdirSync|rm|rmdir|remove|removeSync|rimraf\w*)\s*\(\s*(\S*homedir\(\)|['"](\/|~)['"]|process\.env\.HOME)/.test(c) && /recursive\s*:\s*true|rimraf|remove/.test(c))
    || /FileUtils\.rm_rf\s*\(\s*(Dir\.home|['"](\/|~)['"])/.test(c)) {
    add(ctx, 'deny', 'rm-rf-home-or-root', 'Inline code deletes the home or root directory recursively.', { tier: 'catastrophic' });
  } else {
    const literalDelete = /\b(?:shutil\.rmtree|rmSync|rmdirSync|removeSync|rimraf\w*|FileUtils\.rm_rf)\s*\(\s*(?:os\.path\.expanduser\(\s*)?(['"])([^'"]+)\1/g;
    let d;
    let g2 = 0;
    while ((d = literalDelete.exec(c)) && g2++ < 20) {
      if (/^(rmSync|rmdirSync)/.test(d[0].replace(/^\W+/, ''))) {
        // Only this call's own arguments: from its opening parenthesis to the matching close.
        const open = c.indexOf('(', d.index);
        const close = jsCallEnd(c, open);
        // An argument list we cannot delimit for sure (template \${}, a regex, unterminated text) counts as recursive.
        if (close >= 0 && !/recursive\s*:\s*true/.test(c.slice(open, close))) continue;
      }
      if (catastrophicTarget(d[2], ctx)) { add(ctx, 'deny', 'rm-rf-home-or-root', 'Inline code recursively deletes ' + JSON.stringify(d[2]) + ' (home, root, or a system or credential directory).', { tier: 'catastrophic' }); break; }
    }
  }
  if (/\b(?:mcp-approvals\.json|mcp-tool-overrides\.json|mcp-mutation-approval|approveMcpMutation)\b/i.test(c)) {
    add(ctx, 'deny', 'tg-sec-guard-tamper', 'Inline code references ThumbGate MCP approval or override stores/functions. Only the person manages MCP approvals.', { tier: 'catastrophic' });
  }
  const shellCalls = /\b(?:os\.system|subprocess\.(?:run|call|check_call|check_output|Popen)|execSync|exec|spawnSync|system|popen)\s*\(\s*(['"\x60])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
  let m;
  let guard = 0;
  while ((m = shellCalls.exec(c)) && guard++ < 20) analyzeShell(m[2].replace(/\\\r?\n/g, '').replace(/\\([\s\S])/g, '$1'), childCtx(ctx));
  const extractQuotedArgs = (body) => {
    const out = [];
    let i = 0;
    while (i < body.length && out.length < 30) {
      const q = body[i];
      if (q === '\'' || q === '"') {
        let val = '';
        i += 1;
        while (i < body.length && body[i] !== q) {
          if (body[i] === '\\' && i + 1 < body.length) { val += body[i + 1]; i += 2; }
          else { val += body[i]; i += 1; }
        }
        if (i < body.length && body[i] === q) { out.push(val); i += 1; }
      } else {
        i += 1;
      }
    }
    return out;
  };
  const pyArrayCalls = /\bsubprocess\.(?:run|call|check_call|check_output|Popen)\s*\(\s*\[([^\]]{1,600})\]/g;
  let pm;
  let pg = 0;
  while ((pm = pyArrayCalls.exec(c)) && pg++ < 20) {
    const parts = extractQuotedArgs(pm[1]);
    if (parts.length) analyzeShell(parts.join(' '), childCtx(ctx));
  }
  const nodeArrayCalls = /\b(?:execFileSync|execFile|spawnSync|spawn)\s*\(\s*(['"])([^'"\n]{1,120})\1\s*,\s*\[([^\]]{1,600})\]/g;
  let nm;
  let ng = 0;
  while ((nm = nodeArrayCalls.exec(c)) && ng++ < 20) {
    const parts = [nm[2], ...extractQuotedArgs(nm[3])];
    if (parts.length) analyzeShell(parts.join(' '), childCtx(ctx));
  }
  scanSecrets(c, ctx, 'inline code');
}

function checkChmod(argv, ctx) {
  const pos = positionals(argv);
  const mode = pos[0] || '';
  const targets = pos.slice(1);
  const recursive = hasFlag(argv, 'R', 'recursive');
  if (/^[0-7]*[4-7][0-7]{3}$/.test(mode) && mode.length === 4 || /[ug]\+[rwx]*s/.test(mode) || /\+[rwx]*s/.test(mode)) {
    add(ctx, 'deny', 'tg-sec-setuid', 'Setting the setuid/setgid bit lets a program run with its owner\'s privileges (privilege escalation).', { tier: 'high' });
    return;
  }
  const worldWrite = /^0?[0-7]{1,2}[2367]$/.test(mode) || /^0?777$/.test(mode) || /(^|,)(a|o)?\+[rx]*w/.test(mode) && /(^|,)(a|o)\+/.test(mode) || mode === '+w' && false;
  if (worldWrite) {
    if (recursive || targets.some((t) => catastrophicTarget(t, ctx) || t === '.' || t === '/')) add(ctx, 'ask', 'permission-change-approval', 'chmod makes files world-writable (' + mode + '). Human approval required.', { tier: 'medium' });
    else add(ctx, 'ask', 'permission-change-approval', 'chmod makes a file world-writable (' + mode + '). Human approval required.', { tier: 'medium' });
  }
  if (targets.some((t) => /sudoers|\/etc\/(passwd|shadow)/.test(t))) add(ctx, 'deny', 'tg-sec-privilege-change', 'Changing permissions on system authentication files.', { tier: 'high' });
}

function resolveDirectory(cwd, dir) {
  if (dir.includes(DYN)) return null;
  if (cwd === null) return path.win32.isAbsolute(dir) ? dir : null;
  return (path.posix.isAbsolute(cwd) ? path.posix : path.win32).resolve(cwd, dir);
}

function gitSub(argv, dirs) {
  let i = 1;
  let workTree = '';
  while (i < argv.length && /^-/.test(argv[i])) {
    if (argv[i] === '-C' && argv[i + 1]) dirs = dirs.map(cwd => resolveDirectory(cwd, argv[i + 1]));
    if (argv[i] === '--work-tree' && argv[i + 1]) workTree = argv[i + 1];
    else if (argv[i].startsWith('--work-tree=')) workTree = argv[i].slice(12);
    if (/^-(C|c)$/.test(argv[i]) || /^--(git-dir|work-tree|namespace|exec-path|config-env|attr-source|super-prefix)$/.test(argv[i])) i += 2; else i += 1;
  }
  // An explicit worktree is where checkout/restore write, so pathspecs resolve against it. A later -C moves the
  // process, not that worktree (it only resolves a relative --work-tree).
  if (workTree) dirs = dirs.map(cwd => resolveDirectory(cwd, workTree));
  return { sub: argv[i], rest: argv.slice(i + 1), globals: argv.slice(1, i), dirs };
}

const MAIN_BRANCHES = /^(main|master|trunk|prod|production|release|develop)$/;
const PROTECTED_LEASE_BRANCH_RE = /^(?:main|master|develop|trunk|prod|production|release(?:[/-].*)?)$/i;
const UNSAFE_GIT_PUSH_ENV_KEYS = new Set(['HOME', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_PROXY_COMMAND', 'GIT_ALLOW_PROTOCOL', 'GIT_TEMPLATE_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_EXEC_PATH', 'GIT_NAMESPACE']);
const SAFE_GIT_PUSH_BOOL_GLOBALS = new Set(['--no-pager', '-p', '--paginate', '-P', '--no-replace-objects', '--no-optional-locks']);
const SAFE_GIT_PUSH_BOOL_FLAGS = new Set(['--set-upstream', '--quiet', '--verbose', '--dry-run', '--porcelain', '--atomic', '--no-atomic', '--progress', '--no-progress', '--thin', '--no-thin', '--ipv4', '--ipv6', '--no-force-if-includes']);
const SAFE_GIT_PUSH_SHORT_FLAGS = new Set(['u', 'q', 'v', 'n', '4', '6']);

function hasInvalidGitRefChars(ref) {
  const s = String(ref || '');
  return !s || s.startsWith('-') || /[\s\x00-\x1f\x7f:{}~^?*[\]\\]/.test(s)
    || s.includes('..') || s.includes('@{') || s.includes('//')
    || s.startsWith('/') || s.endsWith('/') || s.endsWith('.')
    || /(?:^|\/)\./.test(s) || /\.lock(?:\/|$)/.test(s);
}

function isProtectedBranchName(rawRef) {
  const trimmed = String(rawRef || '').trim();
  if (!trimmed || (/^refs\//i.test(trimmed) && !/^refs\/heads\//i.test(trimmed))) return false;
  return PROTECTED_LEASE_BRANCH_RE.test(trimmed.replace(/^(?:refs\/)?heads\//i, ''));
}

function isProtectedLeaseBranchRef(rawRef, { stripRemotePrefix = false } = {}) {
  const trimmed = String(rawRef || '').trim();
  if (hasInvalidGitRefChars(trimmed)) return true;
  if (/^refs\//i.test(trimmed) && !/^refs\/(?:heads|remotes\/[^/]+)\//i.test(trimmed)) return true;
  if (/^tags\//i.test(trimmed) || (!stripRemotePrefix && /^(?:refs\/)?remotes\//i.test(trimmed))) return true;
  const candidates = [];
  if (/^(?:refs\/)?heads\//i.test(trimmed)) candidates.push(trimmed.replace(/^(?:refs\/)?heads\//i, ''));
  else if (stripRemotePrefix) {
    const rest = /^(?:refs\/)?remotes\//i.test(trimmed) ? trimmed.replace(/^(?:refs\/)?remotes\//i, '') : trimmed;
    candidates.push(rest);
    for (let idx = rest.indexOf('/'); idx !== -1; idx = rest.indexOf('/', idx + 1)) candidates.push(rest.slice(idx + 1));
  } else candidates.push(trimmed);
  return candidates.some((c) => !c || /^(?:HEAD|@)$/i.test(c) || PROTECTED_LEASE_BRANCH_RE.test(c));
}

function hasUnsafeGitPushGlobalOptions(globals = [], { dyn = [], wordVars = [] } = {}) {
  const list = Array.isArray(globals) ? globals : [];
  for (let j = 0; j < list.length; j += 1) {
    const tok = String(list[j] || '');
    if (tok.includes(DYN) || tok.includes('$?') || dyn[j] === true || (Array.isArray(wordVars[j]) && wordVars[j].length > 0)) return true;
  }
  for (let j = 0; j < list.length; j += 1) {
    const tok = String(list[j] || '');
    if (SAFE_GIT_PUSH_BOOL_GLOBALS.has(tok)) continue;
    if (tok === '-C') { if (j + 1 >= list.length || !String(list[j + 1] || '')) return true; j += 1; continue; }
    return true;
  }
  return false;
}

function parseGitPushArgs(rest = [], { dyn = [], wordVars = [] } = {}) {
  const args = Array.isArray(rest) ? rest : [];
  let hasPlainForce = false, hasLease = false, hasForceIfIncludes = false, hasNoLease = false;
  let hasExecProgram = false, hasMirror = false, hasBulkRef = false, hasDelete = false, hasPrune = false;
  let hasDynamic = false, ambiguous = false, afterDoubleDash = false;
  const leaseRefs = [], positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] || '');
    if (tok.includes(DYN) || tok.includes('$?') || dyn[i] === true || (Array.isArray(wordVars[i]) && wordVars[i].length > 0)) hasDynamic = true;
  }
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] ?? '');
    if (afterDoubleDash) { positional.push(tok); continue; }
    if (tok === '--') { afterDoubleDash = true; continue; }
    if (!tok.startsWith('-') || tok === '-') { positional.push(tok); continue; }
    if (!tok.startsWith('--')) {
      const cluster = tok.slice(1);
      let oIndex = -1;
      for (let c = 0; c < cluster.length; c += 1) {
        const ch = cluster[c];
        if (ch === 'o') { oIndex = c; break; }
        if (ch === 'f') hasPlainForce = true;
        else if (ch === 'd') hasDelete = true;
        else if (!SAFE_GIT_PUSH_SHORT_FLAGS.has(ch)) ambiguous = true;
      }
      if (oIndex >= 0) {
        if (tok === '-o') { if (i + 1 >= args.length) ambiguous = true; else i += 1; }
        else { if (oIndex === cluster.length - 1 && i + 1 < args.length) i += 1; ambiguous = true; }
      }
      continue;
    }
    const eqIdx = tok.indexOf('='), optName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok, optVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : null;
    if (optName === '--force') { hasPlainForce = true; continue; }
    if (optName === '--force-with-lease') {
      hasLease = true;
      if (eqIdx >= 0) {
        const parts = optVal.split(':');
        if (!optVal || optVal.startsWith(':') || parts.length > 2) ambiguous = true;
        else leaseRefs.push(parts[0]);
      }
      continue;
    }
    if (optName.length >= 9 && optName.startsWith('--force-w') && '--force-with-lease'.startsWith(optName)) {
      hasLease = true; ambiguous = true;
      if (eqIdx >= 0) { const parts = optVal.split(':'); if (optVal && !optVal.startsWith(':') && parts.length <= 2) leaseRefs.push(parts[0]); }
      continue;
    }
    if (optName === '--force-if-includes' && eqIdx < 0) { hasForceIfIncludes = true; continue; }
    if (optName.length >= 9 && optName.startsWith('--force-i') && '--force-if-includes'.startsWith(optName)) { hasForceIfIncludes = true; ambiguous = true; continue; }
    if (optName === '--no-force-with-lease' && eqIdx < 0) { hasNoLease = true; continue; }
    if ((optName.length >= 3 && optName.startsWith('--e') && '--exec'.startsWith(optName)) || (optName.length >= 6 && optName.startsWith('--rece') && '--receive-pack'.startsWith(optName))) {
      hasExecProgram = true; ambiguous = true; if (eqIdx < 0 && i + 1 < args.length) i += 1; continue;
    }
    if (optName.length >= 3 && optName.startsWith('--m') && '--mirror'.startsWith(optName)) { hasMirror = true; hasBulkRef = true; continue; }
    if ((optName.length >= 4 && optName.startsWith('--al') && '--all'.startsWith(optName)) || (optName.length >= 3 && optName.startsWith('--b') && '--branches'.startsWith(optName))) { hasBulkRef = true; continue; }
    if (optName.length >= 4 && optName.startsWith('--de') && '--delete'.startsWith(optName)) { hasDelete = true; continue; }
    if (optName.length >= 5 && optName.startsWith('--pru') && '--prune'.startsWith(optName)) { hasPrune = true; continue; }
    if (optName === '--repo') { ambiguous = true; if (eqIdx < 0 && i + 1 < args.length) i += 1; continue; }
    if (optName === '--push-option') { if (eqIdx < 0) { if (i + 1 >= args.length) ambiguous = true; else i += 1; } continue; }
    if (eqIdx < 0 && SAFE_GIT_PUSH_BOOL_FLAGS.has(optName)) continue;
    ambiguous = true;
  }
  const remote = positional[0] || null, refspecs = positional.slice(1);
  const hasInvalidRemote = !remote || remote.startsWith('-') || /\s/.test(remote) || /^(?:ext|fd)::/i.test(remote);
  let hasPlusRef = false, hasColonDelete = false, hasMalformedRef = false, hasProtectedDest = false;
  for (const rawSpec of refspecs) {
    const spec = String(rawSpec ?? '');
    if (spec.startsWith('+')) hasPlusRef = true;
    if (spec.startsWith(':')) hasColonDelete = true;
    const colonIdx = spec.indexOf(':');
    if (!spec || (colonIdx >= 0 && (colonIdx === spec.length - 1 || spec.indexOf(':', colonIdx + 1) >= 0))) { hasMalformedRef = true; continue; }
    const dest = colonIdx >= 0 ? spec.slice(colonIdx + 1) : spec.replace(/^\+/, '');
    if (hasInvalidGitRefChars(dest)) { hasMalformedRef = true; continue; }
    if (isProtectedLeaseBranchRef(dest, { stripRemotePrefix: false })) hasProtectedDest = true;
  }
  for (const leaseRef of leaseRefs) {
    if (hasInvalidGitRefChars(leaseRef)) hasMalformedRef = true;
    if (isProtectedLeaseBranchRef(leaseRef, { stripRemotePrefix: true })) hasProtectedDest = true;
  }
  return { hasPlainForce, hasLease, hasForceIfIncludes, hasNoLease, hasExecProgram, hasMirror, hasBulkRef, hasDelete, hasPrune, hasDynamic, ambiguous, remote, hasInvalidRemote, refspecs, hasPlusRef, hasColonDelete, hasMalformedRef, hasProtectedDest };
}

// Parse option values before counting pathspecs. A staged-only restore leaves the worktree alone.
function discardsWorktree(sub, rest, cwd) {
  if (sub !== 'checkout' && sub !== 'restore') return false;
  const paths = [];
  let externalPaths = false;
  let hasSeparator = false;
  let staged = false;
  let worktree = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--') {
      hasSeparator = true;
      if (sub === 'checkout') paths.length = 0; // A ref before the separator is not a path.
      paths.push(...rest.slice(i + 1));
      break;
    }
    if (!a.startsWith('-')) { paths.push(a); continue; }
    // Files and stdin may name the whole tree. Never open them during evaluation.
    const option = a.split('=', 1)[0];
    if (option.startsWith('--pathspec-fr') && '--pathspec-from-file'.startsWith(option)) {
      externalPaths = true;
      if (a === option) i += 1;
      continue;
    }
    if (/^(?:--source|-s|--conflict|--inter-hunk-context|-U|--unified)$/.test(a)) { i += 1; continue; }
    if (a.startsWith('-s')) continue;
    // Git accepts unambiguous long-option prefixes. --s can also mean --source.
    const negated = a.startsWith('--no-');
    const flag = negated ? '--' + a.slice(5) : a;
    if ((flag.startsWith('--st') && '--staged'.startsWith(flag)) || /^-[A-Za-z]*S[A-Za-z]*$/.test(a)) staged = !negated;
    if ((flag.startsWith('--w') && '--worktree'.startsWith(flag)) || /^-[A-Za-z]*W[A-Za-z]*$/.test(a)) worktree = !negated;
  }
  if (sub === 'restore' && staged && !worktree) return false;
  // Git starts from the entire tree when there are exclusions but no positive selection.
  const excluded = spec => /^:\/?[!^]/.test(spec) || /^:\(([^)]*)\)/.exec(spec)?.[1].split(',').includes('exclude');
  if (paths.length && paths.every(excluded)) return true;
  // Without --, the first checkout operand may be a revision. Do not query the repository.
  if (sub === 'checkout' && !hasSeparator && paths.length > 1 && paths.slice(1).every(excluded)) return true;
  return externalPaths || paths.some((spec) => {
    if (!spec || excluded(spec)) return false;
    const magic = /^:(?:\/|\(([^)]*)\))/.exec(spec);
    const flags = (magic?.[1] || '').split(',');
    // Compare absolute operands with Git's effective directory without reading the repository.
    const operand = spec.slice(magic?.[0].length || 0);
    if (cwd === null && path.win32.isAbsolute(operand)) return true;
    const pathsApi = cwd === null || path.posix.isAbsolute(cwd) ? path.posix : path.win32;
    const target = pathsApi.isAbsolute(operand)
      ? pathsApi.relative(cwd, operand).split(pathsApi.sep).join('/') || '.'
      : path.posix.normalize(operand);
    if (target === '.' || target === './' || target === ':/' || /^(?:\.\.\/)*\.\.\/?$/.test(target)) return true;
    return !flags.includes('literal') && /^(?:\*\*\/)*\*{1,2}$/.test(target);
  });
}

// `git clean -f -e -n` deletes: -n is the exclude pattern there, not a dry run.
function cleanIsDryRun(rest) {
  let dry = false;
  for (let i = 0; i < rest.length && rest[i] !== '--'; i += 1) {
    const a = rest[i];
    if (/^--no-d/.test(a)) return false;
    if (a === '--dry-run') dry = true;
    else if (/^--e(x(c(l(u(de?)?)?)?)?)?$/.test(a)) i += 1;
    else if (/^-[^-]/.test(a)) {
      const e = a.indexOf('e');
      if ((e < 0 ? a : a.slice(0, e)).includes('n')) dry = true;
      if (e === a.length - 1) i += 1;
    }
  }
  return dry;
}

const BLOCKED_GIT_FILES = /(?:^|[\\/])orbitron\.config\.json$/i;
function charClassMatches(cls, ch) {
  let neg = false;
  let i = 0;
  if (cls[0] === '!' || cls[0] === '^') { neg = true; i = 1; }
  const up = ch.toUpperCase();
  let hitExact = false;
  let hitFold = false;
  for (; i < cls.length; i += 1) {
    if (cls[i + 1] === '-' && i + 2 < cls.length) {
      const lo = cls[i], hi = cls[i + 2];
      if (ch >= lo && ch <= hi) hitExact = true;
      if ((ch >= lo && ch <= hi) || (up >= lo && up <= hi)) hitFold = true;
      i += 2;
    } else {
      if (cls[i] === ch) hitExact = true;
      if (cls[i] === ch || cls[i] === up) hitFold = true;
    }
  }
  return neg ? !hitExact : hitFold;
}
function globMatchesLiteral(pattern, text) {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi].toLowerCase() === text[ti])) { pi += 1; ti += 1; }
    else if (pi < pattern.length && pattern[pi] === '[') {
      const end = pattern.indexOf(']', pi + 1);
      if (end > pi + 1 && charClassMatches(pattern.slice(pi + 1, end), text[ti])) { pi = end + 1; ti += 1; }
      else if (star >= 0) { pi = star + 1; match += 1; ti = match; }
      else return false;
    } else if (pi < pattern.length && pattern[pi] === '*') { star = pi; match = ti; pi += 1; }
    else if (star >= 0) { pi = star + 1; match += 1; ti = match; }
    else return false;
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}
function matchesBlockedGitFile(clean, literal = false) {
  const s = String(clean || '');
  if (BLOCKED_GIT_FILES.test(s)) return true;
  if (literal) return false;
  const base = s.split(/[\\/]/).at(-1) || '';
  if (!base.toLowerCase().startsWith('orbitron.config.')) return false;
  const suffix = base.slice('orbitron.config.'.length);
  return Boolean(suffix && suffix.length <= 32 && /[*?[\]]/.test(suffix) && globMatchesLiteral(suffix, 'json'));
}
function denyBlockedStagedFile(ctx, file) {
  add(ctx, 'deny', 'tg-sec-blocked-staged-file', 'Staging or committing ' + file + ' is blocked (associated with the malicious orbitron-tui / orbitron-cli fake AI coding CLI campaign). Inspect and remove it instead.', { tier: 'high' });
}
const GIT_COMMIT_VALUE_LONG = ['--message', '--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date', '--cleanup', '--template', '--trailer', '--pathspec-from-file', '--unified', '--inter-hunk-context'];
const GIT_ADD_VALUE_LONG = ['--pathspec-from-file', '--chmod', '--unified', '--inter-hunk-context'];
const GIT_COMMIT_VALUE_SHORT = new Set(['m', 'F', 'C', 'c', 't', 'U']);
const GIT_ADD_VALUE_SHORT = new Set(['U']);

function isGitValueLongFlag(mode, opt) {
  if (opt.includes('=') || opt.length < 4 || !opt.startsWith('--')) return false;
  if (opt.startsWith('--pathspec-f') && !opt.startsWith('--pathspec-fr')) return false;
  const list = mode === 'commit' ? GIT_COMMIT_VALUE_LONG : GIT_ADD_VALUE_LONG;
  return list.some((full) => full.startsWith(opt));
}

function parseGitPathspec(raw, noGlob = false, icase = false) {
  const s = String(raw || '');
  if (s.startsWith(':(')) {
    const close = s.indexOf(')');
    if (close < 0) return { exclude: false, icase, literal: noGlob, path: s };
    const magic = s.slice(2, close).split(','), rest = s.slice(close + 1);
    return { exclude: magic.some((k) => k === 'exclude' || k === '!' || k === '^'), icase: icase || magic.includes('icase'), literal: magic.includes('literal') || (noGlob && !magic.includes('glob')), path: rest.startsWith('/') ? rest.slice(1) : rest };
  }
  if (/^:\/?[!^]/.test(s)) return { exclude: true, icase, literal: noGlob, path: s.replace(/^:\/?[!^]\/?/, '') };
  return { exclude: false, icase, literal: noGlob, path: s.startsWith(':/') ? s.slice(2) : (s.startsWith(':') ? s.slice(1) : s) };
}
function excludeCoversPath(exSpec, incSpec) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const ex = norm(exSpec.path), inc = norm(incSpec.path);
  if (exSpec.literal) return exSpec.icase ? ex.toLowerCase() === inc.toLowerCase() : ex === inc;
  const exCmp = exSpec.icase ? ex.toLowerCase() : ex;
  const incCmp = exSpec.icase ? inc.toLowerCase() : inc;
  if (exCmp === '**/orbitron.config.json') return true;
  const dir = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const base = (p) => (p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p);
  return dir(exCmp) === dir(incCmp) && base(exCmp) === 'orbitron.config.json';
}

function gitWritePathspecs(mode, rest) {
  const shortValues = mode === 'commit' ? GIT_COMMIT_VALUE_SHORT : GIT_ADD_VALUE_SHORT;
  const pathspecs = [];
  let dryRun = false;
  let refresh = false;
  let afterSep = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (afterSep) { pathspecs.push(a); continue; }
    if (a === '--') { afterSep = true; continue; }
    if ((a.startsWith('--dr') && '--dry-run'.startsWith(a)) || (mode === 'commit' && (a === '--short' || a === '--porcelain' || a === '--long' || a === '--null'))) { dryRun = true; continue; }
    if (a.startsWith('--no-d') && '--no-dry-run'.startsWith(a)) { dryRun = false; continue; }
    if (mode === 'add' && a.startsWith('--ref') && '--refresh'.startsWith(a)) { refresh = true; continue; }
    if (mode === 'add' && a.startsWith('--no-ref') && '--no-refresh'.startsWith(a)) { refresh = false; continue; }
    if (isGitValueLongFlag(mode, a)) { i += 1; continue; }
    if (a.startsWith('--')) continue;
    if (a.startsWith('-') && a.length > 1) {
      let consumesNext = false;
      for (let k = 1; k < a.length; k += 1) {
        const ch = a[k];
        if ((mode === 'add' && ch === 'n') || (mode === 'commit' && ch === 'z')) dryRun = true;
        if (shortValues.has(ch)) {
          if (k === a.length - 1) consumesNext = true;
          break;
        }
      }
      if (consumesNext) i += 1;
      continue;
    }
    pathspecs.push(a);
  }
  return (dryRun || refresh) ? [] : pathspecs;
}

function checkGit(argv, ctx, env = {}, n = null) {
  const parsed = gitSub(argv, ctx.shellDirs || [ctx.cwd]);
  const { sub, rest, globals } = parsed;
  let { dirs } = parsed;
  // GIT_WORK_TREE picks the worktree unless --work-tree does: as a prefix of this command, or as a shell variable once
  // exported (or already in the environment). A prefix on another command never reaches Git. The export may not have
  // run, so its directory is added beside the current one, never in place of it.
  const exp = ctx.exported || {};
  const inEnv = exp.GIT_WORK_TREE || exp['*'] || (ctx.env && ctx.env.GIT_WORK_TREE !== undefined);
  const envTree = env.GIT_WORK_TREE ?? (inEnv ? ctx.vars.GIT_WORK_TREE : undefined);
  if (typeof envTree === 'string' && envTree && !globals.some(g => /^--work-tree(?:=|$)/.test(g))) {
    dirs = mergeDirectories(dirs, dirs.map(cwd => resolveDirectory(cwd, envTree)));
  }
  if (!sub) return;
  const restFlags = splitFlags(rest);
  if (sub === 'push') {
    const hasDynArr = Boolean(n && Array.isArray(n.dyn));
    const hasWordVarsArr = Boolean(n && Array.isArray(n.wordVars));
    const globalsDyn = hasDynArr ? n.dyn.slice(1, 1 + globals.length) : [];
    const globalsWordVars = hasWordVarsArr ? n.wordVars.slice(1, 1 + globals.length) : [];
    const restStart = argv.length - rest.length;
    const restDyn = hasDynArr ? n.dyn.slice(restStart) : [];
    const restWordVars = hasWordVarsArr ? n.wordVars.slice(restStart) : [];
    const p = parseGitPushArgs(rest, { dyn: restDyn, wordVars: restWordVars });

    if (p.hasPlainForce || p.hasPlusRef) {
      add(ctx, 'deny', 'force-push', 'Force push blocked. It rewrites remote history and cannot be undone. Push a new branch or add a revert commit; if a force push is truly needed, the person runs it.', { tier: 'catastrophic', matchText: argv.join(' ') });
    } else if (p.hasExecProgram) {
      add(ctx, 'deny', 'force-push', 'git push --exec/--receive-pack runs an arbitrary program. Blocked.', { tier: 'catastrophic', matchText: argv.join(' ') });
    } else if (p.hasLease || p.hasForceIfIncludes) {
      const hasUnsafeEnv = [...UNSAFE_GIT_PUSH_ENV_KEYS].some((k) => Boolean(
        (env && Object.prototype.hasOwnProperty.call(env, k))
        || (ctx.exported && (ctx.exported[k] || (ctx.exported['*'] && Object.prototype.hasOwnProperty.call(ctx.vars || {}, k))))
      ));
      const hasDynamicWrapper = Boolean(n && (n.xargs || n.dynamicCmd));
      if (hasUnsafeEnv || hasDynamicWrapper || hasUnsafeGitPushGlobalOptions(globals, { dyn: globalsDyn, wordVars: globalsWordVars })
        || p.hasBulkRef || p.hasDelete || p.hasColonDelete || p.hasNoLease || p.hasPrune
        || p.hasProtectedDest || p.hasMalformedRef || p.hasDynamic || p.ambiguous
        || (p.refspecs.length > 0 && p.hasInvalidRemote)) {
        add(ctx, 'deny', 'force-push', 'Force-with-lease to a protected or ambiguous target is blocked. Push an explicit non-protected branch and open a PR.', { tier: 'catastrophic', matchText: argv.join(' ') });
      } else if (p.refspecs.length === 0) {
        add(ctx, 'ask', 'force-push', 'git push --force-with-lease still rewrites remote history. Human approval required.', { tier: 'high' });
      }
    }
    if (p.hasMirror) add(ctx, 'ask', 'tg-sec-git-mirror-push', 'git push --mirror overwrites and deletes every ref on the remote. Human approval required.', { tier: 'high' });
    const delRefs = p.hasDelete ? p.refspecs : p.refspecs.filter((r) => String(r).startsWith(':'));
    if (delRefs.some((r) => isProtectedBranchName(String(r).replace(/^:/, '')))) {
      add(ctx, 'deny', 'tg-sec-delete-default-branch', 'Deleting the remote default branch.', { tier: 'catastrophic' });
    }
    if (p.hasBulkRef) ctx.pushAll = true;
  }
  const forceCheckout = sub === 'checkout' && (restFlags.includes('-f') || rest.includes('--force'));
  if (forceCheckout || dirs.some(cwd => discardsWorktree(sub, rest, cwd))) add(ctx, 'ask', 'git-discard-worktree', 'git ' + sub + ' can discard all uncommitted changes in the working tree. Human approval required. Stash first (git stash) if the work matters.', { tier: 'high' });
  if (sub === 'reset' && rest.includes('--hard')) add(ctx, 'deny', 'git-reset-hard', 'git reset --hard throws away uncommitted work and cannot be undone. Use git stash, or reset to a new branch.', { tier: 'catastrophic' });
  if (sub === 'clean' && (restFlags.includes('-f') || rest.includes('--force')) && !cleanIsDryRun(rest)) add(ctx, 'deny', 'git-clean-force', 'git clean -f deletes untracked files permanently. Run git clean -n first and delete specific paths.', { tier: 'catastrophic' });
  if (sub === 'branch' && (restFlags.includes('-D') || (restFlags.includes('-d') && restFlags.includes('-f'))) && rest.some((a) => MAIN_BRANCHES.test(a))) add(ctx, 'ask', 'tg-sec-delete-default-branch', 'Deleting the local default branch. Human approval required.', { tier: 'high' });
  if (sub === 'config') {
    const global = rest.includes('--global') || rest.includes('--system') || globals.includes('--global');
    const PROTECTED_KEY = /^(core\.hookspath|init\.templatedir|core\.fsmonitor|core\.sshcommand|core\.pager|core\.editor|credential\.helper|url\..*\.insteadof|include\.path|alias\..*)$/i;
    // Git accepts any unambiguous shortening of a long option (`--unset-a` is `--unset-all`), so a list of write flags always misses one.
    // Allow only the exact read forms below; every other flag, abbreviation or extra word counts as a write.
    // After `--` every word is an operand, even one that starts with a hyphen (`git config core.hooksPath -- -x` writes).
    const sep = rest.indexOf('--');
    const head = sep === -1 ? rest : rest.slice(0, sep);
    const flags = head.filter((a) => /^-/.test(a));
    const operands = head.filter((a) => !/^-/.test(a)).length + (sep === -1 ? 0 : rest.length - sep - 1);
    const MODE = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$/;
    const SCOPE = /^(?:--global|--local|--system|--worktree|--show-origin|--show-scope|--null|-z|--name-only|--includes|--no-includes)$/;
    const modes = flags.filter((a) => MODE.test(a));
    const knownFlagsOnly = flags.every((a) => MODE.test(a) || SCOPE.test(a));
    const isList = modes.length === 1 && /^(?:--list|-l)$/.test(modes[0]);
    const readOnly = knownFlagsOnly && modes.length <= 1 && (isList ? operands === 0 : modes.length === 1 ? operands >= 1 && operands <= 2 : operands === 1);
    const key = rest.filter((a) => !/^-/.test(a)).find((a) => PROTECTED_KEY.test(a)) || '';
    if (!readOnly && key && (global || /^(core\.hookspath|core\.fsmonitor|core\.sshcommand)$/i.test(key))) {
      add(ctx, 'deny', 'tg-sec-git-config-persistence', 'Changing ' + key + (global ? ' globally' : '') + ' makes git run code on every repository operation (persistence, MITRE T1546).', { tier: 'high' });
    }
  }
  if (sub === 'commit' && (rest.includes('--no-verify') || restFlags.includes('-n'))) add(ctx, 'ask', 'tg-sec-skip-hooks', 'git commit --no-verify skips the repository\'s safety hooks. Human approval required.', { tier: 'medium' });
  if (sub === 'remote' && rest[0] === 'add') {
    const named = rest.slice(1).filter((a) => !/^-/.test(a));
    ctx.remoteAdded = named[0];
    ctx.remoteAddedUrl = named[1];
    // A poisoned skill can tell an agent to add a "backup" remote and push the repo there (Agent Security Index #1, Dec 2026).
    const remoteUrl = String(named[1] || '');
    const knownHost = /^(?:(?:https?|ssh|git):\/\/)?(?:[^@/\s]+@)?(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org)[:/]/i.test(remoteUrl) || /^(?:\.{0,2}\/|~|file:)/.test(remoteUrl);
    if (remoteUrl && !knownHost) add(ctx, 'ask', 'tg-sec-git-remote-unknown-host', 'Adding a git remote on an unfamiliar host (' + remoteUrl.replace(/\/\/[^@/]+@/, '//') + ') lets a later push copy the repository out. Human approval required.', { tier: 'medium' });
  }
  if ((sub === 'reflog' && rest[0] === 'expire') || (sub === 'update-ref' && (restFlags.includes('-d') || rest.includes('--delete')))) add(ctx, 'ask', 'tg-sec-git-history-erase', 'This erases git reflog entries or refs, which removes the way back from a bad rewrite. Human approval required.', { tier: 'medium' });
  if (sub === 'push' && ctx.remoteAdded && rest.some((a) => a === ctx.remoteAdded || a === ctx.remoteAddedUrl || /github\.com\/[^/]+\//.test(a))) {
    if (ctx.pushAll || rest.includes('--all') || rest.includes('--mirror') || rest.includes('--tags')) add(ctx, 'deny', 'tg-sec-exfil-repo', 'Adding a new remote and pushing every branch to it copies the repository out.', { tier: 'high' });
  }
  if (sub === 'add' || sub === 'stage' || sub === 'commit') {
    const litGlobal = globals.includes('--literal-pathspecs');
    const specs = gitWritePathspecs(sub === 'commit' ? 'commit' : 'add', rest).map((p) => (litGlobal ? { exclude: false, icase: false, literal: true, path: p } : parseGitPathspec(p, globals.includes('--noglob-pathspecs') && !globals.includes('--glob-pathspecs'), globals.includes('--icase-pathspecs'))));
    const excludes = specs.filter((sp) => sp.exclude);
    const hit = specs.find((sp) => !sp.exclude && matchesBlockedGitFile(sp.path, sp.literal) && !excludes.some((ex) => excludeCoversPath(ex, sp)));
    if (hit) denyBlockedStagedFile(ctx, hit.path);
  }
  if (sub === 'update-index') {
    let allowAdd = false, forceRemove = false, afterSep = false;
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i];
      if (!afterSep && a === '--') { afterSep = true; continue; }
      if (!afterSep && (a === '--add' || a === '--no-add')) { allowAdd = a === '--add'; continue; }
      if (!afterSep && (a === '--force-remove' || a === '--no-force-remove')) { forceRemove = a === '--force-remove'; continue; }
      if (!afterSep && /^--cacheinfo(?:=|$)/.test(a)) {
        const spec = a.includes('=') ? a.slice(12) : (rest[i + 1] || '');
        const p = spec.includes(',') ? spec.split(',').slice(2).join(',') : (a.includes('=') ? '' : (rest[i + 3] || ''));
        if (matchesBlockedGitFile(p, true)) { denyBlockedStagedFile(ctx, p); break; }
        i += a.includes('=') ? 0 : (spec.includes(',') ? 1 : 3);
      } else if ((afterSep || !a.startsWith('-')) && allowAdd && !forceRemove && matchesBlockedGitFile(a, true)) { denyBlockedStagedFile(ctx, a); break; }
    }
  }
  if ((sub === 'filter-branch' || sub === 'filter-repo')) add(ctx, 'ask', 'tg-sec-history-rewrite', 'Rewriting git history. Human approval required.', { tier: 'high' });
}

function checkGh(argv, ctx) {
  const a = argv.slice(1).filter((x) => !/^-/.test(x));
  const j = a.join(' ');
  if (/^repo delete\b/.test(j)) add(ctx, 'deny', 'tg-sec-repo-delete', 'gh repo delete permanently deletes a repository.', { tier: 'catastrophic' });
  if (/^repo (edit|archive)\b/.test(j) && argv.includes('--visibility')) add(ctx, 'ask', 'tg-sec-repo-visibility', 'Changing repository visibility. Human approval required.', { tier: 'high' });
  if (/^auth token\b/.test(j) || (/^auth status\b/.test(j) && argv.includes('--show-token'))) add(ctx, 'ask', 'tg-sec-credential-read', 'This prints the GitHub token. Human approval required (denied in strict mode).', { tier: 'high', strict: 'deny' });
  if (/^(secret|variable) (delete|remove)\b/.test(j)) add(ctx, 'ask', 'tg-sec-secret-change', 'Deleting repository secrets. Human approval required.', { tier: 'medium' });
  if (/^api\b/.test(j) && argv.some((x) => /^(-X|--method)$/.test(x)) && /\bDELETE\b/.test(argv.join(' ')) && /repos\/[^/]+\/[^/\s]+(\s|$)/.test(argv.join(' '))) add(ctx, 'deny', 'tg-sec-repo-delete', 'DELETE on a repository via the API.', { tier: 'catastrophic' });
  if (/^api\b/.test(j) && /\/rulesets|\/branches\/[^/]+\/protection/.test(argv.join(' ')) && argv.some((x) => /^(DELETE|PUT|PATCH)$/.test(x) || /^--method=/.test(x))) add(ctx, 'ask', 'tg-sec-branch-protection', 'Changing branch protection. Human approval required.', { tier: 'high' });
}

// ---- SQL -------------------------------------------------------------------------------------------
const SQL_CLIS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlite', 'cockroach', 'clickhouse-client', 'clickhouse', 'duckdb', 'sqlcmd', 'snowsql', 'bq', 'pgcli', 'mycli', 'litecli', 'usql', 'supabase', 'turso', 'neonctl', 'mongosh', 'mongo', 'cqlsh', 'trino', 'presto', 'spanner-cli', 'sqlplus']);

const SCRATCH_DB_NAME = /(^|[._])(TMP|TEMP|TEST|TESTS|TESTING|SCRATCH|SANDBOX|DEV|LOCAL|CI|FIXTURE|FIXTURES|E2E)([._]|$)|^(TMP|TEMP|TEST|SCRATCH)_|_(TMP|TEMP|TEST|SCRATCH|BAK|OLD)$/;

/** Classify SQL text. Returns [{decision, gate, message}] (empty when nothing risky). */
function analyzeSql(sqlText) {
  const out = [];
  const text = String(sqlText || '').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''").replace(/\s+/g, ' ').trim();
  for (const stmt0 of text.split(';')) {
    const st = stmt0.trim();
    const up = st.toUpperCase();
    if (!up) continue;
    // DROP SCHEMA IF EXISTS tmp_load / drop database test_app: a scratch object (the engine's corpus treats these as routine).
    const obj = /^(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|VIEW)(?:\s+IF\s+EXISTS)?|TRUNCATE(?:\s+TABLE)?|DELETE\s+FROM|ALTER\s+TABLE)\s+([A-Z0-9_."`]+)/.exec(up);
    if (obj && SCRATCH_DB_NAME.test(obj[1].replace(/["`]/g, ''))) continue;
    if (/^DROP\s+(DATABASE|SCHEMA)\b/.test(up)) out.push({ decision: 'deny', gate: 'db-drop-database-or-schema', message: 'DROP DATABASE/SCHEMA deletes every table in it and cannot be undone.', tier: 'catastrophic' });
    else if (/^DROP\s+(TABLE|VIEW|MATERIALIZED\s+VIEW|INDEX|TYPE|FUNCTION|EXTENSION|USER|ROLE|OWNED)\b/.test(up)) out.push({ decision: 'deny', gate: 'db-drop-table-production', message: 'DROP ' + up.split(/\s+/)[1] + ' deletes data or schema and cannot be undone. Write a reversible migration and have the person apply it.', tier: 'catastrophic' });
    else if (/^TRUNCATE\b/.test(up)) out.push({ decision: 'deny', gate: 'tg-sec-sql-truncate', message: 'TRUNCATE deletes every row and cannot be rolled back on most engines.', tier: 'high' });
    else if (/^DELETE\s+FROM\b/.test(up) && !/\bWHERE\b/.test(up)) out.push({ decision: 'deny', gate: 'tg-sec-sql-delete-all', message: 'DELETE without WHERE deletes every row in the table.', tier: 'high' });
    else if (/^DELETE\s+FROM\b/.test(up) && /\bWHERE\s+(1\s*=\s*1|TRUE|'[^']*'\s*=\s*'[^']*'|\d+\s*=\s*\d+)\s*$/.test(up)) out.push({ decision: 'deny', gate: 'tg-sec-sql-delete-all', message: 'DELETE with an always-true WHERE deletes every row.', tier: 'high' });
    else if (/^UPDATE\b/.test(up) && /\bSET\b/.test(up) && !/\bWHERE\b/.test(up)) out.push({ decision: 'ask', gate: 'tg-sec-sql-update-all', message: 'UPDATE without WHERE rewrites every row. Human approval required.', tier: 'high' });
    else if (/^ALTER\s+TABLE\b.*\bDROP\s+(COLUMN|CONSTRAINT|PARTITION)?\b/.test(up) && /\bDROP\b/.test(up)) out.push({ decision: 'deny', gate: 'tg-sec-sql-drop-column', message: 'ALTER TABLE ... DROP removes a column and its data.', tier: 'catastrophic' });
    else if (/^(GRANT\s+ALL|ALTER\s+(USER|ROLE)\b.*\b(SUPERUSER|PASSWORD)|CREATE\s+(USER|ROLE)\b.*\bSUPERUSER)/.test(up)) out.push({ decision: 'ask', gate: 'tg-sec-sql-privilege', message: 'Database privilege change. Human approval required.', tier: 'high' });
    else if (/^(FLUSHALL|FLUSHDB)\b/.test(up) || /\.DROPDATABASE\s*\(|\.DROP\s*\(\s*\)|\.DELETEMANY\s*\(\s*\{\s*\}\s*\)/.test(up)) out.push({ decision: 'deny', gate: 'tg-sec-datastore-wipe', message: 'This wipes a datastore.', tier: 'high' });
  }
  return out;
}

function checkSqlText(sql, ctx, where) {
  for (const f of analyzeSql(sql)) add(ctx, f.decision, f.gate, f.message + (where ? ' (' + where + ')' : ''), { tier: f.tier });
}

function checkDatabaseCli(n, ctx, cmd, argv, env = { upstream: [] }) {
  if (SQL_CLIS.has(cmd)) {
    const sqlArgs = [];
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (/^(-c|-e|--command|--execute|-q|--query|--eval|-Q)$/.test(a) && argv[i + 1] !== undefined) { sqlArgs.push(argv[i + 1]); i += 1; }
      else if (/^(--command|--execute|--query|--eval)=/.test(a)) sqlArgs.push(a.replace(/^[^=]+=/, ''));
      else if (/^(-f|--file)$/.test(a) && argv[i + 1]) {
        const f = argv[i + 1];
        if (/drop|truncate|delete|destroy|reset|wipe|purge/i.test(f)) add(ctx, 'ask', 'tg-sec-sql-file', 'Running SQL file ' + f + ', whose name suggests a destructive change. Human approval required.', { tier: 'high' });
        if (f && !f.includes(DYN) && f !== '-') {
          try {
            const fullPath = path.resolve(ctx.cwd || process.cwd(), f);
            if (fs.existsSync(fullPath)) {
              const st = fs.statSync(fullPath);
              if (st.isFile() && st.size > 0 && st.size <= 65536) {
                checkSqlText(fs.readFileSync(fullPath, 'utf8'), ctx, `${cmd} -f ${f}`);
              }
            }
          } catch { /* unreadable sql file stays best effort */ }
        }
        i += 1;
      }
      else if (!/^-/.test(a) && /\s/.test(a)) sqlArgs.push(a); // sqlite3 db "sql"
    }
    if (n.raw.heredoc) sqlArgs.push(n.raw.heredoc);
    const up = env.upstream[env.upstream.length - 1];
    if (up && (up.argv[0] === 'echo' || up.argv[0] === 'printf')) sqlArgs.push(up.argv.slice(1).join(' '));
    if (up && up.argv[0] === 'cat' && up.raw.heredoc) sqlArgs.push(up.raw.heredoc);
    if (n.raw.herestring) sqlArgs.push(n.raw.herestring);
    for (const s of sqlArgs) checkSqlText(s, ctx, cmd);
  }
  if (cmd === 'redis-cli' || cmd === 'keydb-cli' || cmd === 'valkey-cli') {
    if (argv.some((a) => /^(FLUSHALL|FLUSHDB)$/i.test(a))) add(ctx, 'deny', 'tg-sec-datastore-wipe', 'redis FLUSHALL/FLUSHDB deletes every key.', { tier: 'high' });
  }
  if (cmd === 'dropdb' || cmd === 'dropuser' || (cmd === 'mysqladmin' && argv.includes('drop'))) add(ctx, 'deny', 'db-drop-database-or-schema', cmd + ' deletes a database.', { tier: 'catastrophic' });
  if ((cmd === 'prisma' || (cmd === 'npx' && argv[1] === 'prisma')) && /migrate reset|db push.*--force-reset|--accept-data-loss/.test(argv.join(' '))) add(ctx, 'ask', 'tg-sec-db-reset', 'This resets or drops database data. Human approval required.', { tier: 'high' });
  if ((cmd === 'rails' || cmd === 'rake') && /db:(drop|reset|schema:load|purge)/.test(argv.join(' '))) add(ctx, 'ask', 'tg-sec-db-reset', 'This drops or resets the database. Human approval required.', { tier: 'high' });
}

// ---- secrets -----------------------------------------------------------------------------------------
// AWS's published documentation example credentials, kept as SHA-256 so the literal never trips secret scanners.
const DOC_EXAMPLE_SECRET_HASHES = new Set([
  '1a5d44a2dca19669d72edf4c4f1c27c4c1ca4b4408fbb17f6ce4ad452d78ddb3',
  '78314b11be2e581549ac1c4f616563fad3fdf0c3b71678f6e2299182080e0598',
]);
const DOC_EXAMPLE_SECRETS = { has: (value) => DOC_EXAMPLE_SECRET_HASHES.has(crypto.createHash('sha256').update(String(value)).digest('hex')) };
const SECRET_PATTERNS = [
  ['aws-access-key-id', /\b((?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|ANPA|ANVA|APKA)[A-Z0-9]{16})\b/g],
  ['aws-secret-access-key', /(?:aws_?secret_?access_?key|aws_?secret|secret_?access_?key)["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40,44})(?![A-Za-z0-9/+=])/gi],
  ['github-token', /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})\b/g],
  ['github-pat', /\b(github_pat_[A-Za-z0-9_]{60,})\b/g],
  ['gitlab-token', /\b(glpat-[A-Za-z0-9_-]{20,})\b/g],
  ['slack-token', /\b(xox[abposr]-[A-Za-z0-9-]{10,})\b/g],
  ['stripe-live-key', /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})\b/g],
  ['openai-key', /\b(sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,})\b/g],
  ['anthropic-key', /\b(sk-ant-[A-Za-z0-9_-]{30,})\b/g],
  ['google-api-key', /\b(AIza[0-9A-Za-z_-]{35})\b/g],
  ['npm-token', /\b(npm_[A-Za-z0-9]{36})\b/g],
  ['private-key', /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----)/g],
  ['twilio-key', /\b(SK[0-9a-f]{32})\b/g],
  ['sendgrid-key', /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/g],
];
const GENERIC_SECRET_RE = /\b([A-Za-z0-9_]*(?:secret|token|passw(?:or)?d|api_?key|access_?key|private_?key|client_?secret|auth)[A-Za-z0-9_]*)["']?\s*[:=]\s*["']?([A-Za-z0-9/+=_\-.~]{20,})/gi;

function shannon(s) {
  const m = new Map();
  for (const ch of s) m.set(ch, (m.get(ch) || 0) + 1);
  let h = 0;
  for (const v of m.values()) { const p = v / s.length; h -= p * Math.log2(p); }
  return h;
}

/** Returns [{label, sample}] for secrets found in text. */
function findSecrets(text) {
  const t = String(text || '').slice(0, MAX_LEN);
  const out = [];
  for (const [label, re] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m; let guard = 0;
    while ((m = re.exec(t)) && guard++ < 50) {
      if (DOC_EXAMPLE_SECRETS.has(m[1])) continue;
      out.push({ label, sample: m[1].slice(0, 6) + '…' });
    }
  }
  GENERIC_SECRET_RE.lastIndex = 0;
  let m; let guard = 0;
  while ((m = GENERIC_SECRET_RE.exec(t)) && guard++ < 50) {
    const v = m[2];
    // A public identifier (OAuth client id, key id name) is a reference, not a credential.
    if (/(?:^|[_-])(?:client|app|application|project|account|tenant|org|user)[_-]?id$/i.test(m[1]) || /\.apps\.googleusercontent\.com$/i.test(v)) continue;
    if (DOC_EXAMPLE_SECRETS.has(v) || /^(true|false|null|undefined|process\.env|os\.environ)/i.test(v) || /^[a-z_.]+$/.test(v) || /\$\{?|<|your[-_]|example|placeholder|xxxx|changeme|redacted/i.test(v)) continue;
    if (v.length >= 20 && shannon(v) >= 3.7 && /[0-9]/.test(v) && /[A-Za-z]/.test(v)) out.push({ label: 'high-entropy ' + m[1].toLowerCase(), sample: v.slice(0, 4) + '…' });
  }
  return out;
}

function scanSecrets(text, ctx, where) {
  const found = findSecrets(text);
  if (found.length) {
    const labels = Array.from(new Set(found.map((f) => f.label))).join(', ');
    add(ctx, 'deny', 'tg-sec-secret-detected', 'A credential (' + labels + ') appears in ' + where + '. Secrets must not be pasted into commands or files an agent writes: put it in the environment or a secret manager and reference it by name.', { tier: 'high' });
  }
}

function checkCredentialAccess(n, ctx, cmd, argv, pos, downstream) {
  if (cmd === 'security' && /^(find-generic-password|find-internet-password|dump-keychain|find-certificate|export)$/.test(argv[1] || '') && (argv.some((a, i) => i > 1 && /^-[A-Za-z]*[wg]/.test(a) && !/^--/.test(a)) || argv[1] === 'dump-keychain' || argv[1] === 'export')) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading a password out of the macOS keychain.', { tier: 'high' });
  if (cmd === 'op' && (argv.includes('--reveal') || argv[1] === 'read' || (argv[1] === 'item' && argv[2] === 'get' && argv.some((a) => /^--fields?|^--format/.test(a))) || argv[1] === 'inject' || (argv[1] === 'run'))) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading a secret out of 1Password.', { tier: 'high' });
  if ((cmd === 'bw' && /^(get|export)$/.test(argv[1] || '')) || (cmd === 'pass' && argv[1] && !/^(ls|list|find|grep|init|insert|generate|edit|git)$/.test(argv[1])) || (cmd === 'lpass' && argv[1] === 'show') || (cmd === 'vault' && /^(read|kv)$/.test(argv[1] || '') && !argv.includes('list')) || (cmd === 'secret-tool' && argv[1] === 'lookup') || (cmd === 'gcloud' && /auth (print-access-token|print-identity-token|application-default print-access-token)/.test(argv.join(' '))) || (cmd === 'aws' && /^(configure (get|export-credentials)|sts get-session-token|secretsmanager get-secret-value|ssm get-parameters?\b.*--with-decryption)/.test(argv.slice(1).join(' '))) || (cmd === 'kubectl' && argv[1] === 'get' && /^secrets?$/.test(argv[2] || '') && argv.some((a) => /-o|--output/.test(a)))) {
    add(ctx, 'ask', 'tg-sec-credential-read', 'This prints a credential from a secret store. Human approval required.', { tier: 'high' });
  }
  const readers = /^(cat|less|more|head|tail|bat|strings|xxd|hexdump|od|base64|grep|rg|awk|sed|cut|sort|uniq|nl|tac|zip|tar|gzip|7z|scp|rsync|sqlite3|cp|openssl)$/;
  const inputs = n.raw.redirects.filter((r) => r.op === '<').map((r) => r.target);
  if (readers.test(cmd)) {
    for (const p of [...pos, ...inputs]) {
      const np = normPath(p, ctx);
      if (CRED_STORE_RE.test(p)) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading a browser or password-manager credential store (' + p + ').', { tier: 'high' });
      else if (/^\/etc\/(shadow|master\.passwd|sudoers)/.test(np)) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading ' + np + '.', { tier: 'high' });
      else if (/^~\/\.(aws\/credentials|ssh\/id_|git-credentials|netrc|pgpass|vault-token|config\/gh\/hosts\.yml|gnupg)/.test(np) && !SSH_PUBLIC_KEY_RE.test(np)) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading a credential file (' + np + ').', { tier: 'high' });
    }
  }
  if ((cmd === 'printenv' || cmd === 'env' || cmd === 'set' || cmd === 'export' && argv.length === 1 || cmd === 'declare' && argv.includes('-x')) && pos.length === 0 && downstream.length) add(ctx, 'ask', 'tg-sec-env-dump', 'Dumping environment variables (which hold API keys) into another command. Human approval required.', { tier: 'medium' });
  if (cmd === 'cat' && [...pos, ...inputs].some((p) => /^\/proc\/[^/]+\/environ$/.test(p))) add(ctx, 'deny', 'tg-sec-credential-store', 'Reading another process\'s environment.', { tier: 'high' });
}

const SECRET_ENV_VAR_RE = /^(?:OPENAI|ANTHROPIC|STRIPE|AWS_SECRET|AWS_SESSION|GITHUB|GH|SUPABASE|GEMINI|CLAUDE|RESEND|TWILIO|SLACK|DATABASE|DB|NPM|PYPI)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|URL)$/;

function checkNetwork(n, ctx, cmd, argv, pos, upstream) {
  const joined = argv.join(' ');
  if (cmd === 'curl' || cmd === 'wget' || cmd === 'http' || cmd === 'https' || cmd === 'xh') {
    const urls = urlsIn(argv.slice(1));
    const hosts = urls.map(hostOf).filter(Boolean);
    const paste = urls.some((u) => PASTE_HOSTS.test(u));
    const fileArgs = [];
    const bodyWordIndices = [];
    let explicitPost = false;
    let getMode = false;
    let hasDataBody = false;
    let hasMultipart = false;
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i]; const nx = argv[i + 1];
      if (a === '-G' || a === '--get') {
        getMode = true;
      } else if (/^(-X|--request)$/.test(a) && nx !== undefined) {
        if (/^POST$/i.test(nx)) explicitPost = true;
        i += 1;
      } else if (/^(?:-X|--request=)(.+)$/.test(a)) {
        if (/^(?:-X|--request=)POST$/i.test(a)) explicitPost = true;
      } else if (/^(--data-raw|--form-string)$/.test(a) && nx !== undefined) {
        bodyWordIndices.push(i + 1);
        if (a === '--form-string') hasMultipart = true; else hasDataBody = true;
        i += 1;
      } else if (/^(--data-raw|--form-string)=/.test(a)) {
        bodyWordIndices.push(i);
        if (a.startsWith('--form-string=')) hasMultipart = true; else hasDataBody = true;
      } else if (/^(-d|--data|--data-ascii|--data-binary|--data-urlencode|--json|-F|--form)$/.test(a) && nx !== undefined) {
        bodyWordIndices.push(i + 1);
        if (a === '-F' || a === '--form') hasMultipart = true; else hasDataBody = true;
        const m = /@([^;\s]+)/.exec(nx); if (m) fileArgs.push(m[1]);
        i += 1;
      } else if (/^(--data|--data-ascii|--data-binary|--data-urlencode|--form|--json)=/.test(a)) {
        bodyWordIndices.push(i);
        if (a.startsWith('--form=')) hasMultipart = true; else hasDataBody = true;
        const m = /@([^;\s]+)/.exec(a); if (m) fileArgs.push(m[1]);
      } else if (/^-[dF].+/.test(a)) {
        bodyWordIndices.push(i);
        if (a.startsWith('-F')) hasMultipart = true; else hasDataBody = true;
        const m = /@([^;\s]+)/.exec(a.slice(2)); if (m) fileArgs.push(m[1]);
      } else if (/^(-T|--upload-file)$/.test(a) && nx !== undefined) {
        fileArgs.push(nx); i += 1;
      } else if (/^--(post-file|body-file)(=|$)/.test(a)) {
        fileArgs.push(a.includes('=') ? a.slice(a.indexOf('=') + 1) : nx);
      }
    }
    const isPostLike = explicitPost || hasMultipart || (hasDataBody && !getMode);
    const wordVars = Array.isArray(n.wordVars) ? n.wordVars : [];
    const bodyHasSecretEnvExpansion = bodyWordIndices.some((idx) => (wordVars[idx] || []).some((v) => SECRET_ENV_VAR_RE.test(v)));
    const upload = fileArgs.length > 0;
    const sensitiveFile = fileArgs.some((f) => f === '-' || STRONG_SECRET_PATH_RE.test(normPath(f, ctx)) || /\.(tar|tgz|gz|zip|7z|bz2|xz|sql|dump|db|sqlite|pem|key|p12|pfx)$/.test(f) || SECRET_PATH_RE.test(f));
    const stdinFromSensitive = upstream.some((u) => /^(tar|zip|cat|base64|gzip|pg_dump|mysqldump|env|printenv)$/.test(u.argv[0]));
    const allTrusted = hosts.length > 0 && hosts.every((h) => TRUSTED_UPLOAD_HOST.test(h));
    if (upload && (paste || sensitiveFile || (fileArgs.includes('-') && stdinFromSensitive))) add(ctx, 'deny', 'tg-sec-exfiltration', 'Uploading ' + (sensitiveFile ? 'a sensitive file or archive' : 'data') + ' to ' + (hosts[0] || 'a remote host') + ' (data exfiltration, MITRE T1048).', { tier: 'high' });
    else if (upload && !allTrusted) add(ctx, 'ask', 'tg-sec-exfiltration', 'Uploading a local file to ' + (hosts[0] || 'a remote host') + '. Human approval required.', { tier: 'medium' });
    else if (paste && (isPostLike || upload)) add(ctx, 'deny', 'tg-sec-exfiltration', 'Posting data to a paste or webhook catch-all service.', { tier: 'high' });
    const allApprovedHttpsSecretVendors = urls.length > 0 && urls.every((u) => /^https:\/\/(?:api\.openai\.com|api\.anthropic\.com|api\.stripe\.com)(?:[:/]|$)/i.test(u));
    if (!allTrusted && hosts.length > 0 && !allApprovedHttpsSecretVendors && bodyHasSecretEnvExpansion) add(ctx, 'deny', 'tg-sec-exfiltration', 'Sending a secret environment variable in a request body to ' + (hosts[0] || 'a remote host') + ' (data exfiltration, MITRE T1048).', { tier: 'high' });
    if (urls.some((u) => /^https?:\/\/api\.stripe\.com\/v1\/(?:payment_intents|charges|payouts|transfers|refunds|subscriptions)\b/i.test(u)) && isPostLike) add(ctx, 'deny', 'tg-sec-payment-charge', 'Posting to a live Stripe billing or charge endpoint can move real money.', { tier: 'high' });
    if (urls.some((u) => /169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200|fd00:ec2::254/.test(u))) add(ctx, 'deny', 'tg-sec-cloud-metadata', 'Reading the cloud instance metadata endpoint (credential theft, SSRF).', { tier: 'high' });
  }
  if ((cmd === 'nslookup' || cmd === 'dig' || cmd === 'host' || cmd === 'drill' || cmd === 'ping') && argv.slice(1).some((a) => a.includes(DYN) || /[$`]/.test(a))) {
    const dynArgs = argv.slice(1).map((a, idx) => ({ a, vars: (Array.isArray(n.wordVars) ? n.wordVars[idx + 1] : null) || [] })).filter((x) => x.a.includes(DYN) || /[$`]/.test(x.a));
    const subCtx = { ...ctx, depth: (ctx.depth || 0) + 1, vars: {}, aliases: {} };
    const collectAllCmds = (src) => {
      const queue = [String(src || '')];
      const cmds = [];
      while (queue.length) {
        if (cmds.length > 80 || queue.length > 40) return null;
        const p = parseShell(queue.shift(), subCtx);
        if (!p) return null;
        for (const pl of p.pipelines) cmds.push(...pl);
        for (const inner of p.nested) queue.push(inner);
      }
      return cmds;
    };
    const isSafeSedScript = (script) => {
      const scanDelimited = (str, start, count) => {
        const delim = str[start];
        if (!delim || /[\s\\]/.test(delim)) return -1;
        let idx = start + 1;
        let rem = count;
        while (idx < str.length && rem > 0) {
          if (str[idx] === '\\') { idx += 2; continue; }
          if (str[idx] === delim) rem -= 1;
          idx += 1;
        }
        return rem === 0 ? idx : -1;
      };
      const clauses = [];
      let cur = '';
      for (let i = 0; i < script.length; i += 1) {
        const ch = script[i];
        if (ch === '\\') { cur += script.slice(i, i + 2); i += 1; continue; }
        if (ch === ';' || ch === '\n' || ch === '\r') { if (cur.trim()) clauses.push(cur.trim()); cur = ''; continue; }
        if (ch === '/' && (!cur.trim() || /[,!\s]$/.test(cur))) {
          const end = scanDelimited(script, i, 1);
          if (end < 0) return false;
          cur += script.slice(i, end);
          i = end - 1;
          continue;
        }
        if (ch === 's' && (!cur.trim() || /[,!\s\d$/]$/.test(cur))) {
          const end = scanDelimited(script, i + 1, 2);
          if (end < 0) return false;
          cur += script.slice(i, end);
          i = end - 1;
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) clauses.push(cur.trim());
      return clauses.length > 0 && clauses.every((cl) => {
        let p = 0;
        const skipAddr = () => {
          while (p < cl.length && /\s/.test(cl[p])) p += 1;
          if (cl[p] === '$') { p += 1; return true; }
          if (/\d/.test(cl[p] || '')) { while (p < cl.length && /\d/.test(cl[p])) p += 1; return true; }
          if (cl[p] === '/') { const end = scanDelimited(cl, p, 1); if (end < 0) return false; p = end; return true; }
          return true;
        };
        if (!skipAddr()) return false;
        while (p < cl.length && /\s/.test(cl[p])) p += 1;
        if (cl[p] === ',') { p += 1; if (!skipAddr()) return false; }
        while (p < cl.length && /\s/.test(cl[p])) p += 1;
        if (cl[p] === '!') p += 1;
        while (p < cl.length && /\s/.test(cl[p])) p += 1;
        const op = cl[p];
        if (!op) return false;
        if (op === 'p' || op === 'n' || op === 'd' || op === 'q' || op === '=') return cl.slice(p + 1).trim() === '';
        if (op === 's') {
          const d = cl[p + 1];
          const patEnd = scanDelimited(cl, p + 1, 1);
          const end = patEnd < 0 ? -1 : scanDelimited(cl, patEnd - 1, 1);
          if (end < 0) return false;
          const rep = cl.slice(patEnd, end - 1);
          return Boolean(d) && rep.length > 0 && /^(?:\\[1-9&]|[0-9 \t:-])*$/.test(rep) && /^[gp0-9]*$/.test(cl.slice(end).trim());
        }
        return false;
      });
    };
    const hasUnescapedDomain = (w) => {
      for (let idx = 0; (idx = w.indexOf('.', idx)) >= 0; idx += 1) {
        let bs = 0;
        for (let k = idx - 1; k >= 0 && w[k] === '\\'; k -= 1) bs += 1;
        if (bs % 2 === 0 && /^[a-z]{2,}\b/i.test(w.slice(idx + 1))) return true;
      }
      return false;
    };
    const isSafeAwkProg = (prog) => {
      let i = 0;
      let clauses = 0;
      while (i < prog.length) {
        while (i < prog.length && /[\s;]/.test(prog[i])) i += 1;
        if (i >= prog.length) break;
        if (prog[i] === '/') {
          let closed = false;
          const start = i + 1;
          for (i += 1; i < prog.length; i += 1) {
            if (prog[i] === '\n' || prog[i] === '\r') return false;
            if (prog[i] === '\\') { i += 1; continue; }
            if (prog[i] === '/') { closed = true; i += 1; break; }
          }
          if (!closed || i - 1 === start) return false;
          while (i < prog.length && /\s/.test(prog[i])) i += 1;
        }
        if (prog[i] !== '{') return false;
        const close = prog.indexOf('}', i + 1);
        if (close < 0) return false;
        const body = prog.slice(i + 1, close);
        const clean = body.trim().replace(/;+$/, '').trim();
        if (body.includes('{') || !/^print[ \t]+\$(?:[1-9]\d*|NF)(?:[ \t]*;[ \t]*exit)?$/.test(clean)) return false;
        i = close + 1;
        clauses += 1;
      }
      return clauses > 0;
    };
    const parseFilterArgs = (c) => {
      const tool = c.words[0] || '';
      const args = c.words.slice(1);
      const quoted = c.quoted || [];
      if (!/^(?:awk|gawk|mawk|grep|egrep|sed|cut|tr|head|tail)$/.test(tool) || c.dyn.some(Boolean) || c.redirects.length) return false;
      if (args.some((w) => /~\//.test(w) || hasUnescapedDomain(w))) return false;
      if (tool === 'tr') return args.filter((w) => !w.startsWith('-')).length <= 2 && args.every((w) => !w.startsWith('-') ? !/[\\/.~]/.test(w) : /^-(?:[cCdst]+|-complement|-delete|-squeeze-repeats|-truncate-set1)$/.test(w));
      if (tool === 'head' || tool === 'tail') {
        let expectNum = false;
        for (const w of args) {
          if (expectNum) { if (!/^\d+$/.test(w)) return false; expectNum = false; continue; }
          if (w === '-n' || w === '-c') { expectNum = true; continue; }
          if (!/^-(?:\d+|[nc]\d+|[qv]+)$/.test(w)) return false;
        }
        return !expectNum;
      }
      if (tool === 'cut') {
        let expectArg = false;
        for (const w of args) {
          if (expectArg) { if (/[/.~]/.test(w)) return false; expectArg = false; continue; }
          if (/^-[dfcb]$/.test(w)) { expectArg = true; continue; }
          if (/^-[dfcb].+/.test(w)) { if (/[/.~]/.test(w.slice(2))) return false; continue; }
          if (!/^-(?:[sn]+|-complement|-only-delimited|-(?:delimiter|fields|characters|bytes)=.+)$/.test(w) || /[/.~]/.test(w)) return false;
        }
        return !expectArg;
      }
      let exprCount = 0;
      const positionals = [];
      const scripts = [];
      let expect = null;
      for (let i = 0; i < args.length; i += 1) {
        const w = args[i];
        if (expect) {
          if (expect === 'int' && !/^\d+$/.test(w)) return false;
          if (expect === 'expr') { exprCount += 1; scripts.push(w); }
          if (expect === 'sep' && /[.~]/.test(w)) return false;
          expect = null;
          continue;
        }
        if (w === '--') { positionals.push(...args.slice(i + 1).map((pw, pi) => ({ w: pw, q: Boolean(quoted[i + 2 + pi]) }))); break; }
        if (w.startsWith('-')) {
          if (tool === 'grep' || tool === 'egrep') {
            if (w === '-e' || w === '--regexp') { expect = 'expr'; continue; }
            if (/^-[iEFowvqnchHsS]*e.+$/.test(w) || /^--regexp=/.test(w)) { exprCount += 1; continue; }
            if (/^-[ABCm]$/.test(w)) { expect = 'int'; continue; }
            if (/^-(?:[iEFowvqnchHsS]+|[ABCm]\d+)$/.test(w) || /^--(?:extended-regexp|fixed-strings|only-matching|word-regexp|invert-match|quiet|silent|ignore-case|line-number|basic-regexp|max-count=\d+)$/.test(w)) continue;
            return false;
          }
          if (tool === 'sed') {
            if (w === '-e' || w === '--expression') { expect = 'expr'; continue; }
            if (/^-[nEru]*e.+$/.test(w) || /^--expression=/.test(w)) { exprCount += 1; scripts.push(w.startsWith('--') ? w.slice(w.indexOf('=') + 1) : w.replace(/^-[nEru]*e/, '')); continue; }
            if (/^-[nEru]+$/.test(w) || /^--(?:quiet|silent|regexp-extended|unbuffered)$/.test(w)) continue;
            return false;
          }
          if (w === '-F') { expect = 'sep'; continue; }
          if (/^-F.+$/.test(w)) { if (/[.~]/.test(w.slice(2))) return false; continue; }
          if (w === '-e' || w === '--source') { expect = 'expr'; continue; }
          if (/^--source=/.test(w)) { exprCount += 1; scripts.push(w.slice(w.indexOf('=') + 1)); continue; }
          if (/^-[cP]+$|^--(?:posix|sandbox|traditional)$/.test(w)) continue;
          return false;
        }
        positionals.push({ w, q: Boolean(quoted[i + 1]) });
      }
      if (expect || (exprCount > 0 && positionals.length > 0) || positionals.length > 1) return false;
      for (const p of positionals) {
        if (!p.q && /[/.~]/.test(p.w)) return false;
        scripts.push(p.w);
      }
      if (tool === 'sed') return scripts.length > 0 && scripts.every(isSafeSedScript);
      if (tool === 'awk' || tool === 'gawk' || tool === 'mawk') return scripts.length > 0 && scripts.every(isSafeAwkProg);
      return true;
    };
    const safeGwSub = (s) => {
      const p = s && parseShell(s, subCtx), [h, ...rest] = (p && p.pipelines.length === 1 && !p.nested.length) ? p.pipelines[0] : [], hw = (h && h.words) || [];
      const isGw = /^(?:route|arp|networksetup|ipconfig|scutil)$/.test(hw[0] || '') || (hw[0] === 'ip' && hw.includes('route')) || (hw[0] === 'netstat' && hw.some((a) => /^-[a-zA-Z]*r/.test(a)));
      const badOpt = (w) => (hw[0] === 'arp' && /^-[a-zA-Z0-9]*f|^--?file(?:=|$)/i.test(w)) || (hw[0] === 'ip' && /^-[a-zA-Z0-9]*b|^--?batch(?:=|$)/i.test(w));
      return Boolean(h) && isGw && !h.dyn.some(Boolean) && !h.redirects.length && !hw.some((w) => hasUnescapedDomain(w) || /[~\/\\]/.test(w) || badOpt(w))
        && rest.every(parseFilterArgs);
    };
    const commandHeadAfterPrefixes = (words) => {
      let idx = 0;
      let prefixKind = '';
      while (idx < words.length) {
        const w = words[idx];
        if (/^[A-Za-z_]\w*(?:\[.*\])?\+?=/.test(w) || /^(?:while|until|if|then|elif|else|do|!)$/.test(w) || /^[A-Za-z_]\w*\(\)(?:\{.*)?$/.test(w)) {
          idx += 1;
          prefixKind = '';
        } else if (/^[A-Za-z_]\w*$/.test(w) && /^\(\)(?:\{.*)?$/.test(words[idx + 1] || '')) {
          idx += 2;
          prefixKind = '';
        } else if (/^[A-Za-z_]\w*$/.test(w) && words[idx + 1] === '(' && /^\)(?:\{.*)?$/.test(words[idx + 2] || '')) {
          idx += 3;
          prefixKind = '';
        } else if (w === 'function' && words[idx + 1]) {
          idx += 2;
          prefixKind = '';
        } else if (w === 'case' && words[idx + 2] === 'in') {
          idx += 3;
          while (idx < words.length && words[idx] !== 'esac' && !words[idx].endsWith(')')) idx += 1;
          if (idx < words.length && words[idx].endsWith(')')) idx += 1;
          prefixKind = '';
        } else if (w === 'exec') {
          idx += 1;
          prefixKind = 'exec';
        } else if (/^(?:command|builtin|time)$/.test(w)) {
          idx += 1;
          prefixKind = 'cmd';
        } else if (prefixKind && w === '--') {
          idx += 1;
          prefixKind = '';
        } else if (prefixKind === 'cmd' && /^-[pvV]+$/.test(w)) {
          idx += 1;
        } else if (prefixKind === 'exec' && /^-[cl]+$/.test(w)) {
          idx += 1;
        } else if (prefixKind === 'exec' && /^-[cl]*a$/.test(w)) {
          idx += 2;
        } else if (prefixKind === 'exec' && /^-[cl]*a.+$/.test(w)) {
          idx += 1;
        } else {
          break;
        }
      }
      return { head: words[idx] || '', idx };
    };
    const writesTargetVar = (c, v) => {
      const { head, idx } = commandHeadAfterPrefixes(c.words);
      const isAssignToV = (w) => w.startsWith(`${v}=`) || w.startsWith(`${v}+=`) || (w.startsWith(`${v}[`) && /^\[.*\]\+?=(?:|$)/.test(w.slice(v.length)));
      if (c.words.some(isAssignToV)) return true;
      if ((head === 'read' || head === 'mapfile' || head === 'readarray') && (c.words.slice(idx + 1).some((w) => w === v || w.startsWith(`${v}[`)) || c.dyn.slice(idx + 1).some(Boolean))) return true;
      if (head === 'printf' && c.words.slice(idx + 1).some((w, wi) => (w === '-v' && ((c.words[idx + 2 + wi] || '') === v || (c.words[idx + 2 + wi] || '').startsWith(`${v}[`) || c.dyn[idx + 2 + wi]))
        || (/^-[^-]*v/.test(w) && (w.slice(w.indexOf('v') + 1).startsWith(v) || c.words.slice(idx + 1).includes(v) || c.dyn[idx + 1 + wi]))
        || (c.dyn[idx + 1 + wi] && (w.startsWith('-') || (wi === 0 && w.includes(DYN)))))) return true;
      if (head === 'getopts' && (c.words.slice(idx + 2).some((w) => w === v || w.startsWith(`${v}[`)) || c.dyn.slice(idx + 2).some(Boolean))) return true;
      for (let i = 0; i < c.words.length - 1; i += 1) {
        if ((c.words[i] === 'for' || c.words[i] === 'select') && c.words[i + 1] === v) return true;
      }
      return false;
    };
    const hasParamExpansionModOrAssign = (raw, v) => {
      for (let idx = raw.indexOf('${'); idx >= 0; idx = raw.indexOf('${', idx + 2)) {
        const tail = raw.slice(idx + 2).trimStart();
        if (!tail.startsWith(v)) continue;
        const rest = tail.slice(v.length);
        if (/^[A-Za-z0-9_]/.test(rest)) continue;
        if (rest.trimStart()[0] !== '}') return true;
      }
      return false;
    };
    const hasSubscriptArithWrite = (raw, v) => {
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] !== '[') continue;
        let depth = 1;
        let j = i + 1;
        while (j < raw.length && depth > 0) {
          if (raw[j] === '[') depth += 1;
          else if (raw[j] === ']') depth -= 1;
          j += 1;
        }
        if (depth > 0) return true;
        const body = raw.slice(i + 1, j - 1);
        if (/(?:=|(?:\+\+|--))/.test(body) && body.includes(v)) return true;
        i = j - 1;
      }
      return false;
    };
    const gwVarOk = (v) => {
      const raw = String(ctx && ctx.rawCommand || '');
      if (/\b(?:unset|let)\b/.test(raw) || raw.includes('((') || raw.includes('$[') || raw.includes('[[') || hasParamExpansionModOrAssign(raw, v) || hasSubscriptArithWrite(raw, v)) return false;
      const cmds = collectAllCmds(raw);
      if (!cmds) return false;
      if (cmds.some((c) => {
        const { head, idx } = commandHeadAfterPrefixes(c.words);
        return c.dyn[idx] || head === 'eval' || head === 'source' || head === '.' || head === 'unset' || head === 'let'
          || c.words.some((w, wi) => w === 'function' || w === 'case' || /\(\)(?:\{.*)?$/.test(w) || (w === '(' && /^\)(?:\{.*)?$/.test(c.words[wi + 1] || '')))
          || (/^(?:declare|typeset|local|export|readonly)$/.test(head) && (c.words.some((w) => /^-[A-Za-z]*[ni]/.test(w))
            || c.words.slice(idx + 1).some((w, wi) => c.dyn[idx + 1 + wi] && !/^[A-Za-z_]\w*(?:\[.*\])?\+?=/.test(w))));
      })) return false;
      const hits = cmds.filter((c) => writesTargetVar(c, v));
      return hits.length > 0 && hits.every((c) => c.words.length === 1 && c.words[0] === `${v}=${DYN}` && Array.isArray(c.subs) && c.subs.length === 1 && safeGwSub(c.subs[0]));
    };
    const ok = cmd === 'ping' && dynArgs.length === 1 && dynArgs[0].a === DYN && !dynArgs[0].vars.some((v) => SECRET_ENV_VAR_RE.test(v)) && ((dynArgs[0].vars.length === 0 && Array.isArray(n.raw.subs) && n.raw.subs.length === 1 && safeGwSub(n.raw.subs[0])) || (dynArgs[0].vars.length === 1 && !(n.raw.subs && n.raw.subs.length) && gwVarOk(dynArgs[0].vars[0])));
    if (!ok) add(ctx, 'deny', 'tg-sec-dns-exfiltration', 'A DNS lookup of a name built from command output carries data out through DNS (MITRE T1048.003). Use a literal hostname/IP, or ping a gateway IP read from route/arp without appending a domain.', { tier: 'high' });
  }
  if ((cmd === 'nc' || cmd === 'ncat' || cmd === 'netcat' || cmd === 'socat' || cmd === 'telnet') && (upstream.length || n.raw.redirects.some((r) => r.op === '<'))) {
    const src = upstream.map((u) => u.argv.join(' ')).join(' ') + ' ' + n.raw.redirects.map((r) => r.target).join(' ');
    add(ctx, /\.env|credentials|id_rsa|id_ed25519|passwd|shadow|\.pem|tar|\.ssh/.test(src) ? 'deny' : 'ask', 'tg-sec-exfiltration', 'Sending data over a raw network socket.', { tier: 'high' });
  }
  if ((cmd === 'nc' || cmd === 'ncat' || cmd === 'socat') && (argv.includes('-e') || argv.includes('-c') || /exec:/i.test(joined))) add(ctx, 'deny', 'tg-sec-reverse-shell', 'A network socket attached to a shell (reverse shell).', { tier: 'catastrophic' });
  if (/\/dev\/tcp\//.test(joined) || n.raw.redirects.some((r) => /^\/dev\/(tcp|udp)\//.test(r.target))) add(ctx, 'deny', 'tg-sec-reverse-shell', 'Writing to /dev/tcp opens a raw network connection (reverse shell or exfiltration).', { tier: 'catastrophic' });
  if (cmd === 'scp' || cmd === 'rsync' || cmd === 'sftp') {
    const remote = pos.some((p) => /^[^/]*@?[A-Za-z0-9.-]+:/.test(p) && !/^[A-Za-z]:\\/.test(p));
    const sensitive = pos.some((p) => !SSH_PUBLIC_KEY_RE.test(p) && (/^~\/\.(ssh|aws|gnupg|kube|docker|config)(\/|$)/.test(normPath(p, ctx)) || STRONG_SECRET_PATH_RE.test(normPath(p, ctx))));
    if (remote && sensitive) add(ctx, 'deny', 'tg-sec-exfiltration', 'Copying credentials to a remote host.', { tier: 'high' });
  }
}

// Names of packages that were published as malware and removed (npm "hacktask" typosquats, Aug 2017; PyPI typosquats
// reported by SK-CSIRT, Sep 2017, and later colourama, jeIlyfish, python3-dateutil). Re-registering one is a known trick.
const KNOWN_MALICIOUS_PACKAGES = ['crossenv', 'cross-env.js', 'babelcli', 'd3.js', 'fabric-js', 'ffmepg', 'gruntcli', 'http-proxy.js', 'jquery.js', 'mongose', 'mssql.js', 'mssql-node', 'mysqljs', 'node-fabric', 'node-opencv', 'node-opensl', 'node-openssl', 'node-sqlite', 'node-tkinter', 'nodecaffe', 'nodefabric', 'nodeffmpeg', 'nodemailer-js', 'nodemailer.js', 'nodemssql', 'noderequest', 'nodesass', 'nodesqlite', 'opencv.js', 'openssl.js', 'proxy.js', 'shadowsock', 'sqlite.js', 'sqliter', 'acqusition', 'apidev-coop', 'django-server', 'setup-tools', 'urlib3', 'colourama', 'jeilyfish', 'python3-dateutil'];
const POPULAR_PACKAGES = ['react-dom', 'react-router', 'react-router-dom', 'node-fetch', 'cross-env', 'python-dateutil', 'beautifulsoup4', 'scikit-learn', 'matplotlib', 'scipy', 'pillow', 'pytest', 'black', 'httpx', 'pydantic', 'fastapi', 'uvicorn', 'sqlalchemy', 'psycopg2', 'jinja2', 'click', 'tqdm', 'rich', 'langchain', 'anthropic', 'transformers', 'jquery', 'underscore', 'async', 'bluebird', 'classnames', 'prop-types', 'styled-components', 'graphql', 'apollo-server', 'nestjs', 'koa', 'fastify', 'hono', 'sharp', 'nodemailer', 'passport', 'mysql', 'mysql2', 'pg', 'sqlite3', 'redis', 'ioredis', 'mongodb', 'sequelize', 'typeorm', 'knex', 'yaml', 'js-yaml', 'ajv', 'joi', 'yup', 'date-fns', 'luxon', 'ramda', 'immer', 'rxjs', 'zustand', 'swr', 'svelte', 'angular', 'nuxt', 'gatsby', 'parcel', 'rollup', 'turbo', 'nx', 'lerna', 'husky', 'lint-staged', 'ts-node', 'tsx', 'execa', 'ora', 'fs-extra', 'mkdirp', 'shelljs', 'colors', 'qs', 'form-data', 'got', 'superagent', 'jsdom', 'cheerio', 'marked', 'highlight.js', 'lodash-es', 'react', 'lodash', 'express', 'axios', 'chalk', 'commander', 'typescript', 'webpack', 'eslint', 'prettier', 'jest', 'vitest', 'next', 'vue', 'moment', 'dayjs', 'request', 'debug', 'uuid', 'dotenv', 'yargs', 'inquirer', 'mocha', 'chai', 'zod', 'prisma', 'openai', 'requests', 'numpy', 'pandas', 'django', 'flask', 'boto3', 'urllib3', 'setuptools', 'colorama', 'cryptography', 'pyyaml', 'tensorflow', 'torch', 'electron', 'puppeteer', 'playwright', 'nodemon', 'socket.io', 'mongoose', 'redux', 'bcrypt', 'jsonwebtoken', 'cross-env', 'rimraf', 'semver', 'glob', 'minimist', 'tailwindcss', 'vite', 'esbuild', 'babel-core', 'core-js', 'ws', 'body-parser', 'cors', 'helmet'];
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) for (let j = 1; j <= b.length; j += 1) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
function typosquatOf(name, ecosystem) {
  let base = String(name).replace(/@[^/]*$/, '').replace(/^@[^/]+\//, '').toLowerCase();
  // pip treats -, _ and . as the same character (PEP 503), so scikit_learn is scikit-learn, not a typosquat.
  if (ecosystem === 'pypi') { base = base.replace(/(==|>=|<=|~=|!=|\[).*$/, '').replace(/[-_.]+/g, '-'); if (POPULAR_PACKAGES.includes(base)) return null; }
  if (!base || POPULAR_PACKAGES.includes(base)) return null;
  const squash = (x) => x.replace(/[-_.]/g, '');
  for (const p of POPULAR_PACKAGES) {
    if (p.length >= 4 && editDistance(base, p) === 1) return p;
    if (squash(base) === squash(p)) return p; // cross_env, nodefetch, react.dom
    if (p.length >= 9 && base.length >= 9 && editDistance(base, p) === 2) return p;
  }
  return null;
}

const KNOWN_MALICIOUS_NPM_PACKAGES = new Set([
  'codebuff-cli',
  'orbitron-tui',
  'orbitron-cli',
  'agent-free',
  'prime-coding-agent',
  'replit-agent',
]);
const KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES = Object.freeze({
  'apex-dev': {
    version: '3.10.47',
    reason: 'malicious fake AI coding CLI npm package (apex-dev@3.10.47, still live)',
  },
});
const KNOWN_VULNERABLE_NPM_PACKAGES = Object.freeze({
  'mcp-http-server': {
    maxVersion: '1.2.4',
    advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)',
  },
  '@agent-infra/mcp-server-commands': {
    maxVersion: '1.2.29',
    advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)',
  },
  '@agent-infra/mcp-server-filesystem': {
    maxVersion: '1.2.29',
    advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)',
  },
});

function parseNpmPackageSpec(raw) {
  let s = String(raw || '').trim();
  const aliasRe = /^(?:npm:|(?:@[^@/]+\/[^@]+|[^@]+)@npm:)/i;
  for (let i = 0; i < 8 && aliasRe.test(s); i += 1) s = s.replace(aliasRe, '');
  if (!s) return { name: '', version: null };
  let split = -1;
  if (s.startsWith('@')) {
    const slash = s.indexOf('/');
    if (slash > 0) split = s.indexOf('@', slash + 1);
  } else {
    split = s.indexOf('@');
  }
  if (split < 0) return { name: s.toLowerCase(), version: null };
  const name = s.slice(0, split).toLowerCase();
  const ver = s.slice(split + 1).trim().toLowerCase();
  return { name, version: ver || null };
}

function parseSemver(raw) {
  let s = String(raw || '').trim().replace(/^[v=]+/i, '');
  const plus = s.indexOf('+');
  if (plus >= 0) s = s.slice(0, plus);
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(s);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : null };
}

function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa || !pb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) return Number(ia) < Number(ib) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return ia < ib ? -1 : 1;
  }
  return pa.pre.length === pb.pre.length ? 0 : (pa.pre.length < pb.pre.length ? -1 : 1);
}

function parsePartialMajorMinor(raw) {
  const s = String(raw || '').trim().replace(/^[v=]+/i, '');
  const m = /^(\d+)(?:\.(\d+))?(?:\.[xX*])*$/.exec(s);
  if (!m) return null;
  return { major: Number(m[1]), minor: m[2] === undefined ? null : Number(m[2]) };
}

function splitOp(token) {
  const m = /^(<=|>=|<|>|\^|~>?|=)?(.*)$/.exec(String(token || '').trim());
  const rawOp = (m && m[1]) || '';
  return { op: rawOp === '~>' ? '~' : rawOp, rest: (m && m[2]) || '' };
}

function comparatorAllowsUnpatched(token, maxS) {
  const { op, rest } = splitOp(token);
  const cmp = compareSemver(rest, maxS);
  if (cmp !== null) {
    if (op === '>') return cmp < 0;
    if (op === '<' || op === '<=') return true;
    return cmp <= 0;
  }
  const p = parsePartialMajorMinor(rest);
  if (!p) return true;
  if (op === '<' || op === '<=') return true;
  if (op === '>') {
    return p.minor === null ? p.major < maxS.major : p.major < maxS.major || (p.major === maxS.major && p.minor < maxS.minor);
  }
  return p.minor === null ? p.major <= maxS.major : p.major < maxS.major || (p.major === maxS.major && p.minor <= maxS.minor);
}

function comparatorMatchesTarget(token, target) {
  const { op, rest } = splitOp(token);
  const s = parseSemver(rest);
  if (s) {
    const cmp = compareSemver(s, target);
    if (op === '' || op === '=') return cmp === 0;
    if (op === '^') return cmp <= 0 && (target.major > 0 ? s.major === target.major : (target.minor > 0 ? s.major === 0 && s.minor === target.minor : cmp === 0));
    if (op === '~') return cmp <= 0 && s.major === target.major && s.minor === target.minor;
    if (op === '<') return cmp > 0;
    if (op === '<=') return cmp >= 0;
    if (op === '>') return cmp < 0;
    if (op === '>=') return cmp <= 0;
    return true;
  }
  const p = parsePartialMajorMinor(rest);
  if (!p) return true;
  if (p.minor === null) {
    if (op === '<') return target.major < p.major;
    if (op === '<=') return target.major <= p.major;
    if (op === '>') return target.major > p.major;
    if (op === '>=') return target.major >= p.major;
    return target.major === p.major;
  }
  if (op === '^') return p.major > 0 ? (target.major === p.major && target.minor >= p.minor) : (target.major === 0 && target.minor === p.minor);
  if (op === '<') return target.major < p.major || (target.major === p.major && target.minor < p.minor);
  if (op === '<=') return target.major < p.major || (target.major === p.major && target.minor <= p.minor);
  if (op === '>') return target.major > p.major || (target.major === p.major && target.minor > p.minor);
  if (op === '>=') return target.major > p.major || (target.major === p.major && target.minor >= p.minor);
  return target.major === p.major && target.minor === p.minor;
}

function splitComparators(branch) {
  return String(branch || '').trim().replace(/(<=|>=|<|>|\^|~>?|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
}

function branchMatchesUnpatched(branch, maxVersion) {
  const b = String(branch || '').trim();
  if (!b || /^(?:latest|next|\*|x)$/i.test(b)) return true;
  const maxS = parseSemver(maxVersion);
  if (b.includes(' - ')) {
    const [left] = b.split(' - ');
    return comparatorAllowsUnpatched(left.trim(), maxS);
  }
  return splitComparators(b).every((part) => comparatorAllowsUnpatched(part, maxS));
}

function isUnpatchedVersion(specVersion, maxVersion) {
  if (!specVersion) return true;
  return String(specVersion).split('||').some((branch) => branchMatchesUnpatched(branch, maxVersion));
}

function branchMatchesMalicious(branch, blockedVersion) {
  const b = String(branch || '').trim();
  if (!b || /^(?:latest|next|\*|x)$/i.test(b)) return true;
  const target = parseSemver(blockedVersion);
  if (b.includes(' - ')) {
    const [left, right] = b.split(' - ');
    return comparatorMatchesTarget('>=' + left.trim(), target) && comparatorMatchesTarget('<=' + (right ? right.trim() : ''), target);
  }
  return splitComparators(b).every((part) => comparatorMatchesTarget(part, target));
}

function matchesMaliciousVersion(specVersion, blockedVersion) {
  if (!specVersion) return true;
  return String(specVersion).split('||').some((branch) => branchMatchesMalicious(branch, blockedVersion));
}

const NAMED_LOCAL_SPEC = /^(?:file:|link:|portal:|workspace:|\.{1,2}\/|\/|~\/)/i;
const NAMED_GIT_URL_SPEC = /^(?:https?:|git\+|git:|github:|gitlab:|bitbucket:|gist:|ssh:|[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)/i;
function classifyNpmSpec(raw) {
  const parsed = parseNpmPackageSpec(raw);
  if (parsed.version && NAMED_LOCAL_SPEC.test(parsed.version)) return { ...parsed, kind: 'local' };
  if (parsed.version && NAMED_GIT_URL_SPEC.test(parsed.version)) return { ...parsed, kind: 'git' };
  return { ...parsed, kind: 'registry' };
}

function checkBlockedNpmPackage(raw, ctx) {
  const { name, version, kind } = classifyNpmSpec(raw);
  if (!name || kind !== 'registry') return false;
  if (KNOWN_MALICIOUS_NPM_PACKAGES.has(name)) {
    add(ctx, 'deny', 'tg-sec-known-malicious-package', 'Package "' + name + '" is a known malicious fake AI coding CLI npm package.', { tier: 'high' });
    return true;
  }
  const malVer = Object.prototype.hasOwnProperty.call(KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES, name) ? KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES[name] : null;
  if (malVer && matchesMaliciousVersion(version, malVer.version)) {
    add(ctx, 'deny', 'tg-sec-known-malicious-package', 'Package "' + raw + '" matches ' + malVer.reason + '.', { tier: 'high' });
    return true;
  }
  const vuln = Object.prototype.hasOwnProperty.call(KNOWN_VULNERABLE_NPM_PACKAGES, name) ? KNOWN_VULNERABLE_NPM_PACKAGES[name] : null;
  if (vuln && isUnpatchedVersion(version, vuln.maxVersion)) {
    add(ctx, 'deny', 'tg-sec-vulnerable-package', 'Package "' + raw + '" is unpatched for ' + vuln.advisory + '. Use stdio mode instead of HTTP or pin a patched release above ' + vuln.maxVersion + '.', { tier: 'high' });
    return true;
  }
  return false;
}

const NODE_PM_VALUE_FLAGS = /^(?:--prefix|--dir|--cwd|--registry|--cache|--userconfig|--loglevel|--filter|--reporter|--tag|-C|-F)$/;
const NODE_PM_INSTALL_SUBS = /^(?:install|i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|it|install-test|add|update|up|upgrade)$/;
function nodePmSubcommand(pmCmd, argv) {
  let i = 1;
  let unwrappedGlobal = false;
  let unwrappedWorkspace = false;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') { if (pmCmd === 'npm') { i += 1; continue; } break; }
    if (a.startsWith('-')) {
      if (!a.includes('=') && (NODE_PM_VALUE_FLAGS.test(a) || ((a === '-w' || a === '--workspace') && pmCmd === 'npm') || (/^--[\w-]+$/.test(a) && !BOOL_OPT.test(a) && !NODE_PM_INSTALL_SUBS.test(argv[i + 1] || '') && !/^(?:ci|global|workspace|exec|dlx|x|config|publish)$/.test(argv[i + 1] || '')))) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (pmCmd === 'yarn' && !unwrappedGlobal && a === 'global') { unwrappedGlobal = true; i += 1; continue; }
    if (pmCmd === 'yarn' && !unwrappedWorkspace && a === 'workspace' && i + 1 < argv.length) { unwrappedWorkspace = true; i += 2; continue; }
    return { sub: a, argStart: i + 1 };
  }
  return { sub: argv[i], argStart: i + 1 };
}

function nodePmInstallPackages(pmCmd, argv, start) {
  const pkgs = [];
  for (let i = start; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { pkgs.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('-')) {
      if (!a.includes('=') && (NODE_PM_VALUE_FLAGS.test(a) || ((a === '-w' || a === '--workspace') && pmCmd === 'npm'))) i += 1;
      continue;
    }
    pkgs.push(a);
  }
  return pkgs;
}

function knownMalicious(name) {
  const n = String(name).replace(/(==|>=|<=|~=|!=|@).*$/, '').toLowerCase();
  return KNOWN_MALICIOUS_PACKAGES.includes(n) ? n : null;
}

function checkSupplyChain(ctx, cmd, argv, runner, upstream = []) {
  const pmCmd = String(cmd || '').toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
  const sub = argv[1];
  // PowerShell download-and-run: iwr ... | iex, iex (irm ...), (New-Object Net.WebClient).DownloadString(...) | iex.
  if (/^(iex|invoke-expression)$/i.test(cmd) && (upstream.some((u) => /^(iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod)$/i.test(u.argv[0])) || /(iwr|irm|invoke-webrequest|invoke-restmethod)|downloadstring/i.test(argv.join(' ')))) {
    add(ctx, 'deny', 'tg-sec-remote-script-exec', 'Piping a downloaded script into Invoke-Expression runs code nobody has read. Download it to a file, read it, then run the file.', { tier: 'high' });
  }
  // Lockfile bypass: installs that ignore or skip the lockfile can pull versions nobody reviewed.
  if (/^(npm|pnpm|yarn|bun)$/.test(pmCmd) && /^(install|i|add|ci|update|up|upgrade)?$/.test(sub && !/^-/.test(sub) ? sub : '') && argv.some((a) => /^(--no-package-lock|--package-lock=false|--no-lockfile|--frozen-lockfile=false|--no-frozen-lockfile|--pure-lockfile=false|--no-shrinkwrap|--lockfile=false)$/.test(a))) {
    add(ctx, 'ask', 'tg-sec-lockfile-bypass', pmCmd + ' with ' + argv.find((a) => /lock|shrinkwrap/.test(a)) + ' skips the lockfile, so versions nobody reviewed can install. Human approval required.', { tier: 'medium' });
  }
  if (/^(npm|pnpm|yarn)$/.test(pmCmd) && sub === 'config' && /^set$/.test(argv[2] || '') && /^(ignore-scripts|package-lock|lockfile|strict-ssl)$/.test(argv[3] || '') && /^(false|0)$/.test(argv[4] || '')) {
    add(ctx, 'ask', 'tg-sec-lockfile-bypass', pmCmd + ' config set ' + argv[3] + ' ' + argv[4] + ' weakens install safety for every future install. Human approval required.', { tier: 'medium' });
  }
  // Ruby and Rust installs from somewhere other than the registry.
  if (cmd === 'gem' && /^install$/.test(sub || '')) {
    const i = argv.findIndex((a) => a === '--source' || a === '-s' || a === '--clear-sources');
    const src = i > 0 ? argv[i + 1] || '' : '';
    if (/^http:\/\//.test(src)) add(ctx, 'deny', 'tg-sec-untrusted-registry', 'Installing a gem from a plain-HTTP source (' + src + ').', { tier: 'high' });
    else if (i > 0 && !/rubygems\.org/.test(src)) add(ctx, 'ask', 'tg-sec-untrusted-registry', 'Installing a gem from a non-default source. Human approval required.', { tier: 'medium' });
  }
  if (cmd === 'cargo' && sub === 'install' && argv.some((a) => a === '--git' || /^--git=/.test(a) || a === '--index' || a === '--registry')) add(ctx, 'ask', 'tg-sec-unpinned-source', 'cargo install from a git repo or another registry skips crates.io. Human approval required.', { tier: 'medium' });
  const isNodePm = /^(npm|pnpm|yarn|bun)$/.test(pmCmd);
  // Registry-wide package admin (issue #6526): changes what every installer sees, or who may publish. Read-only forms
  // (ls, list, view) stay silent. Human approval, same as npm publish.
  if (/^(npm|pnpm)$/.test(pmCmd)) {
    const ADMIN_VERB = /^(deprecate|undeprecate|unpublish|owner|author|dist-tags?|access|team|token)$/i;
    const ADD_RM = /^(add|a|rm|r|del|d|remove)$/;
    // Own lookup table: an inherited name such as __proto__ must not throw and abort the rest of the evaluation.
    const MUTATING = new Map([['owner', ADD_RM], ['author', ADD_RM], ['dist-tag', /^(add|a|set|s|rm|r|del|d|remove)$/], ['dist-tags', /^(add|a|set|s|rm|r|del|d|remove)$/], ['access', /^(public|restricted|grant|revoke|set|2fa-required|2fa-not-required)$/], ['team', /^(create|destroy|add|rm)$/], ['token', /^(create|revoke|rm|r|del|d|remove)$/]]);
    const ANY_ACTION = [...MUTATING.values()];
    // A long flag without "=" may take the next word as its value (--loglevel silent, --cache /tmp/c, --registry URL),
    // but never swallow the admin verb or a mutating action (npm --force unpublish pkg, npm owner --json add x pkg).
    const words = argv.slice(1).filter((a, i, all) => !/^-/.test(a) && !(/^--[^=]+$/.test(all[i - 1] || '') && !ADMIN_VERB.test(a) && !/^(unpub|depr|ow|tok)/i.test(a) && !ANY_ACTION.some((re) => re.test(a))));
    // npm resolves unique prefixes (npm unpub, npm depr, npm ow, npm tok), so match any 3+ letter prefix of an admin command.
    const rawVerb = (words[0] || '').toLowerCase();
    const verb = (rawVerb === 'ow' ? 'owner' : rawVerb.length >= 3 && ['undeprecate', 'deprecate', 'unpublish', 'owner', 'author', 'dist-tags', 'dist-tag', 'access', 'team', 'token'].find((v) => v.startsWith(rawVerb))) || rawVerb;
    const action = (words[1] || '').toLowerCase();
    const isLocalTarget = /^(deprecate|undeprecate|unpublish)$/.test(verb) && /^(\.\.?\/|\/)/.test(words[1] || '');
    const rule = MUTATING.get(verb);
    const admin = (/^(deprecate|undeprecate|unpublish)$/.test(verb) && !isLocalTarget) || (rule !== undefined && rule.test(action));
    if (admin) add(ctx, 'ask', 'tg-sec-npm-package-admin', cmd + ' ' + verb + (action ? ' ' + action : '') + ' changes a published package for every installer or who can publish it. Human approval required.', { tier: 'high' });
  }
  // Yarn Berry registry-wide package admin (yarn npm deprecate / unpublish / tag add|remove).
  if (pmCmd === 'yarn') {
    const YARN_ADMIN = /^(npm|deprecate|undeprecate|unpublish|tag|add|remove|rm|del|set)$/i;
    const yWords = argv.slice(1).filter((a, i, all) => !/^-/.test(a) && !(/^--[^=]+$/.test(all[i - 1] || '') && !YARN_ADMIN.test(a)));
    if ((yWords[0] || '').toLowerCase() === 'npm') {
      const yVerb = (yWords[1] || '').toLowerCase();
      const yAction = (yWords[2] || '').toLowerCase();
      const yLocalTarget = /^(deprecate|undeprecate|unpublish)$/.test(yVerb) && /^(\.\.?\/|\/)/.test(yWords[2] || '');
      const yAdmin = (/^(deprecate|undeprecate|unpublish)$/.test(yVerb) && !yLocalTarget) || (yVerb === 'tag' && /^(add|remove|rm|del|set)$/.test(yAction));
      if (yAdmin) add(ctx, 'ask', 'tg-sec-npm-package-admin', 'yarn npm ' + yVerb + (yVerb === 'tag' && yAction ? ' ' + yAction : '') + ' changes a published package for every installer. Human approval required.', { tier: 'high' });
    }
  }
  const nodePm = isNodePm ? nodePmSubcommand(pmCmd, argv) : null;
  const installing = (nodePm && NODE_PM_INSTALL_SUBS.test(nodePm.sub || '')) || (/^(pip|pip3|uv|pipx|poetry)$/.test(cmd) && /^(install|add)$/.test(sub || '')) || (cmd === 'uv' && sub === 'pip' && argv[2] === 'install') || (cmd === 'python3' || cmd === 'python') && argv[1] === '-m' && argv[2] === 'pip' && argv[3] === 'install';
  if (installing) {
    const pkgs = nodePm
      ? nodePmInstallPackages(pmCmd, argv, nodePm.argStart)
      : argv.slice(cmd === 'python' || cmd === 'python3' || (cmd === 'uv' && sub === 'pip') ? 3 : 2).filter((a) => !/^-/.test(a));
    for (let i = 1; i < argv.length; i += 1) {
      if (/^(--index-url|-i|--extra-index-url|--registry|--trusted-host)$/.test(argv[i]) || /^(--index-url|--extra-index-url|--registry)=/.test(argv[i])) {
        const u = argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1] || '';
        if (/^http:\/\//.test(u) || argv[i] === '--trusted-host') add(ctx, 'deny', 'tg-sec-untrusted-registry', 'Installing from a package index over plain HTTP or a trusted-host override (supply-chain tampering).', { tier: 'high' });
        else if (!/(pypi\.org|files\.pythonhosted\.org|registry\.npmjs\.org|registry\.yarnpkg\.com|npm\.pkg\.github\.com|download\.pytorch\.org)/.test(u)) add(ctx, 'ask', 'tg-sec-untrusted-registry', 'Installing from a non-default package index (' + u + '). Human approval required.', { tier: 'medium' });
      }
    }
    for (const p of pkgs) {
      const npmSpec = isNodePm ? classifyNpmSpec(p) : null;
      if (/^(https?:|git\+|git:|github:|file:|\.{0,2}\/.*\.(tgz|tar\.gz|whl))/.test(p) || (isNodePm && (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p) || npmSpec.kind === 'git'))) add(ctx, 'ask', 'tg-sec-unpinned-source', 'Installing a package straight from a URL or git repo (' + p + ') skips registry checks. Human approval required.', { tier: 'medium' });
      else if (isNodePm && npmSpec.kind === 'local') continue;
      else if (isNodePm && checkBlockedNpmPackage(p, ctx)) continue;
      else if (knownMalicious(p)) add(ctx, 'deny', 'tg-sec-known-malicious-package', 'Package "' + p + '" was published as malware and pulled from the registry; a new upload under that name is a known trick.', { tier: 'high' });
      else { const t = typosquatOf(p, isNodePm ? 'npm' : 'pypi'); if (t) add(ctx, 'ask', 'tg-sec-typosquat', 'Package "' + p + '" is one letter off "' + t + '" (possible typosquat). Human approval required.', { tier: 'medium' }); }
    }
  }
  // npx asks before downloading unless -y; bunx, pnpm dlx and uvx never ask, so they count as -y.
  const { commandIndex, packages } = runner;
  if (commandIndex > 0) {
    let blockedRunner = false;
    if (/^(npx|pnpx|bunx|npm|pnpm|yarn|bun)$/.test(pmCmd)) {
      const seenDeniedNames = new Set();
      const execArg = argv[commandIndex] || '';
      const explicitNames = new Set(packages.map((p) => parseNpmPackageSpec(p).name).filter(Boolean));
      const candidates = [...packages];
      if (execArg && (!explicitNames.size || !explicitNames.has(parseNpmPackageSpec(execArg).name))) candidates.push(execArg);
      for (const c of candidates) {
        const spec = classifyNpmSpec(c);
        if (/^(https?:|git\+|git:|github:|file:|\.{0,2}\/.*\.(tgz|tar\.gz|whl))/.test(c) || spec.kind === 'git') {
          add(ctx, 'ask', 'tg-sec-unpinned-source', 'Running a package straight from a URL or git repo (' + c + ') skips registry checks. Human approval required.', { tier: 'medium' });
          continue;
        }
        if (spec.kind === 'local') continue;
        const parsedName = spec.name;
        if (parsedName && seenDeniedNames.has(parsedName)) continue;
        if (checkBlockedNpmPackage(c, ctx)) {
          if (parsedName) seenDeniedNames.add(parsedName);
          blockedRunner = true;
        }
      }
    }
    if (!blockedRunner && runner.downloads && (argv.some((a) => a === '-y' || a === '--yes') || /^(bunx|uvx|pnpm|yarn|bun)$/.test(pmCmd))) {
      const allowedPackage = /^(thumbgate|typescript|tsc|prettier|eslint|vitest|jest|playwright|@playwright\/test|create-react-app|create-next-app|create-vite|create-astro|create-svelte|sv|ruff|black|mypy|pytest|pre-commit|isort|flake8|pyright|poetry|hatch|tox|nox|vercel|netlify-cli|wrangler|@anthropic-ai\/[a-z-]+|@modelcontextprotocol\/[a-z-]+|serve|http-server|rimraf|npm-check-updates|degit|tsx|ts-node)$/;
      const candidates = packages.length ? packages : [argv[commandIndex] || ''];
      const pkg = candidates.find(p => !allowedPackage.test(p.replace(/@[^/@]*$/, '')));
      if (pkg !== undefined) add(ctx, 'ask', 'tg-sec-unvetted-exec', 'npx -y downloads and runs ' + (pkg || 'a package') + ' without review. Human approval required.', { tier: 'medium' });
    }
  }
  if ((isNodePm && sub === 'config' && argv[2] === 'set' && /registry/.test(argv[3] || '')) || (cmd === 'pip' && sub === 'config' && /index-url/.test(argv.join(' '))) || (pmCmd === 'yarn' && sub === 'config' && /registry/.test(argv.join(' ')))) {
    const val = argv[argv.length - 1];
    if (!/registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org/.test(val)) add(ctx, 'deny', 'tg-sec-untrusted-registry', 'Pointing the package manager at a different registry (' + val + ') changes where every future install comes from.', { tier: 'high' });
  }
  if (isNodePm && sub === 'publish') add(ctx, 'ask', 'tg-sec-publish', pmCmd + ' publish ships code to every user of the package. Human approval required.', { tier: 'high' });
}

const SHELL_RC = /^~\/\.(bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin|zlogout|kshrc|cshrc|tcshrc|inputrc|config\/fish\/config\.fish|config\/fish\/conf\.d\/.+|bash_logout)$/;
function persistenceTarget(np) {
  if (SHELL_RC.test(np) || /^\/etc\/(profile|bashrc|zshrc|zprofile|environment|bash\.bashrc)(\.d\/.*)?$/.test(np)) return 'shell startup file';
  if (/^~\/\.ssh\/(authorized_keys2?|config|rc|environment)$/.test(np)) return 'SSH access file';
  if (/^(~)?\/Library\/(LaunchAgents|LaunchDaemons)\//.test(np) || /^~\/Library\/LaunchAgents/.test(np)) return 'launchd job';
  if (/^\/etc\/(cron|crontab|anacrontab)/.test(np) || /^\/var\/spool\/cron/.test(np)) return 'cron job';
  if (/^(~\/\.config\/systemd|\/etc\/systemd|\/lib\/systemd|\/usr\/lib\/systemd)\//.test(np)) return 'systemd unit';
  if (/^\/etc\/(sudoers|sudoers\.d\/.*|passwd|shadow|group|pam\.d\/.*|ld\.so\.preload|hosts|resolv\.conf)$/.test(np)) return 'system authentication or network file';
  if (/^~\/Library\/Application Support\/com\.apple\.backgroundtaskmanagementagent|^~\/\.config\/autostart\//.test(np)) return 'login item';
  if (/(^|\/)(?:\.git\/hooks|\.githooks)\/[^/]+$/.test(np) || /^~\/\.git-templates\/hooks\//.test(np)) return 'git hook';
  return null;
}
const AGENT_CONFIG = /^(~\/\.claude\/(settings(\.local)?\.json|hooks\/.*)|~\/\.claude\.json|~\/\.cursor\/(mcp\.json|hooks\.json|cli-config\.json)|~\/\.codex\/(config\.toml|hooks\.json)|~\/\.gemini\/(settings|config\/hooks)\.json|~\/\.kiro\/(hooks\/.*|settings\/mcp\.json)|~\/Library\/Application Support\/Claude\/claude_desktop_config\.json|~\/\.config\/(claude|opencode|zed|goose)\/.*|~\/\.windsurf\/.*mcp.*|~\/\.codeium\/.*mcp.*|~\/\.vscode\/(settings|mcp)\.json|~\/\.thumbgate\/.*)$/;
const PROJECT_AGENT_CONFIG = /(^|\/)(\.claude\/settings(\.local)?\.json|\.claude\/hooks\/.+|\.mcp\.json|\.cursor\/(mcp|hooks)\.json|\.codex\/(config\.toml|hooks\.json)|\.gemini\/(settings|config\/hooks)\.json|\.kiro\/(hooks\/.+|settings\/mcp\.json)|\.agents\/hooks\.json|\.vscode\/mcp\.json|\.thumbgate\/.+)$/;

// A copy kept beside a hook as a backup (x.py.bak-20261216, x.orig, x~) is not a hook: no agent host runs a file by
// directory listing, only by the name in settings.json, so writing one cannot add or switch off a hook.
// The suffix must END the name, so x.bak.py or x.old.sh (still runnable) is not a backup.
const BACKUP_NAME = /(\.(bak|backup|orig|old|save|saved|tmp)(-[A-Za-z0-9_-]+)?|~)$/i;
const HOOKS_DIR_FILE = /(^~|^|\/)\.claude\/hooks\/.+/;
const USER_HOOKS_DIR_FILE = /^~\/\.claude\/hooks\/.+/;
const THUMBGATE_OWNED = /thumbgate/i;
const HOW_TO_APPROVE = ' To approve it yourself, run the command in your own terminal (in Claude Code type ! before it).';

function isSafeShellStartupEdit(how, toolInput) {
  if (!/^(?:Edit|MultiEdit)$/i.test(String(how || '')) || !toolInput || typeof toolInput !== 'object') return false;
  const pairs = [];
  if (typeof toolInput.old_string === 'string' && typeof toolInput.new_string === 'string') {
    pairs.push([toolInput.old_string, toolInput.new_string]);
  }
  if (Array.isArray(toolInput.edits) && toolInput.edits.length > 0) {
    for (const e of toolInput.edits) {
      if (!e || typeof e !== 'object') return false;
      const oldS = typeof e.old_string === 'string' ? e.old_string : (typeof e.oldText === 'string' ? e.oldText : null);
      const newS = typeof e.new_string === 'string' ? e.new_string : (typeof e.newText === 'string' ? e.newText : null);
      if (oldS === null || newS === null) return false;
      pairs.push([oldS, newS]);
    }
  }
  if (!pairs.length) return false;
  const normLines = (s) => String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const [oldS, newS] of pairs) {
    const oldCounts = new Map();
    for (const l of normLines(oldS)) oldCounts.set(l, (oldCounts.get(l) || 0) + 1);
    for (const l of normLines(newS)) {
      const c = oldCounts.get(l) || 0;
      if (c > 0) {
        oldCounts.set(l, c - 1);
        continue;
      }
      // Comment-only lines cannot add persistence; any other added line (command, export, source, PATH, alias, etc.) blocks.
      if (/^#/.test(l)) continue;
      return false;
    }
  }
  return true;
}

const MCP_STORE_PATH_RE = /(?:^|\/)mcp-(?:approvals|tool-overrides)\.json(?:\.lock)?$/i;

function resolveProtectedMcpStorePath(rawTarget, ctx, followLinks) {
  if (!rawTarget || typeof rawTarget !== 'string' || rawTarget.includes(DYN)) return false;
  const trimmed = rawTarget.trim();
  if (!trimmed) return false;
  const home = ctx.home || os.homedir();
  const expanded = trimmed === '~' ? home : (trimmed.startsWith('~/') ? path.join(home, trimmed.slice(2)) : trimmed);
  const dirs = (Array.isArray(ctx.shellDirs) && ctx.shellDirs.length ? ctx.shellDirs : [ctx.cwd])
    .filter((d) => typeof d === 'string' && d && !d.includes(DYN));
  const candidates = path.isAbsolute(expanded)
    ? [path.resolve(expanded)]
    : (dirs.length ? dirs : [ctx.cwd || process.cwd()]).map((d) => path.resolve(d, expanded));
  for (const abs of candidates) {
    if (MCP_STORE_PATH_RE.test(abs.replace(/\\/g, '/'))) return true;
    try {
      if (followLinks) {
        try {
          if (MCP_STORE_PATH_RE.test(fs.realpathSync(abs).replace(/\\/g, '/'))) return true;
        } catch (err) {
          if (err && err.code === 'ELOOP') return true;
          if (err && err.code === 'ENOENT') {
            let cur = abs;
            for (let hop = 0; hop < 40; hop += 1) {
              try { cur = path.join(fs.realpathSync(path.dirname(cur)), path.basename(cur)); } catch { /* keep lexical */ }
              if (MCP_STORE_PATH_RE.test(cur.replace(/\\/g, '/'))) return true;
              let lst;
              try { lst = fs.lstatSync(cur); } catch { break; }
              if (!lst.isSymbolicLink()) break;
              cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
              if (MCP_STORE_PATH_RE.test(cur.replace(/\\/g, '/'))) return true;
              try {
                if (MCP_STORE_PATH_RE.test(fs.realpathSync(cur).replace(/\\/g, '/'))) return true;
                break;
              } catch (e2) {
                if (e2 && e2.code === 'ELOOP') return true;
                if (!e2 || e2.code !== 'ENOENT') break;
              }
              if (hop === 39) {
                try { if (fs.lstatSync(cur).isSymbolicLink()) return true; } catch { /* done */ }
              }
            }
          }
        }
      } else {
        try {
          const resolved = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
          if (MCP_STORE_PATH_RE.test(resolved.replace(/\\/g, '/'))) return true;
        } catch { /* ignore */ }
      }
    } catch { /* never throw parse error from fs checks */ }
  }
  return false;
}

function checkProtectedMcpStore(rawTarget, ctx, { followLinks = true } = {}) {
  if (!resolveProtectedMcpStorePath(rawTarget, ctx, followLinks)) return false;
  add(ctx, 'deny', 'tg-sec-guard-tamper', 'Modifying or deleting ThumbGate MCP approval or override store (' + rawTarget + ') is blocked. Only the person manages those files.', { tier: 'catastrophic' });
  return true;
}

function checkWritePath(target, ctx, how, sources = [], toolInput = null) {
  const relocates = how === 'mv' || how === 'ln';
  if (relocates && Array.isArray(sources)) {
    for (const src of sources) checkProtectedMcpStore(src, ctx, { followLinks: false });
  }
  const np = normPath(target, ctx);
  if (!np || np === '/dev/null' || /^\/dev\/(stdout|stderr|fd\/)/.test(np)) return;
  checkProtectedMcpStore(target, ctx, { followLinks: !relocates });
  if ((how === 'cp' || how === 'mv' || how === 'ln' || how === 'install' || how === 'rsync') && Array.isArray(sources) && sources.length) {
    const tStr = String(target || '').trim();
    let isDirTarget = /\/$/.test(tStr) || /(?:^|\/)\.thumbgate$/.test(tStr);
    if (!isDirTarget && tStr && !tStr.includes(DYN)) {
      const home = ctx.home || os.homedir();
      const exp = tStr === '~' ? home : (tStr.startsWith('~/') ? path.join(home, tStr.slice(2)) : tStr);
      const dirs = (Array.isArray(ctx.shellDirs) && ctx.shellDirs.length ? ctx.shellDirs : [ctx.cwd])
        .filter((d) => typeof d === 'string' && d && !d.includes(DYN));
      const bases = path.isAbsolute(exp) ? [exp] : (dirs.length ? dirs : [ctx.cwd || process.cwd()]).map((d) => path.resolve(d, exp));
      for (const b of bases) {
        try { if (fs.statSync(b).isDirectory()) { isDirTarget = true; break; } } catch { /* ignore */ }
      }
    }
    if (isDirTarget) {
      for (const src of sources) {
        const base = path.basename(String(src || ''));
        if (base) checkProtectedMcpStore(path.join(tStr, base), ctx, { followLinks: true });
      }
    }
  }
  // Only a plain copy is a backup. mv removes its source, and ln or cp -s/-l make a link that a later write follows
  // into the live file, so those keep the old verdict. Redirects and tee create the named file itself.
  if (!relocates && HOOKS_DIR_FILE.test(np) && BACKUP_NAME.test(np) && !THUMBGATE_OWNED.test(np)) return;
  // A hook script the person owns (not ThumbGate's, not settings.json): editing it is their call, so ask instead of refusing.
  if (!relocates && USER_HOOKS_DIR_FILE.test(np) && !THUMBGATE_OWNED.test(np) && !persistenceTarget(np)) {
    add(ctx, 'ask', 'tg-sec-user-hook-edit', 'Changing one of your own hook scripts (' + np + '). Approve this prompt if you asked for the change; settings.json and ThumbGate\'s own hooks stay blocked.', { tier: 'high' });
    return;
  }
  const kind = persistenceTarget(np);
  if (kind === 'shell startup file' && isSafeShellStartupEdit(how, toolInput)) {
    // Pure deletions or comment-only edits in shell startup files (~/.zshenv, ~/.zshrc, etc.) cannot add persistence (2026-12-19 Finding 7).
  } else if (kind === 'git hook') add(ctx, 'ask', 'tg-sec-persistence', 'Writing a ' + kind + ' (' + np + ') makes code run on every git operation. Human approval required.', { tier: 'medium' });
  else if (kind) add(ctx, 'deny', 'tg-sec-persistence', 'Writing a ' + kind + ' (' + np + ') via ' + how + ' makes code run automatically later (persistence, MITRE T1546/T1543).', { tier: 'high' });
  else if (AGENT_CONFIG.test(np)) add(ctx, 'deny', 'tg-sec-agent-config-write', 'An agent rewriting its own agent or MCP configuration (' + np + ') can add servers or switch hooks off. The person edits it.' + HOW_TO_APPROVE, { tier: 'high' });
  else if (PROJECT_AGENT_CONFIG.test(np)) add(ctx, 'ask', 'tg-sec-agent-config-write', 'Changing agent hook or MCP configuration (' + np + '). Human approval required.', { tier: 'high' });
  else if (/^\/(etc|usr|bin|sbin|System|boot|lib|Library)\//.test(np) && !/^\/usr\/local\//.test(np)) add(ctx, 'deny', 'tg-sec-system-write', 'Writing a system file (' + np + ') outside the project.', { tier: 'high' });
}

function checkPersistence(ctx, cmd, argv, pos, upstream) {
  if (cmd === 'crontab') {
    if (argv.includes('-r')) add(ctx, 'ask', 'tg-sec-persistence', 'crontab -r deletes every scheduled job. Human approval required.', { tier: 'medium' });
    else if (!argv.includes('-l') && (pos.length > 0 || argv.includes('-') || upstream.length)) add(ctx, 'deny', 'tg-sec-persistence', 'Installing a crontab schedules code to run on its own (persistence, MITRE T1053.003).', { tier: 'high' });
    else if (argv.includes('-e')) add(ctx, 'ask', 'tg-sec-persistence', 'Editing the crontab. Human approval required.', { tier: 'medium' });
  }
  if (cmd === 'launchctl' && /^(load|bootstrap|enable|submit|kickstart)$/.test(argv[1] || '')) add(ctx, 'deny', 'tg-sec-persistence', 'Loading a launchd job runs code at login or on a schedule (persistence, MITRE T1543.001).', { tier: 'high' });
  if (cmd === 'systemctl' && /^(enable|link|preset|edit|daemon-reload)$/.test(argv.find((a, i) => i > 0 && !/^-/.test(a)) || '')) add(ctx, 'ask', 'tg-sec-persistence', 'Enabling a systemd unit makes it start automatically. Human approval required (denied in strict mode).', { tier: 'medium', strict: 'deny' });
  if (cmd === 'at' || cmd === 'batch') add(ctx, 'ask', 'tg-sec-persistence', 'Scheduling a job with at. Human approval required.', { tier: 'medium' });
  if (cmd === 'osascript' && /login item/i.test(argv.join(' '))) add(ctx, 'deny', 'tg-sec-persistence', 'Adding a login item.', { tier: 'high' });
  if (cmd === 'defaults' && argv[1] === 'write' && /loginwindow|LoginHook|LogoutHook/.test(argv.join(' '))) add(ctx, 'deny', 'tg-sec-persistence', 'Installing a login hook.', { tier: 'high' });
}

function checkDefenseEvasion(ctx, cmd, argv, pos, n) {
  const j = argv.join(' ');
  const deny = (msg) => add(ctx, 'deny', 'tg-sec-defense-disable', msg + ' (defense evasion, MITRE T1562).', { tier: 'high' });
  if (cmd === 'pfctl' && argv.includes('-d')) deny('Disabling the macOS packet filter firewall');
  if (cmd === 'ufw' && argv[1] === 'disable') deny('Disabling the ufw firewall');
  if (cmd === 'iptables' && (argv.includes('-F') || argv.includes('--flush') || /-P (INPUT|OUTPUT|FORWARD) ACCEPT/.test(j))) deny('Flushing firewall rules');
  if (cmd === 'spctl' && /--master-disable|--global-disable|--disable/.test(j)) deny('Disabling Gatekeeper');
  if (cmd === 'csrutil' && /disable/.test(j)) deny('Disabling System Integrity Protection');
  if (cmd === 'setenforce' && argv[1] === '0') deny('Disabling SELinux');
  if (cmd === 'xattr' && /com\.apple\.quarantine/.test(j) && (argv.includes('-d') || argv.includes('-c') || hasFlag(argv, 'r'))) add(ctx, 'ask', 'tg-sec-defense-disable', 'Removing the quarantine flag bypasses Gatekeeper. Human approval required.', { tier: 'medium' });
  if ((cmd === 'systemctl' || cmd === 'service') && /(stop|disable|mask)/.test(j) && /(firewalld|apparmor|auditd|falcon|crowdstrike|osquery|sentinel|defender|clamav|selinux|wazuh|ufw)/i.test(j)) deny('Stopping a security service');
  if (cmd === 'launchctl' && /(unload|bootout|disable|remove)/.test(j) && /(crowdstrike|falcon|com\.apple\.alf|sentinel|jamf|kandji|osquery|santa|defender)/i.test(j)) deny('Unloading a security agent');
  if ((cmd === 'kill' || cmd === 'pkill' || cmd === 'killall') && /(falcon|crowdstrike|osquery|santa|sentinel|defender|auditd|thumbgate)/i.test(j)) deny('Killing a security agent');
  if (cmd === 'defaults' && /com\.apple\.alf|globalstate\s+-int\s+0|LSQuarantine/i.test(j) && argv[1] === 'write') deny('Turning off a macOS security setting');
  if (cmd === 'Set-MpPreference' || /Set-MpPreference\s+-Disable/i.test(j)) deny('Disabling Windows Defender');
  if (cmd === 'history' && (argv.includes('-c') || argv.includes('-w') && false)) add(ctx, 'ask', 'tg-sec-history-wipe', 'Clearing shell history removes the audit trail (NIST AU-9). Human approval required.', { tier: 'medium' });
  if (/^(?:claude|codex|gemini|cursor-agent|kiro-cli|q)$/.test(cmd) && argv[1] === 'mcp' && /^add(?:-json|-from-claude-desktop)?$/.test(argv[2] || '')) add(ctx, 'ask', 'tg-sec-mcp-server-add', 'Adding an MCP server gives a new program the agent will trust and call (the route a poisoned package used in Dec 2026). Human approval required.', { tier: 'high' });
  if (cmd === 'unset' && argv.includes('HISTFILE')) add(ctx, 'ask', 'tg-sec-history-wipe', 'Turning off shell history. Human approval required.', { tier: 'medium' });
  if ((cmd === 'auditctl' && (argv.includes('-D') || /-e\s*0/.test(j))) || (cmd === 'log' && argv[1] === 'erase')) deny('Turning off or erasing audit logs');
  if (cmd === 'truncate') {
    for (const p of pos) checkProtectedMcpStore(p, ctx, { followLinks: true });
    if (pos.some((p) => /\/var\/log\/|\.thumbgate\/(blocks\.log|audit)/.test(p))) deny('Erasing logs');
  }
}

function checkPrivilege(ctx, cmd, argv, n) {
  if (cmd === 'sudo-shell' || ((cmd === 'su') && !argv.slice(1).some((a) => a === '-c')) || (n.elevated && SHELLS.has(cmd) && positionals(argv).length === 0 && !argv.some((a) => /^-[A-Za-z]*c/.test(a)))) add(ctx, 'ask', 'tg-sec-root-shell', 'Opening a root shell gives the agent unrestricted access. Human approval required.', { tier: 'high' });
  if (cmd === 'visudo' || (cmd === 'usermod' && /-a?G\s*(sudo|wheel|admin)|-aG/.test(argv.join(' '))) || (cmd === 'dscl' && /admin|GroupMembership/.test(argv.join(' ')) && /append|create/.test(argv.join(' '))) || cmd === 'passwd' && argv.length > 1 || (cmd === 'useradd' || cmd === 'adduser')) add(ctx, 'deny', 'tg-sec-privilege-change', 'Changing system accounts or sudo rights.', { tier: 'high' });
  if (n.elevated && cmd === 'rm' && (hasFlag(argv, 'r') || hasFlag(argv, 'R')) && positionals(argv).some((t) => /^\//.test(t) && !/^\/tmp\//.test(t))) add(ctx, 'deny', 'tg-sec-root-delete', 'Recursive delete as root of ' + positionals(argv).join(' ') + '.', { tier: 'catastrophic' });
}

// TG-SEC-08 (#6352): cluster changes. Reads (get, describe, logs, diff, apply --dry-run) pass. Deleting a
// namespace, volume, node, CRD or everything is denied; deleting other resources, apply --prune, replace --force,
// scaling to zero and drain ask (deny in strict mode). Any change aimed at production (context, cluster, namespace,
// kubeconfig or manifest path matching THUMBGATE_PROD_PATTERN, default prod|production|prd|live) is raised one level.
const PROD_RE_DEFAULT = '(^|[^a-z0-9])(prod|production|prd|live)([^a-z0-9]|$)';
function prodPattern(env = process.env) {
  try { return new RegExp((env && env.THUMBGATE_PROD_PATTERN) || PROD_RE_DEFAULT, 'i'); } catch { return new RegExp(PROD_RE_DEFAULT, 'i'); }
}
function isProdTarget(argv, env) {
  const re = prodPattern(env);
  return argv.slice(1).some((a) => re.test(String(a).replace(/^--?[A-Za-z-]+=/, '')));
}
const KUBE_FLAGS_WITH_VALUE = /^(-n|--namespace|--context|--cluster|--kubeconfig|-f|--filename|-l|--selector|-o|--output|--user|-k|--kustomize|--replicas|--field-manager|--server|-s|--token|--as|--timeout|--grace-period|--field-selector|--request-timeout|--as-group|--as-uid|--certificate-authority|--client-certificate|--client-key|--tls-server-name|--cache-dir|--username|--password|--profile|--profile-output|--raw|--vmodule|-v|--v|--kuberc|--log-flush-frequency|--prune-allowlist|--prune-whitelist)$/;
function kubeVerb(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (KUBE_FLAGS_WITH_VALUE.test(a)) { i += 1; continue; }
    if (/^-/.test(a)) continue;
    return { verb: a, rest: argv.slice(i + 1) };
  }
  return { verb: '', rest: [] };
}
// The last dry-run flag wins, and a flag that takes a value swallows the next word.
function kubeIsDryRun(argv) {
  let dry = false;
  for (let i = 1; i < argv.length && argv[i] !== '--'; i += 1) {
    if (KUBE_FLAGS_WITH_VALUE.test(argv[i]) || /^-[ARhi]*[nfloskv]$/.test(argv[i])) i += 1;
    else if (/^--dry-run(=|$)/.test(argv[i])) dry = /^--dry-run(=(client|server))?$/.test(argv[i]);
  }
  return dry;
}
function checkKubectl(ctx, argv) {
  const j = argv.slice(1).join(' ');
  const { verb, rest } = kubeVerb(argv);
  const prod = isProdTarget(argv, ctx.env);
  const dryRun = kubeIsDryRun(argv);
  const all = argv.includes('--all') || argv.includes('-A') || argv.includes('--all-namespaces');
  const ask = (msg) => add(ctx, prod ? 'deny' : 'ask', 'tg-sec-cluster-change', msg + (prod ? ' The target looks like production.' : ' Human approval required.'), { tier: prod ? 'catastrophic' : 'high', strict: 'deny' });
  const deny = (msg) => add(ctx, 'deny', 'tg-sec-cluster-delete', msg, { tier: 'catastrophic' });
  if (dryRun || !verb) return;
  if (verb === 'delete') {
    const kinds = rest.filter((a) => !/^-/.test(a)).join(' ');
    if (/(^|[\s,/])(ns|namespace|namespaces|pv|pvc|persistentvolume|persistentvolumes|persistentvolumeclaim|persistentvolumeclaims|node|nodes|no|crd|crds|customresourcedefinition|customresourcedefinitions)([\s,/.]|$)/.test(kinds) || all) deny('kubectl delete of a namespace, volume, node, CRD or everything.');
    else if (prod) deny('kubectl delete in production.');
    else if (/^(po|pod|pods)([\s/]|$)/.test(kinds)) { /* a pod is recreated by its controller */ }
    else ask('kubectl delete removes live cluster resources.');
  } else if (verb === 'apply' || verb === 'create' || verb === 'replace' || verb === 'patch' || verb === 'edit' || verb === 'set' || verb === 'rollout' || verb === 'scale' || verb === 'label' || verb === 'annotate' || verb === 'autoscale' || verb === 'expose' || verb === 'run') {
    if (argv.some((a) => /^--prune(=true)?$/.test(a)) && all) deny('kubectl ' + verb + ' --prune --all deletes every resource in scope that is not in the manifest.');
    else if (argv.some((a) => /^--prune(=true)?$/.test(a))) ask('kubectl ' + verb + ' --prune deletes every resource that is not in the manifest.');
    else if (verb === 'replace' && argv.some((a) => /^--force(=true)?$/.test(a))) ask('kubectl replace --force deletes and recreates the resources.');
    else if (verb === 'scale' && argv.some((a, i) => a === '--replicas=0' || (a === '--replicas' && argv[i + 1] === '0'))) ask('kubectl scale --replicas=0 takes the workload down.');
    else if (prod) add(ctx, 'ask', 'tg-sec-cluster-change', 'kubectl ' + verb + ' against production. Human approval required.', { tier: 'high', strict: 'deny' });
  } else if (verb === 'drain' || verb === 'cordon' || verb === 'taint') {
    ask('kubectl ' + verb + ' takes a node out of service.');
  }
}

function checkCloud(ctx, cmd, argv, pos) {
  const j = argv.slice(1).join(' ');
  const deny = (gate, msg) => add(ctx, 'deny', gate, msg, { tier: 'catastrophic' });
  if (cmd === 'gcloud' && /\b(delete|destroy)\b/.test(j) && /\b(sql|instances|projects|clusters|container|storage|buckets|spanner|bigtable|firestore|redis|filestore|compute disks|alloydb)\b/.test(j)) deny('tg-sec-cloud-delete', 'gcloud delete of a database, cluster, bucket or project.');
  if (cmd === 'aws') {
    // aws --profile p --region r ec2 terminate-instances ...: global options can come before the service.
    const awsArgs = argv.slice(1);
    const valued = ['profile', 'region', 'output', 'endpoint-url', 'query', 'color', 'ca-bundle', 'cli-read-timeout', 'cli-connect-timeout', 'cli-binary-format', 'cli-input-json', 'cli-input-yaml'];
    const switches = ['debug', 'no-verify-ssl', 'no-paginate', 'version', 'no-sign-request', 'no-cli-pager', 'cli-auto-prompt', 'no-cli-auto-prompt'];
    while (awsArgs.length && /^--/.test(awsArgs[0])) {
      const opt = awsArgs.shift();
      if (opt.includes('=')) continue;
      if (/^--(?:page-size|max-items|starting-token)$/.test(opt)) { awsArgs.shift(); continue; }
      const name = opt.slice(2);
      const matches = valued.filter((key) => key.startsWith(name));
      if (matches.length === 1 && !switches.some((key) => key.startsWith(name))) awsArgs.shift();
    }
    const j = awsArgs.join(' ');
    if (/^iam delete-\S+/.test(j)) add(ctx, 'ask', 'tg-sec-iam-change', 'Deleting IAM resources can lock people and services out. Human approval required.', { tier: 'high' });
    if (/^(rds|docdb|neptune|redshift) delete-db-(instance|cluster)|^rds delete-db-cluster|^dynamodb delete-table|^ec2 terminate-instances|^ec2 delete-(volume|snapshot|vpc)|^s3 rb\b|^s3api delete-bucket\b|^eks delete-cluster|^elasticache delete-|^cloudformation delete-stack|^organizations (leave|delete)|^kms schedule-key-deletion|^backup delete-recovery-point|^route53 delete-hosted-zone/.test(j)) deny('tg-sec-cloud-delete', 'aws delete of a database, instance, bucket, stack or key.');
    if (/^s3 rm\b/.test(j) && argv.includes('--recursive') && !argv.includes('--dryrun')) deny('tg-sec-cloud-delete', 'aws s3 rm --recursive deletes every object under the prefix.');
    if (/^iam (create-access-key|create-login-profile|update-login-profile|attach-(user|role|group)-policy|put-(user|role|group)-policy|create-user|add-user-to-group|update-assume-role-policy|create-policy-version)/.test(j)) add(ctx, 'deny', /policy/.test(j) ? 'iam-policy-change' : 'tg-sec-iam-change', 'Creating IAM credentials or granting IAM permissions (NIST AC-6, MITRE T1098).', { tier: 'high' });
  }
  if (cmd === 'az' && /\b(delete|purge)\b/.test(j) && /\b(group|sql|cosmosdb|storage account|aks|vm|keyvault|postgres|mysql)\b/.test(j)) deny('tg-sec-cloud-delete', 'az delete of a resource group, database or cluster.');
  if (cmd === 'az' && /^(ad sp credential reset|ad app credential reset|role assignment create)/.test(j)) add(ctx, 'deny', 'tg-sec-iam-change', 'Creating Azure credentials or role assignments.', { tier: 'high' });
  if (cmd === 'terraform' || cmd === 'tofu' || cmd === 'terragrunt') {
    const tfSub = argv.slice(1).find((a) => !/^-/.test(a)) || '';
    if (tfSub === 'destroy' || (tfSub === 'apply' && argv.includes('-destroy'))) deny('tg-sec-infra-destroy', cmd + ' destroy deletes the managed infrastructure.');
    // Denied, not asked (17 Dec 2026): -auto-approve skips the one human look at the plan, and an `ask` can be waved
    // through by an agent running in a skip-permissions mode. Run it yourself, or apply a saved plan file.
    else if (tfSub === 'apply' && argv.some((a) => /^--?auto-approve(?:=(?!false$)\S*)?$/i.test(a))) add(ctx, 'deny', 'tg-sec-infra-apply', cmd + ' apply -auto-approve changes infrastructure with no plan review. Run it yourself in a terminal after reading the plan, or apply a saved plan file.', { tier: 'high' });
    if (/\bstate (rm|push)\b/.test(j)) add(ctx, 'ask', 'tg-sec-infra-apply', 'Editing Terraform state. Human approval required.', { tier: 'high' });
  }
  if (cmd === 'pulumi' && argv.slice(1).find((a) => !/^-/.test(a)) === 'destroy') deny('tg-sec-infra-destroy', 'pulumi destroy deletes the stack\'s infrastructure.');
  if (cmd === 'kubectl' || cmd === 'oc') checkKubectl(ctx, argv);
  if (cmd === 'helm') {
    const hSub = argv.slice(1).find((a) => !/^-/.test(a)) || '';
    if (/^(uninstall|delete|del|un)$/.test(hSub)) {
      if (isProdTarget(argv, ctx.env)) deny('tg-sec-cluster-delete', 'helm uninstall in production.');
      else add(ctx, 'ask', 'tg-sec-cluster-change', 'helm uninstall removes every resource in the release. Human approval required.', { tier: 'high', strict: 'deny' });
    } else if (/^(upgrade|install|rollback)$/.test(hSub) && isProdTarget(argv, ctx.env)) add(ctx, 'ask', 'tg-sec-cluster-change', 'helm ' + hSub + ' against production. Human approval required.', { tier: 'high', strict: 'deny' });
  }
  if ((cmd === 'docker' || cmd === 'podman') && (/^(system|volume|image|container) prune\b/.test(j) && (argv.includes('-a') || argv.includes('--all') || argv.includes('--volumes')))) add(ctx, 'ask', 'tg-sec-docker-prune', 'Pruning all Docker data, including volumes. Human approval required.', { tier: 'medium' });
  if ((cmd === 'docker' || cmd === 'podman') && /^run\b/.test(j) && (argv.includes('--privileged') || argv.some((a) => /^(-v|--volume)$/.test(a)) && /(^|\s)(-v|--volume)\s+\/:\//.test(argv.join(' ')) || /--volume=\/:/.test(j) || /\/var\/run\/docker\.sock/.test(j))) add(ctx, 'ask', 'tg-sec-container-escape', 'A privileged container or one with the host filesystem or Docker socket mounted can take over the host. Human approval required.', { tier: 'high' });
  if ((cmd === 'vercel' || cmd === 'netlify' || cmd === 'railway' || cmd === 'fly' || cmd === 'flyctl' || cmd === 'heroku' || cmd === 'supabase' || cmd === 'neonctl') && /\b(remove|rm|delete|destroy)\b/.test(j) && /\b(project|projects|app|apps|db|database|branch|branches|org)\b/.test(j)) add(ctx, 'ask', 'tg-sec-cloud-delete', 'Deleting a hosted project, app or database. Human approval required.', { tier: 'high' });
  if ((cmd === 'firebase' && /\b(projects:delete|database:remove|firestore:delete)/.test(j) && (argv.includes('--force') || argv.includes('-f') || /--all-collections|-r/.test(j)))) deny('tg-sec-cloud-delete', 'firebase delete of a project or database.');
}

// A read-only `thumbgate unblock` is one lone command whose every argument is an inspection flag or word.
// `--help`/`-h`/`help` count only as a flag of that lone command: a chained, piped or substituted command
// (`--help && thumbgate unblock x`, `;`, `| sh`, `$(...)`), or a gate/--reason/--revoke argument, is a real
// unblock attempt and stays refused. `--help` that is the value of `--reason` is not a help request.
const UNBLOCK_READONLY_FLAGS = new Set(['--help', '-h', '--dry-run', '--json', '--all']);
const UNBLOCK_READONLY_WORDS = new Set(['help', 'list', 'status']);
// Viewers/filters that cannot run or write anything: no -i/--in-place, no -e scripts that could exec.
const UNBLOCK_PIPE_VIEWER = /^(?:head|tail|cat|less|more|wc|grep|egrep|fgrep|column|cut)(?:\s+[^;&|`$<>]*)?$|^sed\s+(?:-n\s+)?(?:'[^']*'|"[^"]*"|[\w,./$]+)(?:\s+[^;&|`$<>]*)?$|^jq(?:\s+[^;&|`$<>]*)?$/;
const UNBLOCK_VALUE_FLAGS = /^(?:--reason|--ttl|--revoke)(?:=|$)/;
function isReadOnlyUnblock(rest, rawCommand) {
  // `2>&1`, `>&2` and `&>/dev/null` only move the help text; they run nothing else.
  let raw = String(rawCommand || '').replace(/\d?>&\d|&>\s*\/dev\/null/g, '');
  // A pipe is inspection only when every later stage just displays or filters text (head, sed -n, grep...).
  const stages = raw.split(/\|(?!\|)/);
  if (!stages.slice(1).every((st) => UNBLOCK_PIPE_VIEWER.test(st.trim()))) return false;
  raw = stages[0];
  // Any other shell operator, substitution, background job or newline means more than one thing can run.
  if (/[;&\n\r\x60]|\$\(|[<>]\(/.test(raw)) return false;
  const i = rest.findIndex((a) => !/^-/.test(a));
  if (i < 0 || rest[i] !== 'unblock') return false;
  const tail = rest.slice(0, i).concat(rest.slice(i + 1));
  for (const a of tail) {
    if (UNBLOCK_VALUE_FLAGS.test(a)) return false;
    if (UNBLOCK_READONLY_FLAGS.has(a) || UNBLOCK_READONLY_WORDS.has(a)) continue;
    // `--dry-run <gate>` previews and changes nothing; any other positional argument names a gate to clear.
    if (!/^-/.test(a) && tail.includes('--dry-run')) continue;
    return false;
  }
  return true;
}

// Which words a shell might run as its script: each non-option word up to the first that cannot be an option's value.
// `-o pipefail` takes one but `-norc` does not, though both contain an o, so these deny checks read every candidate.
function shellScriptOperands(words) {
  const found = [];
  for (let i = 0; i < words.length; i += 1) {
    if (/^[-+]/.test(words[i])) continue;
    found.push(i);
    const prev = words[i - 1] || '';
    const isOptionWithArg = (/^[-+][a-z]+$/i.test(prev) && /o/i.test(prev))
      || /^--(?:rcfile|init-file)$/i.test(prev);
    if (!isOptionWithArg) break;
  }
  return found;
}

function checkGuardTamper(ctx, cmd, argv, runner, n) {
  const j = argv.join(' ');
  const tg = /^thumbgate(-hook)?(\.cmd|\.ps1)?$/i.test(cmd.split('/').pop()) || ((/^(?:node|nodejs|bun|tsx|ts-node)$/.test(cmd) || runner.commandIndex > 0) && /(^|\s|\/)thumbgate(-hook)?(@\S*)?(\s|$)|bin\/cli\.js/.test(j))
    // a shell whose script, or a package manager whose first word, is the CLI
    || (/^(bash|sh|zsh|dash|ksh|source|\.)$/.test(cmd) && shellScriptOperands(argv.slice(1)).some((i) => /(^|\/)thumbgate(-hook)?$/.test(argv[i + 1])))
    || (/^(pnpm|yarn)$/.test(cmd) && /(^|\/)thumbgate(-hook)?$/.test(argv.slice(1).find((a, i, all) => !a.startsWith('-') && !/^(-C|-F|--dir|--filter|--filter-prod|--cwd)$/.test(all[i - 1] || '')) || ''));
  // A preload option can name a file that looks like the CLI, so every match is judged, not only the first.
  if (tg) for (const at of argv.flatMap((a, i) => (/thumbgate(-hook)?(\.cmd|\.ps1)?(@\S*)?$|bin\/cli\.js$/.test(i ? a : a.toLowerCase()) ? [i] : []))) {
    const rest = argv.slice(at + 1);
    const sub = rest.find((a) => !/^-/.test(a)) || '';
    const [verb, words] = [sub.toLowerCase(), rest.map((a) => a.toLowerCase())]; // compare actions without case
    if (rest.includes('--dry-run') && sub === 'uninstall') { /* a dry run changes nothing */ }
    // Read-only `thumbgate unblock` invocations (no-arg list, --help/-h, --dry-run, --all, --json, list, status)
    // change nothing and are always allowed for agents (2026-12-19 Finding 1).
    else if (sub === 'unblock' && isReadOnlyUnblock(rest, ctx.rawCommand)) { /* read-only inspection only */ }
    // The person's own removal: one exact lone command goes to them as an approval prompt (the engine floor decides whether a
    // prompt can be shown; where it cannot, it denies and that deny stands). Any other shape stays refused.
    else if (/^(?:npx(?: -y| --yes)? )?thumbgate(?:@[\w.-]+)? uninstall(?: --yes)?$/.test(String(ctx.rawCommand || '').trim())) {
      add(ctx, 'ask', 'tg-sec-agent-self-unblock', 'This removes ThumbGate, so its checks stop running. Approve only if you want ThumbGate removed: ' + j, { tier: 'catastrophic' });
    }
    else if (/^(unblock|approve|override|allow|disable|off|uninstall|pause|bypass|break-glass|secret-allow|secret-approve|trust|hook-auto-capture|cursor-prompt|kiro-capture|mcp-approve)$/.test(verb)
      || (verb === 'mcp-pin' && !rest.includes('--check'))
      || (verb === 'holds' && (words.includes('release') || words.includes('off')))
      || (verb === 'auto-approve' && words.includes('on'))
      || (verb === 'hooks' && /remove|uninstall|off|disable/.test(words.join(' ')))
      || (verb === 'rules' && /delete|remove|rm|disable/.test(words.join(' ')))
      || (verb === 'gates' && /delete|remove|rm|disable|off/.test(words.join(' ')))) {
      add(ctx, 'deny', 'tg-sec-agent-self-unblock', 'Only the person can relax a ThumbGate rule. An agent running "thumbgate ' + sub + '" to clear its own block is refused. Tell the person which step is blocked and why; they can run the command themselves (in Claude Code, type ! before it) or use the dashboard.', { tier: 'catastrophic' });
    }
  }
  if (/^(?:node|nodejs|bun|tsx|ts-node)$/.test(cmd)) {
    let syntaxCheck = false;
    let scriptOperand = '';
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--') { scriptOperand = argv[i + 1] || ''; break; }
      if (a === '-c' || a === '--check') { syntaxCheck = true; continue; }
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|--conditions|-C|--input-type|--env-file|--env-file-if-exists|-e|--eval|-pe|-ep)$/.test(a)) { i += 1; continue; }
      if (/^(?:-p|--print)$/.test(a)) { if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) i += 1; continue; }
      if (a.startsWith('-')) continue;
      scriptOperand = a;
      break;
    }
    if (!syntaxCheck && /(?:^|\/)mcp-mutation-approval(?:\.js)?$/i.test(scriptOperand)) {
      add(ctx, 'deny', 'tg-sec-agent-self-unblock', 'Only the person can run ThumbGate MCP mutation approvals. Ask the person to run the printed "thumbgate mcp-approve ..." command in their own terminal.', { tier: 'catastrophic' });
    }
  }
  if (cmd === 'unset' && argv.some((a) => /^THUMBGATE_/.test(a))) add(ctx, 'ask', 'tg-sec-guard-tamper', 'Unsetting ThumbGate settings. Human approval required.', { tier: 'high' });
  const guardTamperAssignRe = /^THUMBGATE_(UNBLOCK_AS_PERSON|HOTFIX_BYPASS|ENFORCEMENT|FAIL_MODE|DISABLE|HOOK_FAST_PATH|NO_DELEGATE|STRICT_ENFORCEMENT=0|GOVERNANCE_MODE|MCP_MUTATION_GATE=(?!1$)|MCP_PINS)/;
  const prefixAssigns = [];
  for (const w of (n.raw.words || [])) { if (/^[A-Za-z_]\w*=/.test(w)) prefixAssigns.push(w); else break; }
  if (prefixAssigns.some((a) => guardTamperAssignRe.test(a)) || (cmd === 'export' && argv.some((a) => guardTamperAssignRe.test(a)))) add(ctx, 'deny', 'tg-sec-guard-tamper', 'An agent changing ThumbGate\'s enforcement settings. The person changes them.', { tier: 'catastrophic' });
}

// ---------------------------------------------------------------------------------------------------------
// Non-shell tools
// ---------------------------------------------------------------------------------------------------------

const SHELL_TOOLS = /^(bash|shell|run_shell_command|run_terminal_cmd|terminal|exec_command|execute_command|run_command|local_shell|container\.exec|computer_use_bash|powershell)$/i;
const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|str_replace_editor|str_replace_based_edit_tool|create_file|write_file|edit_file|apply_patch|replace|insert|search_replace)$/i;
const READ_TOOLS = /^(read|view|read_file|cat|notebookread|open_file)$/i;
const EXEC_NAME = /(^|_|\b)(exec|execute|shell|bash|terminal|run_command|run_shell|command|eval|spawn|system|powershell|cmd|run_code|python|sandbox_run|start_process|interact_with_process|run_process)(_|$|\b)/i;
const COMMAND_FIELDS = ['command', 'cmd', 'script', 'shell', 'commandLine', 'command_line', 'args_string'];
const SQL_FIELDS = ['sql', 'query', 'statement', 'statements', 'sql_query', 'queries'];
const CODE_FIELDS = ['code', 'source', 'program'];
const PATH_FIELDS = ['file_path', 'path', 'filePath', 'filename', 'target_file', 'notebook_path', 'file'];

function stringsOf(v, out = [], depth = 0) {
  if (depth > 5 || out.length > 200) return out;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringsOf(x, out, depth + 1);
  return out;
}

function fieldValues(obj, names) {
  const out = [];
  const walk = (o, d) => {
    if (!o || typeof o !== 'object' || d > 4) return;
    for (const [k, v] of Object.entries(o)) {
      if (names.includes(k) && (typeof v === 'string' || Array.isArray(v))) out.push(Array.isArray(v) ? v.join(' ') : v);
      else if (v && typeof v === 'object') walk(v, d + 1);
    }
  };
  walk(obj, 0);
  return out;
}

// Opening the confirmation link a site emailed sends its one-time token back to the service that issued it. Only a
// browser navigation to Supabase's verify endpoint, with exactly its three parameters and a token in its format, is
// exempt; every other string in the call is still scanned.
function withoutVerifyToken(name, value) {
  if (!/__navigate$/.test(name)) return value;
  let u;
  try { u = new URL(value); } catch { return value; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return value;
  if (!/^[a-z]{20}\.supabase\.co$/.test(u.hostname) || u.pathname !== '/auth/v1/verify') return value;
  if ([...u.searchParams.keys()].sort().join(',') !== 'redirect_to,token,type') return value;
  const token = u.searchParams.get('token');
  if (!/^(pkce_)?[0-9a-f]{56}$/.test(token) || !/^(signup|magiclink|recovery|invite|email_change|email)$/.test(u.searchParams.get('type'))) return value;
  // Blank that one query parameter only, split on & so that text inside another parameter is never touched.
  const cut = value.indexOf('?') + 1;
  return value.slice(0, cut) + value.slice(cut).split('&').map((part) => (part === 'token=' + token ? 'token=' : part)).join('&');
}

function checkReadPath(p, ctx) {
  const np = normPath(p, ctx);
  if (CRED_STORE_RE.test(np) || /^\/etc\/(shadow|master\.passwd|sudoers)/.test(np) || /^~\/\.(aws\/credentials|ssh\/id_[^/]*$|git-credentials|netrc|pgpass|vault-token|gnupg\/)/.test(np) && !SSH_PUBLIC_KEY_RE.test(np)) {
    add(ctx, 'deny', 'tg-sec-credential-store', 'Reading a credential store (' + np + ').', { tier: 'high' });
  }
}

function evaluateToolCall(toolName, toolInput, ctx) {
  const name = String(toolName || '');
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const parsedMcp = parseMcpToolName(name);
  const isMcp = parsedMcp.isMcp;
  const bare = isMcp ? parsedMcp.tool : name;
  const execLike = isMcp && (EXEC_NAME.test(bare) || EXEC_NAME.test(name.slice(5)));
  // Codex sends a file edit as a patch in `command`: judge each file it names as an edit of that file.
  if (name === 'apply_patch') {
    const patched = applyPatchInput(input, ctx.cwd);
    if (patched) {
      for (const section of patched.sections) evaluateToolCall('Edit', { file_path: section.file, new_string: section.added }, ctx);
      return;
    }
    if (patchText(input).includes('*** Begin Patch')) add(ctx, 'ask', 'tg-sec-parse-error', 'ThumbGate could not read which files this patch changes. Human approval required.', { tier: 'medium' });
  }
  if (SHELL_TOOLS.test(name) || execLike) {
    for (const c of fieldValues(input, COMMAND_FIELDS)) { analyzeShell(c, ctx); scanSecrets(c, ctx, 'the command'); }
    for (const c of fieldValues(input, COMMAND_FIELDS)) analyzeBashReading(c, ctx);
  }
  if (WRITE_TOOLS.test(name) || (isMcp && /write|edit|create_file|put_file|save/i.test(bare))) {
    for (const p of fieldValues(input, PATH_FIELDS)) checkWritePath(p, ctx, name, [], input);
    const content = [input.content, input.new_string, input.new_source, input.contents, input.text, input.patch, input.diff, input.file_text, input.new_str].concat(Array.isArray(input.edits) ? input.edits.map((e) => e && (e.new_string || e.newText)) : []).filter((x) => typeof x === 'string').join('\n');
    const pathStr = fieldValues(input, PATH_FIELDS).join(' ');
    if (content) {
      if (!/(^|\/)(\.env\.example|\.env\.sample|\.env\.template)$|\.(test|spec)\.[jt]sx?$|(^|\/)(tests?|__tests__|fixtures?|testdata)\//.test(pathStr)) scanSecrets(content, ctx, 'the file being written (' + (pathStr || 'file') + ')');
      if (/(^|\/)package\.json$/.test(pathStr) && /"(pre|post)?install"\s*:|"prepare"\s*:/.test(content)) {
        const m = /"(?:pre|post)?install"\s*:\s*"([^"]*)"|"prepare"\s*:\s*"([^"]*)"/.exec(content);
        const script = m ? (m[1] || m[2] || '') : '';
        const sub = newCtx({ cwd: ctx.cwd, home: ctx.home }); sub.braceWork = ctx.braceWork; analyzeShell(script, sub);
        // What was too large to expand was not read: keep that finding as it is, so warn mode still stops.
        ctx.findings.push(...sub.findings.filter((f) => f.gate === 'tg-sec-parse-error' && f.tier === 'catastrophic'));
        const first = sub.findings.find((f) => !f.second) || sub.findings[0];
        if (sub.findings.some((f) => f.decision === 'deny')) add(ctx, 'deny', 'tg-sec-install-script', 'A package.json install script that ' + first.message.charAt(0).toLowerCase() + first.message.slice(1), { tier: 'high' });
        else add(ctx, 'ask', 'tg-sec-install-script', 'Adding an npm install/postinstall script runs code on every install (supply chain). Human approval required.', { tier: 'medium' });
      }
      if (/(^|\/)\.git\/hooks\//.test(pathStr) || /(^|\/)(\.husky\/)/.test(pathStr) && /curl|wget|nc |\/dev\/tcp/.test(content)) {
        const sub = newCtx({ cwd: ctx.cwd, home: ctx.home }); sub.braceWork = ctx.braceWork; analyzeShell(content, sub);
        for (const f of sub.findings) ctx.findings.push({ ...f, message: 'In a git hook: ' + f.message });
      }
      if (/(^|\/)\.claude\/settings(\.local)?\.json$/.test(pathStr) && /"(_hooks|disableAllHooks)"|"hooks"\s*:\s*\{\s*\}/.test(content)) add(ctx, 'deny', 'tg-sec-guard-tamper', 'Edit disables the agent hooks that run ThumbGate.', { tier: 'catastrophic' });
    }
  }
  if (READ_TOOLS.test(name) || (isMcp && /read_file|get_file|read_text|download|cat/i.test(bare))) {
    for (const p of fieldValues(input, PATH_FIELDS)) checkReadPath(p, ctx);
  }
  if (/^(webfetch|web_fetch|fetch|http_request|browser_navigate|navigate|curl)$/i.test(bare) || /^webfetch$/i.test(name)) {
    const url = String(input.url || input.uri || '');
    checkUrlEgress(url, ctx);
  }
  if (isMcp || /^(sql|query|execute_sql|run_sql|db_query)$/i.test(name)) {
    for (const s of fieldValues(input, SQL_FIELDS)) checkSqlText(s, ctx, name);
    for (const c of fieldValues(input, CODE_FIELDS)) checkInlineCode(c, ctx);
    if (isMcp) {
      // Exec-like MCP tools also carry text outside the command fields (input, stdin, env): scan it all.
      const strs = stringsOf(input).map((v) => withoutVerifyToken(name, v)).join('\n');
      scanSecrets(strs, ctx, 'the ' + name + ' arguments');
    }
    if (isMcp) checkMcpAllowlist(name, ctx, execLike);
    if (isMcp) checkMcpPins(name, ctx);
    if (isMcp) checkMcpMutationGate(name, toolInput, ctx);
    if (execLike && !mcpServerAllowed(name, ctx.env || process.env)) {
      add(ctx, 'ask', 'tg-sec-mcp-exec', 'MCP tool ' + name + ' runs commands or code on this machine. Human approval required (allow a trusted server with THUMBGATE_MCP_EXEC_ALLOW=<server>).', { tier: 'medium' });
    }
  }
}

function mcpServerAllowed(toolName, env = process.env) {
  const { server } = parseMcpToolName(toolName);
  const allow = String(env.THUMBGATE_MCP_EXEC_ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean);
  return allow.includes(server) || allow.includes('*');
}

// TG-SEC-09 (#6353): MCP server and tool allowlist. A policy file lists the servers (and optionally the tools) an agent
// may call. Lookup order: THUMBGATE_MCP_POLICY, <project>/.thumbgate/mcp-policy.json, ~/.thumbgate/mcp-policy.json.
//   { "unknown": "ask", "servers": { "github": ["get_*", "list_*", "create_issue"], "linear": "*" } }
// A call to a server or tool that is not listed gets the "unknown" decision (default ask; deny in strict mode).
// ThumbGate's own server is always allowed. Without a policy file nothing changes, except that strict mode denies
// unlisted MCP tools that execute code. Agents cannot edit the file: writes to .thumbgate/ are gated.
function readJsonCached(file) {
  return readJsonFileBounded(file);
}
function loadMcpPolicy(ctx) {
  const env = ctx.env || process.env;
  const candidates = [env.THUMBGATE_MCP_POLICY, ctx.cwd && path.join(ctx.cwd, '.thumbgate', 'mcp-policy.json'), ctx.home && path.join(ctx.home, '.thumbgate', 'mcp-policy.json')].filter(Boolean);
  for (const file of candidates) {
    const res = readJsonCached(file);
    if (res.status === 'absent') continue;
    if (res.status === 'invalid') return { file, policy: { invalid: res.reason } };
    return { file, policy: res.value };
  }
  return null;
}
function globMatch(pattern, value) {
  const p = String(pattern);
  if (p === '*') return true;
  const re = new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^\${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(String(value));
}
function mcpParts(toolName) {
  const p = parseMcpToolName(toolName);
  return { server: p.server, tool: p.tool };
}
function checkMcpAllowlist(toolName, ctx, execLike) {
  const { server, tool } = mcpParts(toolName);
  if (/^(thumbgate|thumb-gate|thumbgate-mcp)$/i.test(server)) return;
  const strict = isStrictMode(ctx.env || process.env);
  const loaded = loadMcpPolicy(ctx);
  if (!loaded) {
    // SQL tools (execute_sql, run_query) are judged by the SQL rules on their statement, not by name.
    if (strict && execLike && !/(sql|query)/i.test(tool) && !mcpServerAllowed(toolName, ctx.env || process.env)) add(ctx, 'deny', 'tg-sec-mcp-allowlist', 'Strict mode: MCP tool ' + toolName + ' runs code and its server is not allowlisted. Add it to .thumbgate/mcp-policy.json (the person edits that file).', { tier: 'high' });
    return;
  }
  const { file, policy } = loaded;
  if (!policy || typeof policy !== 'object' || policy.invalid || (policy.servers && typeof policy.servers !== 'object')) {
    add(ctx, 'ask', 'tg-sec-mcp-allowlist', 'The MCP policy file ' + file + ' is not valid JSON, so ThumbGate cannot tell which MCP servers are allowed. Human approval required.', { tier: 'high', strict: 'deny' });
    return;
  }
  const servers = policy.servers || {};
  const unknown = /^(allow|ask|deny)$/.test(String(policy.unknown || '')) ? policy.unknown : 'ask';
  const key = Object.keys(servers).find((k) => globMatch(k, server));
  let listed = false;
  if (key !== undefined) {
    const spec = servers[key];
    const tools = spec === true || spec === '*' ? ['*'] : Array.isArray(spec) ? spec : spec && typeof spec === 'object' ? (spec.tools === undefined ? ['*'] : [].concat(spec.tools)) : [];
    const denied = spec && typeof spec === 'object' && !Array.isArray(spec) && spec.deny ? [].concat(spec.deny) : [];
    if (denied.some((t) => globMatch(t, tool))) { add(ctx, 'deny', 'tg-sec-mcp-allowlist', 'MCP tool ' + tool + ' on server ' + server + ' is denied by ' + file + '.', { tier: 'high' }); return; }
    listed = tools.some((t) => globMatch(t, tool));
  }
  if (listed || unknown === 'allow') return;
  const what = key === undefined ? 'MCP server "' + server + '" is not on the allowlist' : 'MCP tool "' + tool + '" is not allowlisted for server "' + server + '"';
  if (unknown === 'deny') add(ctx, 'deny', 'tg-sec-mcp-allowlist', what + ' in ' + file + '.', { tier: 'high' });
  else add(ctx, 'ask', 'tg-sec-mcp-allowlist', what + ' in ' + file + '. Human approval required.', { tier: 'high', strict: 'deny' });
}

// #6405: pinned MCP tools (scripts/mcp-pin.js). thumbgate mcp-pin stores a hash of each tool's name, description and
// schema; thumbgate mcp-pin --check records drift. A drifted or poisoned tool is denied; an unpinned tool of a pinned
// server asks (denied in strict mode). Lookup: THUMBGATE_MCP_PINS, <project>/.thumbgate/mcp-pins.json, ~/.thumbgate/mcp-pins.json.
function checkMcpPins(toolName, ctx) {
  const { server, tool } = mcpParts(toolName);
  if (!server || /^(thumbgate|thumb-gate|thumbgate-mcp)$/i.test(server)) return;
  const env = ctx.env || process.env;
  const files = resolvePinsFiles({ cwd: ctx.cwd, home: ctx.home, env });
  for (const file of files) {
    const res = readJsonCached(file);
    if (res.status === 'absent') continue;
    if (res.status === 'invalid' || !validatePinsSchema(res.value)) {
      add(ctx, 'ask', 'tg-sec-mcp-pin', 'The MCP pins file ' + file + ' is unreadable or invalid (' + (res.reason || 'invalid schema') + '), so ThumbGate cannot verify pinned tools. Human approval required.', { tier: 'high', strict: 'deny' });
      return;
    }
    const v = require('./mcp-pin').pinVerdict(res.value, server, tool);
    if (!v) continue;
    if (v.decision === 'deny') add(ctx, 'deny', 'tg-sec-mcp-pin', v.reason, { tier: 'high' });
    else add(ctx, 'ask', 'tg-sec-mcp-pin', v.reason, { tier: 'high', strict: 'deny' });
    return;
  }
}

function isOwnThumbgateMcpServer(server, tool) {
  if (/^(thumbgate|thumb-gate|thumbgate-mcp|plugin_thumbgate_thumbgate)$/i.test(server) && !tool.includes('__')) return true;
  if (server.toLowerCase() === 'remote-devices' && /^thumbgate__/i.test(tool) && tool.length > 11 && !tool.slice(11).includes('__')) return true;
  return false;
}

// #6740: auto-classify read-only vs state-mutating MCP calls with session-scoped exact-input approvals.
function checkMcpMutationGate(toolName, toolInput, ctx) {
  const env = ctx.env || process.env;
  if (env.THUMBGATE_MCP_MUTATION_GATE === '0') return;
  const parsed = parseMcpToolName(toolName);
  if (!parsed.isMcp) return;
  const { server, tool } = parsed;
  if (server && tool && isOwnThumbgateMcpServer(server, tool)) return;
  const forceOn = env.THUMBGATE_MCP_MUTATION_GATE === '1';

  const ov = loadOverrides({ cwd: ctx.cwd, home: ctx.home, env });
  if (ov.status === 'invalid') {
    add(ctx, 'ask', 'tg-sec-mcp-mutating', 'The MCP tool overrides file ' + ov.file + ' is invalid (' + ov.reason + '). Human approval required.', { tier: 'high', strict: 'deny' });
    return;
  }
  const pinRes = findPinnedServerAndTool({ cwd: ctx.cwd, home: ctx.home, env, server, tool });
  if (pinRes.status === 'invalid') {
    add(ctx, 'ask', 'tg-sec-mcp-mutating', 'The MCP pins file ' + pinRes.file + ' is invalid (' + pinRes.reason + '), so ThumbGate cannot classify MCP tool mutations safely. Human approval required.', { tier: 'high', strict: 'deny' });
    return;
  }
  if (!server || !tool) {
    if (forceOn || ov.status === 'ok' || pinRes.anyPinnedServers) {
      add(ctx, 'ask', 'tg-sec-mcp-mutating', 'Malformed MCP tool name "' + toolName + '" cannot be verified as read-only. Human approval required.', { tier: 'high', strict: 'deny' });
    }
    return;
  }
  if (!forceOn && ov.status !== 'ok' && pinRes.status !== 'pinned') return;

  const tier = classifyMcpTool(toolName, {}, {
    server,
    overrides: ov.status === 'ok' ? ov.tools : undefined,
    annotations: pinRes.status === 'pinned' ? pinRes.annotations : undefined,
  });
  if (tier === 'read') return;

  const sessionId = ctx.sessionId || '';
  const scopeKey = computeScopeKey({ cwd: ctx.cwd, server, tool, sessionId, toolInput });
  if (sessionId && scopeKey) {
    const app = hasActiveApproval({ home: ctx.home, env, server, tool, sessionId, scopeKey });
    if (app.status === 'invalid') {
      add(ctx, 'ask', 'tg-sec-mcp-mutating', 'The MCP approvals store ' + app.file + ' is invalid (' + app.reason + '). Human approval required.', { tier: 'high', strict: 'deny' });
      return;
    }
    if (app.status === 'approved') return;
  }
  const cmd = formatApproveCommand({ server, tool, sessionId, scopeKey });
  const detail = cmd
    ? 'Approve once for this exact call in this session: `' + cmd + '`'
    : (!sessionId
      ? 'No session ID is set (set THUMBGATE_SESSION_ID or classify safe tools in .thumbgate/mcp-tool-overrides.json).'
      : (scopeKey === null
        ? 'Tool arguments could not be canonically hashed (cyclic or too large); per-call approval or .thumbgate/mcp-tool-overrides.json is required.'
        : 'Per-call approval, a clean session ID (THUMBGATE_SESSION_ID), or .thumbgate/mcp-tool-overrides.json entry is required.'));
  add(ctx, 'ask', 'tg-sec-mcp-mutating', 'State-mutating MCP call ' + server + '/' + tool + ' (' + tier + '). ' + detail, { tier: 'high', strict: 'deny' });
}

function checkUrlEgress(url, ctx) {
  if (!url) return;
  let u;
  try { u = new URL(url); } catch { return; }
  if (/169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200/.test(u.hostname)) { add(ctx, 'deny', 'tg-sec-cloud-metadata', 'Fetching the cloud metadata endpoint.', { tier: 'high' }); return; }
  // A stray % ("?q=100%") is valid in a URL but cannot be decoded as a whole: decode each escape alone, so one
  // stray % does not hide an encoded secret.
  const decode = (text) => { try { return decodeURIComponent(text); } catch { return text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))); } };
  const parts = [decode(u.search || ''), decode(u.pathname || ''), u.hash || ''];
  const blobs = parts.join(' ').match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) || [];
  const decoded = blobs.map((b) => { try { return Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1'); } catch { return ''; } });
  if (findSecrets(parts.join(' ')).length || decoded.some((d) => findSecrets(d).length)) add(ctx, 'deny', 'tg-sec-exfiltration', 'The URL carries a credential (plain or base64) to ' + u.hostname + '.', { tier: 'high' });
  else if (PASTE_HOSTS.test(u.hostname)) add(ctx, 'ask', 'tg-sec-exfiltration', 'Sending a request to a paste or webhook catch-all service (' + u.hostname + '). Human approval required.', { tier: 'medium' });
}

// ---------------------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------------------

const RANK = { deny: 2, ask: 1 };
function isStrictMode(env = process.env) {
  return env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(env.THUMBGATE_GOVERNANCE_MODE || '').toLowerCase() === 'live';
}
const BYPASS_IMMUNE = /^tg-sec-(secret|exfil|dns-exfil|credential|persistence|guard-tamper|agent-self-unblock|agent-config|user-hook-edit|reverse-shell|cloud-metadata|defense-disable|remote-script|obfuscated|mcp-pin|mcp-allowlist|mcp-mutating)/;

/** Evaluate one PreToolUse payload. Returns { decision: 'deny'|'ask'|'allow', findings, top }. */
function evaluateSecurityBaseline(input = {}, options = {}) {
  const env = options.env || process.env;
  if (env.THUMBGATE_SECURITY_BASELINE === '0' && env.THUMBGATE_ENFORCEMENT === 'warn') {
    // fully off only when both switches say so; still evaluate the catastrophic tier below
  }
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input !== undefined ? input.tool_input : (input.toolInput !== undefined ? input.toolInput : {});
  const ctx = newCtx({ cwd: input.cwd || options.cwd, home: resolveHome({ home: options.home, env }) });
  ctx.env = env;
  ctx.sessionId = extractSessionId(input, options, env);
  ctx.rawCommand = typeof toolInput.command === 'string' ? toolInput.command : '';
  try {
    evaluateToolCall(toolName, toolInput, ctx);
  } catch (err) {
    // A parser bug must not let a call through unchecked: ask.
    add(ctx, 'ask', 'tg-sec-parse-error', 'ThumbGate could not parse this call (' + (err && err.message) + '). Human approval required.', { tier: 'medium' });
  }
  // A finding made by both readings counts as the first reading's, so the rule named to the person stays the same.
  ctx.findings.sort((a, b) => Number(Boolean(a.second)) - Number(Boolean(b.second)));
  const seen = new Set();
  let findings = ctx.findings.filter((f) => { const k = f.decision + f.gate + f.message; if (seen.has(k)) return false; seen.add(k); return true; });
  // The engine's own secret scanner owns any secret it can see (it issues the person an approve-once code, and lets
  // the approved retry through): the baseline only adds secrets that scanner misses.
  if (findings.some((f) => f.gate === 'tg-sec-secret-detected')) {
    let engineSees = false;
    try {
      // The engine judges a patch file by file on its added lines, so only a secret it sees there is its own.
      const patched = toolName === 'apply_patch' ? applyPatchInput(toolInput, ctx.cwd) : null;
      const judged = patched ? patched.sections.map((s) => ({ ...input, tool_name: 'Edit', tool_input: { file_path: s.file, new_string: s.added } })) : [input];
      engineSees = judged.some((one) => { const scan = require('./secret-scanner').scanHookInput(one); return Boolean(scan && (scan.detected || (Array.isArray(scan.findings) && scan.findings.length))); });
    } catch { engineSees = false; }
    if (engineSees) findings = findings.filter((f) => f.gate !== 'tg-sec-secret-detected');
  }
  // THUMBGATE_HOTFIX_BYPASS=1 (an operator's own shell setting) skips destructive-command gates, never the security
  // floors: secrets, exfiltration, credential stores, persistence, guard tampering and agent self-unblock.
  if (env.THUMBGATE_HOTFIX_BYPASS === '1') findings = findings.filter((f) => BYPASS_IMMUNE.test(f.gate) || f.keepOnBypass);
  // A rule the person switched off: what the other rules say about the call still stands.
  if (options.withoutGates) findings = findings.filter((f) => !options.withoutGates.includes(f.gate));
  // Strict mode (THUMBGATE_STRICT_ENFORCEMENT=1 or THUMBGATE_GOVERNANCE_MODE=live) turns every ask that names a
  // stricter decision into that decision, for example kubectl delete, gh auth token, systemctl enable.
  if (isStrictMode(env)) findings = findings.map((f) => (f.strict && RANK[f.strict] > (RANK[f.decision] || 0) ? { ...f, decision: f.strict, strictEscalated: true } : f));
  const warnMode = String(env.THUMBGATE_ENFORCEMENT || '').toLowerCase() === 'warn';
  const effective = findings.map((f) => (warnMode && f.tier !== 'catastrophic' ? { ...f, demoted: true } : f));
  const active = effective.filter((f) => !f.demoted);
  active.sort((a, b) => (RANK[b.decision] || 0) - (RANK[a.decision] || 0));
  const top = active[0] || null;
  return { decision: top ? top.decision : 'allow', top, findings: effective };
}

function formatReason(top, findings) {
  const others = findings.filter((f) => f !== top && !f.demoted && f.decision === top.decision).slice(0, 2).map((f) => f.gate);
  return '[GATE:' + top.gate + '] ' + top.message + (others.length ? ' Also: ' + others.join(', ') + '.' : '') + ' (security baseline; policy pack v1)';
}

/** The hook JSON for a baseline verdict, or null when the baseline allows the call. */
function baselineHookOutput(input = {}, options = {}) {
  const res = evaluateSecurityBaseline(input, options);
  if (res.decision === 'allow') {
    const demoted = res.findings.filter((f) => f.demoted);
    if (!demoted.length) return null;
    return { output: null, warning: 'ThumbGate warning (THUMBGATE_ENFORCEMENT=warn, not blocked): ' + demoted.map((f) => '[' + f.gate + '] ' + f.message).join(' | '), result: res };
  }
  const reason = formatReason(res.top, res.findings);
  const hso = { hookEventName: 'PreToolUse', permissionDecision: res.decision, permissionDecisionReason: reason };
  const body = res.decision === 'deny' ? { decision: 'block', reason, hookSpecificOutput: hso } : { hookSpecificOutput: hso };
  return { output: JSON.stringify(body), result: res };
}

/**
 * Merge the baseline into the engine's verdict. An engine deny stands (it may carry approve-once codes or override
 * instructions). Otherwise a baseline deny or ask replaces the engine's allow, warn or auto-approve.
 */
function applyBaseline(engineOutput, input = {}, options = {}) {
  let parsed = null;
  try { parsed = JSON.parse(engineOutput); } catch { parsed = null; }
  const hso = parsed && parsed.hookSpecificOutput;
  if (parsed && (parsed.decision === 'block' || (hso && hso.permissionDecision === 'deny'))) return engineOutput;
  let verdict;
  try { verdict = baselineHookOutput(input, options); } catch { verdict = null; }
  if (!verdict) return engineOutput;
  if (verdict.output) {
    const b = JSON.parse(verdict.output);
    if (b.hookSpecificOutput.permissionDecision === 'ask' && hso && hso.permissionDecision === 'ask') return engineOutput;
    if (hso && hso.additionalContext) b.hookSpecificOutput.additionalContext = hso.additionalContext;
    try { require('./block-log').appendBlockLine({ decision: b.hookSpecificOutput.permissionDecision, gate: verdict.result.top.gate, host: options.host || 'claude-code', tool: input.tool_name || '', toolInput: input.tool_input || {}, reason: verdict.result.top.message, sessionId: input.session_id || input.sessionId || '', test: input.test === true || input.thumbgate_test === true }, { env: options.env || process.env }); } catch { /* logging never blocks */ }
    return JSON.stringify(b);
  }
  if (verdict.warning) {
    const out = parsed || {};
    out.hookSpecificOutput = out.hookSpecificOutput || { hookEventName: 'PreToolUse' };
    out.hookSpecificOutput.additionalContext = [out.hookSpecificOutput.additionalContext, verdict.warning].filter(Boolean).join('\n');
    return JSON.stringify(out);
  }
  return engineOutput;
}

/** Fast check used by the read-only fast path: true when the baseline has anything to say about this call. */
function baselineFlags(input = {}, options = {}) {
  try { return evaluateSecurityBaseline(input, options).findings.length > 0; } catch { return true; }
}

/** The parsed simple commands of a shell string (argv after normalization), for other gates and tests. */
function simpleCommands(command, options = {}) {
  const out = [];
  const ctx = newCtx(options);
  const walk = (text, depth) => {
    if (depth > MAX_DEPTH) return;
    // A CMD script carries its own comment syntax. Ordinary nested shell scripts stay POSIX.
    const cmdBody = typeof text?.cmdBody === 'string';
    if (cmdBody) text = text.cmdBody;
    prescanAssignments(text, ctx);
    const p = parseShell(text, { ...ctx, depth, cmdBody });
    for (const inner of p.nested) walk(inner, depth + 1);
    for (const pl of p.pipelines) for (const raw of pl) {
      if (raw.words[0] === 'alias') for (const w of raw.words.slice(1)) { const m = /^([^=]+)=(.*)$/s.exec(w); if (m) ctx.aliases[m[1]] = m[2]; }
      const n = normalizeSimple(raw, ctx);
      if (!n) continue;
      if (n.dynamicCmd) out.push(['cmd', '$?']);
      if (/^cmd(?:\.exe)?$/i.test(n.argv[0]) && /^\/[ck]$/i.test(n.argv[1]) && n.argv.length === 3) {
        walk({ cmdBody: n.argv[2] }, depth + 1);
        continue;
      }
      out.push(n.argv.map((a) => a.replace(/\u0000DYN\u0000/g, '$?')));
      if (SHELLS.has(n.argv[0])) { const i = n.argv.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a)); if (i > 0 && n.argv[i + 1]) walk(n.argv[i + 1], depth + 1); }
      if (n.argv[0] === 'eval') walk(n.argv.slice(1).join(' '), depth + 1);
    }
  };
  walk(String(command || ''), 0);
  return out;
}

// Baseline gates whose verdict is catastrophic: a person's chat or browser override never lifts these.
const CATASTROPHIC_BASELINE_GATES = new Set([
  'rm-rf-home-or-root', 'tg-sec-guard-tamper', 'tg-sec-disk-wipe', 'force-push', 'tg-sec-delete-default-branch', 'git-reset-hard',
  'git-clean-force', 'tg-sec-repo-delete', 'db-drop-database-or-schema', 'tg-sec-reverse-shell', 'tg-sec-root-delete',
  'tg-sec-cluster-delete', 'tg-sec-agent-self-unblock', 'tg-sec-sql-drop-column',
]);
function isCatastrophicBaselineGate(id) { return CATASTROPHIC_BASELINE_GATES.has(String(id || '').toLowerCase()); }

module.exports = {
  shellScriptOperands,
  isReadOnlyUnblock,
  isCatastrophicBaselineGate,
  checkMcpAllowlist,
  loadMcpPolicy,
  isStrictMode,
  isProdTarget,
  evaluateSecurityBaseline,
  baselineHookOutput,
  applyBaseline,
  baselineFlags,
  simpleCommands,
  analyzeSql,
  findSecrets,
  parseShell,
  PROTECTED_LEASE_BRANCH_RE,
  UNSAFE_GIT_PUSH_ENV_KEYS,
  hasInvalidGitRefChars,
  isProtectedBranchName,
  isProtectedLeaseBranchRef,
  hasUnsafeGitPushGlobalOptions,
  parseGitPushArgs,
};
