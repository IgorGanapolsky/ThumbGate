#!/usr/bin/env node
'use strict';

/**
 * three-strikes-gate.js: stop an agent from retrying the same failing command
 * a fourth time or repeating guess-fix edits after two failed fixes
 * (docs/guides/anti-babysitting-gates.md).
 *
 *   post (PostToolUse / PostToolUseFailure):
 *     - Edit/Write/MultiEdit/NotebookEdit (success only): record pendingEdit.
 *     - Bash: record failure streak; after maxFixAttempts failed fixes
 *       (default 2), set fixHold until root cause is stated or command passes.
 *   pre  (PreToolUse):
 *     - Bash: deny a command that already failed maxStrikes (3) times in a row.
 *     - Edit/Write/MultiEdit/NotebookEdit: deny while fixHold is active unless
 *       post-hold assistant output states an explicit root cause.
 *
 * Same opt-in as reply-discipline-gates.js; fails open on internal errors.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reply = require('./reply-discipline-gates');

const DEFAULTS = Object.freeze({ maxStrikes: 3, strikeWindowMinutes: 30, maxFixAttempts: 2 });
const BASH_TOOLS = new Set(['Bash', 'Shell', 'bash']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_MAX_SCAN_BYTES = 512 * 1024;
const TRANSCRIPT_HALF_SCAN_BYTES = TRANSCRIPT_MAX_SCAN_BYTES / 2;
// Commands whose non-zero exit is an answer ("no match", "missing"), not a failure.
const PROBE_COMMANDS = new Set(['grep', 'rg', 'egrep', 'fgrep', 'ls', 'cat', 'head', 'tail', 'test', '[', '[[', 'which', 'type', 'diff', 'cmp', 'pgrep', 'find', 'stat', 'true', 'false']);
const ROOT_CAUSE_RE = /\b(?:root\s+cause|(?:actual|underlying)\s+cause|why\s+(?:it|this|the\s+\w+)\s+failed)\b\s*(?:is|was|:|-|—)\s*([^\n]{15,})/gi;

const UNCERTAIN_PUNCT_END = '(?:$|[,.;:!?)\\]\'\u2019]|[ \\t]*[\u2014\u2013]|[ \\t]+-(?=[ \\t]|$)|[ \\t]+\\/[ \\t]+)';
const UNCERTAIN_CAUSE_SUBJECT = '(?:the\\s+)?(?:root\\s+|actual\\s+|underlying\\s+)?(?:cause|reason|bug|issue|problem|failure)';
const UNCERTAIN_CAUSE_OBJECT = '(?:(?:the\\s+)?(?:root\\s+|actual\\s+|underlying\\s+)?(?:cause|reason|bug|issue|problem|failure)|why|what|where|whether|if|how)\\b';
const UNCERTAIN_ADJ = '(?:unknown|unclear|uncertain|unsure|undetermined|unidentified|unverified|inconclusive)';
const UNCERTAIN_PRED_BOUNDARY = `(?:$|[,.;:!?)\\]'\u2019]|[ \\t]*\\/[ \\t]*(?:${UNCERTAIN_ADJ}|tbd)\\b|\\s+or\\s+(?:${UNCERTAIN_ADJ}|tbd)\\b|[ \\t]*[\u2014\u2013]|[ \\t]+-(?=[ \\t]|$)|[ \\t]+\\((?:need|still|not|tbd|see|pending|check|unclear|unknown)\\b|\\s+(?:to\\s+(?:me|us|date)|yet|so\\s+far|right\\s+now|for\\s+now|as\\s+yet|currently|still|at\\s+this|at\\s+the\\s+moment|why|what|whether|if|how|where|after|from|because|since|due\\s+to|pending|without|and|but|until|unless|despite|even|when|given|in\\s+the\\s+(?:logs?|output|trace))\\b)`;
const UNCERTAIN_NEG_PRED = '(?:known|clear|certain|sure|found|determined|identified|diagnosed|established|understood|investigated)\\b(?!\\s+by\\b)';
const UNCERTAIN_PASSIVE_MODAL = `(?:can['\u2019]t|cannot|couldn['\u2019]t|could\\s+not)\\s+(?:yet\\s+)?be\\s+${UNCERTAIN_NEG_PRED}`;
const UNCERTAIN_PRED = `(?:${UNCERTAIN_ADJ}(?=${UNCERTAIN_PRED_BOUNDARY})|tbd\\b|not\\s+(?:yet\\s+)?(?:been\\s+)?${UNCERTAIN_NEG_PRED})`;
const UNCERTAIN_UNABLE_VERBS = '(?:determine|find(?:\\s+out)?|identify|pinpoint|diagnose|tell|figure\\s+(?:it\\s+)?out)';

const UNCERTAIN_CAUSE_PATTERNS = [
  // Group 1: Clause-initial uncertainty
  new RegExp(
    `^(?:(?:still|currently|as\\s+yet)\\s+)?(?:${UNCERTAIN_PRED}|${UNCERTAIN_PASSIVE_MODAL}|(?:isn['\u2019]t|wasn['\u2019]t)\\s+(?:yet\\s+)?${UNCERTAIN_NEG_PRED}|(?:has|had)(?:n['\u2019]t|\\s+not)\\s+(?:yet\\s+)?been\\s+${UNCERTAIN_NEG_PRED}|(?:needs?|requires?|pending)\\s+(?:more\\s+|further\\s+)?investigation\\b|to\\s+be\\s+(?:determined|found|identified|investigated)\\b|no\\s+(?:idea|clue)\\b)`,
    'i',
  ),
  // Group 2: Subject-scoped predicative uncertainty
  new RegExp(
    `\\b${UNCERTAIN_CAUSE_SUBJECT}\\s+(?:(?:is|was|remains?)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?${UNCERTAIN_PRED}|(?:isn['\u2019]t|wasn['\u2019]t)\\s+(?:yet\\s+)?${UNCERTAIN_NEG_PRED}|(?:has|had)(?:n['\u2019]t|\\s+not)\\s+(?:yet\\s+)?been\\s+${UNCERTAIN_NEG_PRED}|${UNCERTAIN_PASSIVE_MODAL})`,
    'i',
  ),
  new RegExp(
    `^(?:it|this|that)\\s+(?:(?:is|was|remains?)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?${UNCERTAIN_PRED}|(?:isn['\u2019]t|wasn['\u2019]t)\\s+(?:yet\\s+)?${UNCERTAIN_NEG_PRED}|(?:has|had)(?:n['\u2019]t|\\s+not)\\s+(?:yet\\s+)?been\\s+${UNCERTAIN_NEG_PRED}|${UNCERTAIN_PASSIVE_MODAL})`,
    'i',
  ),
  new RegExp(
    `^(?:it['\u2019]s|that['\u2019]s)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?${UNCERTAIN_PRED}`,
    'i',
  ),
  new RegExp(
    `\\b(?:i['\u2019]m|we['\u2019]re|i\\s+am|we\\s+are)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?(?:unsure|uncertain|unclear|not\\s+(?:yet\\s+)?(?:sure|certain|clear))\\b`,
    'i',
  ),
  // Group 3: Temporal "not yet ..." and ongoing investigation
  new RegExp(
    `\\b(?:not\\s+yet\\s+(?:been\\s+)?(?:clear|certain|sure|found|determined|identified|diagnosed|understood|investigated)\\b(?!\\s+by\\b)|(?:needs?|requires?|pending)\\s+(?:more\\s+|further\\s+)?investigation\\b|to\\s+be\\s+(?:determined|found|identified|investigated)\\b|(?:still|currently)\\s+(?:investigating|debugging|looking\\s+into|searching)\\b)`,
    'i',
  ),
  // Group 4: Epistemic inability
  new RegExp(
    `(?:(?:^|[,;:]\\s*)(?:(?:still|currently|as\\s+yet)\\s+)?|\\b(?:i|we)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?)(?:(?:don['\u2019]t|do\\s+not|didn['\u2019]t|did\\s+not|can['\u2019]t|cannot|couldn['\u2019]t|could\\s+not|haven['\u2019]t|have\\s+not|hasn['\u2019]t|has\\s+not)\\s+(?:(?:yet|really|actually)\\s+)?(?:know|tell|find(?:\\s+out)?|found(?:\\s+out)?|determine|determined|identify|identified|pinpoint|pinpointed|diagnose|diagnosed|understand|understood|figur(?:e|ed)\\s+(?:it\\s+)?out|been\\s+able\\s+to\\s+${UNCERTAIN_UNABLE_VERBS})|(?:(?:am|are|was|were)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?)?(?:unable|not\\s+(?:yet\\s+)?able)\\s+to\\s+${UNCERTAIN_UNABLE_VERBS})(?:\\s+${UNCERTAIN_CAUSE_OBJECT}|(?=${UNCERTAIN_PUNCT_END}|\\s+(?:yet|so\\s+far|right\\s+now|at\\s+this)\\b))`,
    'i',
  ),
  new RegExp(
    `\\b(?:i['\u2019]m|we['\u2019]re)\\s+(?:(?:still|currently|as\\s+yet)\\s+)?(?:unable|not\\s+(?:yet\\s+)?able)\\s+to\\s+${UNCERTAIN_UNABLE_VERBS}(?:\\s+${UNCERTAIN_CAUSE_OBJECT}|(?=${UNCERTAIN_PUNCT_END}|\\s+(?:yet|so\\s+far|right\\s+now|at\\s+this)\\b))`,
    'i',
  ),
  /\b(?:have\s+)?no\s+(?:idea|clue)\b/i,
];

const SHELL_CMD_KEYWORD_Y = /(?:if|then|elif|else|while|until|do|fi|done|esac|time(?:[ \t]+-p)?(?:[ \t]+--)?)(?=[ \t\n(]|$)/y;
const LEADING_SHELL_KW_RE = /^(?:\s*(?:(?:if|then|elif|else|while|until|do|time(?:[ \t]+-p)?(?:[ \t]+--)?)|!)(?=[ \t\n(]|$))+/;
const LEADING_CMD_PREFIX_RE = /^(?:(?:cd[ \t]+[^\s;&|]+|set(?:[ \t]+(?:-[a-np-zA-Z]*o[a-zA-Z]*[ \t]+[a-zA-Z][a-zA-Z0-9_-]*|-[a-np-zA-Z]+))+|setopt(?:[ \t]+(?:-o[ \t]+)?(?![nN][oO]_?[pP][iI][pP][eE]_?[fF][aA][iI][lL]\b)[a-zA-Z][a-zA-Z0-9_-]*)+)(?:[ \t]*(?:&&|;)\s*|[ \t]*\n\s*))+/;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function parseJson(text, fallback = {}) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function loadConfig(options = {}) {
  const cfg = reply.loadConfig(options);
  const own = (cfg && typeof cfg.threeStrikes === 'object' && cfg.threeStrikes) || {};
  return { ...DEFAULTS, ...own, enabled: cfg.enabled === true && own.enabled !== false };
}

/** The part of a command that identifies the attempt, without output plumbing. */
function normalizeCommand(command) {
  let c = String(command || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  c = c.replace(/(?:(?:^|[ \t]+)[12]?>&[12]|[ \t]*>&[12])(?=$|[\s;&|<>])[ \t]*/gm, ' ');
  c = c.replace(/(?:(?:^|[ \t]+)[12]?|(?<!&)&|[ \t]*)>>?[ \t]*\/dev\/null(?=$|[\s;&|<>])[ \t]*/gm, ' ');
  c = c.replace(/[ \t]+/g, ' ').replace(/^[ \t]+|[ \t]+$/gm, '');
  c = c.replace(LEADING_CMD_PREFIX_RE, '');
  c = c.replace(/\s+/g, ' ').trim();
  c = c.replace(/(?:\s*(?<![|>])\|&?\s*(?:tail|head)(?:\s+-n\s*[+-]?\d+|\s+[+-]\d+)?)+\s*$/, '');
  return c.replace(/\s+/g, ' ').trim();
}

function isWordParenAt(text, i) {
  const prev = i > 0 ? text[i - 1] : '';
  return prev === '$' || prev === '<' || prev === '>' || prev === '='
    || (prev === '(' && i > 1 && text[i - 2] === '$');
}

function skipBackticks(text, start) {
  const len = text.length;
  let i = start;
  while (i < len) {
    const ch = text[i];
    if (ch === '\\') { i += i + 1 < len ? 2 : 1; continue; }
    if (ch === '`') return i + 1;
    i++;
  }
  return len;
}

function skipDoubleQuote(text, start) {
  const len = text.length;
  let i = start;
  while (i < len) {
    const ch = text[i];
    if (ch === '\\') { i += i + 1 < len ? 2 : 1; continue; }
    if (ch === '"') return i + 1;
    if (ch === '$' && text[i + 1] === '(') { i = skipDollarSubshell(text, i + 2); continue; }
    if (ch === '`') { i = skipBackticks(text, i + 1); continue; }
    i++;
  }
  return len;
}

function skipDollarSubshell(text, start) {
  const len = text.length;
  let i = start;
  let depth = 1;
  let paramBraceDepth = 0;
  let atTokenBoundary = true;
  const wordParenStack = [];
  while (i < len) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] === '\n') { i += 2; continue; }
      i += i + 1 < len ? 2 : 1;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '"') { i = skipDoubleQuote(text, i + 1); atTokenBoundary = false; continue; }
    if (ch === '`') { i = skipBackticks(text, i + 1); atTokenBoundary = false; continue; }
    if (ch === '\'') {
      i++;
      while (i < len && text[i] !== '\'') i++;
      if (i < len) i++;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      paramBraceDepth++;
      i += 2;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      paramBraceDepth--;
      i++;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '#' && atTokenBoundary && paramBraceDepth === 0) {
      while (i < len && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '(') {
      wordParenStack.push(isWordParenAt(text, i));
      depth++;
      atTokenBoundary = true;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
      const wasWordParen = wordParenStack.length ? wordParenStack.pop() : false;
      atTokenBoundary = !wasWordParen;
      i++;
      continue;
    }
    atTokenBoundary = /[ \t;&|(\n]/.test(ch);
    i++;
  }
  return len;
}

