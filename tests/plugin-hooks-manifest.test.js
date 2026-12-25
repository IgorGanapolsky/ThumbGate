const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf-8'));
}

// A fresh plugin / desktop-extension install of "thumbgate" wires skills,
// commands, and mcpServers from .claude-plugin/plugin.json. Without a hooks
// lifecycle declared here, ZERO PreToolUse enforcement / recall ships — the
// word "hooks" in keywords[] is a search string, not config. These tests guard
// against a dropped-hooks regression shipping green.

test('plugin manifest declares a hooks lifecycle surface', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  assert.ok(
    Object.prototype.hasOwnProperty.call(plugin, 'hooks'),
    'plugin.json must declare a "hooks" surface so a fresh install enforces',
  );
});

test('plugin hooks resolve to a real, valid hooks manifest', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  const hooks = plugin.hooks;

  let hooksConfig;
  if (typeof hooks === 'string') {
    // Component paths in plugin.json resolve from the plugin root. Only the
    // manifest itself belongs under .claude-plugin/.
    const hooksPath = path.join(root, hooks);
    assert.ok(fs.existsSync(hooksPath), `hooks path must exist: ${hooksPath}`);
    hooksConfig = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
  } else {
    // Inline object form.
    hooksConfig = hooks;
  }

  assert.ok(hooksConfig && typeof hooksConfig === 'object', 'hooks config must be an object');
  const lifecycles = hooksConfig.hooks || hooksConfig;
  assert.ok(lifecycles && typeof lifecycles === 'object', 'hooks config must expose lifecycle events');

  return lifecycles;
});

function loadLifecycles() {
  const plugin = readJson('.claude-plugin/plugin.json');
  const hooks = plugin.hooks;
  let hooksConfig;
  if (typeof hooks === 'string') {
    hooksConfig = JSON.parse(
      fs.readFileSync(path.join(root, hooks), 'utf-8'),
    );
  } else {
    hooksConfig = hooks;
  }
  return hooksConfig.hooks || hooksConfig;
}

function collectHooks(lifecycle) {
  const hooks = [];
  for (const group of lifecycle || []) {
    for (const hook of group.hooks || []) {
      hooks.push(hook);
    }
  }
  return hooks;
}

test('PreToolUse enforcement is wired via ${CLAUDE_PLUGIN_ROOT}', () => {
  const lifecycles = loadLifecycles();
  assert.ok(Array.isArray(lifecycles.PreToolUse), 'PreToolUse lifecycle must be present');

  const matchers = lifecycles.PreToolUse.map((g) => g.matcher).filter(Boolean);
  assert.ok(
    matchers.some((m) => m === '.*'),
    'PreToolUse must match every tool surface',
  );

  const hooks = collectHooks(lifecycles.PreToolUse);
  assert.ok(
    hooks.some((hook) => hook.command === 'node'
      && hook.args?.some((arg) => arg.includes('${CLAUDE_PLUGIN_ROOT}') && arg.includes('hook-pre-tool-use.js'))),
    'PreToolUse must run hook-pre-tool-use.js via ${CLAUDE_PLUGIN_ROOT}',
  );
});

test('UserPromptSubmit recall is wired via ${CLAUDE_PLUGIN_ROOT}', () => {
  const lifecycles = loadLifecycles();
  assert.ok(Array.isArray(lifecycles.UserPromptSubmit), 'UserPromptSubmit lifecycle must be present');

  const hooks = collectHooks(lifecycles.UserPromptSubmit);
  assert.ok(
    hooks.some((hook) => hook.command === 'node'
      && hook.args?.some((arg) => arg.includes('${CLAUDE_PLUGIN_ROOT}') && arg.includes('bin/cli.js'))
      && hook.args?.includes('hook-auto-capture')),
    'UserPromptSubmit must run hook-auto-capture via ${CLAUDE_PLUGIN_ROOT}',
  );
});

test('SessionStart primer is wired via ${CLAUDE_PLUGIN_ROOT}', () => {
  const lifecycles = loadLifecycles();
  assert.ok(Array.isArray(lifecycles.SessionStart), 'SessionStart lifecycle must be present');

  const hooks = collectHooks(lifecycles.SessionStart);
  assert.ok(
    hooks.some((hook) => hook.command === 'node'
      && hook.args?.some((arg) => arg.includes('${CLAUDE_PLUGIN_ROOT}') && arg.includes('bin/cli.js'))
      && hook.args?.includes('session-start')),
    'SessionStart must run session-start via ${CLAUDE_PLUGIN_ROOT}',
  );
});

