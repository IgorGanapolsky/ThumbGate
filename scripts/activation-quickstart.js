'use strict';

// ---------------------------------------------------------------------------
// Activation: guided first prevention rule + a live demonstrated block.
//
// ~98.5% of `init` users never promote their first rule, so they never see
// "ThumbGate just blocked a repeat mistake" — the aha moment that drives
// activation (and, downstream, conversion). `quickstart` walks a new user
// through capturing one real example, promoting it to a block rule, and then
// firing that rule against the exact action so they watch it get blocked.
//
// SAFETY: this is additive and lives in its own module. `init` is untouched.
// The interactive flow ONLY runs in a real TTY. Non-interactive / piped / CI
// invocations print a one-line hint and exit 0 without prompting or hanging.
// ---------------------------------------------------------------------------

const path = require('node:path');

const PKG_ROOT = path.join(__dirname, '..');
const PRO_URL = 'https://thumbgate.ai';

// Turn a free-text mistake description into a safe, literal gate pattern. We
// escape regex metacharacters so arbitrary user input can never produce an
// invalid or runaway regex inside the gates engine.
function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function pkgVersion() {
  try {
    return require(path.join(PKG_ROOT, 'package.json')).version;
  } catch {
    // Version is cosmetic in the banner; fall back if package.json is unreadable.
    return '0.0.0';
  }
}

// Core, dependency-injected activation flow so it is testable without a real
// TTY. Callers provide ask() (returns a Promise<string>), out() (line writer),
// and isTTY. Returns a structured result describing what was promoted/blocked.
//
// Optional injectables (deps) keep the test hermetic and let the CLI pass the
// real modules:
//   deps.forcePromote(pattern, action) -> { gateId, totalGates }
//   deps.runGate(input) -> Promise<rawJsonString>
//   deps.captureFeedback(params)
//   deps.trackEvent(name, props)


// Demonstrates one block on a starter example inside a temp feedback dir. Writes nothing to the
// project, and records no first-block activation (a demo is not a real agent action).
async function runNonInteractiveDemo(deps, out) {
  const fs = require('node:fs');
  const os = require('node:os');
  const mistake = 'rm -rf node_modules';
  const forcePromote = deps.forcePromote
    || require(path.join(PKG_ROOT, 'scripts', 'auto-promote-gates')).forcePromote;
  const runGate = deps.runGate
    || ((input) => require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).runAsync(input));
  const KEYS = ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_SANDBOX_EVAL', 'THUMBGATE_NO_UPSELL'];
  const prior = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  let tmp = null;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-demo-'));
    process.env.THUMBGATE_FEEDBACK_DIR = tmp;
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    // Sandbox mode skips gate stats and first-block activation reporting; no-upsell keeps the
    // seven-day upsell cooldown untouched. A demo must leave no real state behind.
    process.env.THUMBGATE_SANDBOX_EVAL = '1';
    process.env.THUMBGATE_NO_UPSELL = '1';
    forcePromote(escapeRegex(mistake), 'block');
    const verdict = JSON.parse(await runGate({ tool_name: 'Bash', tool_input: { command: mistake } }));
    const decision = verdict?.decision || verdict?.hookSpecificOutput?.permissionDecision;
    const blocked = decision === 'block' || decision === 'deny';
    out('');
    out(blocked ? `Demo: ThumbGate blocked "${mistake}" (temporary rule, nothing saved to this project).`
      : `Demo: ThumbGate flagged "${mistake}" (temporary rule, nothing saved to this project).`);
    out('To make your own rule: npx thumbgate quickstart in a terminal, or thumbs-down a mistake in your agent.');
    return { blocked };
  } catch {
    return { blocked: false };
  } finally {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } }
  }
}