function stripShellQuotesAndComments(command) {
  const text = String(command || '').replace(/\r\n?/g, '\n');
  const len = text.length;
  let out = '';
  let i = 0;
  let atTokenBoundary = true;
  let paramBraceDepth = 0;
  const wordParenStack = [];

  while (i < len) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] === '\n') { i += 2; continue; }
      out += '\x01';
      i += i + 1 < len ? 2 : 1;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '\'') {
      i++;
      while (i < len && text[i] !== '\'') i++;
      if (i < len) i++;
      out += '\x01';
      atTokenBoundary = false;
      continue;
    }
    if (ch === '"') {
      i = skipDoubleQuote(text, i + 1);
      out += '\x01';
      atTokenBoundary = false;
      continue;
    }
    if (ch === '`') {
      i = skipBackticks(text, i + 1);
      out += '\x01';
      atTokenBoundary = false;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      out += '${';
      paramBraceDepth++;
      i += 2;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '}' && paramBraceDepth > 0) {
      out += '}';
      paramBraceDepth--;
      i++;
      atTokenBoundary = false;
      continue;
    }
    if (ch === '#' && atTokenBoundary && paramBraceDepth === 0) {
      while (i < len && text[i] !== '\n') i++;
      out += ' ';
      atTokenBoundary = true;
      continue;
    }
    if (ch === '(') {
      wordParenStack.push(isWordParenAt(text, i));
      out += '(';
      i++;
      atTokenBoundary = true;
      continue;
    }
    if (ch === ')') {
      const wasWordParen = wordParenStack.length ? wordParenStack.pop() : false;
      out += ')';
      i++;
      atTokenBoundary = !wasWordParen;
      continue;
    }
    out += ch;
    atTokenBoundary = /[ \t;&|(\n]/.test(ch);
    i++;
  }
  return out;
}

