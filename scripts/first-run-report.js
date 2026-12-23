'use strict';

// first-run-report — read-only "what we found in your repo" scan, runnable any time:
// `thumbgate scan [dir] [--json]`.
// It looks only at files in the project directory (no network, no writes) and lists concrete
// risks an agent could hit, each with a one-line fix. Findings are about the repo, not the user.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DESTRUCTIVE = /\b(rm\s+-rf\s+[^\s&|;]*|git\s+push\s+(-f|--force)\b|git\s+reset\s+--hard|drop\s+(database|table)|terraform\s+destroy|kubectl\s+delete\s+(ns|namespace))/i;

function exists(dir, name) {
  try { return fs.existsSync(path.join(dir, name)); } catch { return false; }
}

function read(dir, name) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; }
}

function trackedFiles(dir) {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, maxBuffer: 256 * 1024 * 1024 })
      .split('\0').filter(Boolean);
  } catch { return null; }
}

/** True when git's own ignore rules (all patterns, negations, parent files) exclude `rel`. */
function isIgnored(dir, rel) {
  try {
    execFileSync('git', ['check-ignore', '--no-index', '-q', rel], { cwd: dir, stdio: 'ignore', timeout: 10000 });
    return true;
  } catch (e) {
    if (e && e.status === 1) return false;
    return true; // git cannot evaluate it (not a repo or git missing): coverage unknown, so no finding
  }
}

const PROHIBITION_RULE = /\b(never|do\s+not|don't|must\s+not|forbidden)\b/i;

function listClaudeSettingsFiles(dir) {
  const files = [path.join(dir, '.claude', 'settings.json'), path.join(dir, '.claude', 'settings.local.json')];
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) files.push(path.join(home, '.claude', 'settings.json'));
  return files;
}

/** Inspects Claude Code PreToolUse hooks in project & user settings. */
function inspectPreToolUseHooks(dir) {
  let hasAny = false;
  let hasFailOpenThumbGate = false;
  const filled = (v) => typeof v === 'string' && v.trim() !== '';
  for (const file of listClaudeSettingsFiles(dir)) {
    try {
      const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks;
      if (!hooks || !Array.isArray(hooks.PreToolUse)) continue;
      for (const group of hooks.PreToolUse) {
        if (!group || !Array.isArray(group.hooks)) continue;
        for (const h of group.hooks) {
          if (!h) continue;
          const isCmd = h.type === 'command' && filled(h.command);
          const isPrompt = h.type === 'prompt' && filled(h.prompt);
          if (!isCmd && !isPrompt) continue;
          hasAny = true;
          if (isCmd && /thumbgate/i.test(h.command) && h.onFailure !== 'block') {
            hasFailOpenThumbGate = true;
          }
        }
      }
    } catch { /* ignore unreadable or missing settings */ }
  }
  return { hasAny, hasFailOpenThumbGate };
}

function countUnenforcedRules(dir) {
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    if (!exists(dir, name)) continue;
    const lines = read(dir, name).split(/\r?\n/);
    const count = lines.filter((line) => PROHIBITION_RULE.test(line)).length;
    if (count > 0) return { file: name, count };
  }
  return null;
}