async function runActivationFlow({ ask, out, isTTY, deps = {} }) {
  // Hard safety gate: never prompt or hang in non-interactive contexts.
  if (!isTTY) {
    out('thumbgate quickstart is an interactive walkthrough — run it in a terminal.');
    out('Non-interactive setup: npx thumbgate init   (or: npx thumbgate quick-start)');
    // A coding agent usually runs this with no terminal, so show the block anyway: a throwaway
    // demo in a temp dir that never touches this project's rules and is not counted as activation.
    const demo = await runNonInteractiveDemo(deps, out);
    return { interactive: false, promoted: false, blocked: demo.blocked, demo: true };
  }

  const forcePromote = deps.forcePromote
    || require(path.join(PKG_ROOT, 'scripts', 'auto-promote-gates')).forcePromote;
  const runGate = deps.runGate
    || ((input) => require(path.join(PKG_ROOT, 'scripts', 'gates-engine')).runAsync(input));
  let captureFeedback = deps.captureFeedback;
  if (captureFeedback === undefined) {
    try {
      ({ captureFeedback } = require(path.join(PKG_ROOT, 'scripts', 'feedback-loop')));
    } catch {
      // Feedback capture is a nice-to-have here; the rule + block is the aha.
      captureFeedback = null;
    }
  }
  const trackEvent = deps.trackEvent || (() => {});
  out('');
  out(`thumbgate quickstart v${pkgVersion()}`);
  out('');
  out("Let's set up your first prevention rule and watch it block a repeat mistake.");
  out('');
  out('Think of one thing an AI agent did that you never want it to do again.');
  out('Examples: "git push --force to main", "rm -rf node_modules", "edit .env directly".');
  out('');

  let mistake = String(await ask('The mistake to block: ') || '').trim();
  const usedStarterExample = !mistake;
  if (!mistake) {
    mistake = 'git push --force to main';
    out(`(using a starter example: ${mistake})`);
  }

  // 1. Capture it as a real thumbs-down example (best-effort).
  if (typeof captureFeedback === 'function') {
    try {
      captureFeedback({
        signal: 'down',
        context: mistake,
        whatWentWrong: mistake,
        whatToChange: `Block this action: ${mistake}`,
        tags: 'quickstart,activation,first-rule',
        gateAction: 'block',
        ...require('./feedback-actor').originFor(usedStarterExample ? 'quickstart-example' : 'quickstart-typed'),
      });
    } catch {
      // Capture failure should not abort the activation aha.
    }
  }

  // 2. Promote it into a hard block rule using the existing primitive.
  const pattern = escapeRegex(mistake);
  const promotion = forcePromote(pattern, 'block');
  out('');
  out(`  Rule promoted: ${promotion.gateId} [block]`);
  out(`  Active rules now: ${promotion.totalGates}`);

  // 3. Demonstrate the block. Force strict enforcement for the demo so the
  //    user's brand-new rule hard-blocks (default posture is warn-by-default).
  //    We restore the prior value so we never mutate the user's environment.
  const priorStrict = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  const priorDemo = process.env.THUMBGATE_DEMO;
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  process.env.THUMBGATE_DEMO = '1'; // the walkthrough is not a real hook call (no hook_verified stage)
  let verdict;
  try {
    const demoInput = { tool_name: 'Bash', tool_input: { command: mistake } };
    const raw = await runGate(demoInput);
    verdict = JSON.parse(raw);
  } finally {
    if (priorDemo === undefined) delete process.env.THUMBGATE_DEMO; else process.env.THUMBGATE_DEMO = priorDemo;
    if (priorStrict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    else process.env.THUMBGATE_STRICT_ENFORCEMENT = priorStrict;
  }

  const decision = verdict?.decision
    || verdict?.hookSpecificOutput?.permissionDecision;
  const blocked = decision === 'block' || decision === 'deny';

  // Say what the saved rule really does: its stored action, and the runtime posture from the product facts.
  let savedMode = 'warn';
  try {
    const gate = (require(path.join(PKG_ROOT, 'scripts', 'auto-promote-gates')).loadAutoGates().gates || [])
      .find((g) => g.id === promotion.gateId);
    if (gate && gate.action) savedMode = gate.action;
  } catch { /* fall back to the warn wording */ }
  const { savedModeLines, freeRuleCap, PRO_RULES_CLAIM } = require(path.join(PKG_ROOT, 'scripts', 'claims'));

  out('');
  out(blocked ? '  | In this demo run ThumbGate denied it.' : '  | In this demo run ThumbGate flagged it.');
  out(`  | Action attempted: ${mistake}`);
  out('  | The demo ran with strict mode on. Your agent runs without it unless you set it.');
  for (const line of savedModeLines(savedMode)) out(`  | ${line}`);

  // 4. The Pro line is about the cap you will hit, not about features that are not shipped.
  out('');
  out(`  Free keeps ${freeRuleCap()} learned rules active. Pro: ${PRO_RULES_CLAIM.toLowerCase()}. ${PRO_URL}/pricing`);
  out('');

  try { trackEvent('demo_done', { command: 'quickstart', blocked, demo: true }); } catch { /* telemetry best-effort */ }
  // The walkthrough runs with strict mode forced on, so it is a demo and never a first block (see demo_done).

  return {
    interactive: true,
    promoted: true,
    blocked,
    gateId: promotion.gateId,
    pattern,
    mistake,
    verdict,
  };
}

// CLI entrypoint: wires runActivationFlow to a real readline prompt + stdout.
function quickstart() {
  const isTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const out = (line = '') => console.log(line);

  const trackEvent = (() => {
    try { return require(path.join(PKG_ROOT, 'scripts', 'cli-telemetry')).trackEvent; } catch { return () => {}; }
  })();

  if (!isTTY) {
    // Mirror the non-interactive branch without opening readline (which would
    // otherwise keep the process alive waiting for input that never comes).
    return runActivationFlow({ ask: async () => '', out, isTTY: false, deps: { trackEvent } });
  }

  const readline = require('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  return runActivationFlow({ ask, out, isTTY: true, deps: { trackEvent } })
    .catch((err) => {
      console.error(`quickstart error: ${err?.message ?? err}`);
      process.exitCode = 1;
    })
    .finally(() => rl.close());
}

// ---------------------------------------------------------------------------
// Day-1 feedback at the end of `thumbgate init`.
//
// Most installs stop at init's passive "NEXT" box and never watch a block or give a first
// thumbs up/down. On a real interactive terminal, init now ends by showing one live demo
// block (the same throwaway temp-dir demo `quickstart` uses off a terminal: nothing is
// written to the project and it is never counted as a real first block) and asking for the
// person's first thumbs up/down on it. The answer is saved to the project's feedback log.
//
// Everything else (pipes, CI, --json, --quiet, --no-demo, --wire-hooks, --dry-run, --help)
// prints nothing extra and stays exactly as fast as before.
// ---------------------------------------------------------------------------

const readline = require('node:readline');
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'TRAVIS', 'CIRCLECI', 'JENKINS_URL', 'GITLAB_CI', 'CODEBUILD_BUILD_ID', 'BUILDKITE'];
const PROMPT_TIMEOUT_MS = 30 * 1000;
const DEMO_COMMAND = 'rm -rf node_modules';
const STATE_FILE = 'init-day1-feedback.json';

function flagOn(value) {
  return value === true || value === 'true' || value === '1' || value === '';
}

// Returns null when the Day-1 demo may run, otherwise the reason it is skipped.
function day1SkipReason({ args = {}, env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  if (args.help || args.h) return 'help';
  if (args['dry-run']) return 'dry_run';
  if (args['wire-hooks']) return 'wire_hooks';
  if (flagOn(args['no-demo']) || env.THUMBGATE_NO_DEMO === '1') return 'no_demo';
  if (flagOn(args.json)) return 'json';
  if (flagOn(args.quiet) || flagOn(args.q)) return 'quiet';
  if (CI_VARS.some((name) => env[name])) return 'ci';
  if (!stdin || !stdin.isTTY || !stdout || !stdout.isTTY) return 'not_tty';
  return null;
}

// Map a typed answer to 'up', 'down' or null (skip / anything else).
function parseThumb(answer) {
  const text = String(answer || '').trim().toLowerCase().replace(/[\uFE0E\uFE0F]/g, '');
  if (!text) return null;
  if (['u', 'up', '+', '👍', 'thumbsup', 'thumbs up', 'thumbs-up'].includes(text)) return 'up';
  if (['d', 'down', '-', '👎', 'thumbsdown', 'thumbs down', 'thumbs-down'].includes(text)) return 'down';
  return null;
}

function statePath(env = process.env) {
  try {
    const dir = require(path.join(PKG_ROOT, 'scripts', 'feedback-paths')).getThumbgateFeedbackDir({ env });
    return path.join(dir, STATE_FILE);
  } catch {
    return null;
  }
}

function alreadyAnswered(env = process.env) {
  const fs = require('node:fs');
  const file = statePath(env);
  try { return Boolean(file && fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).answered); } catch { return false; }
}

function markAnswered(signal, env = process.env) {
  const fs = require('node:fs');
  const file = statePath(env);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ answered: true, signal, at: new Date().toISOString() }) + '\n');
  } catch { /* best-effort */ }
}

