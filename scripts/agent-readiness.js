#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  getActiveMcpProfile,
  getAllowedTools,
} = require('./mcp-policy');
const {
  evaluateProgressiveSignoff,
  formatProgressiveSignoffSection,
} = require('./progressive-signoff');

const PROJECT_ROOT = path.join(__dirname, '..');

const WRITE_CAPABLE_TOOLS = new Set([
  'capture_feedback',
  'bootstrap_internal_agent',
  'prevention_rules',
  'export_dpo_pairs',
  'export_databricks_bundle',
  'construct_context_pack',
  'evaluate_context_pack',
  'generate_skill',
  'satisfy_gate',
  'set_task_scope',
  'approve_protected_action',
  'track_action',
  'register_claim_gate',
  'run_autoresearch',
]);

const BOOTSTRAP_FILES = [
  { id: 'agents', path: 'AGENTS.md', required: true },
  { id: 'claude', path: 'CLAUDE.md', required: true },
  { id: 'gemini', path: 'GEMINI.md', required: true },
  { id: 'mcp', path: '.mcp.json', required: true },
  { id: 'thumbgateConfig', path: '.thumbgate/config.json', required: false },
];

const MCP_PROFILE_TIERS = {
  default: {
    tier: 'builder',
    description: 'Full local-first reliability workflow with read, recall, guard, and context-pack writes.',
  },
  essential: {
    tier: 'learning',
    description: 'Feedback and recall only; suited for memory-heavy sessions without broader orchestration.',
  },
  commerce: {
    tier: 'commerce',
    description: 'Feedback plus commerce recall for revenue-sensitive workflows.',
  },
  readonly: {
    tier: 'review',
    description: 'Read-heavy review mode with no context-pack or memory writes.',
  },
  dispatch: {
    tier: 'dispatch',
    description: 'Phone-safe remote ops mode for metrics, diagnostics, planning, and recall without writes or handoffs.',
  },
  locked: {
    tier: 'locked',
    description: 'Minimal planning-only profile for constrained environments.',
  },
};

function readTextIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function detectRuntimeIsolation() {
  const cgroup = readTextIfExists('/proc/1/cgroup');
  const containerEnv = String(process.env.container || process.env.CONTAINER || '').trim();
  const isolated = Boolean(
    fs.existsSync('/.dockerenv')
      || containerEnv
      || /docker|containerd|kubepods|podman/i.test(cgroup),
  );

  return {
    isolated,
    mode: isolated ? 'container' : 'host',
    indicators: {
      dotDockerEnv: fs.existsSync('/.dockerenv'),
      containerEnv: Boolean(containerEnv),
      cgroupContainerHint: /docker|containerd|kubepods|podman/i.test(cgroup),
    },
    recommendation: isolated
      ? 'Runtime isolation is active.'
      : 'Consider a containerized or similarly isolated runtime for risky agent workflows.',
  };
}

function findProjectRoot(startDir = process.cwd()) {
  try {
    let curr = path.resolve(startDir);
    while (true) {
      const indicators = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.mcp.json', '.git'];
      if (indicators.some((f) => fs.existsSync(path.join(curr, f)))) {
        return curr;
      }
      const parent = path.dirname(curr);
      if (parent === curr) break;
      curr = parent;
    }
  } catch (_) { /* fallback to startDir */ }
  return startDir;
}

function collectBootstrapFiles(projectRoot) {
  const effectiveRoot = projectRoot || findProjectRoot();
  const files = BOOTSTRAP_FILES.map((file) => {
    const absolutePath = path.join(effectiveRoot, file.path);
    return {
      id: file.id,
      path: file.path,
      required: file.required,
      present: fs.existsSync(absolutePath),
    };
  });

  const required = files.filter((file) => file.required);
  const requiredPresent = required.filter((file) => file.present).length;
  const missingRequired = required.filter((file) => !file.present).map((file) => file.path);

  return {
    files,
    requiredCount: required.length,
    requiredPresent,
    score: Number((requiredPresent / required.length).toFixed(2)),
    ready: missingRequired.length === 0,
    missingRequired,
    recommendation: missingRequired.length === 0
      ? 'Bootstrap context is present.'
      : `Add missing bootstrap files to project root (${effectiveRoot}): ${missingRequired.join(', ')}`,
  };
}

