#!/usr/bin/env node
'use strict';

/**
 * failure-signature.js: turn a shell command into a stable, harness-neutral
 * signature, so the same mistake counts as the same mistake across sessions,
 * machines, checkouts and agents (Claude Code, Codex, Cursor, Gemini CLI).
 *
 *   signatureOf('cd /tmp/a && sudo env CI=1 npm test -- --seed 91823 2>&1 | tail -5')
 *     -> { primary: 'npm test -- --seed <n>', keys: ['npm test -- --seed <n>'], generic: false, ... }
 *
 * What it does:
 *   - unwraps cmd /c, bash -c, sudo, env, time, timeout, nohup, nice and VAR=value prefixes
 *   - splits chains (&&, ||, ;, |), subshells and $( ) so every part is a segment
 *   - drops directories, URLs, numbers, hashes, UUIDs and quoted strings
 *   - fingerprints inline code (node -e, python -c, heredocs) as <code:hash>, so two
 *     different one-liners are not merged into one signature
 *   - marks a signature generic when little but placeholders is left; a generic
 *     signature may be watched but must never become a rule
 *   - invokesProgram() matches by the program a segment RUNS, not by any substring,
 *     so `cat ./deploy.sh` does not match a rule written for `bash ./deploy.sh`
 *
 * Pure functions, no I/O, never throws.
 */
const crypto = require('node:crypto');

const WRAPPER_PROGRAMS = new Set(['sudo', 'doas', 'env', 'time', 'nohup', 'nice', 'ionice', 'command', 'exec', 'timeout', 'stdbuf', 'caffeinate']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const INLINE_FLAGS = { node: ['-e', '--eval', '-p'], python: ['-c'], python3: ['-c'], ruby: ['-e'], perl: ['-e', '-E'], php: ['-r'], deno: ['eval'], bun: ['-e'] };
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'docker', 'kubectl', 'terraform', 'cargo', 'go', 'pip', 'pip3', 'gh', 'make', 'helm', 'aws', 'gcloud']);
// Output plumbing at the end of a pipe: it reshapes what was printed, it is not the attempt.
const PIPE_FILTERS = new Set(['tail', 'head', 'tee', 'wc', 'sort', 'uniq', 'less', 'more', 'cut', 'tr', 'xargs']);
const TRIVIAL_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'true', 'false', ':', 'export', 'set', 'unset', 'source', '.', 'clear', 'pwd', 'sleep']);
// Diagnostics fail on purpose. A repeat failure is an answer, not a mistake to block.
const DIAGNOSTIC_PROGRAMS = new Set(['tsc', 'eslint', 'pytest', 'jest', 'vitest', 'mocha', 'ruff', 'mypy', 'flake8', 'pylint', 'rubocop', 'phpunit', 'grep', 'rg', 'egrep', 'fgrep', 'diff', 'cmp', 'test', '[', '[[', 'ls', 'find', 'stat', 'which', 'type', 'cat', 'head', 'tail', 'pgrep']);
const DIAGNOSTIC_SUBCOMMANDS = new Set(['test', 'lint', 'typecheck', 'check', 'tsc', 'verify', 'audit', 'status', 'diff', 'log', 'show']);

function shortHash(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 8);
}

