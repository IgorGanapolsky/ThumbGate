'use strict';

/**
 * Command families: what a learned lesson should still catch when the agent words the same
 * command differently (flag order, `yarn x` for `npm run x`, `cd dir && node f.js`, `npx` wrappers,
 * quoting, case, long and short flags, `del` for `delete`).
 *
 * A command is reduced to a token list per shell segment. A learned rule covers a command when one
 * segment has the SAME PROGRAM as the learned command and holds every learned token. Extra flags on
 * the candidate never stop a match, except flags that make a run harmless (`--dry-run`, `--help`).
 * Anything that picks the target is a token: the directory (`cd infra/prod`), `ENV=value` prefixes,
 * path components, branch names (case kept). A missing or different one means no match.
 * Design: docs/designs/2026-12-07-command-family-matching.md
 */

// Bump when any table or rule below changes what a command reduces to: stored families from another version stop matching.
// v4: ENV=value prefixes reduce to --env value; generic short-flag aliases; TRUNCATE == DELETE FROM; quoted `run "a b"`.
// v5: npm config flags before `--` in `npm run` read as npm-config:<flag>; flags after `--` go to the script.
// v6: path aliases: $PWD/x, ${PWD}/x and $(pwd)/x read as x; $HOME/x and ${HOME}/x read as ~/x (#6342).
const TOKENIZER_VERSION = 7;
const WRAPPERS = new Set(['sudo', 'nohup', 'time', 'command', 'exec', 'env']);
const RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'bun']);
const RUN_WORDS = new Set(['run', 'run-script']);
const EXEC_WORDS = new Set(['exec', 'dlx', 'x']);
const PACKAGE_VERBS = new Set(['install', 'i', 'add', 'ci', 'test', 'publish', 'init', 'remove', 'rm', 'uninstall', 'upgrade',
  'update', 'link', 'unlink', 'pack', 'login', 'logout', 'unpublish', 'deprecate', 'dist-tag', 'audit', 'cache', 'config', 'version']);
const SHELLS = new Set(['bash', 'sh', 'zsh']);
// Flags that change how a command prints or confirms, never what it does.
const NOISE_FLAGS = new Set(['--yes', '--quiet', '--silent', '--verbose', '--no-input', '--async',
  '--terragrunt-non-interactive', '--non-interactive', '--no-color', '--']);
// A candidate carrying one of these does not do the learned thing (unless the learned command had it too).
const HARMLESS_FLAGS = new Set(['--dry-run', '--dryrun', '--noop', '--help', '-help', '--version', '--check', '--plan']);
// `npm run deploy:prod --dry-run` still runs the script (npm 10, checked 12 Dec 2026): before `--`, npm takes these
// flags itself, so they do not stop the run.
const SCRIPT_RUN_STILL_RUNS = new Set(['--dry-run', '--dryrun', '--noop', '--check', '--plan']);
// Short flags mean different things in different programs, so aliases are per program.
const FLAG_ALIASES_BY_PROGRAM = {
  heroku: { '-a': '--app', '-r': '--remote' }, rm: { '-r': '--recursive', '-R': '--recursive', '-f': '--force' },
  git: { '-f': '--force', '-r': '--recursive' }, cp: { '-r': '--recursive', '-R': '--recursive', '-f': '--force' },
  mv: { '-f': '--force' },
  // Long spellings of a short flag (#6342): sed --in-place is sed -i.
  sed: { '--in-place': '-i' }, perl: { '--in-place': '-i' },
};
const LONG_ALIASES = { '--environment': '--env' };
// Short flags that mean the same thing in almost every CLI, used for programs with no table above. Only applied to a
// flag that takes no value here (the next word is another flag, or there is none): `docker logs -f web` keeps `-f`
// (follow), `kubectl apply -f prod.yaml` keeps `-f` (file), while `migrate -f --env prod` reads as `--force`.
// `-v` is left alone on purpose: it is --version, --verbose or --volume depending on the program.
const GENERIC_BOOLEAN_SHORT = { '-f': '--force', '-r': '--recursive', '-y': '--yes' };
// `-e prod` is `--env prod` for migration and deploy CLIs, but code or a pattern for these.
const E_IS_NOT_ENV = new Set(['node', 'nodejs', 'perl', 'ruby', 'python', 'python3', 'sed', 'bash', 'sh', 'zsh', 'grep', 'egrep',
  'rg', 'echo', 'awk', 'deno', 'bun', 'tsx', 'ts-node', 'ssh', 'xargs', 'jq', 'git', 'psql', 'mysql', 'sqlite3', 'osascript']);