function summarizePermissionTier(profileName = getActiveMcpProfile()) {
  const allowedTools = getAllowedTools(profileName);
  const metadata = MCP_PROFILE_TIERS[profileName] || {
    tier: 'custom',
    description: 'Custom MCP profile.',
  };
  const writeCapableTools = allowedTools.filter((toolName) => WRITE_CAPABLE_TOOLS.has(toolName));

  return {
    profile: profileName,
    tier: metadata.tier,
    description: metadata.description,
    allowedTools,
    writeCapableTools,
    writeCapable: writeCapableTools.length > 0,
    ready: profileName !== 'locked',
    recommendation: profileName === 'locked'
      ? 'Use readonly for review or default for active coding workflows that need memory and context writes.'
      : profileName === 'dispatch'
        ? 'Dispatch is safe for remote metrics, planning, and diagnosis. Switch to default in a dedicated worktree before making code or memory changes.'
      : profileName === 'readonly'
        ? 'Readonly is safe for analysis, but switch to default when you want the system to persist lessons or build context packs.'
        : 'Permission tier is sufficient for active workflows.',
  };
}


function detectStopHookRegistered(projectRoot, existsSync, readFileSync, homeDir = null) {
  // init registers the stop gate as `claim-stop-check`; older installs used `hook-stop-anti-claim`.
  return claudeSettingsPaths(projectRoot, homeDir).some((settingsPath) => {
    try {
      if (!existsSync(settingsPath)) return false;
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const stopHooks = settings?.hooks?.Stop || [];
      const flat = Array.isArray(stopHooks)
        ? stopHooks.flatMap((entry) => entry?.hooks || [entry])
        : [];
      return flat.some((hook) => {
        const command = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].map(String).join(' ');
        return command.includes('hook-stop-anti-claim') || command.includes('claim-stop-check');
      });
    } catch {
      return false;
    }
  });
}

// `thumbgate init` writes hooks machine-wide (~/.claude/settings.json) by default and
// per-project (<repo>/.claude/settings.json) with --project, so look in every settings file
// Claude Code reads. ~/.claude/settings.local.json is NOT one of them: hooks there never
// run, so it must not count as wired (older inits wrote there).
function claudeSettingsPaths(projectRoot, homeDir) {
  const paths = [
    path.join(projectRoot, '.claude', 'settings.json'),
    path.join(projectRoot, '.claude', 'settings.local.json'),
  ];
  if (homeDir) {
    paths.push(path.join(homeDir, '.claude', 'settings.json'));
  }
  return paths;
}

function legacyUnreadHookFile(homeDir, existsSync, readFileSync) {
  if (!homeDir) return null;
  const legacyPath = path.join(homeDir, '.claude', 'settings.local.json');
  return settingsHasThumbgatePreToolUse(legacyPath, existsSync, readFileSync) ? legacyPath : null;
}

const HOOK_AGENT_LABELS = {
  'claude-code': 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
};

function hookEntriesHaveThumbgateCommand(entries) {
  if (!Array.isArray(entries)) return false;
  const flat = entries.flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]));
  return flat.some((hook) => {
    const command = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].map(String).join(' ');
    return (
      command.includes('thumbgate') ||
      command.includes('gate-check') ||
      command.includes('hook-runtime') ||
      command.includes('hook-pre-tool-use')
    );
  });
}

function settingsHasThumbgatePreToolUse(settingsPath, existsSync, readFileSync) {
  try {
    if (!existsSync(settingsPath)) return false;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    return hookEntriesHaveThumbgateCommand(settings?.hooks?.PreToolUse);
  } catch {
    return false;
  }
}

function geminiSettingsHasThumbgateBeforeTool(settingsPath, existsSync, readFileSync) {
  try {
    if (!existsSync(settingsPath)) return false;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    return hookEntriesHaveThumbgateCommand(settings?.hooks?.BeforeTool);
  } catch {
    return false;
  }
}

function antigravityHooksHasThumbgatePreToolUse(hooksPath, existsSync, readFileSync) {
  try {
    if (!existsSync(hooksPath)) return false;
    const parsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.values(parsed).some(
      (entry) => entry && typeof entry === 'object' && !Array.isArray(entry) && hookEntriesHaveThumbgateCommand(entry.PreToolUse),
    );
  } catch {
    return false;
  }
}

