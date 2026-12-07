'use strict';

/**
 * Freehand `pre_bash` hook adapter.
 *
 * Freehand (github.com/microsoft/FreeHand, MIT, PyPI `freehand-ai`; not affiliated with ThumbGate) gives the model one
 * `bash` tool, no sandbox and no approval prompt. Its one control point is a user-configured hook in
 * `~/.freehand/config.json` (or `$FREEHAND_HOME/config.json`): `hooks.pre_bash`. Contract, read from
 * freehand-ai 0.1.3 `freehand/hooks.py`: the hook command gets one JSON line on stdin,
 * `{"event":"pre_bash","session":"<id>","cwd":"<dir>","command":"<text>"}`; any non-zero exit blocks the command and
 * its stderr (else stdout, first 1000 characters) goes to the model as the reason; a timeout or a hook that cannot
 * start also blocks the command.
 *
 * ThumbGate's gate engine speaks Claude Code PreToolUse JSON, so this maps the payload to a `Bash` call, runs the
 * same engine as every other host adapter and maps the verdict to an exit code. Only a deny exits 2. Warnings print
 * on stderr and exit 0 (Freehand drops stderr on success, so a warning is silent there, as in the Pax adapter), so
 * the default "catastrophic and secrets block, everything else warns" policy is unchanged. If the gate itself
 * cannot decide, it exits 2: it fails closed, like the Pax and Cursor gates.
 */

const fs = require('fs');
const path = require('path');

const PKG_ROOT = path.resolve(__dirname, '..');

const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;
const OBSERVATIONAL_EVENTS = new Set(['on_session_start', 'post_bash', 'post_turn']);

// Freehand kills a hook at `timeout_s` (60 s as `init` writes it) and blocks the command; `subprocess.run(shell=True)`
// kills only the shell, so a node child could be left behind. The adapter answers first, with its own deadline.
const DEFAULT_BUDGET_MS = 40000;
function budgetMs(env = process.env) {
  const n = Number(env.THUMBGATE_FREEHAND_GATE_BUDGET_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUDGET_MS;
  return Math.min(55000, Math.max(1000, Math.round(n)));
}

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

// ---------------------------------------------------------------------------
// Self-protection for the hook registration. Freehand's hooks are user-only config, and the model's bash runs as the
// person, so one shell write to config.json would switch ThumbGate off for every later session (Freehand also reads
// a config it cannot parse as "no hooks", so a corrupting write has the same effect). This is a best-effort guard
// against ordinary shell edits of that one file, not a sandbox: an interpreter, a glob or a symlink swap can still
// get around it, and the adapter cannot notice a config that no longer names it, because it would not be run.
// Only config.json (and its config.lock) and the hook home itself are protected; sessions, snapshots, skills and the
// rest of the hook home stay free to change.
// ---------------------------------------------------------------------------

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Spellings of the hook home: `~/.freehand`, `$HOME/.freehand` or any absolute path ending in `/.freehand` (a bare
// relative `.freehand` is a project's own skills folder, not the hook home), `$FREEHAND_HOME`, `${FREEHAND_HOME}`, and
// the resolved path of a custom home (the hook inherits Freehand's environment, so it sees the real value).
function homeAlternatives(env = process.env) {
  const parts = ['(?:~|\\$HOME|\\$\\{HOME\\}|/[^\\s\'";|&)<>]*)/\\.freehand', 'FREEHAND_HOME\\}?'];
  const custom = str(env.FREEHAND_HOME).replace(/\/+$/, '');
  if (custom) parts.push(escapeRe(custom));
  return parts.join('|');
}

function buildPatterns(env = process.env) {
  const home = homeAlternatives(env);
  const end = '(?=$|[\\s\'";|&)<>])';
  return {
    // `<home>/config.json` or `<home>/config.lock`
    config: new RegExp(`(?:${home})/+config\\.(?:json|lock)${end}`),
    // the hook home itself: `<home>`, `<home>/`, `<home>/*`
    dir: new RegExp(`(?:${home})(?:/+\\*?)?${end}`),
    // `config.json` with no folder, meaningful only after a `cd` into the hook home
    bare: new RegExp(`(?:^|[\\s'">=]|\\./)config\\.(?:json|lock)${end}`),
  };
}

const WHOLE_ARGS_VERBS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'truncate', 'mv']);
const WRITE_TARGET_VERBS = new Set(['tee', 'sponge']); // every file argument is written
const LAST_ARG_VERBS = new Set(['cp', 'ln', 'install']);
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'time', 'nohup', 'nice', 'ionice', 'xargs', 'command', 'builtin', 'exec', 'then', 'do', 'else', '!', 'timeout', 'stdbuf']);
const SELF_PROTECT_REASON = 'ThumbGate [GATE:self-protect-freehand-hooks]: this would change or remove the Freehand '
  + 'config.json that holds the ThumbGate pre_bash hook, which would turn the gate off. Leave the config as it is and '
  + 'carry on with the task without it. If the person wants a settings change, tell them what to edit.';