function promptThumb({ stdin, stdout, timeoutMs = PROMPT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rl.close();
      try { if (typeof stdin.pause === 'function') stdin.pause(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    rl.on('close', () => finish(''));
    rl.question('  Your first feedback on that block:  [u] 👍 useful   [d] 👎 not useful   (Enter skips) ', (answer) => finish(answer));
  });
}

function defaultRecordFeedback(signal, deps = {}) {
  const captureFeedback = deps.captureFeedback || require(path.join(PKG_ROOT, 'scripts', 'feedback-loop')).captureFeedback;
  return captureFeedback({
    signal,
    context: `Day-1 init demo: ThumbGate blocked "${DEMO_COMMAND}"`,
    ...(signal === 'down'
      ? { whatWentWrong: 'The Day-1 demo block was not useful', whatToChange: 'Improve the first-run demo block' }
      : {}),
    tags: 'init,day1,activation,demo-feedback',
    ...require('./feedback-actor').originFor('init-demo-prompt'),
  });
}

/**
 * Show the demo block and ask for the first thumbs up/down. Resolves to a structured result.
 * All side effects are injectable so tests stay off real terminals, stores and the network.
 */
async function maybeRunInitDay1Feedback({
  args = {},
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  prompt = promptThumb,
  runDemo,
  recordFeedback,
  trackEvent,
  deps = {},
} = {}) {
  const reason = day1SkipReason({ args, env, stdin, stdout });
  if (reason) return { ran: false, reason };
  if (alreadyAnswered(env)) return { ran: false, reason: 'already_answered' };

  const out = (line = '') => stdout.write(line + '\n');
  const track = trackEvent || (() => {
    try { return require(path.join(PKG_ROOT, 'scripts', 'cli-telemetry')).trackEvent; } catch { return () => {}; }
  })();

  out('');
  out('  Day-1 demo (about 10 seconds): watch ThumbGate block a mistake before your agent repeats it.');
  let blocked = false;
  try {
    const demo = runDemo || ((o) => runNonInteractiveDemo(deps, o));
    const result = await demo(out);
    blocked = Boolean(result && result.blocked);
  } catch { /* the prompt still runs if the demo could not */ }

  const signal = parseThumb(await prompt({ stdin, stdout }));
  if (!signal) {
    out('  Skipped. Give feedback any time: npx thumbgate capture --feedback=down --context="what failed"');
    out('');
    return { ran: true, blocked, signal: null, recorded: false };
  }

  let recorded = false;
  try {
    const result = await (recordFeedback || ((s) => defaultRecordFeedback(s, deps)))(signal);
    recorded = !result || result.accepted !== false;
  } catch { recorded = false; }
  if (recorded) markAnswered(signal, env);
  try { track('cli_init_day1_feedback', { command: 'init', signal, blocked, recorded, demo: true }); } catch { /* best-effort */ }

  out(recorded
    ? `  Saved your ${signal === 'up' ? '👍' : '👎'} to .thumbgate/feedback-log.jsonl. Thank you.`
    : '  Could not save that feedback locally; your setup is still complete.');
  out('  Next: npx thumbgate quickstart turns one of your own mistakes into a rule.');
  out('');
  return { ran: true, blocked, signal, recorded };
}

module.exports = { runActivationFlow, quickstart, escapeRegex, runNonInteractiveDemo, day1SkipReason, parseThumb, promptThumb, maybeRunInitDay1Feedback, PROMPT_TIMEOUT_MS, STATE_FILE };