function detectRegisteredPreToolHooks(projectRoot, existsSync = fs.existsSync, readFileSync = fs.readFileSync, homeDir = null) {
  const detected = [];
  for (const settingsPath of claudeSettingsPaths(projectRoot, homeDir)) {
    if (settingsHasThumbgatePreToolUse(settingsPath, existsSync, readFileSync)) {
      const scope = homeDir && settingsPath === path.join(homeDir, '.claude', 'settings.json') ? 'user' : 'project';
      detected.push({
        agent: 'claude-code',
        label: HOOK_AGENT_LABELS['claude-code'],
        event: 'PreToolUse',
        scope,
        path: settingsPath,
      });
    }
  }
  if (homeDir) {
    const geminiPath = path.join(homeDir, '.gemini', 'settings.json');
    if (geminiSettingsHasThumbgateBeforeTool(geminiPath, existsSync, readFileSync)) {
      detected.push({
        agent: 'gemini',
        label: HOOK_AGENT_LABELS.gemini,
        event: 'BeforeTool',
        scope: 'user',
        path: geminiPath,
      });
    }
    const agyUserPath = path.join(homeDir, '.gemini', 'config', 'hooks.json');
    if (antigravityHooksHasThumbgatePreToolUse(agyUserPath, existsSync, readFileSync)) {
      detected.push({
        agent: 'antigravity',
        label: HOOK_AGENT_LABELS.antigravity,
        event: 'PreToolUse',
        scope: 'user',
        path: agyUserPath,
      });
    }
  }
  const agyProjectPath = path.join(projectRoot, '.agents', 'hooks.json');
  if (antigravityHooksHasThumbgatePreToolUse(agyProjectPath, existsSync, readFileSync)) {
    detected.push({
      agent: 'antigravity',
      label: HOOK_AGENT_LABELS.antigravity,
      event: 'PreToolUse',
      scope: 'project',
      path: agyProjectPath,
    });
  }
  return detected;
}

function detectPreToolUseHookRegistered(projectRoot, existsSync = fs.existsSync, readFileSync = fs.readFileSync, homeDir = null) {
  return detectRegisteredPreToolHooks(projectRoot, existsSync, readFileSync, homeDir).length > 0;
}

function recommendationForClaimState({
  evaluatorReady,
  configLoadFailed,
  verifierCount,
  stopHookRegistered,
  configSource,
  loadErrorMessage,
}) {
  if (!evaluatorReady) {
    return 'Universal claim evaluator module is missing from this install.';
  }
  if (configLoadFailed) {
    return loadErrorMessage;
  }
  if (verifierCount === 0) {
    return 'No claim verifiers configured. Copy config/gates/claim-verifiers.example.json to .thumbgate/claim-verifiers.json and point subjects at your sources of truth.';
  }
  if (!stopHookRegistered) {
    return 'Claim verifiers are present, but the Claude Stop anti-claim hook is not registered in .claude/settings.json.';
  }
  return `Factual claim recheck is ready (${verifierCount} verifier(s) from ${configSource}).`;
}

function summarizeClaimVerification(projectRoot = PROJECT_ROOT, deps = {}) {
  const resolveEvaluator = deps.resolveEvaluator
    || (() => require.resolve('./universal-claim-evaluator'));
  const loadVerifierConfig = deps.loadVerifierConfig
    || (() => require('./universal-claim-evaluator').loadVerifierConfig);
  const readFileSync = deps.readFileSync || fs.readFileSync;
  const existsSync = deps.existsSync || fs.existsSync;

  let evaluatorReady = false;
  try {
    resolveEvaluator();
    evaluatorReady = true;
  } catch {
    evaluatorReady = false;
  }

  let verifierCount = 0;
  let configSource = 'none';
  let configLoadFailed = false;
  let loadErrorMessage = 'Install ThumbGate and configure claim verifiers under .thumbgate/claim-verifiers.json.';
  try {
    const loaded = loadVerifierConfig()({ cwd: projectRoot });
    verifierCount = Array.isArray(loaded.verifiers) ? loaded.verifiers.length : 0;
    configSource = loaded.source || 'none';
  } catch (error) {
    configLoadFailed = true;
    loadErrorMessage = `Claim verifier config failed to load: ${error?.message || 'unknown error'}`;
  }

  const stopHookRegistered = detectStopHookRegistered(projectRoot, existsSync, readFileSync, deps.homeDir || null);
  const recommendation = recommendationForClaimState({
    evaluatorReady,
    configLoadFailed,
    verifierCount,
    stopHookRegistered,
    configSource,
    loadErrorMessage,
  });

  return {
    ready: evaluatorReady && verifierCount > 0 && stopHookRegistered && !configLoadFailed,
    evaluatorReady,
    verifierCount,
    configSource,
    stopHookRegistered,
    configLoadFailed,
    recommendation,
  };
}