// Reduce one command segment to [verb, ...args]: drop grouping characters, a leading backslash, VAR=value prefixes and
// wrapper verbs with their options (`env`, `time`, `nohup`, `xargs`, `sudo -u x`, ...).
function verbAndArgs(segment) {
  const words = segment.replace(/^[\s({]+/, '').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length) {
    const w = words[i].replace(/^\\/, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) {
      i += 1;
      while (i < words.length && /^-/.test(words[i])) {
        // Options that take a value: `sudo -u user`, `nice -n 5`, `timeout -s KILL`.
        i += (/^-[ughpCDRTnsk]$/.test(words[i]) && (w === 'sudo' || w === 'doas' || w === 'nice' || w === 'ionice' || w === 'timeout')) ? 2 : 1;
      }
      if (w === 'timeout' && /^[0-9.]+[smhd]?$/.test(words[i] || '')) i += 1;
      continue;
    }
    break;
  }
  const verb = (words[i] || '').replace(/^\\/, '').replace(/^.*\//, '');
  return [verb, ...words.slice(i + 1)];
}

function segmentMutatesConfig(segment, cdHome, patterns) {
  const refsConfig = (text) => patterns.config.test(text) || (cdHome && patterns.bare.test(text));
  const refsDir = (text) => patterns.dir.test(text);
  // A redirect aimed at the config: `>`, `>>`, `1>`, `2>`, `&>`, `>|` (the shell-level `>&2` forms are not redirects to a file).
  for (const m of segment.matchAll(/(?:^|[^<>])[0-9&]?>>?\|?\s*([^\s&>]\S*)/g)) {
    if (refsConfig(m[1])) return true;
  }
  const [verb, ...rest] = verbAndArgs(segment);
  if (WHOLE_ARGS_VERBS.has(verb)) return rest.some((w) => refsConfig(w) || refsDir(w));
  if (WRITE_TARGET_VERBS.has(verb)) return rest.some(refsConfig);
  if (verb === 'dd') return rest.some((w) => w.startsWith('of=') && refsConfig(w.slice(3)));
  if (LAST_ARG_VERBS.has(verb)) {
    const files = rest.filter((w) => !w.startsWith('-'));
    return refsConfig(files[files.length - 1] || '') || refsDir(files[files.length - 1] || '');
  }
  if (verb === 'chmod' && rest.some((w) => /^0*0{3}$|^a-r|^-r/.test(w))) return rest.some(refsConfig);
  if (verb === 'sed' && rest.some((w) => /^(-[a-zA-Z]*i|--in-place)/.test(w))) return rest.some(refsConfig);
  if (verb === 'perl' && rest.some((w) => /^-[a-zA-Z]*i/.test(w))) return rest.some(refsConfig);
  if (verb === 'find' && rest.some((w) => w === '-delete' || w === '-exec' || w === '-execdir')) return refsConfig(segment) || refsDir(rest[0] || '');
  return false;
}

// Text of a `bash -c '...'`, `sh -c "..."` or `zsh -c ...` argument, so a command wrapped in a shell is judged too.
function nestedShellCommands(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:ba|z|da|k)?sh\s+-[A-Za-z]*c[A-Za-z]*\s+(['"])([\s\S]*?)\1/g)) out.push(m[2]);
  return out;
}

function protectedByAnySegment(text, patterns, depth) {
  let cdHome = false;
  // Split at `;`, `&&`, `||`, `|`, a single `&` and newlines. Redirect spellings that contain `&` or `|` are rewritten first.
  // A quoted string with a space in it is an argument's text (`rg -F 'echo {} > ~/.freehand/config.json' README.md`), not
  // a path or an operator, so it is blanked before the split. Quoted shells are judged separately below, from the raw text.
  const unquoted = text.replace(/(['"])((?:(?!\1)[^\\]|\\.)*?)\1/g, (whole, _quote, body) => (/\s/.test(body) ? ' ' : whole));
  const flat = unquoted.replace(/[0-9]*>&[0-9-]*/g, ' ').replace(/&>>?/g, '>').replace(/>\|/g, '>');
  for (const segment of flat.split(/&&|\|\||[;&|\n]/)) {
    const [verb, target] = verbAndArgs(segment);
    if (verb === 'cd' || verb === 'pushd') cdHome = Boolean(target && patterns.dir.test(target));
    if (segmentMutatesConfig(segment, cdHome, patterns)) return true;
  }
  if (depth < 3) return nestedShellCommands(text).some((inner) => protectedByAnySegment(inner, patterns, depth + 1));
  return false;
}

/** Returns a deny reason when a bash command would change or remove the Freehand config, else null. */
function selfProtectReason(command, env = process.env) {
  const text = str(command);
  if (!text) return null;
  const custom = str(env.FREEHAND_HOME).replace(/\/+$/, '');
  // Cheap exit for the common case: nothing in the command names the hook home or a config file.
  if (!/(freehand|config\.(json|lock))/i.test(text) && !(custom && text.includes(custom))) return null;
  return protectedByAnySegment(text, buildPatterns(env), 0) ? SELF_PROTECT_REASON : null;
}

/** Freehand pre_bash stdin -> Claude PreToolUse input for gates-engine. */
function freehandPayloadToPreToolUse(payload = {}) {
  const cwd = str(payload.cwd) || process.cwd();
  return {
    tool_name: 'Bash',
    tool_input: { command: str(payload.command) },
    cwd,
    thumbgate_host: 'freehand',
    ...(payload.session ? { session_id: str(payload.session) } : {}),
  };
}

/** Claude PreToolUse verdict JSON -> {exitCode, stderr, decision}. */
function verdictToFreehand(verdictText) {
  let parsed = {};
  try { parsed = JSON.parse(verdictText || '{}'); } catch { parsed = {}; }
  const hso = parsed.hookSpecificOutput || {};
  const decision = hso.permissionDecision || parsed.decision || 'allow';
  if (decision === 'deny' || decision === 'block') {
    // Freehand keeps the first 1000 characters of the reason, so the start (where the gate id is) must survive.
    const reason = str(hso.permissionDecisionReason || parsed.reason || 'Blocked by a ThumbGate prevention rule.').trim().slice(0, 950);
    return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${reason}\n` };
  }
  const advisory = str(hso.additionalContext || hso.systemReminder).trim();
  return { exitCode: EXIT_ALLOW, decision: decision === 'warn' || advisory ? 'warn' : 'allow', stderr: advisory ? `${advisory}\n` : '' };
}

function failClosed(err) {
  const msg = err && err.message ? err.message : String(err || 'error');
  return {
    exitCode: EXIT_BLOCK,
    decision: 'deny',
    // The model reads this. `npx thumbgate doctor` would go through this same gate, so it is for the person's terminal.
    stderr: `ThumbGate could not check this command (${msg}), so it was blocked. Do not retry it in a loop: tell the person, who can run "npx thumbgate doctor" in a terminal.\n`,
  };
}

/** Run the gate for one Freehand hook payload (stdin text). Never throws. */
async function runFreehandGate(stdinText) {
  let payload;
  try {
    payload = str(stdinText).trim() ? JSON.parse(stdinText) : {};
  } catch (err) {
    return failClosed(new Error(`invalid hook JSON: ${err.message}`));
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return failClosed(new Error('hook input is not a JSON object'));
  }
  // Only pre_bash can block in Freehand. The three events Freehand documents as observational are a no-op here, so one
  // command can be listed under every event. Any other event name (Freehand is alpha and may rename one) is gated like
  // pre_bash when it carries a command, and a payload with no command at all fails closed rather than open.
  if (OBSERVATIONAL_EVENTS.has(payload.event)) return { exitCode: EXIT_ALLOW, decision: 'allow', stderr: '' };
  if (typeof payload.command !== 'string') return failClosed(new Error('hook payload has no command'));
  const started = Date.now();
  try {
    const guard = selfProtectReason(payload.command);
    if (guard) return { exitCode: EXIT_BLOCK, decision: 'deny', stderr: `${guard}\n` };
    const input = freehandPayloadToPreToolUse(payload);
    const { runAsync } = require(path.join(PKG_ROOT, 'scripts', 'gates-engine'));
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the check took longer than ${Math.round(budgetMs() / 1000)} s`)), budgetMs());
    });
    let verdict;
    try { verdict = await Promise.race([runAsync(input), deadline]); } finally { clearTimeout(timer); }
    const out = verdictToFreehand(verdict);
    try {
      // Same per-call timing log Claude Code's gate-check feeds, so `thumbgate scorecard` counts Freehand calls too.
      require(path.join(PKG_ROOT, 'scripts', 'proof-scorecard')).recordHookTiming({
        ms: Date.now() - started, tool: input.tool_name, decision: out.decision, session: input.session_id || null,
      });
    } catch { /* timing never changes the decision */ }
    return out;
  } catch (err) {
    return failClosed(err);
  }
}

async function main() {
  let stdinText = '';
  try { stdinText = fs.readFileSync(0, 'utf8'); } catch { stdinText = ''; }
  const out = await runFreehandGate(stdinText);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exit(out.exitCode);
}

module.exports = {
  EXIT_ALLOW,
  EXIT_BLOCK,
  freehandPayloadToPreToolUse,
  selfProtectReason,
  verdictToFreehand,
  runFreehandGate,
  OBSERVATIONAL_EVENTS,
  budgetMs,
};

if (require.main === module) {
  main();
}