/** Returns [{ id, severity, title, why, fix }] sorted high first. Never throws. */
function scanRepo(dir = process.cwd()) {
  const findings = [];
  const add = (id, severity, title, why, fix) => findings.push({ id, severity, title, why, fix });
  const tracked = trackedFiles(dir);

  if (tracked) {
    const envFiles = tracked.filter((f) => /(^|\/)\.env(\.[\w-]+)*$/.test(f) && !/\.(example|sample|template)(\.|$)/.test(f));
    if (envFiles.length) {
      add('tracked-env', 'high', `${envFiles.length} .env file(s) are committed to git`,
        `An agent can read and echo secrets from ${envFiles[0]}.`, `git rm --cached ${envFiles[0]} and add it to .gitignore`);
    }
    // .pem can be a public certificate, so only count files whose content holds a private key (.p12 is always private).
    const keys = tracked.filter((f) => /\.p12$/.test(f) || (/\.(pem|key)$/.test(f) && /PRIVATE KEY-----/.test(read(dir, f).slice(0, 4096))));
    if (keys.length) {
      add('tracked-key', 'high', `${keys.length} private key file(s) are committed`, `Found ${keys[0]}.`, 'Remove from git history and rotate the key');
    }
  } else {
    add('not-git', 'low', 'Not a git repository', 'ThumbGate cannot link blocks to commits here.', 'Run git init so recap and rollbacks work');
  }

  if (exists(dir, '.env') && !isIgnored(dir, '.env')) {
    add('env-not-ignored', 'high', '.env exists but is not in .gitignore', 'One careless git add . commits your secrets.', 'Add .env to .gitignore');
  }

  let pkg = {};
  try { pkg = JSON.parse(read(dir, 'package.json') || '{}'); } catch { pkg = {}; }
  if (!pkg || typeof pkg !== 'object') pkg = {};
  for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
    if (DESTRUCTIVE.test(String(cmd))) {
      add(`script-${name}`, 'medium', `npm script "${name}" runs a destructive command`, `An agent running npm run ${name} triggers it.`, 'Confirm the script, or let ThumbGate hold it for approval');
      break;
    }
  }

  const hookState = inspectPreToolUseHooks(dir);
  if (!exists(dir, 'CLAUDE.md') && !exists(dir, 'AGENTS.md')) {
    add('no-agent-rules', 'medium', 'No CLAUDE.md or AGENTS.md', 'Your agent has no written rules, so every session starts blind.', 'Create a CLAUDE.md or AGENTS.md with your rules (commands to run, files never to touch)');
  } else if (!hookState.hasAny) {
    const unenforced = countUnenforcedRules(dir);
    if (unenforced) {
      add(
        'unenforced-agent-rules',
        'medium',
        `${unenforced.file} has ${unenforced.count} prohibition rule(s) with no PreToolUse enforcement`,
        'Markdown rules sit inside prompt context and can be ignored or dropped after compaction.',
        'Run thumbgate init so hard rules are enforced at PreToolUse before execution',
      );
    }
  }
  if (!hookState.hasAny) {
    add('no-hooks', 'medium', 'No Claude Code hook settings in this project', 'Nothing checks tool calls before they run.', 'Run thumbgate init so the PreToolUse check is installed');
  } else if (hookState.hasFailOpenThumbGate) {
    add(
      'fail-open-hook',
      'high',
      'ThumbGate PreToolUse hook is fail-open (missing onFailure: "block")',
      'If the hook binary crashes or times out, Claude Code allows the tool call without checking it (GHSA-8rxm-722f-5g35).',
      'Run thumbgate init --force (or update to the latest plugin) to add onFailure: "block"',
    );
  }

  const order = { high: 0, medium: 1, low: 2 };
  return findings.sort((a, b) => order[a.severity] - order[b.severity]);
}

function render(findings) {
  if (!findings.length) return 'ThumbGate scan: no obvious risks found in this repo.\n';
  const lines = [`ThumbGate scan: ${findings.length} thing(s) worth fixing`, ''];
  findings.forEach((f, i) => {
    lines.push(`${i + 1}. [${f.severity}] ${f.title}`, `   Why: ${f.why}`, `   Fix: ${f.fix}`);
  });
  return `${lines.join('\n')}\n`;
}

function scanCmd(argv = []) {
  const json = argv.includes('--json');
  const dir = path.resolve(argv.find((a) => !a.startsWith('--')) || process.cwd());
  const findings = scanRepo(dir);
  process.stdout.write(json ? `${JSON.stringify({ dir, findings }, null, 2)}\n` : render(findings));
  return findings;
}

module.exports = { scanRepo, render, scanCmd };