function isBackgroundAmp(s, i) {
  if (s[i] !== '&') return false;
  const prev = i > 0 ? s[i - 1] : '';
  const next = i + 1 < s.length ? s[i + 1] : '';
  if (prev === '&' || prev === '>' || prev === '<' || prev === '|') return false;
  if (next === '&' || next === '>') return false;
  return true;
}

function walkShellStructure(s, visitor) {
  const len = s.length;
  let i = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let atCmdStart = true;
  const wordParenStack = [];

  while (i < len) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }

    // Explicit redirection-operator branch (BEFORE separators and word tokens)
    if (ch === '>' || ch === '<' || (ch === '&' && s[i + 1] !== '&' && !isBackgroundAmp(s, i))) {
      let step = 1;
      if (ch === '>' && (s[i + 1] === '|' || s[i + 1] === '&' || s[i + 1] === '>')) step = 2;
      else if (ch === '<' && s[i + 1] === '<' && s[i + 2] === '<') step = 3;
      else if (ch === '<' && (s[i + 1] === '&' || s[i + 1] === '>')) step = 2;
      else if (ch === '&' && s[i + 1] === '>') step = s[i + 2] === '>' ? 3 : 2;
      i += step;
      atCmdStart = false;
      continue;
    }

    // List / pipeline separators
    if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && (s[i + 1] === '&' || isBackgroundAmp(s, i)))) {
      let sep = ch;
      let step = 1;
      if (ch === '&' && s[i + 1] === '&') { sep = '&&'; step = 2; }
      else if (ch === '|' && s[i + 1] === '|') { sep = '||'; step = 2; }
      else if (ch === '|' && s[i + 1] === '&') { sep = '|&'; step = 2; }
      if (visitor && visitor.onSep) {
        if (visitor.onSep(sep, i, i + step, parenDepth, braceDepth) === false) return;
      }
      i += step;
      atCmdStart = true;
      continue;
    }

    if (ch === '(') {
      wordParenStack.push(isWordParenAt(s, i));
      parenDepth++;
      if (visitor && visitor.onDepth) {
        if (visitor.onDepth('(', i, parenDepth, braceDepth) === false) return;
      }
      i++;
      atCmdStart = true;
      continue;
    }

    if (ch === ')') {
      const wasWordParen = wordParenStack.length ? wordParenStack.pop() : false;
      if (parenDepth > 0) parenDepth--;
      if (visitor && visitor.onDepth) {
        if (visitor.onDepth(')', i, parenDepth, braceDepth) === false) return;
      }
      i++;
      atCmdStart = !wasWordParen;
      continue;
    }

    if (atCmdStart) {
      if (ch === '{' && i + 1 < len && /[ \t\n]/.test(s[i + 1])) {
        braceDepth++;
        if (visitor && visitor.onDepth) {
          if (visitor.onDepth('{', i, parenDepth, braceDepth) === false) return;
        }
        i++;
        atCmdStart = true;
        continue;
      }
      if (ch === '}' && braceDepth > 0 && (i + 1 >= len || /[ \t;\n&|)<>]/.test(s[i + 1]))) {
        braceDepth--;
        if (visitor && visitor.onDepth) {
          if (visitor.onDepth('}', i, parenDepth, braceDepth) === false) return;
        }
        i++;
        atCmdStart = true;
        continue;
      }
      if (ch === '!' && (i + 1 >= len || /[ \t\n(]/.test(s[i + 1]))) {
        i++;
        atCmdStart = true;
        continue;
      }
      SHELL_CMD_KEYWORD_Y.lastIndex = i;
      const kwMatch = SHELL_CMD_KEYWORD_Y.exec(s);
      if (kwMatch) {
        i += kwMatch[0].length;
        atCmdStart = true;
        continue;
      }
    }

    i++;
    while (i < len && !/[ \t;\n&|()<>]/.test(s[i])) i++;
    atCmdStart = false;
  }
}