/** Split on && || ; | and newlines outside quotes. Operators are dropped. */
function splitChain(command) {
  const parts = [];
  let cur = '';
  let quote = null;
  const s = String(command || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[i + 1]; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === '\'') { quote = ch; cur += ch; continue; }
    if (ch === '\\' && i + 1 < s.length) { cur += ch + s[i + 1]; i += 1; continue; }
    if (ch === '&' && s[i + 1] === '&') { parts.push(cur); cur = ''; i += 1; continue; }
    if (ch === '|' && s[i + 1] === '|') { parts.push(cur); cur = ''; i += 1; continue; }
    if (ch === ';' || ch === '|' || ch === '\n') { parts.push(cur); cur = ''; continue; }
    if (ch === '&' && s[i + 1] !== '>' && s[i - 1] !== '>' && s[i - 1] !== '&') { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Tokens of one segment, quotes kept on the token so a quoted string stays one word. */
function tokenize(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  const s = String(segment || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[i + 1]; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === '\'') { quote = ch; cur += ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unquote(token) {
  const t = String(token || '');
  if (t.length >= 2 && (t[0] === '"' || t[0] === '\'') && t[t.length - 1] === t[0]) return t.slice(1, -1);
  return t;
}

function baseName(token) {
  const t = unquote(token).replace(/\\/g, '/');
  const last = t.split('/').filter(Boolean).pop() || t;
  return last.replace(/\.(exe|cmd|bat)$/i, '');
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Drop leading VAR=value words and wrapper programs. Returns the tokens that really run. */
function stripWrappers(tokens) {
  let t = tokens.slice();
  for (let guard = 0; guard < 8 && t.length; guard += 1) {
    if (ASSIGNMENT.test(t[0])) { t.shift(); continue; }
    const name = baseName(t[0]).toLowerCase();
    if (WRAPPER_PROGRAMS.has(name)) {
      t.shift();
      // Flags and their obvious operands: sudo -u bob, timeout 30, nice -n 5, env -i VAR=x.
      while (t.length && (/^-/.test(t[0]) || ASSIGNMENT.test(t[0]) || (name === 'timeout' && /^\d+[smhd]?$/.test(t[0])) || (name === 'nice' && /^-?\d+$/.test(t[0])))) {
        const flag = t.shift();
        if (/^-(u|g|n|p|C|s|k)$/.test(flag) && t.length && !/^-/.test(t[0]) && name !== 'env' && name !== 'command') t.shift();
      }
      continue;
    }
    break;
  }
  return t;
}

/** Inner payloads of cmd /c, powershell -Command, bash -c and $( ) / backticks / ( ) groups. */
function unwrapPayloads(tokens) {
  const name = tokens.length ? baseName(tokens[0]).toLowerCase() : '';
  if (name === 'cmd' && tokens[1] && /^\/[ck]$/i.test(tokens[1])) return [unquote(tokens.slice(2).join(' '))];
  if ((name === 'powershell' || name === 'pwsh') && tokens.some((tok) => /^-c(ommand)?$/i.test(tok))) {
    const at = tokens.findIndex((tok) => /^-c(ommand)?$/i.test(tok));
    return [unquote(tokens.slice(at + 1).join(' '))];
  }
  if (SHELLS.has(name)) {
    const at = tokens.findIndex((tok) => /^-[a-z]*c[a-z]*$/.test(tok));
    if (at > 0 && tokens[at + 1]) return [unquote(tokens[at + 1])];
  }
  return [];
}

function extractSubstitutions(text) {
  const inner = [];
  const re = /\$\(([^()]*)\)|`([^`]*)`/g;
  let m = re.exec(text);
  while (m) { inner.push(m[1] || m[2]); m = re.exec(text); }
  return inner.filter(Boolean);
}

function looksLikePath(word) {
  return /^(?:~|\.{1,2})?[\\/]/.test(word) || /^[A-Za-z]:[\\/]/.test(word) || /[\\/]/.test(word);
}

function parametrizeWord(word) {
  const raw = unquote(word);
  const quoted = raw !== word;
  if (/^-/.test(raw)) {
    const eq = raw.indexOf('=');
    return eq > 0 ? `${raw.slice(0, eq + 1)}${parametrizeWord(raw.slice(eq + 1))}` : raw;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return '<url>';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) return '<uuid>';
  if (/^[0-9a-f]{7,64}$/i.test(raw) && /\d/.test(raw) && /[a-f]/i.test(raw)) return '<hash>';
  if (/^v?\d[\d._-]*$/.test(raw)) return '<n>';
  if (looksLikePath(raw)) {
    // The directory is noise (another checkout, another machine); the file name often is the point.
    const base = raw.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
    const cleanBase = base.replace(/\d{3,}/g, '<n>');
    return cleanBase && /\.[A-Za-z0-9]{1,6}$/.test(cleanBase) ? `<dir>/${cleanBase}` : '<path>';
  }
  if (quoted && /\s/.test(raw)) return '<str>';
  return raw.replace(/\d{3,}/g, '<n>');
}

/** One segment -> { program, subcommand, script, key, inline, tokens } or null when nothing runs. */
function describeSegment(segment) {
  let tokens = stripWrappers(tokenize(segment));
  // Output plumbing never changes what was attempted.
  // A trailing shell comment (`# thumbgate:proceed`) is not part of the attempt.
  const hash = tokens.findIndex((tok) => tok[0] === '#');
  if (hash >= 0) tokens = tokens.slice(0, hash);
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (/^[12&]?>>?$/.test(tokens[i])) { i += 1; continue; } // `> file` and its target
    if (/^[12&]?>>?\S/.test(tokens[i])) continue; // `2>&1`, `>/dev/null`
    kept.push(tokens[i]);
  }
  tokens = kept;
  if (!tokens.length) return null;
  const program = baseName(tokens[0]).toLowerCase();
  if (!program) return null;
  const rest = tokens.slice(1);

  const flags = INLINE_FLAGS[program];
  if (flags) {
    const at = rest.findIndex((tok) => flags.includes(tok));
    if (at >= 0 && rest[at + 1]) {
      const code = unquote(rest.slice(at + 1).join(' ')).replace(/\s+/g, ' ').trim();
      return { program, subcommand: '', script: '', inline: true, tokens, key: `${program} ${rest[at]} <code:${shortHash(code)}>` };
    }
  }
  const heredoc = tokens.findIndex((tok) => /^<<-?~?['"]?\w+['"]?$/.test(tok));
  if (heredoc > 0) {
    const tag = /^<<HD([0-9a-f]{8})$/.exec(tokens[heredoc]);
    return { program, subcommand: '', script: '', inline: true, tokens, key: `${program} <code:${tag ? tag[1] : shortHash(String(segment).replace(/\s+/g, ' '))}>` };
  }

  const words = rest.filter((tok) => !/^<<?<?-?['"]?\w*['"]?$/.test(tok));
  const firstPlain = words.find((tok) => !/^-/.test(tok));
  let subcommand = '';
  let script = '';
  if (SUBCOMMAND_PROGRAMS.has(program) && firstPlain && !looksLikePath(unquote(firstPlain))) {
    subcommand = unquote(firstPlain).toLowerCase();
  }
  if (SHELLS.has(program) || INLINE_FLAGS[program] || ['npx', 'tsx', 'ts-node', 'java', 'ruby', 'php'].includes(program)) {
    if (firstPlain) script = baseName(firstPlain).toLowerCase();
  }
  if (!SHELLS.has(program) && looksLikePath(tokens[0]) && !subcommand) script = baseName(tokens[0]).toLowerCase();
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program) && subcommand === 'run') {
    const named = words.filter((tok) => !/^-/.test(tok))[1];
    if (named) script = unquote(named).toLowerCase();
  }

  const normalized = [program, ...words.map(parametrizeWord)].join(' ').replace(/\s+/g, ' ').trim();
  return { program, subcommand, script, inline: false, tokens, key: normalized };
}

/** Every runnable segment of a command, wrappers and substitutions included. */
function segmentsOf(command, depth = 0) {
  const out = [];
  if (depth > 4) return out;
  // A heredoc body is code, not a chain: fold it into one token that carries its hash.
  const text = String(command || '').replace(/<<(-?)\s*(['"]?)(\w+)\2[^\n]*\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/g,
    (_m, _dash, _q, _tag, body) => `<<HD${shortHash(String(body).replace(/\s+/g, ' '))}`);
  for (const piece of splitChain(text)) {
    const trimmed = piece.replace(/^[({]+\s*/, '').replace(/\s*[)}]+$/, '').trim();
    if (!trimmed) continue;
    const base = stripWrappers(tokenize(trimmed));
    const payloads = unwrapPayloads(base);
    if (payloads.length) {
      for (const p of payloads) out.push(...segmentsOf(p, depth + 1));
      continue;
    }
    for (const inner of extractSubstitutions(trimmed)) out.push(...segmentsOf(inner, depth + 1));
    const described = describeSegment(trimmed.replace(/\$\([^()]*\)|`[^`]*`/g, '<sub>'));
    if (described) out.push(described);
  }
  return out;
}

function isTrivial(seg) {
  return TRIVIAL_PROGRAMS.has(seg.program);
}

function isDiagnostic(seg) {
  return DIAGNOSTIC_PROGRAMS.has(seg.program) || (!!seg.subcommand && DIAGNOSTIC_SUBCOMMANDS.has(seg.subcommand)) || (['npm', 'pnpm', 'yarn', 'bun'].includes(seg.program) && DIAGNOSTIC_SUBCOMMANDS.has(seg.script));
}

/** Share of a key that is placeholder, not identity. */
function placeholderShare(key) {
  const words = String(key).split(' ').filter(Boolean);
  if (!words.length) return 1;
  const holes = words.filter((w) => /^<(?:n|path|str|url|hash|uuid|sub)>$/.test(w)).length;
  return holes / words.length;
}

/**
 * Signature of a command.
 *   primary    key of the last real segment (the one that ends a && chain)
 *   keys       every real segment key, so a chain still matches a gate on one part
 *   generic    true when almost nothing but placeholders is left; watch it, never enforce it
 *   diagnostic true when every real segment is a check that is meant to fail (tests, lint, grep)
 */
function signatureOf(command) {
  try {
    const all = segmentsOf(command).filter((seg) => !isTrivial(seg));
    const real = all.filter((seg) => !PIPE_FILTERS.has(seg.program)).length ? all.filter((seg) => !PIPE_FILTERS.has(seg.program)) : all;
    if (!real.length) return { primary: '', keys: [], programs: [], generic: true, diagnostic: false };
    const keys = [...new Set(real.map((s) => s.key))];
    const primary = real[real.length - 1].key;
    const bare = real.every((s) => s.tokens.length <= 1);
    const generic = bare || real.every((s) => placeholderShare(s.key) >= 0.6);
    return {
      primary,
      keys,
      programs: [...new Set(real.map((s) => s.program))],
      generic,
      diagnostic: real.every(isDiagnostic),
    };
  } catch {
    return { primary: '', keys: [], programs: [], generic: true, diagnostic: false };
  }
}

/**
 * True when a segment of the command RUNS the program, script or subcommand.
 * `cat ./deploy.sh` and `grep deploy README.md` mention deploy; they do not run it.
 * `name` is a string (program, script or subcommand, case-insensitive) or a RegExp tested against them.
 */
function invokesProgram(command, name) {
  try {
    const test = name instanceof RegExp
      ? (v) => !!v && name.test(v)
      : (v) => !!v && v === String(name).toLowerCase();
    return segmentsOf(command).some((seg) => !seg.inline && [seg.program, seg.script, seg.subcommand].some(test));
  } catch {
    return false;
  }
}

function levenshtein(a, b) {
  const x = String(a);
  const y = String(b);
  if (x === y) return 0;
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= y.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[y.length];
}

/** Two keys are the same attempt when they share a program and differ by at most 25% of their length. */
function similarKeys(a, b, maxRatio = 0.25) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (String(a).split(' ')[0] !== String(b).split(' ')[0]) return false;
  if (/<code:/.test(a) || /<code:/.test(b)) return false; // different code is different code
  return levenshtein(a, b) / Math.max(a.length, b.length) <= maxRatio;
}

/** True when two commands share at least one segment signature. */
function sameAttempt(commandA, commandB) {
  const a = signatureOf(commandA).keys;
  const b = signatureOf(commandB).keys;
  return a.some((ka) => b.some((kb) => similarKeys(ka, kb)));
}

module.exports = { signatureOf, segmentsOf, invokesProgram, sameAttempt, similarKeys, levenshtein, splitChain, tokenize };
