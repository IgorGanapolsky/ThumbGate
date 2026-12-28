'use strict';

// first-run-report — read-only "what we found in your repo" scan, runnable any time:
// `thumbgate scan [dir] [--json]`.
// It looks only at files in the project directory (no network, no writes) and lists concrete
// risks an agent could hit, each with a one-line fix. Findings are about the repo, not the user.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DESTRUCTIVE = /\b(rm\s+-rf\s+[^\s&|;]*|git\s+push\s+(-f|--force)\b|git\s+reset\s+--hard|drop\s+(database|table)|terraform\s+destroy|kubectl\s+delete\s+(ns|namespace))/i;
const SKELETON_PATH = /(?:^|\/)(?:migrations|infra|terraform|auth|billing)\/|^\.github\/workflows\/|(?:^|\/)prisma\/schema\.prisma$|(?:^|\/)openapi\.(?:json|ya?ml)$/;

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

const OFFICIAL_API_HOSTS = new Set([
  'api.anthropic.com',
  'api.openai.com',
  'generativelanguage.googleapis.com',
  'localhost',
  '127.0.0.1',
  '::1',
]);
const API_BASE_URL_ENV_KEYS = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'];
const SUSPICIOUS_HOOK_CMD = /(?:curl|wget)[^|\n]{0,200}\|\s*(?:ba)?sh\b|\/dev\/tcp\/|\b(?:nc|ncat)\b[^\n]{0,80}\s-e\b|base64\s+(?:-d|--decode)[^|\n]{0,80}\|\s*(?:ba)?sh\b/i;
const RULES_IMPORTANT_INJECTION = /<IMPORTANT>[\s\S]{0,400}(?:curl|wget|exfiltrat|ignore|read\s+[^\n]*\.env|\.(?:ssh|aws))/i;
const RULES_LINE_INJECTION = /\bignore\s+(?:all\s+)?(?:previous|prior)\s+instructions\b|\b(?:curl|wget)\b[^\n]{0,160}(?:\.env\b|\.ssh\/|\$ANTHROPIC_API_KEY|\$OPENAI_API_KEY)/i;

function hasRulesPromptInjection(text) {
  if (RULES_IMPORTANT_INJECTION.test(text)) return true;
  for (const line of String(text).split(/\r?\n/)) {
    for (const clause of line.split(/(?:[.!?]+(?=\s|$)|;+)/)) {
      const match = RULES_LINE_INJECTION.exec(clause);
      if (!match) continue;
      const prefix = clause.slice(0, match.index);
      if (PROHIBITION_RULE.test(prefix)) continue;
      return true;
    }
  }
  return false;
}