function summarizeGitScale(projectRoot) {
  try {
    const { getRepoRoot, evaluateGitScaleHealth } = require('./git-at-scale');
    getRepoRoot(projectRoot);
    const health = evaluateGitScaleHealth(projectRoot);
    const card = health;
    const isBlocking = health.blocking === true;
    let hasLocalGitScaleScript = false;
    try {
      const pkgPath = path.join(projectRoot, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        hasLocalGitScaleScript = Boolean(pkg && pkg.scripts && pkg.scripts['git:scale:tune']);
      }
    } catch { /* ignore */ }
    const remedy = hasLocalGitScaleScript
      ? 'Run npm run git:scale:tune && npm run git:scale:maintenance.'
      : 'Run git maintenance start && git commit-graph write --reachable.';
    return {
      ready: !isBlocking,
      skipped: false,
      scorecard: card,
      recommendation: card.healthy
        ? 'Git scale indexes are present; origin is the source of truth and the local tree is a warm cache.'
        : `Git scale hygiene: ${card.unhealthyReasons.join(', ')}. ${remedy}`,
    };
  } catch {
    return {
      ready: true,
      skipped: true,
      scorecard: null,
      recommendation: 'Not a git repository; Git scale scorecard skipped.',
    };
  }
}

// The hooks run their own cached copy in ~/.thumbgate/runtime, which `npm i -g` does not touch,
// so a stale copy keeps enforcing old behaviour while `thumbgate --version` shows the new one.
const PLUGIN_UPDATE_ADVICE = 'To update the plugin: `claude plugin update thumbgate@thumbgate-marketplace`, then `/reload-plugins`.';