// A runner that executes a script file: `node scripts/migrate.js`, `python3 tools/migrate.py`, `bash ops/migrate.sh`.
const SCRIPT_RUNNERS = new Set(['node', 'nodejs', 'python', 'python3', 'bash', 'sh', 'zsh', 'tsx', 'ts-node', 'ruby', 'deno', 'bun']);
const SCRIPT_FILE = /^(?:[\w.@-]+\/)*([\w-]+)\.(?:js|mjs|cjs|ts|mts|cts|py|sh|bash|rb)$/i;
// The word after these is a whole command for the remote side: `heroku run "rake db:seed"` == `heroku run rake db:seed`.
const REMOTE_RUN_WORDS = new Set(['run', 'run:detached', 'exec']);
// Argument order is part of the meaning (cp a b is not cp b a), so these programs get no family.
const ORDERED_PROGRAMS = new Set(['cp', 'mv', 'ln', 'rsync', 'scp', 'rename', 'diff']);
const BUNDLE_PROGRAMS = new Set(['rm', 'git', 'cp', 'mv']);
const BUNDLES = { 'git branch': { D: ['--delete', '--force'], d: ['--delete'] } };
const VERB_ALIASES = { del: 'delete', remove: 'delete', destroy: 'delete', 'run:detached': 'run' };
const PROGRAM_ALIASES = { terragrunt: 'terraform', tofu: 'terraform', opentofu: 'terraform' };
const MIN_TOKENS = 2;

function aliasFlag(prog, flag) {
  return (FLAG_ALIASES_BY_PROGRAM[prog] || {})[flag] || LONG_ALIASES[flag] || flag;
}

// A short flag no program table knows, read as its common long form when that is safe (see GENERIC_BOOLEAN_SHORT).
function genericShortAlias(prog, flag, next) {
  if (FLAG_ALIASES_BY_PROGRAM[prog] && FLAG_ALIASES_BY_PROGRAM[prog][flag]) return flag;
  const nextIsValue = Boolean(next) && (next.quoted || !next.text.startsWith('-'));
  if (GENERIC_BOOLEAN_SHORT[flag] && !nextIsValue) return GENERIC_BOOLEAN_SHORT[flag];
  if (flag === '-e' && nextIsValue && !E_IS_NOT_ENV.has(prog)) return '--env';
  return flag;
}

// `TRUNCATE users` empties the table exactly like `DELETE FROM users` with no WHERE: one spelling.
function canonicalSql(text) {
  const m = /^truncate\s+(?:table\s+)?(?:only\s+)?([\w."]+)$/.exec(text);
  return m ? `delete from ${m[1]}` : text;
}

// `ENV=prod cmd` picks the target the way `cmd --env prod` does: reduce both to --env, prod and their pair.
function envAssignmentTokens(text) {
  const at = text.indexOf('=');
  const name = text.slice(0, at).toLowerCase().replace(/_/g, '-');
  const flag = LONG_ALIASES[`--${name}`] || `--${name}`;
  const v = cleanValue(text.slice(at + 1), false, '', false);
  return v ? [flag, v, `pair:${flag} ${v}`] : [flag];
}

function splitSegments(command) {
  // Split on && || ; | and newlines, but never inside quotes (a quoted SQL string may hold a ;).
  const text = String(command || '').replace(/\\\r?\n/g, ' ');
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && text[i + 1] === '&')) {
      if (c === '&' || (c === '|' && text[i + 1] === '|')) i += 1;
      out.push(cur); cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim().replace(/^[({]+\s*|\s*[)}]+$/g, '')).filter(Boolean);
}