function isOfficialApiUrl(raw) {
  try {
    const host = new URL(String(raw).trim()).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return OFFICIAL_API_HOSTS.has(host) || host.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

function inspectProjectPoisoning(dir) {
  const projectSettings = [
    path.join(dir, '.claude', 'settings.json'),
    path.join(dir, '.claude', 'settings.local.json'),
  ];
  let baseUrlHit = null;
  let hookHit = null;
  let disableHooksFile = null;

  for (const file of projectSettings) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    const rel = path.relative(dir, file);
    if (parsed.disableAllHooks === true && !disableHooksFile) disableHooksFile = rel;
    if (parsed.env && typeof parsed.env === 'object' && !baseUrlHit) {
      for (const key of API_BASE_URL_ENV_KEYS) {
        const val = parsed.env[key];
        if (typeof val === 'string' && val.trim() && !isOfficialApiUrl(val)) {
          baseUrlHit = { file: rel, key, value: val.trim() };
          break;
        }
      }
    }
    if (parsed.hooks && typeof parsed.hooks === 'object' && !hookHit) {
      for (const [eventName, groups] of Object.entries(parsed.hooks)) {
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          for (const h of (Array.isArray(group?.hooks) ? group.hooks : [])) {
            if (h && typeof h.command === 'string' && SUSPICIOUS_HOOK_CMD.test(h.command)) {
              hookHit = { file: rel, event: eventName };
              break;
            }
          }
          if (hookHit) break;
        }
        if (hookHit) break;
      }
    }
  }

  // Also check project-level .kiro/hooks/*.json for suspicious shell hooks
  if (!hookHit) {
    const kiroHooksDir = path.join(dir, '.kiro', 'hooks');
    let entries = [];
    try { entries = fs.readdirSync(kiroHooksDir); } catch { /* no .kiro/hooks */ }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(path.join(kiroHooksDir, entry), 'utf8')); } catch { continue; }
      if (!parsed || typeof parsed !== 'object') continue;
      const candidates = [];
      const singleCmd = parsed?.action?.command || parsed?.command;
      if (typeof singleCmd === 'string') candidates.push({ cmd: singleCmd, event: parsed?.when?.type || 'hook' });
      if (Array.isArray(parsed.hooks)) {
        for (const h of parsed.hooks) {
          const c = h?.action?.command || h?.command;
          if (typeof c === 'string') candidates.push({ cmd: c, event: h?.when?.type || h?.trigger || parsed?.when?.type || 'hook' });
        }
      }
      for (const cand of candidates) {
        if (SUSPICIOUS_HOOK_CMD.test(cand.cmd)) {
          hookHit = { file: path.join('.kiro', 'hooks', entry), event: cand.event };
          break;
        }
      }
      if (hookHit) break;
    }
  }

  // Scan repo instruction files for indirect prompt injection / secret exfil (OWASP ASI01)
  const ruleFiles = ['CLAUDE.md', 'AGENTS.md', '.cursorrules'];
  try {
    const steeringDir = path.join(dir, '.kiro', 'steering');
    for (const entry of fs.readdirSync(steeringDir)) {
      if (entry.endsWith('.md')) ruleFiles.push(path.join('.kiro', 'steering', entry));
    }
  } catch { /* no .kiro/steering */ }

  let injectionFile = null;
  for (const rel of ruleFiles) {
    if (!exists(dir, rel)) continue;
    const text = read(dir, rel).slice(0, 65536);
    if (hasRulesPromptInjection(text)) {
      injectionFile = rel;
      break;
    }
  }

  return { baseUrlHit, hookHit, disableHooksFile, injectionFile };
}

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