function summarizeHookRuntime(homeDir, packageVersion, { plugin = null, projectRoot = null } = {}) {
  if (!homeDir) return { checked: false };
  const { readRuntimeVersion, isOlder } = require('./check-update');
  const dir = path.join(homeDir, '.thumbgate', 'runtime');
  const runtimeVersion = readRuntimeVersion(dir);
  // A Claude Code plugin runs its hooks from its own files, so ~/.thumbgate/runtime (often a leftover npm copy,
  // frozen at 1.93.0) is not what the hooks run, and the npm self-update cannot move it past 1.93.0 (review, 12 Dec 2026).
  if (plugin && plugin.active) {
    const self = plugin.source === 'plugin-copy' || require('./plugin-install').runningAsPlugin();
    // Older hooks still in Claude Code settings next to the plugin do run that runtime copy (scripts/plugin-dedupe.js).
    let legacyHooks = false;
    try { legacyHooks = require('./plugin-dedupe').findDuplicates({ home: homeDir, projectDir: projectRoot || process.cwd() }).length > 0; } catch { /* optional */ }
    // Keep drift checks that have nothing to do with the runtime copy (dead LaunchAgents, old Cursor extensions,
    // other installs); leave the runtime out of version skew unless older hooks still run it.
    let drift = null;
    try { drift = require('./install-drift').scanInstalls({ home: homeDir, packageVersion }); } catch { /* optional */ }
    if (drift && !legacyHooks) drift = { ...drift, behind: drift.behind.filter((c) => c.kind !== 'runtime') };
    const drifted = Boolean(drift && (drift.behind.length || drift.staleExtensions.length || drift.deadLaunchAgents.length));
    let note = '';
    if (runtimeVersion && legacyHooks) {
      note = ` Older ThumbGate hooks in your Claude Code settings still run ${runtimeVersion} from ~/.thumbgate/runtime, so each command is checked twice; run \`thumbgate migrate-to-plugin\` yourself in a terminal to keep the plugin only.`;
    } else if (runtimeVersion) {
      note = ` A separate copy (${runtimeVersion}) is in ~/.thumbgate/runtime; the plugin's hooks do not use it.`;
    }
    const driftNote = drifted ? ` Other ThumbGate copies differ: ${require('./install-drift').describeDrift(drift).join(' ')}` : '';
    return {
      checked: true,
      present: Boolean(runtimeVersion),
      plugin: true,
      runtimeVersion,
      packageVersion,
      stale: Boolean(runtimeVersion && legacyHooks && isOlder(runtimeVersion, packageVersion)),
      legacyHooks,
      drift,
      drifted,
      recommendation: `Hooks run from the ThumbGate Claude Code plugin${self ? ` (${packageVersion})` : ''}.${note}${driftNote} ${PLUGIN_UPDATE_ADVICE}`,
    };
  }
  if (!runtimeVersion) {
    // No hook runtime: the other copies (global, checkout, Cursor extension, LaunchAgents) can still disagree.
    let other = null;
    try { other = require('./install-drift').scanInstalls({ home: homeDir, packageVersion }); } catch { /* optional */ }
    const drifted = Boolean(other && other.drifted);
    const recommendation = drifted ? `Other ThumbGate copies differ: ${require('./install-drift').describeDrift(other).join(' ')} Run \`${other.fixCommand}\`.` : undefined;
    return { checked: true, present: false, packageVersion, drift: other, drifted, recommendation };
  }
  const stale = isOlder(runtimeVersion, packageVersion);
  // The copy that runs this check may itself have been handed over by an older global install (runtime-delegate),
  // so "matches the installed package" says nothing about the other copies: scan them all.
  const installDrift = require('./install-drift');
  let drift = null;
  try { drift = installDrift.scanInstalls({ home: homeDir, packageVersion }); } catch { /* optional */ }
  const drifted = Boolean(drift && drift.drifted);
  let recommendation = `Hooks run ThumbGate ${runtimeVersion}, matching the installed package.`;
  if (stale) recommendation = `Hooks run ThumbGate ${runtimeVersion} from ~/.thumbgate/runtime, but ${packageVersion} is installed. Run \`${installDrift.FIX_COMMAND}\` to refresh the hook copy.`;
  else if (drifted) recommendation = `Hooks run ThumbGate ${runtimeVersion}, but other copies differ: ${installDrift.describeDrift(drift).join(' ')} Run \`${drift.fixCommand}\`.`;
  return {
    checked: true,
    present: true,
    runtimeVersion,
    packageVersion,
    stale,
    drift,
    drifted,
    recommendation,
  };
}