test('every plugin hook command path is anchored to ${CLAUDE_PLUGIN_ROOT}', () => {
  const lifecycles = loadLifecycles();
  const required = ['PreToolUse', 'UserPromptSubmit', 'SessionStart'];
  for (const event of required) {
    for (const hook of collectHooks(lifecycles[event])) {
      assert.equal(hook.command, 'node', `${event} must use exec-form command syntax`);
      const pathArgs = (hook.args || []).filter((arg) => /[\\/]/.test(arg));
      assert.ok(pathArgs.length > 0, `${event} must provide its script path as an argument`);
      for (const pathArg of pathArgs) {
        assert.ok(
          pathArg.startsWith('${CLAUDE_PLUGIN_ROOT}/'),
          `${event} path must be anchored to \${CLAUDE_PLUGIN_ROOT}: ${pathArg}`,
        );
      }
      assert.ok(
        !/\s/.test(hook.command),
        `${event} executable must not contain shell-tokenized arguments: ${hook.command}`,
      );
    }
  }
});

// AGENT-3838: a plugin install must deny what an npm install denies. scripts/hook-pre-tool-use.js alone let
// `git push --force` and `rm -rf /` through; `thumbgate init` wires `gate-check`, so the plugin runs it too.
test('PreToolUse runs the full gate check (same gates as an npm install)', () => {
  const hooks = collectHooks(loadLifecycles().PreToolUse);
  assert.ok(
    hooks.some((hook) => hook.command === 'node'
      && hook.args?.[0] === '${CLAUDE_PLUGIN_ROOT}/bin/cli.js'
      && hook.args?.[1] === 'gate-check'),
    'PreToolUse must run bin/cli.js gate-check via ${CLAUDE_PLUGIN_ROOT}',
  );
});

// GHSA-8rxm-722f-5g35: since Claude Code 2.1.295 (2026-10-08,
// https://github.com/anthropics/claude-code/releases/tag/v2.1.295), command/HTTP
// PreToolUse hooks support onFailure: "block". Older versions (2.1.292-2.1.294)
// ignore onFailure and fail OPEN on crashes, timeouts, or invalid JSON.
test('every PreToolUse plugin hook fails closed with onFailure="block" and bounded timeout', () => {
  const hooks = collectHooks(loadLifecycles().PreToolUse);
  assert.ok(hooks.length >= 2, 'PreToolUse must declare both hook-pre-tool-use.js and gate-check');
  for (const hook of hooks) {
    assert.equal(
      hook.onFailure,
      'block',
      `PreToolUse hook ${JSON.stringify(hook.args)} must set onFailure: "block"`,
    );
    assert.ok(
      typeof hook.timeout === 'number' && hook.timeout > 0 && hook.timeout <= 30,
      `PreToolUse hook ${JSON.stringify(hook.args)} must set a bounded timeout <= 30s (got ${hook.timeout})`,
    );
  }
});

test('active install and doc surfaces require Claude Code 2.1.295+ for fail-closed onFailure (issue #6975)', () => {
  const surfaces = [
    'README.md',
    'public/index.html',
    'public/install.html',
    'public/js/connect-panel.js',
    'public/whitepaper.html',
    'marketing/videos/scenes2.js',
  ];
  for (const rel of surfaces) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(
      content,
      /\b2\.1\.29[2-4]\b/,
      `${rel} must not advertise Claude Code 2.1.292-2.1.294 (fail-open; onFailure: "block" landed in v2.1.295)`,
    );
    assert.match(
      content,
      /\b2\.1\.295\b/,
      `${rel} must state Claude Code 2.1.295+ minimum`,
    );
  }
});

test('the plugin copy denies a force push and rm -rf / with no npm and no node_modules', () => {
  const cp = require('node:child_process');
  const os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-home-'));
  try {
    for (const command of ['git push --force origin main', 'rm -rf /']) {
      const out = cp.execFileSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'gate-check'], {
        input: JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: home }),
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: root, THUMBGATE_NO_AUTO_UPDATE: '1' },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(JSON.parse(out).hookSpecificOutput?.permissionDecision, 'deny', `${command} must be denied: ${out}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the marketplace install command names this marketplace', () => {
  const market = readJson('.claude-plugin/marketplace.json');
  const entry = market.plugins.find((p) => p.name === 'thumbgate');
  assert.equal(entry.installCommand, `/plugin install thumbgate@${market.name}`);
});