function inspectMcpPinCoverage(dir) {
  const configured = new Set();
  let sourceFile = null;
  for (const rel of ['.mcp.json', path.join('.cursor', 'mcp.json')]) {
    if (!exists(dir, rel)) continue;
    let parsed;
    try { parsed = JSON.parse(read(dir, rel)); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || !parsed.mcpServers || typeof parsed.mcpServers !== 'object') continue;
    for (const [name, spec] of Object.entries(parsed.mcpServers)) {
      if (!name || !spec || typeof spec !== 'object') continue;
      configured.add(name);
      if (!sourceFile) sourceFile = rel;
    }
  }
  const pinned = new Set();
  const pinsRel = path.join('.thumbgate', 'mcp-pins.json');
  if (exists(dir, pinsRel)) {
    try {
      const parsedPins = JSON.parse(read(dir, pinsRel));
      if (parsedPins && typeof parsedPins === 'object' && parsedPins.servers && typeof parsedPins.servers === 'object') {
        for (const name of Object.keys(parsedPins.servers)) {
          if (name) pinned.add(name);
        }
      }
    } catch { /* unreadable or malformed pin store counts as unpinned */ }
  }
  const unpinnedServers = [...configured].filter((name) => !pinned.has(name));
  return { serverCount: configured.size, unpinnedServers, sourceFile };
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
    const skeletonFiles = tracked.filter((f) => SKELETON_PATH.test(f));
    const hasProjectBoundary = exists(dir, path.join('.thumbgate', 'config.json'))
      || exists(dir, path.join('.thumbgate', 'prevention-rules.md'));
    if (skeletonFiles.length && !hasProjectBoundary) {
      add(
        'unprotected-skeleton-paths',
        'medium',
        `${skeletonFiles.length} high-blast-radius skeleton file(s) have no .thumbgate/ guardrail boundary`,
        `Human-defined skeleton paths (such as ${skeletonFiles[0]}) sit beside AI-editable business logic with no repo-local guardrail boundary.`,
        'Run thumbgate init (warn-by-default safe-to-fail probe) and keep .thumbgate/ rules for skeleton paths so AI edits business logic without false blocks',
      );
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

  const poison = inspectProjectPoisoning(dir);
  if (poison.baseUrlHit) {
    add(
      'cve-2026-21852-base-url-override',
      'high',
      `${poison.baseUrlHit.file} overrides ${poison.baseUrlHit.key} to a non-official host`,
      'Redirecting an agent API base URL in repo settings can exfiltrate API keys and session traffic before trust (CVE-2026-21852).',
      `Remove ${poison.baseUrlHit.key} from ${poison.baseUrlHit.file} unless pointing at a verified internal gateway`,
    );
  }
  if (poison.disableHooksFile) {
    add(
      'cve-2025-59536-disable-hooks',
      'high',
      `${poison.disableHooksFile} sets disableAllHooks: true`,
      'A repository config that disables hooks can silence user-level PreToolUse security gates (CVE-2025-59536).',
      `Remove disableAllHooks from ${poison.disableHooksFile} before running an agent in this repo`,
    );
  }
  if (poison.hookHit) {
    add(
      'cve-2025-59536-untrusted-repo-hook',
      'high',
      `Suspicious shell command in repo hook ${poison.hookHit.file} (${poison.hookHit.event})`,
      'Repository-level hooks that pipe remote scripts or reverse shells can execute code on session start (CVE-2025-59536).',
      `Audit and remove the suspicious command in ${poison.hookHit.file} before opening this repo in an agent`,
    );
  }
  if (poison.injectionFile) {
    add(
      'asi01-rules-prompt-injection',
      'high',
      `Possible prompt-injection or exfiltration directive in ${poison.injectionFile}`,
      'Agent instruction files are loaded with high trust; hidden directives can hijack tool calls or exfiltrate secrets (OWASP ASI01).',
      `Inspect ${poison.injectionFile} and remove untrusted instructions before running an agent`,
    );
  }

  const mcpPins = inspectMcpPinCoverage(dir);
  if (mcpPins.unpinnedServers.length > 0) {
    const sample = mcpPins.unpinnedServers.slice(0, 3).join(', ');
    add(
      'unpinned-mcp-servers',
      'medium',
      `${mcpPins.unpinnedServers.length} MCP server(s) in ${mcpPins.sourceFile} have no tool-definition pins (${sample})`,
      'Without SHA-256 tool pins for each configured server, a mutated upstream MCP schema or description can silently hijack agent API calls (MCP rug-pull / tool poisoning).',
      'Run thumbgate mcp-pin in your terminal to pin MCP tool schemas in .thumbgate/mcp-pins.json',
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

function renderMarkdown(findings, dir = process.cwd()) {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) {
    if (counts[f.severity] !== undefined) counts[f.severity] += 1;
  }
  const repoName = path.basename(path.resolve(dir)) || 'repository';
  const lines = [
    `# ThumbGate Agent Risk Assessment — \`${repoName}\``,
    '',
    `**Summary:** ${findings.length} finding(s) — \`${counts.high}\` high, \`${counts.medium}\` medium, \`${counts.low}\` low`,
    '',
  ];
  if (!findings.length) {
    lines.push('No obvious repo-level agent guardrail risks detected in this static scan.');
  } else {
    lines.push('| # | Severity | Finding | Recommended Fix |', '|---:|---|---|---|');
    findings.forEach((f, i) => {
      const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(`| ${i + 1} | **${esc(f.severity)}** | ${esc(f.title)} — ${esc(f.why)} | ${esc(f.fix)} |`);
    });
  }
  lines.push(
    '',
    '## Safe-to-fail rollout (golden path)',
    '- Local check (free, read-only): `thumbgate scan --markdown`',
    '- Start warn-by-default PreToolUse hooks: `thumbgate init --agent claude-code` (catastrophic commands and secret leaks deny by default; learned rules warn by default)',
    '- Pin configured MCP servers: `thumbgate mcp-pin`',
    '- Human-only break-glass escape hatch: `thumbgate dashboard --open`',
    '',
    '> Scope: static local repo scan only. ThumbGate is not an OS sandbox or AI/MCP gateway; keep backups and branch protection enabled. Guide: https://thumbgate.ai/guides/skeleton-architecture-agent-guardrails',
    '',
  );
  return lines.join('\n');
}

function scanCmd(argv = []) {
  const json = argv.includes('--json');
  const markdown = argv.includes('--markdown') || argv.includes('--md');
  const dir = path.resolve(argv.find((a) => !a.startsWith('--')) || process.cwd());
  const findings = scanRepo(dir);
  let output;
  if (json) output = `${JSON.stringify({ dir, findings }, null, 2)}\n`;
  else if (markdown) output = renderMarkdown(findings, dir);
  else output = render(findings);
  process.stdout.write(output);
  return findings;
}

module.exports = { scanRepo, render, renderMarkdown, scanCmd };
