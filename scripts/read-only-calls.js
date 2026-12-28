'use strict';

// Calls that only read: a script named for reading and a plain GET. 9 Dec 2026 field report: a sign-in check and a
// stats script were treated as high-risk and denied through an unrelated lesson. Anything that chains, writes,
// uploads or picks a non-GET method stays high-risk.

// A line break runs a second command just like `;` does, so any of these characters means "not a single read".
const CHAINING = /[;&|><`$\n\r]/;

function isReadOnlyScriptRun(command) {
  const text = String(command || '');
  const m = /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?([\w:.-]+)/.exec(text);
  if (!m || /\binstall\b|\bexec\b|\bdlx\b/.test(text)) return false;
  return /^(?:test(?::[\w.-]+)?|lint(?::[\w.-]+)?|check(?::[\w.-]+)?|stats?|status|list|show|doctor|verify(?::[\w.-]+)?|audit|report|whoami|version|help)$/i.test(m[1])
    && !CHAINING.test(text) && !/--(?:write|fix|force|apply)\b/.test(text);
}

// Long options that send a body, change the method, upload, or write or read a file or config. --request is handled
// separately so that GET and HEAD stay allowed.
const CURL_SIDE_EFFECT_LONG = /^--(?:data|json|form|upload-file|output|remote-name|remote-header-name|post|config|dump-header|cookie-jar|trace|stderr|create-dirs|next|continue-at|write-out|netrc-file|libcurl)/i;
// Short options that write or send, alone or inside a cluster (-fsSLo): data, form, upload, dump, output, cookie jar.
const CURL_SIDE_EFFECT_SHORT = new Set(['d', 'F', 'T', 'D', 'o', 'O', 'c', 'K']);
// Short options that take a value: the rest of the token (-HContent-Type:x) or the next token is that value, not more flags.
const CURL_VALUE_SHORT = new Set(['H', 'u', 'A', 'e', 'b', 'm', 'x', 'U', 'E', 'r', 'C', 'y', 'Y', 'z', 't', 'P', 'Q', 'w']);
const SAFE_METHOD = /^(?:GET|HEAD)$/i;

function isPlainGetRequest(command) {
  const text = String(command || '');
  if (CHAINING.test(text) || !/^\s*curl\s/.test(text)) return false; // wget saves a file by default
  const tokens = text.trim().split(/\s+/).slice(1);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (/^--request(?:=|$)/i.test(t)) {
        const value = t.includes('=') ? t.slice(t.indexOf('=') + 1) : tokens[i + 1] || '';
        if (!SAFE_METHOD.test(value)) return false;
        if (!t.includes('=')) i += 1;
      } else if (CURL_SIDE_EFFECT_LONG.test(t)) return false;
    } else if (t.startsWith('-') && t.length > 1) {
      for (let j = 1; j < t.length; j += 1) {
        const c = t[j];
        if (c === 'X') {
          const value = t.slice(j + 1) || tokens[i + 1] || '';
          if (!SAFE_METHOD.test(value)) return false;
          if (j === t.length - 1) i += 1;
          break;
        }
        if (CURL_SIDE_EFFECT_SHORT.has(c)) return false;
        if (CURL_VALUE_SHORT.has(c)) {
          if (j === t.length - 1) i += 1; // value is the next token
          break; // otherwise the rest of this token is the value
        }
      }
    }
  }
  return true;
}

// A script run through an interpreter whose own name says it only reads (`python3 pr_status.py`, `node list-votes.js`)
// and holds no write verb. The name is the only evidence there is, so anything else stays an unknown action.
const READ_NAME = /(?:^|[^a-z])(?:get|list|read|show|view|fetch|check|status|stats?|dump|query|inspect|describe|search)(?:[^a-z]|$)/i;
const WRITE_NAME = /(?:^|[^a-z])(?:post|send|write|create|update|delete|remove|set|push|merge|approve|vote|reply|comment|submit|upload|publish|apply|fix|save)(?:[^a-z]|$)/i;

function isReadNamedScript(command) {
  const text = String(command || '');
  if (CHAINING.test(text)) return false;
  const m = /^\s*(?:python3?|node|bash|sh|ruby)\s+(?:-\w+\s+)*(\S+)/.exec(text);
  if (!m) return false;
  const name = m[1].split('/').pop().replace(/\.[a-z]+$/i, '');
  // An option that names an output file makes a read-named script write (docs-drift-check.js --report=README.md).
  const rest = text.slice(text.indexOf(m[1]) + m[1].length);
  if (/(?:^|\s)-{1,2}(?:o|out|output|report|write|save|fix|file|dest|to)(?:[=\s]|$)|>/i.test(rest)) return false;
  return READ_NAME.test(name) && !WRITE_NAME.test(name);
}

/** Every kind of call this file knows to be read-only: a plain read command, a read script, a GET. */
function isReadOnlyCommand(command) {
  if (!String(command || '').trim()) return false;
  let shellRead = false;
  try { shellRead = require('./send-gate').isReadOnlyCall('Bash', { command }); } catch { shellRead = false; }
  return shellRead || isReadOnlyScriptRun(command) || isPlainGetRequest(command) || isReadNamedScript(command);
}

// `<tool> ... --help` prints usage only for known CLIs; scripts, runners and package managers can forward or ignore it.
const HELP_PROGRAMS = new Set(['claude', 'gh', 'git', 'thumbgate']);
const sub = (w) => new Set(w.split(' '));
const HELP_SUBCOMMANDS = {
  gh: sub('pr issue repo run api auth release workflow gist search label status browse project'),
  git: sub('add branch checkout clone commit diff fetch init log merge pull push rebase remote reset restore show stash status switch tag worktree config'),
  claude: sub('plugin mcp config doctor update'),
};
const PLAIN_WORD = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
function isHelpOnlyCommand(command) {
  const text = String(command || '').trim();
  if (!text || CHAINING.test(text)) return false;
  if (/[\n\r#\\'"$*?[\]{}~()]/.test(text)) return false;
  const tokens = text.split(/\s+/);
  const last = tokens[tokens.length - 1];
  // `-m --help` passes --help as a value, so the flag must end the command after literal plain words.
  // A user alias can run a shell command that ignores --help.
  const known = HELP_SUBCOMMANDS[tokens[0]];
  if (known && tokens.length > 2 && !known.has(tokens[1])) return false;
  return HELP_PROGRAMS.has(tokens[0]) && (last === '--help' || last === '-h') && tokens.slice(1, -1).every((t) => PLAIN_WORD.test(t));
}

// `sed -n 1,5p file` and `awk '{print $1}'` print only; sed -i, `w out` and awk system() write, so only these shapes count.
const SED_PRINT_ONLY = /^sed\s+-n\s+(?:(['"]?)\d+(?:,\d+)?p\1|'\d+,\$p')(?:\s+[\w./@%+=,:~][\w./@%+=,:~-]*)*$/;
const AWK_PRINT_ONLY = /^awk\s+'\{\s*print(?:\s+\$(?:\d+|NF)(?:\s*,\s*\$(?:\d+|NF))*)?\s*\}'(?:\s+[\w./@%+=,:~][\w./@%+=,:~-]*)*$/;

// These options make a read tool run an external program (rg --pre/--hostname-bin, git --textconv/--ext-diff).
const EXEC_OPTION_WORD = /^--(?:pre(?:-glob)?|hostname-bin|textc[a-z]*|ext-d[a-z-]*)(?:=|$)/;
// Git subcommands that can invoke repo-configured diff.external or diff.<driver>.textconv helpers without explicit flags.
const GIT_HELPER_SUBCOMMANDS = new Set(['diff', 'show', 'log', 'whatchanged', 'diff-tree', 'diff-files', 'diff-index']);
// Pure metadata-only `git log` options (never trigger diff/textconv/ext-diff helpers).
const GIT_LOG_META_VALUE_LONG = new Set([
  '--max-count', '--skip', '--since', '--after', '--until', '--before',
  '--author', '--committer', '--grep', '--grep-reflog', '--date', '--encoding',
  '--decorate-refs', '--decorate-refs-exclude', '--exclude', '--exclude-hidden',
  '--glob', '--since-as-filter', '--max-age', '--min-age',
]);
const GIT_LOG_META_EQ_LONG = new Set([
  '--format', '--tformat', '--pretty', '--decorate', '--branches', '--tags',
  '--remotes', '--color', '--abbrev', '--notes', '--min-parents', '--max-parents',
]);
const GIT_LOG_META_BOOL_FLAGS = new Set([
  '--oneline', '--graph', '--pretty', '--decorate', '--no-decorate', '--all',
  '--branches', '--tags', '--remotes', '--first-parent', '--merges', '--no-merges',
  '--reverse', '--topo-order', '--date-order', '--author-date-order',
  '--abbrev-commit', '--no-abbrev-commit', '--parents', '--left-right',
  '--left-only', '--right-only',
  '--boundary', '--no-walk', '--no-patch', '-s', '--color', '--no-color',
  '--all-match', '--regexp-ignore-case', '-i', '--invert-grep',
  '--fixed-strings', '-F', '--extended-regexp', '-E', '--basic-regexp',
  '--perl-regexp', '-P', '--simplify-by-decoration', '--ancestry-path',
  '--dense', '--sparse', '--full-history', '--simplify-merges',
  '--no-min-parents', '--no-max-parents', '--no-notes', '--no-standard-notes',
  '--no-ext-diff', '--no-textconv', '--relative-date', '--source',
  '--no-mailmap', '--use-mailmap', '--mailmap', '--walk-reflogs', '-g',
  '--not', '--quiet', '-q', '--no-renames',
]);
// Diff/show/log options that consume the next separate token as a value when given without `=`.
const GIT_DIFF_VALUE_FLAGS = new Set([
  ...GIT_LOG_META_VALUE_LONG,
  '-n', '-S', '-G', '-O', '-L', '-l',
  '--line-prefix', '--src-prefix', '--dst-prefix', '--output',
  '--output-indicator-new', '--output-indicator-old', '--output-indicator-context',
  '--diff-filter', '--diff-algorithm', '--anchored', '--inter-hunk-context',
  '--ws-error-highlight', '--word-diff-regex',
]);
// Empirically verified zero-arg flags for git diff/show/log that never consume the next token.
const GIT_DIFF_BOOL_FLAGS = new Set([
  ...GIT_LOG_META_BOOL_FLAGS,
  '--stat', '--numstat', '--shortstat', '--summary', '--compact-summary',
  '--raw', '--patch', '-p', '-u', '--cached', '--staged', '--name-only',
  '--name-status', '--check', '--exit-code', '--text', '-a', '-w', '-b',
  '--ignore-all-space', '--ignore-space-change', '--ignore-space-at-eol',
  '--ignore-blank-lines', '--full-index', '--binary', '--no-prefix',
  '--word-diff', '--color-words', '--minimal', '--patience', '--histogram',
  '--function-context', '-W', '--dirstat', '--dirstat-by-file', '--submodule',
  '--relative', '--unified', '-U', '-M', '-C', '-B', '-R', '-D',
  '--cc', '-c', '-m', '--follow', '--full-diff', '--no-index', '--merge-base',
  '--pickaxe-all', '--pickaxe-regex', '--find-copies-harder',
]);
const SAFE_DATE_FLAG = /^(?:-[uR]|-I[a-z]*|--(?:utc|universal|rfc-(?:email|2822|3339)(?:=[^\s]*)?|iso-8601(?:=[^\s]*)?))$/;
// Shell prefixes/wrappers stripped before program-specific checks (superset of send-gate.js SHELL_PREFIXES).
const STAGE_SHELL_PREFIXES = new Set(['do', 'then', 'else', 'if', 'elif', 'while', 'until', '!', 'time', 'command', 'builtin', 'nice', 'nohup', 'env']);

/** True when every option before `--` on `git log` is metadata-only and cannot trigger diff/textconv helpers. */
function isMetadataOnlyGitLog(opts) {
  for (let i = 0; i < opts.length; i += 1) {
    const a = opts[i];
    if (!a.startsWith('-') || a === '-') continue;
    if (/^-(?:\d+|n\d+)$/.test(a) || GIT_LOG_META_BOOL_FLAGS.has(a)) continue;
    if (a === '-n') {
      if (i + 1 >= opts.length || !/^\d+$/.test(opts[i + 1])) return false;
      i += 1;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        const flag = a.slice(0, eq);
        if (GIT_LOG_META_VALUE_LONG.has(flag) || GIT_LOG_META_EQ_LONG.has(flag)) continue;
        return false;
      }
      if (GIT_LOG_META_VALUE_LONG.has(a)) {
        if (i + 1 >= opts.length) return false;
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

// Inline submodule diffs (`--submodule=diff` / `--sub=diff`) run a nested git diff that does not inherit `--no-ext-diff` / `--no-textconv`.
const GIT_SUBMODULE_DIFF_OPT = /^--sub(?:m(?:o(?:d(?:u(?:l(?:e)?)?)?)?)?)?=(?!short$|log$)/i;

/** True only when both `--no-ext-diff` and `--no-textconv` appear as real options, not values of prior options,
 *  and no inline `--submodule=diff` option can spawn an unsuppressed nested submodule diff. */
function hasUnambiguousNoHelpers(opts) {
  let hasNoExtDiff = false;
  let hasNoTextconv = false;
  for (let i = 0; i < opts.length; i += 1) {
    const a = opts[i];
    if (a === '--no-ext-diff') { hasNoExtDiff = true; continue; }
    if (a === '--no-textconv') { hasNoTextconv = true; continue; }
    if (GIT_SUBMODULE_DIFF_OPT.test(a)) return false;
    if (!a.startsWith('-') || a === '-') continue;
    if (a.startsWith('--') && a.includes('=')) continue;
    if (GIT_DIFF_VALUE_FLAGS.has(a)) { i += 1; continue; }
    if (GIT_DIFF_BOOL_FLAGS.has(a) || /^-(?:\d+|n\d+|U\d+|M\d*%?|C\d*%?|B\d*%?)$/.test(a)) continue;
    // Unknown option without `=`: fail closed unless both disabling flags were already unambiguously parsed.
    if (!(hasNoExtDiff && hasNoTextconv)) return false;
  }
  return hasNoExtDiff && hasNoTextconv;
}

function isRiskySegment(tokens) {
  const seg = tokens.map((t) => t.word);
  let idx = 0;
  while (idx < seg.length) {
    const w = seg[idx];
    const base = w.split('/').pop();
    if (/^[A-Za-z_]\w*\+?=/.test(w)) { idx += 1; continue; }
    if (!STAGE_SHELL_PREFIXES.has(base)) break;
    idx += 1;
    if (base === 'time' || base === 'command' || base === 'nice' || base === 'env') {
      while (idx < seg.length && seg[idx].startsWith('-')) {
        const flag = seg[idx];
        idx += 1;
        if (flag === '--') break;
        if (base === 'env' && (flag === '-S' || /^--split-string(?:=|$)/.test(flag))) return true;
        if ((base === 'nice' && (flag === '-n' || flag === '--adjustment'))
          || (base === 'env' && (flag === '-u' || flag === '--unset' || flag === '-C' || flag === '--chdir'))) {
          idx += 1;
        }
      }
    }
  }
  if (idx >= seg.length) return false;

  const prog = seg[idx].split('/').pop();
  const args = seg.slice(idx + 1);
  if (prog === 'date') {
    // `date <timestamp>` sets the system clock; only bare `date`, `+FORMAT`, or explicit UTC/RFC/ISO read flags are inert.
    return args.some((a) => !a.startsWith('+') && !SAFE_DATE_FLAG.test(a));
  }
  if (prog === 'file') {
    // `file -C` / `--compile` (and unique GNU prefixes `--co`..`--compile`) writes a compiled `.mgc` magic database;
    // also reject expandable shell parameters (`$VAR`, `"$VAR"`, `${VAR}`) since `send-gate` does not guard `file` expansions.
    return tokens.slice(idx + 1).some(({ word: a, expandable }) => expandable || /^--co(?:m(?:p(?:i(?:l(?:e)?)?)?)?)?(?:=|$)/.test(a) || /^-[a-zA-Z]*C/.test(a));
  }
  if (prog === 'git') {
    // Skip leading git global flags to find the subcommand; reject `-c` config overrides and diff/show/log unless external helpers are disabled before `--`.
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '-c' || a.startsWith('-c') || /^--config-env(?:=|$)/.test(a)) return true;
      if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--super-prefix') { i += 1; continue; }
      if (a.startsWith('-')) continue;
      if (!GIT_HELPER_SUBCOMMANDS.has(a)) return false;
      const subArgs = args.slice(i + 1);
      const dd = subArgs.indexOf('--');
      const opts = dd >= 0 ? subArgs.slice(0, dd) : subArgs;
      if (a === 'log' && isMetadataOnlyGitLog(opts)) return false;
      return !hasUnambiguousNoHelpers(opts);
    }
  }
  return false;
}

/** True when any shell word is an unquoted glob/brace that can expand into a `-` option, an exec-helper option,
 *  or a side-effectful invocation of `date`, `file -C`, or a git diff/show/log external-helper command. */
function hasRiskyStageToken(text) {
  let quote = null;
  let word = '';
  let inWord = false;
  let startsWithBareGlob = false;
  let hasBareGlob = false;
  let hasExpandableDollar = false;
  const segments = [[]];
  const check = () => {
    if (!inWord) return false;
    segments[segments.length - 1].push({ word, expandable: hasExpandableDollar });
    const risky = startsWithBareGlob || (word.startsWith('-') && hasBareGlob) || EXEC_OPTION_WORD.test(word);
    word = '';
    inWord = false;
    startsWithBareGlob = false;
    hasBareGlob = false;
    hasExpandableDollar = false;
    return risky;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else {
        if (quote === '"' && c === '$') hasExpandableDollar = true;
        word += c;
      }
    } else if (c === '#' && !inWord) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (';|&\n'.includes(c)) {
      if (check()) return true;
      segments.push([]);
    } else if (/\s/.test(c)) {
      if (check()) return true;
    } else {
      if (c === '$') hasExpandableDollar = true;
      if ('*?[{'.includes(c)) {
        if (!word) startsWithBareGlob = true;
        hasBareGlob = true;
      }
      word += c;
      inWord = true;
    }
  }
  if (Boolean(quote) || check()) return true;
  return segments.some((seg) => seg.length > 0 && isRiskySegment(seg));
}

/** Plain reads joined by pipes, where a stage may also be a print-only sed or awk. No redirect, chain, escape or substitution. */
function isReadPipeline(command) {
  const text = String(command || '').trim();
  // Reject shell escapes before splitting so `\|` cannot fake a pipe or `\-delet?` hide an option glob.
  if (!text.includes('|') || /[;&<>`\\\n\r]|\$\(|\|\|/.test(text)) return false;
  return text.split('|').every((stage) => {
    const part = stage.trim();
    if (!part || hasRiskyStageToken(part)) return false;
    if (SED_PRINT_ONLY.test(part) || AWK_PRINT_ONLY.test(part)) return true;
    try { return require('./send-gate').isReadOnlyCall('Bash', { command: part }); } catch { return false; }
  });
}

/** A Bash call that cannot change anything or run unknown code: a shell read-only command (wc, ls, cat, grep) or a help screen.
 *  Unlike isReadOnlyCommand it leaves out scripts judged by name only. */
function isInertReadCall(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  const command = String((toolInput && (toolInput.command || toolInput.cmd)) || '');
  if (!command.trim()) return false;
  // `\s` matches a newline, so a later line could hide a write.
  const oneLine = !/[\n\r]/.test(command);
  if (isHelpOnlyCommand(command) || isReadPipeline(command) || (oneLine && (SED_PRINT_ONLY.test(command.trim()) || AWK_PRINT_ONLY.test(command.trim())))) return true;
  if (command.includes('\\') || hasRiskyStageToken(command)) return false;
  try { return require('./send-gate').isReadOnlyCall('Bash', { command }); } catch { return false; }
}

module.exports = { isHelpOnlyCommand, isInertReadCall, isReadOnlyScriptRun, isPlainGetRequest, isReadNamedScript, isReadOnlyCommand };