function generateAgentReadinessReport(options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const mcpProfile = options.mcpProfile || null;
  const runtime = detectRuntimeIsolation();
  const bootstrap = collectBootstrapFiles(projectRoot);
  const permissions = summarizePermissionTier(mcpProfile || getActiveMcpProfile());
  const homeDir = options.homeDir === undefined ? os.homedir() : options.homeDir;
  // A Claude Code plugin install wires its hooks and MCP server from the plugin, not from settings files or .mcp.json.
  const plugin = options.plugin || require('./plugin-install').thumbgatePluginState({ projectRoot, homeDir });
  const claimVerification = summarizeClaimVerification(projectRoot, { homeDir });
  if (plugin.stop && !claimVerification.stopHookRegistered) {
    claimVerification.stopHookRegistered = true;
    claimVerification.ready = claimVerification.evaluatorReady && claimVerification.verifierCount > 0 && !claimVerification.configLoadFailed;
    if (!claimVerification.configLoadFailed) claimVerification.recommendation = recommendationForClaimState({ ...claimVerification });
  }
  // The plugin's manifest carries the MCP server, so a missing project .mcp.json is not missing wiring.
  if (plugin.mcpServer && bootstrap.missingRequired.includes('.mcp.json')) {
    bootstrap.missingRequired = bootstrap.missingRequired.filter((file) => file !== '.mcp.json');
    bootstrap.ready = bootstrap.missingRequired.length === 0;
    bootstrap.recommendation = bootstrap.ready
      ? 'Bootstrap context is present (the MCP server comes from the ThumbGate plugin).'
      : `Add missing bootstrap files to project root (${projectRoot}): ${bootstrap.missingRequired.join(', ')}`;
  }

  const registeredHooks = detectRegisteredPreToolHooks(projectRoot, fs.existsSync, fs.readFileSync, homeDir);
  if (plugin.preToolUse) {
    registeredHooks.push({
      agent: 'claude-code',
      label: HOOK_AGENT_LABELS['claude-code'],
      event: 'PreToolUse',
      scope: 'plugin',
      path: 'plugin:thumbgate',
    });
  }
  const preToolUseHookRegistered = registeredHooks.length > 0;
  const gitScale = summarizeGitScale(projectRoot);
  const hookRuntime = summarizeHookRuntime(homeDir, options.packageVersion || require('../package.json').version, { plugin, projectRoot });
  const progressiveSignoff = evaluateProgressiveSignoff({
    projectRoot,
    ...(options && options.progressiveSignoff ? options.progressiveSignoff : {}),
  });

  const warnings = [];
  // Host runtime is the normal case on a developer laptop, so it is advice, not a failure.
  const advisories = [];
  if (!runtime.isolated) advisories.push(runtime.recommendation);
  // Gates fire without AGENTS.md/CLAUDE.md/GEMINI.md, so missing context files are advice.
  // A missing .mcp.json means the MCP tools are not wired, which stays a warning.
  if (!bootstrap.ready) {
    const blocking = (bootstrap.missingRequired || []).includes('.mcp.json') && !plugin.mcpServer;
    (blocking ? warnings : advisories).push(bootstrap.recommendation);
  }
  if (!permissions.ready) warnings.push(permissions.recommendation);
  // Missing operator verifiers is advisory (not every project asserts SQL row counts).
  // A missing evaluator module or a broken claim-verifier config is not advisory —
  // both make factual recheck fail closed at runtime and must surface here.
  if (!claimVerification.evaluatorReady || claimVerification.configLoadFailed) {
    warnings.push(claimVerification.recommendation);
  }
  if (!preToolUseHookRegistered) {
    const unread = legacyUnreadHookFile(homeDir, fs.existsSync, fs.readFileSync);
    warnings.push(unread
      ? `ThumbGate hooks are in ${unread}, which Claude Code does not read, so they never run. Run \`thumbgate init\` again to move them to ~/.claude/settings.json.`
      : 'No ThumbGate PreToolUse/BeforeTool hook found in .claude/settings.json, .claude/settings.local.json, ~/.claude/settings.json, ~/.gemini/settings.json, ~/.gemini/config/hooks.json, or .agents/hooks.json. Run `thumbgate init` before expecting gates to fire.'
    );
  }
  // Hooks for Gemini CLI or Antigravity do not guard Claude Code: say so instead of letting the check read as all clear.
  if (registeredHooks.length > 0 && !registeredHooks.some((hook) => hook.agent === 'claude-code')) {
    const labels = [...new Set(registeredHooks.map((hook) => hook.label))].join(', ');
    advisories.push(`ThumbGate hooks are set up for ${labels}, but none for Claude Code. If you also use Claude Code, run \`claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate\`.`);
  }
  if (!gitScale.skipped && !gitScale.ready) {
    warnings.push(gitScale.recommendation);
  }
  if (hookRuntime.stale || hookRuntime.drifted) warnings.push(hookRuntime.recommendation);
  if (registeredHooks.some((hook) => hook.agent === 'gemini')) {
    const unguarded = require('./google-agent-hooks').geminiRuntimeWarning(homeDir);
    if (unguarded) warnings.push(unguarded);
  }

  return {
    generatedAt: new Date().toISOString(),
    projectRoot,
    overallStatus: warnings.length === 0 ? 'ready' : 'needs_attention',
    plugin,
    runtime,
    bootstrap,
    permissions,
    claimVerification,
    preToolUseHookRegistered,
    registeredHooks,
    gitScale,
    hookRuntime,
    progressiveSignoff,
    articleAlignment: {
      runtimeIsolation: runtime.isolated,
      contextConditioning: bootstrap.ready,
      permissionEnvelope: permissions.ready,
      factualClaimRecheck: claimVerification.ready,
      preToolUseHook: preToolUseHookRegistered,
    },
    warnings,
    advisories,
  };
}