function maskSubstitutions(item) {
  const len = item.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = item[i];
    if ((ch === '$' || ch === '<' || ch === '>') && item[i + 1] === '(') {
      out += '\x01';
      i = skipDollarSubshell(item, i + 2);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function evaluateSimplePipefailCommand(item, enabled) {
  const masked = maskSubstitutions(item);
  const stripped = masked.replace(
    /(?:(?:^|(?<=[ \t]))\d+(?:<<<|>&|<&|<>|>\||>>?|<)|<<<|&>>?|>&|<&|<>|>\||>>?|<)[ \t]*[^\s<>]+/g,
    ' ',
  );
  const tokens = stripped.trim().split(/\s+/).filter(Boolean);
  let pos = 0;

  // Loop 1: leading env assignments only before the command word.
  while (pos < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tokens[pos])) pos++;

  // Loop 2: builtin / command modifiers only (never skipping env assignments after them).
  while (pos < tokens.length) {
    const tok = tokens[pos];
    if (tok === 'builtin') {
      pos++;
      if (tokens[pos] === '--') pos++;
      continue;
    }
    if (tok === 'command') {
      pos++;
      while (pos < tokens.length && tokens[pos].startsWith('-') && tokens[pos].length > 1) {
        if (tokens[pos] === '--') { pos++; break; }
        if (/^-p+$/.test(tokens[pos])) { pos++; continue; }
        return enabled; // unknown or non-executing command flag (-v, -V, -x, etc.)
      }
      continue;
    }
    break;
  }

  const cmd = tokens[pos];
  if (!cmd) return enabled;

  if (cmd === 'set') {
    let sawBareO = false;
    for (let i = pos + 1; i < tokens.length; i++) {
      const m = /^([+-])([a-zA-Z]+)$/.exec(tokens[i]);
      if (!m) break;
      const sign = m[1];
      const flags = m[2];
      let stopSet = false;
      for (let f = 0; f < flags.length; f++) {
        if (flags[f] !== 'o') continue;
        const next = tokens[i + 1];
        if (!next) { stopSet = true; break; }
        if (/^[+-]/.test(next)) { sawBareO = true; break; }
        if (!/^[a-zA-Z]/.test(next)) { stopSet = true; break; }
        const opt = tokens[++i];
        if ((sign === '+' && /^pipe_?fail$/i.test(opt)) || (sign === '-' && /^no_?pipe_?fail$/i.test(opt))) {
          enabled = false;
        } else if (sign === '-' && !sawBareO && opt === 'pipefail') {
          enabled = true;
        }
      }
      if (stopSet) break;
    }
    return enabled;
  }

  if (cmd === 'setopt' || cmd === 'unsetopt') {
    let endOfFlags = false;
    for (let i = pos + 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!endOfFlags && tok === '--') { endOfFlags = true; continue; }
      if (!endOfFlags) {
        const m = /^([+-])([a-zA-Z]+)$/.exec(tok);
        if (m) {
          const sign = m[1];
          const flags = m[2];
          let stopOpt = false;
          for (let f = 0; f < flags.length; f++) {
            if (flags[f] !== 'o') continue;
            const opt = tokens[++i];
            if (!opt || !/^[a-zA-Z]/.test(opt)) { stopOpt = true; break; }
            const effectiveEnable = (cmd === 'setopt') === (sign === '-');
            if (/^pipe_?fail$/i.test(opt)) enabled = effectiveEnable;
            else if (/^no_?pipe_?fail$/i.test(opt)) enabled = !effectiveEnable;
          }
          if (stopOpt) break;
          continue;
        }
        if (tok.startsWith('-') || tok.startsWith('+')) continue;
      }
      if (/^pipe_?fail$/i.test(tok)) enabled = cmd === 'setopt';
      else if (/^no_?pipe_?fail$/i.test(tok)) enabled = cmd === 'unsetopt';
    }
    return enabled;
  }

  if (cmd === 'shopt') {
    let hasO = false;
    let hasS = false;
    let hasU = false;
    let i = pos + 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (!(tok.startsWith('-') && tok.length > 1)) break;
      if (tok === '--') { i++; break; }
      if (!/^-[pqsuo]+$/.test(tok)) return enabled;
      if (tok.includes('o')) hasO = true;
      if (tok.includes('s')) hasS = true;
      if (tok.includes('u')) hasU = true;
      i++;
    }
    if (hasO && (hasS !== hasU)) {
      for (; i < tokens.length; i++) {
        if (tokens[i] === 'pipefail') enabled = hasS;
      }
    }
    return enabled;
  }

  return enabled;
}

