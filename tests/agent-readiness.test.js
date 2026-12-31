const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  collectBootstrapFiles,
  summarizePermissionTier,
  summarizeClaimVerification,
  generateAgentReadinessReport,
  reportToText,
} = require('../scripts/agent-readiness');

test('collectBootstrapFiles reports missing required context files', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-bootstrap-missing-'));
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), '# Agents\n');

  const readiness = collectBootstrapFiles(projectRoot);

  assert.equal(readiness.ready, false);
  assert.equal(readiness.requiredPresent, 1);
  assert.deepEqual(readiness.missingRequired.sort(), ['.mcp.json', 'CLAUDE.md', 'GEMINI.md']);

  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('summarizePermissionTier exposes write-capable default profile', () => {
  const summary = summarizePermissionTier('default');

  assert.equal(summary.profile, 'default');
  assert.equal(summary.tier, 'builder');
  assert.equal(summary.writeCapable, true);
  assert.ok(summary.writeCapableTools.includes('construct_context_pack'));
});

test('summarizePermissionTier warns when locked profile is too restrictive', () => {
  const summary = summarizePermissionTier('locked');

  assert.equal(summary.profile, 'locked');
  assert.equal(summary.ready, false);
  assert.equal(summary.writeCapable, false);
});

test('summarizePermissionTier exposes dispatch as a safe remote ops tier', () => {
  const summary = summarizePermissionTier('dispatch');

  assert.equal(summary.profile, 'dispatch');
  assert.equal(summary.tier, 'dispatch');
  assert.equal(summary.ready, true);
  assert.equal(summary.writeCapable, false);
  assert.ok(summary.allowedTools.includes('dashboard'));
  assert.ok(summary.allowedTools.includes('get_business_metrics'));
  assert.ok(!summary.allowedTools.includes('start_handoff'));
});

test('summarizeGitScale skips a non-git project root', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-nongit-'));
  const { summarizeGitScale } = require('../scripts/agent-readiness');
  const summary = summarizeGitScale(projectRoot);
  assert.equal(summary.skipped, true);
  assert.equal(summary.ready, true);
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('summarizeGitScale evaluates a real git repo root', () => {
  const { summarizeGitScale } = require('../scripts/agent-readiness');
  const summary = summarizeGitScale(path.join(__dirname, '..'));
  assert.equal(summary.skipped, false);
  assert.ok(typeof summary.ready === 'boolean');
  assert.ok(summary.scorecard);
});

test('generateAgentReadinessReport includes a gitScale section', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-git-scale-ready-'));
  for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    fs.writeFileSync(path.join(projectRoot, fileName), `# ${fileName}\n`);
  }
  fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default' });
  assert.ok(report.gitScale);
  assert.equal(report.gitScale.skipped, true);
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('generateAgentReadinessReport aligns bootstrap and permission findings', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-bootstrap-ready-'));
  for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    fs.writeFileSync(path.join(projectRoot, fileName), `# ${fileName}\n`);
  }
  fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.thumbgate', 'config.json'), JSON.stringify({ version: 1 }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }],
    },
  }, null, 2));

  const previousContainer = process.env.container;
  process.env.container = '1';
  const report = generateAgentReadinessReport({
    projectRoot,
    mcpProfile: 'default',
  });
  if (previousContainer === undefined) delete process.env.container;
  else process.env.container = previousContainer;

  assert.equal(report.bootstrap.ready, true);
  assert.equal(report.permissions.profile, 'default');
  assert.equal(report.articleAlignment.contextConditioning, true);
  assert.equal(report.articleAlignment.permissionEnvelope, true);
  assert.equal(report.articleAlignment.runtimeIsolation, true);
  assert.equal(report.articleAlignment.preToolUseHook, true);
  assert.equal(report.claimVerification.evaluatorReady, true);
  assert.equal(report.preToolUseHookRegistered, true);
  assert.equal(report.overallStatus, 'ready');

  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('generateAgentReadinessReport treats a host runtime as advisory, not a readiness failure', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-host-runtime-'));
  for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    fs.writeFileSync(path.join(projectRoot, fileName), `# ${fileName}\n`);
  }
  fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.thumbgate', 'config.json'), JSON.stringify({ version: 1 }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }],
    },
  }, null, 2));

  const previous = { container: process.env.container, CONTAINER: process.env.CONTAINER };
  delete process.env.container;
  delete process.env.CONTAINER;
  const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default' });
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  assert.ok(!report.warnings.includes(report.runtime.recommendation));
  if (!report.runtime.isolated) {
    assert.ok(report.advisories.includes(report.runtime.recommendation));
    assert.match(reportToText(report), /Advisories \(do not affect readiness\):/);
  }
  assert.equal(report.overallStatus, 'ready');
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('generateAgentReadinessReport needs attention without PreToolUse hook', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-no-pretool-'));
  for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    fs.writeFileSync(path.join(projectRoot, fileName), `# ${fileName}\n`);
  }
  fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.thumbgate', 'config.json'), JSON.stringify({ version: 1 }, null, 2));
  fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'npx thumbgate hook-stop-anti-claim' }] }] },
  }, null, 2));

  const previousContainer = process.env.container;
  process.env.container = '1';
  const report = generateAgentReadinessReport({
    projectRoot,
    mcpProfile: 'default',
    homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-empty-home-')),
  });
  if (previousContainer === undefined) delete process.env.container;
  else process.env.container = previousContainer;

  assert.equal(report.preToolUseHookRegistered, false);
  assert.equal(report.overallStatus, 'needs_attention');
  assert.ok(report.warnings.some((w) => /PreToolUse/i.test(w)));
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('summarizeClaimVerification reports shipped default verifiers in this repo', () => {
  const summary = summarizeClaimVerification(path.join(__dirname, '..'));
  assert.equal(summary.evaluatorReady, true);
  assert.ok(summary.verifierCount >= 1);
  assert.equal(summary.stopHookRegistered, true);
  assert.equal(summary.ready, true);
  assert.match(summary.recommendation, /ready/i);
});

