'use strict';

/**
 * `thumbgate linear` — open a Linear issue in your coding agent with ThumbGate's lessons.
 *
 * Linear's "Work on issue" menu can run a local command ("Custom script",
 * Settings > Code & reviews > Configure coding tools). Linear reads that command
 * from ~/.linear/coding-tools.json and passes the issue as LINEAR_* variables
 * (https://linear.app/docs/open-issues-with-custom-scripts).
 *
 *   thumbgate linear install   writes the openIssue entry (never overwrites another one without --force)
 *   thumbgate linear open      what Linear runs: finds lessons that match the issue, puts them in
 *                              front of Linear's prompt, and starts the agent (claude by default)
 *
 * The lessons are context only. Blocking still comes from the ThumbGate hooks in the agent.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINEAR_ENV = ['LINEAR_PROMPT', 'LINEAR_ISSUE_IDENTIFIER', 'LINEAR_ISSUE_BRANCH_NAME', 'LINEAR_WORK_DIR', 'LINEAR_PROJECT_NAME'];
const DEFAULT_AGENT = 'claude';
const MAX_LESSONS = 5;

function configPath(home = os.homedir()) {
  return path.join(home, '.linear', 'coding-tools.json');
}

function onPath(name, envPath = process.env.PATH || '') {
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

// Prefer a thumbgate on PATH; an npx cache path can disappear, so fall back to node + this package's CLI.
function resolveCommand({ envPath, cliPath = path.join(__dirname, '..', 'bin', 'cli.js'), nodePath = process.execPath } = {}) {
  const bin = onPath('thumbgate', envPath);
  if (bin) return { path: bin, args: ['linear', 'open'], ephemeral: false };
  return { path: nodePath, args: [cliPath, 'linear', 'open'], ephemeral: /[\\/]_npx[\\/]/.test(cliPath) };
}

function buildEntry(command) {
  return { path: command.path, args: command.args, env: LINEAR_ENV.slice() };
}

function isOurs(entry) {
  return Boolean(entry) && Array.isArray(entry.args) && entry.args.join(' ').endsWith('linear open');
}

function install({ home, force = false, command = resolveCommand() } = {}) {
  const file = configPath(home);
  let config = {};
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (err) {
      return { ok: false, file, reason: `could not parse ${file}: ${err.message}` };
    }
  }
  if (config.openIssue && !isOurs(config.openIssue) && !force) {
    return { ok: false, file, reason: 'another custom script is already set as openIssue; rerun with --force to replace it' };
  }
  config.openIssue = buildEntry(command);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { ok: true, file, entry: config.openIssue, ephemeral: command.ephemeral };
}

// Only this work directory's project: lessons from other projects or clients must never reach this agent.
function projectScope(workDir) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const { resolveLocalProject } = require('./project-identity');
  return {
    feedbackDir: resolveFeedbackDir({ cwd: workDir, feedbackDir: process.env.THUMBGATE_FEEDBACK_DIR || undefined }),
    projectKey: resolveLocalProject(workDir).projectKey || 'unassigned',
  };
}

function findLessons(query, { workDir = process.cwd(), search, scope } = {}) {
  if (!query) return [];
  try {
    const finder = search || require('./lesson-search').searchLessons;
    const { feedbackDir, projectKey } = scope || projectScope(workDir);
    if (!projectKey) return [];
    const result = finder(String(query).slice(0, 600), { limit: MAX_LESSONS, feedbackDir, projectKey });
    return (result && Array.isArray(result.results)) ? result.results.slice(0, MAX_LESSONS) : [];
  } catch {
    return [];
  }
}

function lessonLine(result) {
  const summary = (result.lesson && result.lesson.summary) || '';
  const actions = (result.systemResponse && result.systemResponse.correctiveActions) || [];
  const fix = actions[0] && actions[0].text ? ` Do instead: ${actions[0].text}` : '';
  return `- ${result.title || 'Lesson'}${summary ? `: ${summary}` : ''}${fix}`;
}

function buildPrompt({ prompt, identifier, lessons }) {
  if (!lessons.length) return prompt;
  const head = [
    `ThumbGate lessons that match ${identifier || 'this issue'} (from past thumbs-downs in this project). Follow them:`,
    ...lessons.map(lessonLine),
    '',
    '---',
    '',
  ];
  return `${head.join('\n')}${prompt}`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function open({ env = process.env, agent, dryRun = false, search, scope, isTTY = process.stdout.isTTY, platform = process.platform } = {}) {
  const prompt = env.LINEAR_PROMPT || '';
  if (!prompt) return { ok: false, reason: 'LINEAR_PROMPT is empty: run this from Linear (Work on issue > Custom script)' };
  const identifier = env.LINEAR_ISSUE_IDENTIFIER || '';
  const workDir = env.LINEAR_WORK_DIR || process.cwd();
  const agentCmd = agent || env.THUMBGATE_LINEAR_AGENT || DEFAULT_AGENT;
  const lessons = findLessons(prompt, { workDir, search, scope });
  const fullPrompt = buildPrompt({ prompt, identifier, lessons });
  const plan = { ok: true, identifier, workDir, agent: agentCmd, lessons: lessons.length, prompt: fullPrompt };
  if (dryRun) return { ...plan, mode: 'dry-run' };

  if (isTTY) {
    const run = spawnSync(agentCmd, [fullPrompt], { cwd: workDir, stdio: 'inherit' });
    if (run.error) return { ...plan, ok: false, mode: 'terminal', reason: `could not start ${agentCmd}: ${run.error.message}` };
    // A nonzero exit or a signal is a failed run, and the caller (Linear, a script) must see it.
    const status = run.status == null ? 1 : run.status;
    if (status !== 0) return { ...plan, ok: false, mode: 'terminal', status, signal: run.signal || null, reason: `${agentCmd} exited with ${run.signal || `status ${status}`}` };
    return { ...plan, mode: 'terminal', status };
  }

  // Linear started us without a terminal: hand off to a .command file so the agent gets one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-linear-'));
  const promptFile = path.join(dir, 'prompt.md');
  fs.writeFileSync(promptFile, fullPrompt);
  const script = path.join(dir, `${(identifier || 'issue').replace(/[^\w.-]/g, '_')}.command`);
  fs.writeFileSync(script, `#!/bin/sh\ncd ${shellQuote(workDir)} || exit 1\nexec ${shellQuote(agentCmd)} "$(cat ${shellQuote(promptFile)})"\n`, { mode: 0o755 });
  if (platform === 'darwin') {
    const run = spawnSync('open', [script], { stdio: 'ignore' });
    if (run.status === 0) return { ...plan, mode: 'opened', script };
  }
  return { ...plan, mode: 'script', script };
}

function cli(argv = process.argv.slice(3)) {
  const sub = argv[0] || 'help';
  const flag = (name) => argv.includes(`--${name}`);
  const value = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
  };
  if (sub === 'install') {
    const out = install({ force: flag('force') });
    if (!out.ok) {
      process.stderr.write(`thumbgate linear: ${out.reason}\n`);
      return 1;
    }
    process.stdout.write(`Wrote ${out.file}\nIn Linear: Settings > Code & reviews > Configure coding tools > turn on "Custom script".\nThen on any issue: Work on issue (W then O) > Custom script.\n`);
    if (out.ephemeral) process.stdout.write('Note: this points at an npx cache copy. Run `npm i -g thumbgate` and install again so it keeps working.\n');
    return 0;
  }
  if (sub === 'open') {
    const out = open({ agent: value('agent'), dryRun: flag('dry-run') });
    if (flag('json') || flag('dry-run')) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else if (out.mode === 'script') process.stdout.write(`Run ${out.script} to start ${out.agent} on ${out.identifier || 'the issue'}.\n`);
    if (!out.ok) process.stderr.write(`thumbgate linear: ${out.reason}\n`);
    if (out.ok) return 0;
    return Number.isInteger(out.status) && out.status > 0 ? out.status : 1;
  }
  process.stdout.write('Usage: thumbgate linear install [--force]\n       thumbgate linear open [--agent=claude|codex] [--dry-run] [--json]\n');
  return sub === 'help' || sub === '--help' ? 0 : 1;
}

module.exports = { LINEAR_ENV, configPath, resolveCommand, buildEntry, install, projectScope, findLessons, buildPrompt, open, cli };