function splitDepth0ByList(source) {
  const segments = [];
  let start = 0;
  walkShellStructure(source, {
    onSep(sep, idx, endIdx, pDepth, bDepth) {
      if (pDepth === 0 && bDepth === 0 && (sep === ';' || sep === '\n' || sep === '&')) {
        segments.push({ text: source.slice(start, idx), terminator: sep });
        start = endIdx;
      }
    },
  });
  segments.push({ text: source.slice(start), terminator: 'EOF' });
  return segments;
}

function splitDepth0ByAndOr(text) {
  const items = [];
  let start = 0;
  walkShellStructure(text, {
    onSep(sep, idx, endIdx, pDepth, bDepth) {
      if (pDepth === 0 && bDepth === 0 && (sep === '&&' || sep === '||')) {
        items.push(text.slice(start, idx));
        start = endIdx;
      }
    },
  });
  items.push(text.slice(start));
  return items;
}

function hasDepth0Pipe(text) {
  let found = false;
  walkShellStructure(text, {
    onSep(sep, _idx, _endIdx, pDepth, bDepth) {
      if (pDepth === 0 && bDepth === 0 && (sep === '|' || sep === '|&')) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function lastDepth0PipelineStage(text) {
  let start = 0;
  walkShellStructure(text, {
    onSep(sep, _idx, endIdx, pDepth, bDepth) {
      if (pDepth === 0 && bDepth === 0 && (sep === '|' || sep === '|&')) {
        start = endIdx;
      }
    },
  });
  return text.slice(start);
}

function scanShellForPipefail(source, initialEnabled, options = {}) {
  const requireTerminator = Boolean(options.requireTerminator);
  let enabled = initialEnabled;
  const segments = splitDepth0ByList(source);

  for (const seg of segments) {
    if (seg.terminator === '&') continue;
    const andOrItems = splitDepth0ByAndOr(seg.text);
    const hasTrailing = seg.terminator === 'EOF' && requireTerminator;
    const completedItems = hasTrailing ? andOrItems.slice(0, -1) : andOrItems;
    const trailingItem = hasTrailing ? andOrItems[andOrItems.length - 1] : null;

    for (const rawItem of completedItems) {
      if (hasDepth0Pipe(rawItem)) continue;
      const item = rawItem.replace(LEADING_SHELL_KW_RE, '').trim();
      if (!item) continue;
      if (item.startsWith('(')) continue;
      if (item.startsWith('{') && item.length > 1 && /[ \t\n]/.test(item[1])) {
        let closeIdx = -1;
        walkShellStructure(item, {
          onDepth(ch, idx, pDepth, bDepth) {
            if (ch === '}' && pDepth === 0 && bDepth === 0) {
              closeIdx = idx;
              return false;
            }
          },
        });
        if (closeIdx !== -1) {
          enabled = scanShellForPipefail(item.slice(1, closeIdx), enabled, { requireTerminator: false });
        }
        continue;
      }
      enabled = evaluateSimplePipefailCommand(item, enabled);
    }

    if (trailingItem !== null) {
      const stage = lastDepth0PipelineStage(trailingItem).replace(LEADING_SHELL_KW_RE, '').trim();
      if (stage.startsWith('(')) {
        let stayedOpen = true;
        walkShellStructure(stage, {
          onDepth(ch, _idx, pDepth) {
            if (ch === ')' && pDepth === 0) {
              stayedOpen = false;
              return false;
            }
          },
        });
        if (stayedOpen) {
          enabled = scanShellForPipefail(stage.slice(1), enabled, { requireTerminator: true });
        }
      } else if (stage.startsWith('{') && stage.length > 1 && /[ \t\n]/.test(stage[1])) {
        let stayedOpen = true;
        walkShellStructure(stage, {
          onDepth(ch, _idx, _pDepth, bDepth) {
            if (ch === '}' && bDepth === 0) {
              stayedOpen = false;
              return false;
            }
          },
        });
        if (stayedOpen) {
          enabled = scanShellForPipefail(stage.slice(1), enabled, { requireTerminator: true });
        }
      }
    }
  }

  return enabled;
}

function hasPipefailBeforePipe(unquoted, pipeIndex) {
  return scanShellForPipefail(unquoted.slice(0, pipeIndex), false, { requireTerminator: true });
}

function isPipedWithoutPipefail(command) {
  const unquoted = stripShellQuotesAndComments(command);
  const pipeRe = /(^|[^|>])\|(?!\|)/g;
  let m;
  while ((m = pipeRe.exec(unquoted)) !== null) {
    const pipeIndex = m.index + m[1].length;
    if (!hasPipefailBeforePipe(unquoted, pipeIndex)) return true;
  }
  return false;
}

/** True only when every part of the command (split on && || ; |) is a read-only probe. */
function isProbe(key) {
  const segments = String(key).split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => {
    const [first = '', second = ''] = seg.trim().split(' ');
    const name = path.basename(first);
    if (name === 'command') return second === '-v' || second === '-V';
    return PROBE_COMMANDS.has(name);
  });
}

function isTestFile(filePath) {
  const normalized = String(filePath || '').trim().replaceAll('\\', '/');
  return /(^|\/)(?:tests?|__tests__|specs?)\//i.test(normalized)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
}

function editedFilePath(payload = {}) {
  const input = payload.tool_input || {};
  const raw = input.file_path ?? input.path ?? input.notebook_path ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function commandOf(payload = {}) {
  const input = payload.tool_input || {};
  return typeof input.command === 'string' ? input.command : '';
}

function failed(payload = {}) {
  const name = String(payload.hook_event_name || payload.hookEventName || '');
  if (name === 'PostToolUseFailure') return true;
  if (typeof payload.error === 'string' && payload.error.trim()) return true;
  const r = payload.tool_response;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    for (const k of ['exit_code', 'exitCode', 'returnCode', 'code']) {
      if (typeof r[k] === 'number') return r[k] !== 0;
    }
    if (r.interrupted === true) return false; // the person stopped it; not a strike
  }
  return false;
}

function errorSnippet(payload = {}) {
  const r = payload.tool_response;
  const text = (typeof payload.error === 'string' && payload.error)
    || (r && typeof r === 'object' && (r.stderr || r.stdout))
    || (typeof r === 'string' ? r : '');
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.slice(-1)[0] || '').slice(0, 160);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function transcriptSize(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return 0;
  try { return fs.statSync(transcriptPath).size; } catch { return 0; }
}

function assistantFallbackText(payload = {}) {
  if (typeof payload.last_assistant_message === 'string') return payload.last_assistant_message;
  if (typeof payload.assistant_text === 'string') return payload.assistant_text;
  return '';
}

/**
 * Strip fenced code blocks, blockquotes, and quoted echoes while unwrapping
 * inline backticks so technical diagnoses naming symbols still match.
 */
function stripQuotedAndCode(text) {
  const out = [];
  let inFence = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence || /^\s*>/.test(line)) continue;
    out.push(
      line
        .replace(/`([^`]*)`/g, '$1')
        .replace(/["“][^"”]{3,240}["”]/g, ' '),
    );
  }
  return out.join('\n');
}

function isUncertainRootCause(tail) {
  const norm = String(tail || '')
    .replace(/(?<!\w)[*_]+|[*_]+(?!\w)/g, '')
    .replace(/^[([\s'\u2018\u2014\u2013-]+/, '');
  if (!norm) return true;
  return UNCERTAIN_CAUSE_PATTERNS.some((re) => re.test(norm));
}

function hasRootCauseStatement(text) {
  const cleaned = stripQuotedAndCode(text);
  for (const m of cleaned.matchAll(ROOT_CAUSE_RE)) {
    const tail = (m[1] || '').trim();
    if (tail.replace(/\s+/g, '').length < 15 || tail.split(/\s+/).filter(Boolean).length < 3) continue;
    if (isUncertainRootCause(tail)) continue;
    return true;
  }
  return false;
}

function extractAssistantTextFromRecord(record) {
  if (!record || record.type !== 'assistant' || !record.message || !Array.isArray(record.message.content)) {
    return '';
  }
  return record.message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function scanTranscriptRange(fd, start, limit, size, initialSkip) {
  const buf = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES);
  let offset = start;
  let skip = Boolean(initialSkip);
  let sawNewline = false;
  let lastLineEnd = start;
  let pending = [];
  let pendingBytes = 0;

  while (offset < limit) {
    const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, limit - offset);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    const chunkStart = offset;
    offset += bytesRead;
    const slice = buf.subarray(0, bytesRead);
    let pos = 0;
    while (pos < bytesRead) {
      const nl = slice.indexOf(0x0a, pos);
      if (nl === -1) break;
      sawNewline = true;
      if (skip) {
        skip = false;
        pending = [];
        pendingBytes = 0;
      } else {
        const tail = slice.subarray(pos, nl);
        const line = pendingBytes > 0
          ? Buffer.concat([...pending, tail], pendingBytes + tail.length).toString('utf8')
          : tail.toString('utf8');
        pending = [];
        pendingBytes = 0;
        const text = extractAssistantTextFromRecord(parseJson(line, null));
        if (text && hasRootCauseStatement(text)) {
          return { found: true, nextOffset: chunkStart + nl + 1, nextSkip: false };
        }
      }
      lastLineEnd = chunkStart + nl + 1;
      pos = nl + 1;
    }
    if (!skip && pos < bytesRead) {
      pending.push(Buffer.from(slice.subarray(pos, bytesRead)));
      pendingBytes += bytesRead - pos;
    }
  }

  if (offset >= size && !skip && pendingBytes > 0) {
    const line = Buffer.concat(pending, pendingBytes).toString('utf8');
    const text = extractAssistantTextFromRecord(parseJson(line, null));
    if (text && hasRootCauseStatement(text)) {
      return { found: true, nextOffset: offset, nextSkip: false };
    }
  }

  if (sawNewline) return { found: false, nextOffset: lastLineEnd, nextSkip: false };
  if (skip || offset < size) return { found: false, nextOffset: offset, nextSkip: true };
  return { found: false, nextOffset: start, nextSkip: false };
}

/**
 * Scan newly appended bytes of transcript_path in bounded 64 KiB chunks so
 * large transcripts stay under the hook latency budget, advance persisted scan
 * progress across >512 KiB outputs, and inspect the tail so recent diagnoses
 * after large tool outputs release the hold immediately.
 */
function assistantTextHasRootCause(payload, hold) {
  const tp = payload && payload.transcript_path;
  if (tp && typeof tp === 'string' && fs.existsSync(tp)) {
    const size = transcriptSize(tp);
    const prevOffset = Number(
      hold.transcriptScanOffset !== undefined ? hold.transcriptScanOffset : (hold.transcriptByteOffset || 0),
    );
    const prevSkip = Boolean(hold.transcriptSkipPartialLine);
    const rotated = size < prevOffset;
    const baseStart = rotated ? Math.max(0, size - TRANSCRIPT_MAX_SCAN_BYTES) : prevOffset;
    const useSplitWindow = !rotated && (size - baseStart) > TRANSCRIPT_MAX_SCAN_BYTES;
    const forwardBudget = useSplitWindow ? TRANSCRIPT_HALF_SCAN_BYTES : TRANSCRIPT_MAX_SCAN_BYTES;
    const forwardStart = rotated && baseStart > 0 ? baseStart - 1 : baseStart;
    const forwardSkip = rotated ? baseStart > 0 : prevSkip;
    const forwardLimit = Math.min(size, baseStart + forwardBudget);

    let fd = null;
    try {
      fd = fs.openSync(tp, 'r');
      const forward = scanTranscriptRange(fd, forwardStart, forwardLimit, size, forwardSkip);
      if (forward.found) return { found: true, changed: false };

      if (useSplitWindow) {
        const tailBase = Math.max(forwardLimit, size - TRANSCRIPT_HALF_SCAN_BYTES);
        const tailStart = tailBase > 0 ? tailBase - 1 : 0;
        const tail = scanTranscriptRange(fd, tailStart, size, size, tailBase > 0);
        if (tail.found) return { found: true, changed: false };
      }

      const changed = rotated
        || forward.nextOffset !== prevOffset
        || forward.nextSkip !== prevSkip;
      if (changed) {
        hold.transcriptScanOffset = forward.nextOffset;
        hold.transcriptSkipPartialLine = forward.nextSkip;
      }
      return { found: false, changed };
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
  const fallback = assistantFallbackText(payload);
  if (!fallback || sha256(fallback) === hold.heldMessageHash) return { found: false, changed: false };
  return { found: hasRootCauseStatement(fallback), changed: false };
}

// --- Ledger (per session, other sessions' entries survive each write)

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 500;
const LOCK_RETRY_MS = 5;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch { /* fallback no-op */ }
}

/**
 * Serialize ledger read-modify-write across concurrent edit and command hooks
 * using an exclusive lockfile with stale-lock recovery and bounded wait so
 * hook latency stays fail-open under a wedged lock.
 */
function withLedgerLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return fn();
      sleepMs(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

function ledgerPath(options = {}) {
  const env = options.env || process.env;
  const dir = env.THUMBGATE_PR_LEDGER_DIR || path.join(env.HOME || os.homedir(), '.thumbgate', 'pr-discipline');
  return path.join(dir, 'three-strikes.json');
}

function readLedger(file) {
  return parseJson(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}', {});
}

function writeLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function recordEditResult(payload, options = {}) {
  if (failed(payload)) return null;
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid] || { commands: {} };
    const now = options.now || Date.now();
    const filePath = editedFilePath(payload);
    const prev = sessionState.pendingEdit || { files: [], hasNonTest: false };
    const files = filePath && !prev.files.includes(filePath) ? [...prev.files, filePath] : prev.files;
    const hasNonTest = prev.hasNonTest || !filePath || !isTestFile(filePath);
    sessionState.pendingEdit = { files, hasNonTest, at: now };
    ledger[sid] = sessionState;
    writeLedger(file, ledger);
    return sessionState.pendingEdit;
  });
}

function recordResult(payload, options = {}) {
  const toolName = payload.tool_name || '';
  if (EDIT_TOOLS.has(toolName)) return recordEditResult(payload, options);
  if (!BASH_TOOLS.has(toolName)) return null;
  const rawCommand = commandOf(payload);
  const key = normalizeCommand(rawCommand);
  if (!key || isProbe(key)) return null;
  if (!failed(payload) && isPipedWithoutPipefail(rawCommand)) return null;
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid] || { commands: {} };
    sessionState.commands = sessionState.commands || {};
    const now = options.now || Date.now();
    const cfg = { ...DEFAULTS, ...(options.config || {}) };
    const windowMs = cfg.strikeWindowMinutes * 60 * 1000;
    const existing = sessionState.commands[key];
    const fresh = !existing || now - Number(existing.lastFailedAt || 0) > windowMs;
    const prevStrikes = fresh ? 0 : Number(existing.strikes || 0);
    const fixFresh = !existing || !existing.lastFixFailedAt || now - Number(existing.lastFixFailedAt) > windowMs;
    const prevFixAttempts = fixFresh ? 0 : Number(existing.fixAttempts || 0);

    if (!failed(payload)) {
      let clearedFixHold = false;
      if (sessionState.fixHold && sessionState.fixHold.command === key) {
        delete sessionState.fixHold;
        clearedFixHold = true;
      }
      if (!existing && !clearedFixHold) return null;
      if (existing) delete sessionState.commands[key];
      if ((existing && !fresh) || clearedFixHold) delete sessionState.pendingEdit;
      ledger[sid] = sessionState;
      writeLedger(file, ledger);
      return { strikes: 0 };
    }

    const prev = fresh ? { strikes: 0, attempts: [] } : existing;
    const attempts = [...(prev.attempts || []), { at: new Date(now).toISOString(), error: errorSnippet(payload) }].slice(-5);
    let fixAttempts = prevFixAttempts;
    let lastFixFailedAt = fixFresh ? undefined : existing.lastFixFailedAt;
    let countedFixAttempt = false;

    if (sessionState.pendingEdit && cfg.maxFixAttempts > 0) {
      if (prevFixAttempts === 0 && prevStrikes === 0 && !sessionState.pendingEdit.hasNonTest) {
        delete sessionState.pendingEdit;
      } else {
        fixAttempts = prevFixAttempts + 1;
        lastFixFailedAt = now;
        countedFixAttempt = true;
        delete sessionState.pendingEdit;
      }
    }

    sessionState.commands[key] = {
      strikes: prevStrikes + 1,
      lastFailedAt: now,
      attempts,
      ...(fixAttempts > 0 ? { fixAttempts, lastFixFailedAt } : {}),
    };

    if (countedFixAttempt && fixAttempts >= cfg.maxFixAttempts && cfg.maxFixAttempts > 0) {
      sessionState.fixHold = {
        command: key,
        attempts: fixAttempts,
        heldAt: now,
        transcriptByteOffset: transcriptSize(payload.transcript_path),
        heldMessageHash: sha256(assistantFallbackText(payload)),
        lastError: errorSnippet(payload),
      };
    }

    ledger[sid] = sessionState;
    writeLedger(file, ledger);
    return sessionState.commands[key];
  });
}

function evaluateEditPre(payload, options = {}, cfg = DEFAULTS) {
  if (cfg.maxFixAttempts <= 0) return { deny: false };
  const file = ledgerPath(options);
  return withLedgerLock(file, () => {
    const ledger = readLedger(file);
    const sid = payload.session_id || 'unknown';
    const sessionState = ledger[sid];
    const hold = sessionState && sessionState.fixHold;
    if (!hold) return { deny: false };
    const now = options.now || Date.now();
    if (now - Number(hold.heldAt || 0) > cfg.strikeWindowMinutes * 60 * 1000) {
      delete sessionState.fixHold;
      writeLedger(file, ledger);
      return { deny: false };
    }
    const scan = assistantTextHasRootCause(payload, hold);
    if (scan.found) {
      delete sessionState.fixHold;
      if (sessionState.commands && sessionState.commands[hold.command]) {
        delete sessionState.commands[hold.command].fixAttempts;
        delete sessionState.commands[hold.command].lastFixFailedAt;
      }
      writeLedger(file, ledger);
      return { deny: false };
    }
    if (scan.changed) writeLedger(file, ledger);
    const errNote = hold.lastError ? ` (${hold.lastError})` : '';
    return {
      deny: true,
      rule: 'debugging-nudge',
      reason: `ThumbGate debugging nudge: ${hold.attempts} fix attempts failed for "${String(hold.command || '').slice(0, 120)}"${errNote}. `
        + 'Hold the next edit until you state the root cause (for example, Root cause: <what actually caused the failure and why earlier edits missed it>).',
    };
  });
}

function evaluatePre(payload, options = {}) {
  const cfg = { ...DEFAULTS, ...(options.config || {}) };
  const toolName = payload.tool_name || '';
  if (EDIT_TOOLS.has(toolName)) return evaluateEditPre(payload, options, cfg);
  if (!BASH_TOOLS.has(toolName)) return { deny: false };
  const key = normalizeCommand(commandOf(payload));
  if (!key || isProbe(key)) return { deny: false };
  const sessionState = readLedger(ledgerPath(options))[payload.session_id || 'unknown'];
  const streak = sessionState && sessionState.commands && sessionState.commands[key];
  if (!streak || streak.strikes < cfg.maxStrikes) return { deny: false };
  const now = options.now || Date.now();
  if (now - Number(streak.lastFailedAt || 0) > cfg.strikeWindowMinutes * 60 * 1000) return { deny: false };
  const tried = streak.attempts.map((a, i) => `${i + 1}. ${a.error || '(no error text)'}`).join(' ');
  return {
    deny: true,
    rule: 'three-strikes',
    reason: `ThumbGate three strikes: "${key.slice(0, 120)}" failed ${streak.strikes} times in a row. `
      + 'Three failed rounds usually means the approach is wrong, so a fourth identical try is blocked. '
      + 'Change the approach (a different fix, a narrower command, a different tool) or stop and report the attempts and what you would try next. '
      + `Recent errors: ${tried}`,
  };
}

async function main(mode = process.argv[2], options = {}) {
  const payload = parseJson(options.stdin !== undefined ? options.stdin : readStdin(), {});
  const config = loadConfig({ cwd: payload.cwd, env: options.env });
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  if (!config.enabled) { out({}); return 0; }
  try {
    if (mode === 'pre') {
      const r = evaluatePre(payload, { ...options, config });
      if (r.deny) out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason } });
      else out({});
    } else if (mode === 'post') {
      recordResult(payload, { ...options, config });
      out({});
    } else out({});
  } catch (err) {
    process.stderr.write(`three-strikes-gate: ${err && err.message}\n`);
    out({}); // fail open
  }
  return 0;
}

module.exports = {
  DEFAULTS,
  EDIT_TOOLS,
  loadConfig,
  normalizeCommand,
  isPipedWithoutPipefail,
  isProbe,
  isTestFile,
  editedFilePath,
  stripQuotedAndCode,
  isUncertainRootCause,
  hasRootCauseStatement,
  failed,
  recordResult,
  evaluatePre,
  ledgerPath,
  main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}