test('summarizeClaimVerification reports missing evaluator module', () => {
  const summary = summarizeClaimVerification(path.join(__dirname, '..'), {
    resolveEvaluator: () => {
      throw new Error('missing module');
    },
    loadVerifierConfig: () => () => ({ verifiers: [], source: 'none' }),
  });
  assert.equal(summary.evaluatorReady, false);
  assert.equal(summary.ready, false);
  assert.match(summary.recommendation, /missing/i);
});

test('summarizeClaimVerification reports zero verifiers and missing stop hook', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-claim-readiness-'));
  try {
    const noVerifiers = summarizeClaimVerification(projectRoot, {
      resolveEvaluator: () => 'ok',
      loadVerifierConfig: () => () => ({ verifiers: [], source: 'none' }),
    });
    assert.equal(noVerifiers.evaluatorReady, true);
    assert.equal(noVerifiers.verifierCount, 0);
    assert.equal(noVerifiers.stopHookRegistered, false);
    assert.equal(noVerifiers.ready, false);
    assert.match(noVerifiers.recommendation, /No claim verifiers configured/i);

    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo noop' }] }],
      },
    }));
    const noStopHook = summarizeClaimVerification(projectRoot, {
      resolveEvaluator: () => 'ok',
      loadVerifierConfig: () => () => ({ verifiers: [{ id: 'x' }], source: 'test' }),
    });
    assert.equal(noStopHook.verifierCount, 1);
    assert.equal(noStopHook.stopHookRegistered, false);
    assert.match(noStopHook.recommendation, /Stop anti-claim hook is not registered/i);

    fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'node scripts/hook-stop-anti-claim.js' }] }],
      },
    }));
    const ready = summarizeClaimVerification(projectRoot, {
      resolveEvaluator: () => 'ok',
      loadVerifierConfig: () => () => ({ verifiers: [{ id: 'x' }, { id: 'y' }], source: 'injected' }),
    });
    assert.equal(ready.ready, true);
    assert.equal(ready.stopHookRegistered, true);
    assert.match(ready.recommendation, /2 verifier/);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('summarizeClaimVerification fails closed on config load errors and corrupt settings', () => {
  const configError = summarizeClaimVerification(path.join(__dirname, '..'), {
    resolveEvaluator: () => 'ok',
    loadVerifierConfig: () => () => {
      throw new Error('bad config');
    },
  });
  assert.match(configError.recommendation, /failed to load: bad config/);

  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-claim-bad-settings-'));
  try {
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), '{not-json');
    const badSettings = summarizeClaimVerification(projectRoot, {
      resolveEvaluator: () => 'ok',
      loadVerifierConfig: () => () => ({ verifiers: [{ id: 'x' }], source: 'test' }),
    });
    assert.equal(badSettings.stopHookRegistered, false);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('reportToText includes claim verification status', () => {
  const report = generateAgentReadinessReport({
    projectRoot: path.join(__dirname, '..'),
    mcpProfile: 'default',
  });
  const text = reportToText(report);
  assert.match(text, /Claim verification:/i);
  assert.match(text, /Evaluator:/i);
  assert.match(text, /Stop hook:/i);
});

test('generateAgentReadinessReport warns when claim verifier config fails to load', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-claim-ready-warn-'));
  try {
    for (const fileName of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      fs.writeFileSync(path.join(projectRoot, fileName), `# ${fileName}\n`);
    }
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    fs.mkdirSync(path.join(projectRoot, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.thumbgate', 'config.json'), JSON.stringify({ version: 1 }));

    // Force a load failure through summarizeClaimVerification deps by writing
    // a malformed project config that is discovered first.
    fs.writeFileSync(path.join(projectRoot, '.thumbgate', 'claim-verifiers.json'), '{not-json');

    const previousContainer = process.env.container;
    process.env.container = '1';
    const report = generateAgentReadinessReport({
      projectRoot,
      mcpProfile: 'default',
    });
    if (previousContainer === undefined) delete process.env.container;
    else process.env.container = previousContainer;

    assert.equal(report.claimVerification.configLoadFailed, true);
    assert.equal(report.overallStatus, 'needs_attention');
    assert.ok(report.warnings.some((w) => /failed to load/i.test(w)));
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('doctor sees the hooks a default init writes to ~/.claude/settings.json', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-fresh-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-fresh-home-'));
  try {
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node "/x/thumbgate/bin/cli.js" gate-check' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'node "/x/thumbgate/bin/cli.js" claim-stop-check' }] }],
      },
    }));
    const previousContainer = process.env.container;
    process.env.container = '1';
    const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    if (previousContainer === undefined) delete process.env.container;
    else process.env.container = previousContainer;

    assert.equal(report.preToolUseHookRegistered, true, 'machine-wide hook is found');
    assert.equal(report.claimVerification.stopHookRegistered, true, 'claim-stop-check counts as the stop gate');
    assert.equal(report.bootstrap.ready, false, 'AGENTS.md / CLAUDE.md / GEMINI.md are still reported missing');
    assert.ok(report.advisories.includes(report.bootstrap.recommendation), 'missing context files are advice');
    assert.equal(report.overallStatus, 'ready', 'a fresh project passes doctor right after init');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doctor fails when hooks are only in ~/.claude/settings.local.json, which Claude Code does not read', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-fresh-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-fresh-home-'));
  try {
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.local.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node "/x/thumbgate/bin/cli.js" gate-check' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'node "/x/thumbgate/bin/cli.js" claim-stop-check' }] }],
      },
    }));
    const previousContainer = process.env.container;
    process.env.container = '1';
    const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    if (previousContainer === undefined) delete process.env.container;
    else process.env.container = previousContainer;

    assert.equal(report.preToolUseHookRegistered, false, 'an unread file does not count as wired');
    assert.ok(report.warnings.some((w) => /does not read/.test(w) && /settings\.local\.json/.test(w)), 'doctor names the unread file');
    assert.notEqual(report.overallStatus, 'ready');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('a missing .mcp.json still fails doctor', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-no-mcp-'));
  try {
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] }] },
    }));
    const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir: null });
    assert.ok(report.warnings.includes(report.bootstrap.recommendation));
    assert.equal(report.overallStatus, 'needs_attention');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('doctor warns when the hooks run an older cached ThumbGate than the installed package', () => {
  const { summarizeHookRuntime, reportToText: toText } = require('../scripts/agent-readiness');
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-runtime-home-'));
  try {
    assert.deepEqual(summarizeHookRuntime(null, '1.54.0'), { checked: false });
    assert.equal(summarizeHookRuntime(homeDir, '1.54.0').present, false);

    const pkgDir = path.join(homeDir, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '1.53.0' }));

    const stale = summarizeHookRuntime(homeDir, '1.54.0');
    assert.equal(stale.stale, true);
    assert.match(stale.recommendation, /1\.53\.0.*1\.54\.0.*thumbgate self-update --all/);

    const report = generateAgentReadinessReport({ projectRoot: path.join(__dirname, '..'), mcpProfile: 'default', homeDir, packageVersion: '1.54.0' });
    assert.ok(report.warnings.some((w) => /~\/\.thumbgate\/runtime/.test(w)));
    assert.equal(report.overallStatus, 'needs_attention');
    assert.match(toText(report), /Hook runtime: 1\.53\.0 \(stale\)/);

    assert.equal(summarizeHookRuntime(homeDir, '1.53.0').stale, false);
    const current = generateAgentReadinessReport({ projectRoot: path.join(__dirname, '..'), mcpProfile: 'default', homeDir, packageVersion: '1.53.0' });
    assert.ok(!current.warnings.some((w) => /~\/\.thumbgate\/runtime/.test(w)));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doctor recognizes Gemini CLI BeforeTool hook in ~/.gemini/settings.json and ignores stale PreToolUse', () => {
  const { spawnSync } = require('node:child_process');
  const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-gemini-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-gemini-home-'));
  try {
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    const geminiPath = path.join(homeDir, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
    // Stale PreToolUse must not count for Gemini CLI.
    fs.writeFileSync(geminiPath, JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }],
      },
    }));
    const staleReport = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(staleReport.preToolUseHookRegistered, false);
    assert.deepEqual(staleReport.registeredHooks, []);
    assert.equal(staleReport.overallStatus, 'needs_attention');

    // Valid BeforeTool counts as Gemini CLI and doctor exits 0.
    fs.writeFileSync(geminiPath, JSON.stringify({
      hooks: {
        BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }],
      },
    }));
    const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(report.preToolUseHookRegistered, true);
    assert.equal(report.overallStatus, 'ready');
    assert.deepEqual(report.registeredHooks, [{
      agent: 'gemini',
      label: 'Gemini CLI',
      event: 'BeforeTool',
      scope: 'user',
      path: geminiPath,
    }]);
    assert.match(reportToText(report), /Detected hooks:\n  - Gemini CLI \(BeforeTool, user\):/);

    const env = { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' };
    const run = spawnSync(process.execPath, [CLI, 'doctor'], { cwd: projectRoot, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Gemini CLI \(BeforeTool, user\)/);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doctor recognizes Antigravity hooks in ~/.gemini/config/hooks.json and workspace .agents/hooks.json', () => {
  const { spawnSync } = require('node:child_process');
  const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-agy-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-agy-home-'));
  try {
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    const userHooks = path.join(homeDir, '.gemini', 'config', 'hooks.json');
    const projectHooks = path.join(projectRoot, '.agents', 'hooks.json');

    // PreInvocation-only or non-ThumbGate hooks must not count as a pre-tool gate.
    fs.mkdirSync(path.dirname(userHooks), { recursive: true });
    fs.writeFileSync(userHooks, JSON.stringify({
      thumbgate: { PreInvocation: [{ type: 'command', command: 'thumbgate antigravity-notes' }] },
      linter: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: './lint.sh' }] }] },
    }));
    const noGate = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(noGate.preToolUseHookRegistered, false);
    assert.equal(noGate.overallStatus, 'needs_attention');

    // User-level ~/.gemini/config/hooks.json passes doctor.
    fs.writeFileSync(userHooks, JSON.stringify({
      thumbgate: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'thumbgate gate-check', timeout: 30 }] }],
        PreInvocation: [{ type: 'command', command: 'thumbgate antigravity-notes', timeout: 10 }],
      },
    }));
    const userReport = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(userReport.preToolUseHookRegistered, true);
    assert.equal(userReport.overallStatus, 'ready');
    assert.deepEqual(userReport.registeredHooks, [{
      agent: 'antigravity',
      label: 'Antigravity',
      event: 'PreToolUse',
      scope: 'user',
      path: userHooks,
    }]);
    assert.match(reportToText(userReport), /Antigravity \(PreToolUse, user\)/);

    const env = { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' };
    const userRun = spawnSync(process.execPath, [CLI, 'doctor'], { cwd: projectRoot, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(userRun.status, 0, userRun.stdout + userRun.stderr);
    assert.match(userRun.stdout, /Antigravity \(PreToolUse, user\)/);

    // Workspace-level .agents/hooks.json passes doctor even without ~/.gemini/config/hooks.json.
    fs.rmSync(userHooks, { force: true });
    fs.mkdirSync(path.dirname(projectHooks), { recursive: true });
    fs.writeFileSync(projectHooks, JSON.stringify({
      thumbgate: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'thumbgate gate-check', timeout: 30 }] }],
      },
    }));
    const projectReport = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(projectReport.preToolUseHookRegistered, true);
    assert.equal(projectReport.overallStatus, 'ready');
    assert.deepEqual(projectReport.registeredHooks, [{
      agent: 'antigravity',
      label: 'Antigravity',
      event: 'PreToolUse',
      scope: 'project',
      path: projectHooks,
    }]);
    assert.match(reportToText(projectReport), /Antigravity \(PreToolUse, project\)/);

    const projectRun = spawnSync(process.execPath, [CLI, 'doctor'], { cwd: projectRoot, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(projectRun.status, 0, projectRun.stdout + projectRun.stderr);
    assert.match(projectRun.stdout, /Antigravity \(PreToolUse, project\)/);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doctor reports each agent when Claude Code, Gemini CLI, and Antigravity hooks coexist', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-multi-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-multi-home-'));
  try {
    fs.writeFileSync(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: { thumbgate: {} } }));
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] },
    }));
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), JSON.stringify({
      hooks: { BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] },
    }));
    fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'hooks.json'), JSON.stringify({
      thumbgate: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] },
    }));
    fs.mkdirSync(path.join(projectRoot, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.agents', 'hooks.json'), JSON.stringify({
      thumbgate: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] },
    }));

    const report = generateAgentReadinessReport({ projectRoot, mcpProfile: 'default', homeDir });
    assert.equal(report.overallStatus, 'ready');
    assert.deepEqual(
      report.registeredHooks.map((h) => `${h.agent}:${h.event}:${h.scope}`),
      [
        'claude-code:PreToolUse:user',
        'gemini:BeforeTool:user',
        'antigravity:PreToolUse:user',
        'antigravity:PreToolUse:project',
      ],
    );
    const text = reportToText(report);
    assert.match(text, /Claude Code \(PreToolUse, user\)/);
    assert.match(text, /Gemini CLI \(BeforeTool, user\)/);
    assert.match(text, /Antigravity \(PreToolUse, user\)/);
    assert.match(text, /Antigravity \(PreToolUse, project\)/);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('doctor says Claude Code is not covered when only Gemini CLI has a hook', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-only-gemini-project-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-only-gemini-home-'));
  try {
    const geminiPath = path.join(homeDir, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
    fs.writeFileSync(geminiPath, JSON.stringify({ hooks: { BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] } }));
    const report = generateAgentReadinessReport({ projectRoot, homeDir, plugin: {} });
    assert.ok(report.advisories.some((line) => /Gemini CLI, but none for Claude Code/.test(line)), report.advisories.join('\n'));
    fs.mkdirSync(path.join(projectRoot, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] } }));
    const both = generateAgentReadinessReport({ projectRoot, homeDir, plugin: {} });
    assert.ok(!both.advisories.some((line) => /none for Claude Code/.test(line)));
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