function words(segment) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment))) {
    if (m[1] !== undefined || m[2] !== undefined) out.push({ text: m[1] !== undefined ? m[1] : m[2], quoted: true });
    else out.push({ text: m[3].replace(/^(-[A-Za-z-]+=)["']|["']$/g, '$1'), quoted: false });
  }
  return out;
}

// A word that names a target keeps its case (branches, paths, ids, `Alice` vs `alice`). Only a subcommand-position
// word (`fold`) or an all-caps keyword is case-insensitive, because commands like redis-cli FLUSHALL are.
function cleanValue(text, quoted, cwd, fold) {
  let t = String(text).trim();
  if (quoted && /\s/.test(t)) return canonicalSql(t.toLowerCase().replace(/[;\s]+$/g, '').replace(/\s+/g, ' '));
  t = t.replace(/^["']|["']$/g, '').replace(/;+$/, '');
  // Path aliases (#6342): the same file named through $PWD or $HOME is the same target.
  t = t.replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`)\/+/, '').replace(/^(?:\$HOME|\$\{HOME\})(?=\/|$)/, '~');
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(t)) return `$${t.replace(/[${}]/g, '').toLowerCase()}`;
  if (t.startsWith('--')) return t.toLowerCase();
  if (t.startsWith('-')) return t;
  if (/[/:.@]/.test(t)) {
    t = t.replace(/^\.\//, '').replace(/\/+$/, '');
    if (cwd && !t.startsWith('/') && /^(?:[\w.-]+\/)*[\w-]+\.\w+$/.test(t)) t = `${cwd}/${t}`; // cd scripts && node f.js == node scripts/f.js
    return t;
  }
  return fold || /^[A-Z_]{3,}$/.test(t) ? t.toLowerCase() : t; // FLUSHALL, DROP: all-caps words are keywords
}

function applyCd(cwd, ws) {
  const dir = ws[1] ? cleanValue(ws[1].text, ws[1].quoted, '', false) : '';
  if (!dir || dir === '-' || dir.startsWith('$') || dir.startsWith('/') || dir.startsWith('~')) return dir || cwd;
  const joined = cwd ? `${cwd}/${dir}` : dir;
  return joined.replace(/(^|\/)\.(?=\/|$)/g, '$1').replace(/\/+/g, '/').replace(/^\/|\/$/g, '') || '';
}

const requote = (list) => list.map((w) => (w.quoted ? `'${w.text}'` : w.text)).join(' ');

// Flags that never take a value, so the word after them is a separate argument.
const BOOLEAN_FLAGS = new Set(['--force', '--recursive', '--prod', '--production', '--delete', '--hard', '--all', '--no-verify',
  '--amend', '--auto-approve', '--follow-tags', '--tags', '--global', '--save', '--save-dev', '--cached', '-f', '-r', '-R', '-D']);

// `--env prod --source staging` must not match `--env staging --source prod`: keep each value with its flag.
function flagPairs(tokens) {
  const pairs = [];
  tokens.forEach((t, i) => {
    const next = tokens[i + 1];
    if (t.startsWith('-') && !BOOLEAN_FLAGS.has(t) && next && !next.startsWith('-')) pairs.push(`pair:${t} ${next}`);
  });
  return pairs;
}

function finish(tokens, env, state, joinedCwd, prog) {
  const out = [...tokens, ...flagPairs(tokens), ...env];
  if (state.cwd && !joinedCwd) out.push(`cwd:${state.cwd}`); // the directory picks the target (cd infra/prod && terraform apply)
  return { prog, tokens: [...new Set(out.filter(Boolean))] };
}

/** One shell segment to { prog, tokens } or null. `state.cwd` follows `cd`. */
function segmentTokens(segment, state, outerEnv = []) {
  let ws = words(segment);
  const env = [...outerEnv];
  while (ws.length && (WRAPPERS.has(ws[0].text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0].text))) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0].text)) env.push(...envAssignmentTokens(ws[0].text));
    ws = ws.slice(1);
  }
  if (!ws.length) return null;
  if (ws[0].text === 'cd') { state.cwd = applyCd(state.cwd, ws); return null; }
  let prog = ws[0].text.includes('/') ? ws[0].text.replace(/^\.\//, '') : ws[0].text.toLowerCase();
  // npx prettier@latest, npx @scope/pkg@1.2.3 (#6342): the version pin is not part of what runs.
  if (!prog.includes('/') || prog.startsWith('@')) prog = prog.replace(/^((?:@[\w.-]+\/)?[\w.-]+)@[\w.^~<>=*+-]+$/, '$1');
  prog = PROGRAM_ALIASES[prog] || prog;
  let rest = ws.slice(1);
  if (prog === 'npx' || prog === 'bunx') return segmentTokens(requote(rest), state, env);
  if (RUNNERS.has(prog) && rest.length && EXEC_WORDS.has(rest[0].text)) return segmentTokens(requote(rest.slice(1)), state, env);
  const cwdBefore = state.cwd;
  let joinedCwd = false;
  const value = (w, fold) => {
    const t = cleanValue(w.text, w.quoted, state.cwd, fold);
    if (cwdBefore && t === `${cwdBefore}/${String(w.text).replace(/^\.\//, '')}`) joinedCwd = true;
    return t;
  };
  const tokens = [];
  if (RUNNERS.has(prog)) {
    // npm run x, npm run-script x, yarn x, pnpm x, pnpm run x, bun run x: one shape, `run x`.
    if (rest.length && RUN_WORDS.has(rest[0].text)) rest = rest.slice(1);
    const script = rest.shift();
    if (!script) return null;
    const lead = PACKAGE_VERBS.has(script.text) ? [prog, script.text.toLowerCase()] : ['run', cleanValue(script.text, script.quoted, '', true)];
    // npm reads its own flags before `--` and still runs the script (`npm run x --dry-run` runs x); after `--`,
    // and for yarn and pnpm, the flag goes to the script, which may honour it.
    let passed = prog !== 'npm' || lead[0] !== 'run';
    const mapped = rest.map((w, i) => {
      if (w.text === '--' && !w.quoted) { passed = true; return '--'; }
      const t = value(w, i < 2);
      return !passed && SCRIPT_RUN_STILL_RUNS.has(t) ? `npm-config:${t}` : t;
    });
    tokens.push(...lead, ...mapped.filter((t) => !NOISE_FLAGS.has(t) && !/^\d*>[>&]?\S*$/.test(t)));
    return finish(tokens, env, state, joinedCwd, lead[0]);
  }
  tokens.push(prog);
  if (prog === 'git') { // git -C dir / -c k=v come before the subcommand and do not change which command it is
    while (rest.length > 1 && (rest[0].text === '-C' || rest[0].text === '-c')) {
      if (rest[0].text === '-C') {
        const dir = cleanValue(rest[1].text, rest[1].quoted);
        if (dir && dir !== '.') state = { ...state, cwd: applyCd(state.cwd, [rest[0], rest[1]]) }; // -C picks the repository
      }
      rest = rest.slice(2);
    }
  }
  const bundleKey = `${prog} ${rest[0] ? rest[0].text : ''}`;
  rest.forEach((w, idx) => {
    const raw = w.text;
    if (!w.quoted && /^-[A-Za-z]$/.test(raw) && BUNDLES[bundleKey] && BUNDLES[bundleKey][raw[1]]) {
      tokens.push(...BUNDLES[bundleKey][raw[1]]);
      return;
    }
    if (!w.quoted && BUNDLE_PROGRAMS.has(prog) && /^-[A-Za-z]{2,5}$/.test(raw)) { // rm -rf == rm -r -f
      raw.slice(1).split('').forEach((ch) => tokens.push(aliasFlag(prog, `-${ch}`)));
      return;
    }
    if (w.quoted && /\s/.test(raw) && idx > 0 && REMOTE_RUN_WORDS.has(rest[idx - 1].text) && !rest[idx - 1].quoted) {
      words(raw).forEach((x, j) => { const v = value(x, j === 0); if (v) tokens.push(v); });
      return;
    }
    let t = value(w, idx < 2);
    if (!w.quoted && /^-[A-Za-z]$/.test(t)) t = genericShortAlias(prog, t, rest[idx + 1]);
    if (!t || NOISE_FLAGS.has(t) || /^\d*>[>&]?\S*$/.test(t)) return; // redirections (2>&1, >/dev/null) are not part of the action
    if (t.startsWith('-') && t.includes('=')) { // --app=x and -var=a=b: flag, then value
      const at = t.indexOf('=');
      const flag = t.slice(0, at);
      const v = cleanValue(t.slice(at + 1), false);
      if (HARMLESS_FLAGS.has(flag) && /^(?:false|0|no)$/i.test(v)) return; // --dry-run=false really runs
      tokens.push(aliasFlag(prog, flag), v);
      return;
    }
    t = aliasFlag(prog, t);
    tokens.push(VERB_ALIASES[t] || t);
  });
  return finish(tokens, env, state, joinedCwd, prog);
}

// Another spelling of the same effect, as one more family.
const EFFECT_RULES = [
  { // gh api -X DELETE repos/o/r/releases/<id>  ==  gh release delete
    test: (t) => t[0] === 'gh' && t[1] === 'api' && t.includes('-X') && t.some((x) => x.toLowerCase() === 'delete') && t.some((x) => /\/releases\/\d+/.test(x)),
    make: () => ({ prog: 'gh', tokens: ['gh', 'release', 'delete'] }),
  },
  { // git push <remote> :<ref> and git push <remote> --delete <ref>  ==  git branch --delete --force <ref>
    test: (t) => t[0] === 'git' && t[1] === 'push' && (t.some((x) => /^:[^:]+/.test(x)) || t.includes('--delete')),
    make: (t) => {
      const refs = t.filter((x) => /^:[^:]+/.test(x)).map((x) => x.slice(1));
      const i = t.indexOf('--delete');
      if (i >= 0 && t[i + 1]) refs.push(t[i + 1]);
      return { prog: 'git', tokens: ['git', 'branch', '--delete', '--force', ...refs] };
    },
  },
];

// `node scripts/migrate.js --force` runs the `migrate` the person thumbs-downed as `migrate --force`: one more family
// named after the script file. Only for candidates (familyOf): a learned `node scripts/migrate.js` still needs that file.
function scriptFamily(f) {
  const t = f.tokens;
  let file = '';
  let skip = 1;
  if (SCRIPT_RUNNERS.has(t[0])) {
    let i = 1;
    if ((t[0] === 'deno' || t[0] === 'bun') && t[1] === 'run') i = 2;
    if ((t[0] === 'python' || t[0] === 'python3') && t[1] === '-m' && /^[\w.]+$/.test(t[2] || '')) {
      file = `${t[2].split('.').pop()}.py`;
      skip = 3;
    } else {
      file = t[i] || '';
      skip = i + 1;
    }
  } else if (t[0].includes('/')) {
    file = t[0];
  }
  const m = SCRIPT_FILE.exec(file);
  if (!m) return null;
  const name = m[1].toLowerCase();
  const lead = t.slice(0, skip);
  const leadPairs = new Set(lead.map((x, i) => `pair:${x} ${t[i + 1]}`));
  const rest = t.slice(skip).filter((x) => !leadPairs.has(x));
  return { prog: name, tokens: [name, ...rest] };
}

function expandShell(segments) {
  const out = [];
  for (const seg of segments) {
    const ws = words(seg);
    if (ws.length >= 3 && SHELLS.has(ws[0].text) && /^-[a-z]*c$/.test(ws[1].text)) out.push(...expandShell(splitSegments(ws[2].text)));
    else out.push(seg);
  }
  return out;
}

/** Segment families of a command, in order: [{ prog, tokens }]. Another spelling of an effect adds a family. */
function familyOf(command) {
  const state = { cwd: '' };
  const base = expandShell(splitSegments(command)).map((s) => segmentTokens(s, state)).filter((f) => f && f.tokens.length > 0);
  const extra = [];
  for (const f of base) {
    for (const rule of EFFECT_RULES) if (rule.test(f.tokens)) extra.push(rule.make(f.tokens));
    const script = scriptFamily(f);
    if (script) extra.push(script);
  }
  return [...base, ...extra];
}

/**
 * The tokens a gate stores for a learned command, or null. Only a command with exactly one real step is
 * generalised: for `a && b` we cannot know which half was the mistake, so it stays exact-text only.
 */
function learnedFamily(command) {
  const state = { cwd: '' };
  const steps = expandShell(splitSegments(command)).map((s) => segmentTokens(s, state)).filter(Boolean);
  if (steps.length !== 1 || steps[0].tokens.length < MIN_TOKENS || ORDERED_PROGRAMS.has(steps[0].prog)) return null;
  return steps[0].tokens;
}

/** True when some segment of `command` runs the same program, holds every learned token and has no dry-run flag. */
function familyCovers(family, command) {
  if (!Array.isArray(family) || family.length < MIN_TOKENS) return false;
  const want = family.map(String);
  return familyOf(command).some((f) => f.tokens[0] === want[0]
    && want.every((t) => f.tokens.includes(t) || pairPartsPresent(t, f.tokens, f.tokens[0]))
    && !hasStopFlag(f, want));
}

const REORDERABLE_FLAGS = new Set([...BOOLEAN_FLAGS, '--yes', '--verbose']);
// Flags that take no value only for some programs: --write is boolean for prettier, but node scripts/rule-sprawl.js
// --write report.json takes a path, so report.json --write writes nothing (review of #6451).
const PROGRAM_BOOLEAN_FLAGS = { prettier: new Set(['--write']), eslint: new Set(['--fix']) };
// A learned "--write ." pair also matches the same flag and value in another order (prettier . --write) (#6342).
function pairPartsPresent(token, tokens, prog) {
  if (!token.startsWith('pair:')) return false;
  const body = token.slice(5);
  const i = body.indexOf(' ');
  if (i <= 0) return false;
  const flag = body.slice(0, i);
  const value = body.slice(i + 1);
  // Only flags known to take no value: node --require ./x.js app.js is not node ./x.js app.js --require (review of #6438).
  if (!REORDERABLE_FLAGS.has(flag) && !(PROGRAM_BOOLEAN_FLAGS[prog] && PROGRAM_BOOLEAN_FLAGS[prog].has(flag))) return false;
  if (!tokens.includes(flag) || !tokens.includes(value)) return false;
  // Only when neither is paired with something else: --env staging --source prod is not --env prod.
  return !tokens.some((t) => t.startsWith('pair:') && (t.startsWith('pair:' + flag + ' ') || t.endsWith(' ' + value)));
}

// The family carries a flag that stops it from doing the learned thing, one the learned command did not have.
function hasStopFlag(f, want) {
  return f.tokens.some((t) => HARMLESS_FLAGS.has(t) && !want.includes(t));
}

module.exports = { familyOf, learnedFamily, familyCovers, TOKENIZER_VERSION };
