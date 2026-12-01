#!/usr/bin/env node
'use strict';

// Differential check for the gate-check hot path, after Anthropic's Rust migration of the
// Messages API (anthropic.com/research/migrating-api-to-rust): before a new execution path is
// trusted, replay the same inputs through the old and the new path and compare the outputs
// byte for byte. Mismatches are grouped by a fingerprint (step, tool, which field differs,
// first differing byte, both lengths) that holds no command or file text, so one bug shows
// up as one fingerprint however many calls it touched.
//
// Paths compared:
//   cold  `node bin/cli.js gate-check`, a fresh process per call (what hooks run today)
//   warm  one long-lived process evaluating every call (scripts/gate-check-warm.js)
// Each path gets its own fresh HOME and git project, and replays the corpus in order, so
// state that builds up across calls (warn budgets, session counters) is compared too.
//
//   daemon  `thumbgate gate-check` with THUMBGATE_GATE_DAEMON=1 (scripts/gate-daemon.js)
//
// Usage: node scripts/gate-verdict-diff.js [--against=warm|daemon] [--corpus=path] [--json]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const readline = require('node:readline');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const DEFAULT_CORPUS = path.join(ROOT, 'tests', 'fixtures', 'gate-verdict-corpus.json');
const SESSION_ID = 'gate-verdict-diff';