function reportToText(report) {
  const lines = [];
  lines.push(`Agent Readiness @ ${report.generatedAt}`);
  lines.push(`Overall: ${report.overallStatus.toUpperCase()}`);
  if (report.plugin && report.plugin.active) {
    lines.push('ThumbGate Claude Code plugin: active (hooks and MCP server come from the plugin; no `thumbgate init` needed)');
  }
  lines.push('');
  lines.push(`Runtime: ${report.runtime.mode}`);
  lines.push(`  Recommendation: ${report.runtime.recommendation}`);
  lines.push(`Bootstrap: ${report.bootstrap.requiredPresent}/${report.bootstrap.requiredCount} required files present`);
  if (report.bootstrap.missingRequired.length > 0) {
    lines.push(`  Missing: ${report.bootstrap.missingRequired.join(', ')}`);
  }
  if (report.gitScale && !report.gitScale.skipped) {
    lines.push(`Git scale: ${report.gitScale.ready ? 'healthy' : 'needs_attention'}`);
    lines.push(`  Recommendation: ${report.gitScale.recommendation}`);
  }
  if (report.hookRuntime && report.hookRuntime.plugin) {
    lines.push(`Hooks: ${report.hookRuntime.recommendation}`);
  } else if (report.hookRuntime && report.hookRuntime.present) {
    lines.push(`Hook runtime: ${report.hookRuntime.runtimeVersion} (${report.hookRuntime.stale ? 'stale' : (report.hookRuntime.drifted ? 'other copies differ' : 'current')})`);
  }
  if (Array.isArray(report.registeredHooks) && report.registeredHooks.length > 0) {
    lines.push('Detected hooks:');
    for (const hook of report.registeredHooks) {
      const label = hook.label || HOOK_AGENT_LABELS[hook.agent] || hook.agent;
      lines.push(`  - ${label} (${hook.event}, ${hook.scope}): ${hook.path}`);
    }
  }
  lines.push(`Permissions: ${report.permissions.profile} (${report.permissions.tier})`);
  lines.push(`  Write-capable tools: ${report.permissions.writeCapableTools.length}`);
  lines.push(`  Recommendation: ${report.permissions.recommendation}`);
  if (report.claimVerification) {
    lines.push(
      `Claim verification: ${report.claimVerification.ready ? 'ready' : 'needs_attention'}`,
      `  Evaluator: ${report.claimVerification.evaluatorReady ? 'present' : 'missing'}`,
      `  Verifiers: ${report.claimVerification.verifierCount} (${report.claimVerification.configSource})`,
      `  Stop hook: ${report.claimVerification.stopHookRegistered ? 'registered' : 'missing'}`,
      `  Recommendation: ${report.claimVerification.recommendation}`,
    );
  }

  if (report.progressiveSignoff && report.progressiveSignoff.recommendations && report.progressiveSignoff.recommendations.length > 0) {
    const signoffSection = formatProgressiveSignoffSection(report.progressiveSignoff);
    if (signoffSection) {
      lines.push('');
      lines.push(signoffSection);
    }
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    report.warnings.forEach((warning) => {
      lines.push(`- ${warning}`);
    });
  }

  if (report.advisories && report.advisories.length > 0) {
    lines.push('');
    lines.push('Advisories (do not affect readiness):');
    report.advisories.forEach((advisory) => {
      lines.push(`- ${advisory}`);
    });
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  summarizeHookRuntime,
  BOOTSTRAP_FILES,
  MCP_PROFILE_TIERS,
  HOOK_AGENT_LABELS,
  detectRuntimeIsolation,
  collectBootstrapFiles,
  summarizePermissionTier,
  summarizeClaimVerification,
  recommendationForClaimState,
  detectStopHookRegistered,
  detectRegisteredPreToolHooks,
  detectPreToolUseHookRegistered,
  summarizeGitScale,
  evaluateProgressiveSignoff,
  formatProgressiveSignoffSection,
  generateAgentReadinessReport,
  reportToText,
  findProjectRoot,
};

if (require.main === module) {
  const report = generateAgentReadinessReport();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(reportToText(report));
  }
}