function makeSandbox(label) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tg-diff-${label}-`)));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: proj });
  fs.writeFileSync(path.join(proj, 'README.md'), '# sample\n');
  fs.writeFileSync(path.join(proj, 'app.js'), 'module.exports = 1;\n');
  return { base, home, proj };
}

function sandboxEnv(sandbox) {
  const env = { ...process.env, HOME: sandbox.home, USERPROFILE: sandbox.home, CLAUDE_PROJECT_DIR: sandbox.proj };
  // Anything that can move ThumbGate state outside the sandbox goes (gates-engine prefers these to HOME).
  for (const key of Object.keys(env)) {
    if (key.startsWith('THUMBGATE_') || key.startsWith('XDG_') || key === 'CODEX_SANDBOX') delete env[key];
  }
  env.THUMBGATE_NO_UPDATE_CHECK = '1';
  env.THUMBGATE_AUTO_UPDATE = '0';
  // Checked before XDG_STATE_HOME, CODEX_SANDBOX and HOME, so state never leaves the sandbox.
  env.THUMBGATE_STATE_DIR = path.join(sandbox.base, 'state');
  return env;
}

function expand(value, sandbox) {
  // Escaped for JSON, so a path with a backslash (Windows) or quote still parses.
  const escape = (text) => JSON.stringify(text).slice(1, -1);
  return JSON.parse(JSON.stringify(value).split('{{PROJ}}').join(escape(sandbox.proj)).split('{{HOME}}').join(escape(sandbox.home)));
}

function buildInput(entry, sandbox) {
  return {
    session_id: SESSION_ID,
    hook_event_name: 'PreToolUse',
    cwd: sandbox.proj,
    tool_name: entry.tool_name,
    tool_input: expand(entry.tool_input || {}, sandbox),
  };
}

// Sandbox paths differ between the two runs; everything else must match exactly.
// Gate reasons sometimes print a path without its leading slash, so both spellings are replaced.
function normalize(output, sandbox) {
  let text = String(output || '').trim();
  for (const [dir, token] of [[sandbox.proj, '{{PROJ}}'], [sandbox.home, '{{HOME}}']]) {
    text = text.split(dir).join(token).split(dir.replace(/^[/\\]+/, '')).join(token);
  }
  return text;
}

// A corpus entry with `op` changes learned state between calls (a thumbs-down turned into a
// check, then removed), so a warm process that kept stale state shows up as a mismatch.
function applyOp(entry, sandbox) {
  const target = expand(entry.path, sandbox);
  if (entry.op === 'write') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const content = typeof entry.content === 'string' ? entry.content : JSON.stringify(expand(entry.content, sandbox));
    fs.writeFileSync(target, content);
  } else if (entry.op === 'delete') {
    fs.rmSync(target, { force: true });
  }
  return null;
}

function runCold(corpus, sandbox, extraEnv = {}) {
  const env = { ...sandboxEnv(sandbox), ...extraEnv };
  return corpus.map((entry) => {
    if (entry.op) return applyOp(entry, sandbox);
    const result = spawnSync(process.execPath, [CLI, 'gate-check'], {
      cwd: sandbox.proj,
      env,
      input: JSON.stringify(buildInput(entry, sandbox)),
      encoding: 'utf8',
      timeout: 30000,
    });
    return normalize(result.stdout, sandbox);
  });
}

async function runWarm(corpus, sandbox) {
  const env = sandboxEnv(sandbox);
  const child = spawn(process.execPath, [__filename, '--warm-worker'], { cwd: os.tmpdir(), env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const outputs = [];
  // One request at a time, so a state change lands between the same two calls as in the cold run.
  for (const entry of corpus) {
    if (entry.op) { outputs.push(applyOp(entry, sandbox)); continue; }
    child.stdin.write(JSON.stringify({ input: buildInput(entry, sandbox), env, cwd: sandbox.proj }) + '\n');
    const { value } = await replies.next();
    outputs.push(normalize(JSON.parse(value).output, sandbox));
  }
  child.stdin.end();
  return outputs;
}

// The opt-in daemon path end to end: real `thumbgate gate-check` processes with
// THUMBGATE_GATE_DAEMON=1, answered by scripts/gate-daemon.js.
async function runDaemon(corpus, sandbox) {
  const extraEnv = { THUMBGATE_GATE_DAEMON: '1', THUMBGATE_RUN_DIR: path.join(sandbox.base, 'run') };
  const env = { ...sandboxEnv(sandbox), ...extraEnv };
  const { startDaemon, waitForDaemon, stopDaemon } = require('./gate-daemon-client');
  startDaemon(env);
  if (!(await waitForDaemon(env))) throw new Error('gate daemon did not start');
  const outputs = runCold(corpus, sandbox, extraEnv);
  const stats = await stopDaemon(env);
  outputs.daemonServed = stats ? stats.served : 0;
  return outputs;
}

async function warmWorker() {
  const { evaluateInContext } = require('./gate-check-warm');
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let output;
    try {
      output = await evaluateInContext(JSON.parse(line));
    } catch (err) {
      output = `ERROR ${err && err.message}`;
    }
    process.stdout.write(JSON.stringify({ output }) + '\n');
  }
}

function decisionOf(output) {
  try {
    const parsed = JSON.parse(output);
    const hso = parsed.hookSpecificOutput || {};
    return hso.permissionDecision || parsed.decision || 'allow';
  } catch {
    return 'unparsed';
  }
}

function fingerprint(step, tool, a, b) {
  let offset = 0;
  while (offset < a.length && offset < b.length && a[offset] === b[offset]) offset += 1;
  const decisionA = decisionOf(a);
  const decisionB = decisionOf(b);
  return {
    step,
    tool,
    field: decisionA === decisionB ? 'context' : 'decision',
    decisions: decisionA === decisionB ? decisionA : `${decisionA}->${decisionB}`,
    firstDiffByte: offset,
    lengths: [a.length, b.length],
  };
}

function compare(corpus, outputsA, outputsB) {
  const mismatches = [];
  corpus.forEach((entry, step) => {
    if (entry.op) return;
    const a = outputsA[step];
    const b = outputsB[step];
    if (a !== b) mismatches.push(fingerprint(step, entry.tool_name, a || '', b || ''));
  });
  const groups = {};
  for (const m of mismatches) {
    const key = `${m.field}:${m.tool}:${m.decisions}:byte${m.firstDiffByte}`;
    groups[key] = (groups[key] || 0) + 1;
  }
  const total = corpus.filter((entry) => !entry.op).length;
  return {
    total,
    matched: total - mismatches.length,
    matchRate: total ? (total - mismatches.length) / total : 1,
    decisionMismatches: mismatches.filter((m) => m.field === 'decision').length,
    mismatches,
    fingerprints: groups,
  };
}

function loadCorpus(file = DEFAULT_CORPUS) {
  const corpus = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(corpus) ? corpus : corpus.calls;
}

async function runDiff({ corpusPath = DEFAULT_CORPUS, against = 'warm' } = {}) {
  const corpus = loadCorpus(corpusPath);
  const coldBox = makeSandbox('cold');
  const warmBox = makeSandbox(against);
  try {
    const cold = runCold(corpus, coldBox);
    const warm = against === 'daemon' ? await runDaemon(corpus, warmBox) : await runWarm(corpus, warmBox);
    return {
      against,
      ...compare(corpus, cold, warm),
      decisions: cold.filter((o) => o !== null).map(decisionOf),
      ...(against === 'daemon' ? { daemonServed: warm.daemonServed } : {}),
    };
  } finally {
    for (const box of [coldBox, warmBox]) fs.rmSync(box.base, { recursive: true, force: true });
  }
}

async function main(argv) {
  if (argv.includes('--warm-worker')) return warmWorker();
  const corpusArg = argv.find((a) => a.startsWith('--corpus='));
  const againstArg = argv.find((a) => a.startsWith('--against='));
  const report = await runDiff({
    corpusPath: corpusArg ? path.resolve(corpusArg.slice(9)) : DEFAULT_CORPUS,
    against: againstArg ? againstArg.slice(10) : 'warm',
  });
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(`gate verdicts, cold vs ${report.against}${report.daemonServed !== undefined ? ` (daemon answered ${report.daemonServed})` : ''}: ${report.matched}/${report.total} identical (${(report.matchRate * 100).toFixed(1)}%), ${report.decisionMismatches} decision mismatches`);
    for (const [key, count] of Object.entries(report.fingerprints)) console.log(`  ${count}x ${key}`);
  }
  process.exitCode = report.matched === report.total ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(2);
  });
}

module.exports = { runDiff, compare, fingerprint, normalize, decisionOf, loadCorpus, makeSandbox, sandboxEnv, buildInput };
