'use strict';

/**
 * Tests for scripts/auto-wire-hooks.js
 *
 * Verifies:
 *   1. Claude Code detection and wiring
 *   2. Codex detection and wiring
 *   3. Gemini detection and wiring
 *   4. Preserving existing hooks
 *   5. Dry-run mode
 *   6. Idempotent (running twice doesn't duplicate)
 *   7. Invalid/missing settings file handling
 *   8. Agent auto-detection
 */

const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const path = require('path');
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');

// Keep the hook bundle the same on every machine: PreSkillShellCommand is wired only
// when the local `claude` is 2.1.332+, and tests/skill-shell-gate.test.js covers it.
process.env.THUMBGATE_SKILL_SHELL_HOOK = '0';
// An exported CODEX_HOME would send the Codex cases into the real profile.
delete process.env.CODEX_HOME;

// The launcher path is read from HOME when the installer loads: keep what these tests write out of the real one.
process.env.HOME = process.env.USERPROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-test-home-'));

const {
  detectAgent,
  wireHooks,
  wireClaudeHooks,
  wireCodexHooks,
  wireGeminiHooks,
  wireAntigravityHooks,
  wireForgeHooks,
  hookAlreadyPresent,
  loadJsonFile,
  parseFlags,
  CLAUDE_HOOKS,
  preToolHookCommand,
  claimStopHookCommand,
  userPromptHookCommand,
  sessionStartHookCommand,
  pruneStaleFileHooks,
  pruneStaleHooksInFile,
  claudeProjectSettingsPath,
} = require('../scripts/auto-wire-hooks');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-wire-hooks-test-'));
}

describe('auto-wire-hooks', () => {
  // --- detectAgent ---

  describe('detectAgent', () => {
    test('returns claude-code when flag is "claude-code"', () => {
      assert.equal(detectAgent('claude-code'), 'claude-code');
    });

    test('returns claude-code when flag is "claude"', () => {
      assert.equal(detectAgent('claude'), 'claude-code');
    });

    test('returns codex when flag is "codex"', () => {
      assert.equal(detectAgent('codex'), 'codex');
    });

    test('returns gemini when flag is "gemini"', () => {
      assert.equal(detectAgent('gemini'), 'gemini');
    });

    test('returns forge when flag is "forge"', () => {
      assert.equal(detectAgent('forge'), 'forge');
    });

    test('returns forge when flag is "forgecode"', () => {
      assert.equal(detectAgent('forgecode'), 'forge');
    });

    test('returns forge when flag is "forge-code"', () => {
      assert.equal(detectAgent('forge-code'), 'forge');
    });

    test('returns null for unknown agent', () => {
      assert.equal(detectAgent('unknown-agent'), null);
    });

    test('auto-detects claude-code from HOME/.claude', () => {
      const tmpDir = makeTmpDir();
      fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
      const origHome = process.env.HOME;
      process.env.HOME = tmpDir;
      try {
        assert.equal(detectAgent(undefined), 'claude-code');
      } finally {
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('auto-detects codex from HOME/.codex', () => {
      const tmpDir = makeTmpDir();
      fs.mkdirSync(path.join(tmpDir, '.codex'), { recursive: true });
      const origHome = process.env.HOME;
      process.env.HOME = tmpDir;
      try {
        // Make sure .claude doesn't exist so it falls through to codex
        assert.equal(detectAgent(undefined), 'codex');
      } finally {
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('returns null when no agent config found', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      const origCwd = process.cwd();
      process.env.HOME = tmpDir;
      // This repo ships .cursor/hooks.json (Cursor cloud agents), so detect from an empty folder.
      process.chdir(tmpDir);
      try {
        assert.equal(detectAgent(undefined), null);
      } finally {
        process.chdir(origCwd);
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- hookAlreadyPresent ---

  describe('hookAlreadyPresent', () => {
    test('returns false for empty array', () => {
      assert.equal(hookAlreadyPresent([], 'bash foo.sh'), false);
    });

    test('returns false for null', () => {
      assert.equal(hookAlreadyPresent(null, 'bash foo.sh'), false);
    });

    test('returns true when command exists', () => {
      const hooks = [
        { hooks: [{ type: 'command', command: 'bash foo.sh' }] },
      ];
      assert.equal(hookAlreadyPresent(hooks, 'bash foo.sh'), true);
    });

    test('returns false when different command', () => {
      const hooks = [
        { hooks: [{ type: 'command', command: 'bash bar.sh' }] },
      ];
      assert.equal(hookAlreadyPresent(hooks, 'bash foo.sh'), false);
    });
  });

  // --- parseFlags ---

  describe('parseFlags', () => {
    test('parses --dry-run', () => {
      const flags = parseFlags(['--dry-run']);
      assert.equal(flags.dryRun, true);
    });

    test('parses --agent=claude-code', () => {
      const flags = parseFlags(['--agent=claude-code']);
      assert.equal(flags.agent, 'claude-code');
    });

    test('parses --wire-hooks', () => {
      const flags = parseFlags(['--wire-hooks']);
      assert.equal(flags.wireHooks, true);
    });

    test('returns empty for no args', () => {
      const flags = parseFlags([]);
      assert.deepStrictEqual(flags, {});
    });
  });

  // --- wireClaudeHooks ---

  describe('wireClaudeHooks', () => {
    test('creates settings file and wires the full Claude hook bundle', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      const sharedSettingsPath = path.join(tmpDir, '.claude', 'settings.json');

      try {
        const result = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 9);

        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.ok(settings.hooks.PreToolUse, 'PreToolUse should exist');
        assert.ok(settings.hooks.UserPromptSubmit, 'UserPromptSubmit should exist');
        assert.ok(settings.hooks.PostToolUse, 'PostToolUse should exist');
        assert.ok(settings.hooks.SessionStart, 'SessionStart should exist');
        assert.ok(settings.hooks.Stop, 'Stop should exist');
        assert.ok(settings.statusLine, 'statusLine should exist');

        // Check PreToolUse has matcher and fail-closed onFailure (GHSA-8rxm-722f-5g35)
        // without a short hook timeout that could abort cold-cache shim bootstrap.
        const preToolEntry = settings.hooks.PreToolUse[0];
        assert.equal(preToolEntry.matcher, '.*');
        assert.equal(preToolEntry.hooks[0].command, preToolHookCommand());
        assert.equal(preToolEntry.hooks[0].onFailure, 'block');
        assert.equal(preToolEntry.hooks[0].timeout, undefined);

        const promptEntry = settings.hooks.UserPromptSubmit[0];
        assert.equal(promptEntry.hooks[0].command, userPromptHookCommand());

        const postToolEntry = settings.hooks.PostToolUse[0];
        assert.equal(postToolEntry.hooks[0].command, require('../scripts/hook-runtime').cacheUpdateHookCommand());
        assert.equal(settings.hooks.PostToolUse.length, 3);
        assert.equal(settings.hooks.PostToolUse[1].matcher, '^(?:Bash|Shell|bash)$|teams.*(send|reply|post_message)');
        assert.match(settings.hooks.PostToolUse[1].hooks[0].command, /observe-tool-result/);
        assert.equal(settings.hooks.PostToolUse[2].matcher, '^(?:WebFetch|WebSearch|Bash|Shell|bash)$|^mcp__');
        assert.match(settings.hooks.PostToolUse[2].hooks[0].command, /tool-result-scan/);
        assert.equal(settings.hooks.PostToolUseFailure.length, 1);
        assert.equal(settings.hooks.PostToolUseFailure[0].matcher, settings.hooks.PostToolUse[1].matcher);
        assert.match(settings.hooks.PostToolUseFailure[0].hooks[0].command, /observe-tool-result/);

        const sessionEntry = settings.hooks.SessionStart[0];
        assert.equal(sessionEntry.hooks[0].command, sessionStartHookCommand());
        const stopEntry = settings.hooks.Stop[0];
        assert.equal(stopEntry.hooks[0].command, claimStopHookCommand());
        assert.equal(settings.statusLine.command, require('../scripts/hook-runtime').statuslineCommand());
        const sharedSettings = JSON.parse(fs.readFileSync(sharedSettingsPath, 'utf8'));
        assert.equal(sharedSettings.statusLine.command, require('../scripts/hook-runtime').statuslineCommand());
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('upgrades existing PreToolUse hook in place with onFailure="block" (GHSA-8rxm-722f-5g35)', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.claude');
      const settingsPath = path.join(settingsDir, 'settings.json');
      const sharedSettingsPath = settingsPath;
      fs.mkdirSync(settingsDir, { recursive: true });
      const cmd = preToolHookCommand();
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: '.*', hooks: [{ type: 'command', command: cmd }] },
          ],
        },
      }, null, 2));

      try {
        const first = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(first.changed, true);
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(settings.hooks.PreToolUse.length, 1);
        assert.equal(settings.hooks.PreToolUse[0].hooks[0].onFailure, 'block');
        assert.equal(settings.hooks.PreToolUse[0].hooks[0].timeout, undefined);

        // Second run must be idempotent
        const second = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(second.changed, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('upgrades existing tool-result-scan PostToolUse matcher in place to include shell tools', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.claude');
      const settingsPath = path.join(settingsDir, 'settings.json');
      fs.mkdirSync(settingsDir, { recursive: true });
      const scanCmd = require('../scripts/hook-runtime').toolResultScanHookCommand();
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: '^(?:WebFetch|WebSearch)$|^mcp__',
              hooks: [
                { type: 'command', command: 'echo user-web-hook' },
                { type: 'command', command: scanCmd },
              ],
            },
          ],
        },
      }, null, 2));
      try {
        const first = wireClaudeHooks({ settingsPath, sharedSettingsPath: settingsPath });
        assert.equal(first.changed, true);
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const userEntry = settings.hooks.PostToolUse.find((g) => g.hooks.some((h) => h.command === 'echo user-web-hook'));
        assert.equal(userEntry.matcher, '^(?:WebFetch|WebSearch)$|^mcp__');
        assert.equal(userEntry.hooks.length, 1);
        const scanEntry = settings.hooks.PostToolUse.find((g) => g.hooks.some((h) => h.command === scanCmd));
        assert.equal(scanEntry.matcher, '^(?:WebFetch|WebSearch|Bash|Shell|bash)$|^mcp__');
        assert.equal(wireClaudeHooks({ settingsPath, sharedSettingsPath: settingsPath }).changed, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('preserves existing hooks', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.claude');
      const settingsPath = path.join(settingsDir, 'settings.local.json');
      const sharedSettingsPath = path.join(settingsDir, 'settings.json');

      fs.mkdirSync(settingsDir, { recursive: true });
      // The script must exist: hooks that point at a missing script behind bash or node are pruned.
      const existingScript = path.join(tmpDir, 'existing-hook.sh');
      fs.writeFileSync(existingScript, '#!/bin/sh\n');
      const existingCommand = `bash ${existingScript}`;
      const existing = {
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'command', command: existingCommand }] },
          ],
        },
        otherKey: 'preserved',
      };
      fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2) + '\n');

      try {
        const result = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(result.changed, true);

        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(settings.otherKey, 'preserved');
        // Existing hook + new hook = 2 entries in PreToolUse
        assert.equal(settings.hooks.PreToolUse.length, 2);
        assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, existingCommand);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('idempotent — running twice does not duplicate', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      const sharedSettingsPath = path.join(tmpDir, '.claude', 'settings.json');

      try {
        const result1 = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(result1.changed, true);
        assert.equal(result1.added.length, 9);

        const result2 = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(result2.changed, false);
        assert.equal(result2.added.length, 0);

        // Verify only one entry per lifecycle
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(settings.hooks.PreToolUse.length, 1);
        assert.equal(settings.hooks.UserPromptSubmit.length, 1);
        assert.equal(settings.hooks.PostToolUse.length, 3);
        assert.match(settings.hooks.PostToolUse[1].hooks[0].command, /observe-tool-result/);
        assert.equal(settings.hooks.PostToolUseFailure.length, 1);
        assert.equal(settings.hooks.SessionStart.length, 1);
        assert.equal(settings.hooks.Stop.length, 1);
        assert.ok(settings.statusLine);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dry-run does not write file', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.claude', 'settings.local.json');
      const sharedSettingsPath = path.join(tmpDir, '.claude', 'settings.json');

      try {
        const result = wireClaudeHooks({ settingsPath, sharedSettingsPath, dryRun: true });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 9);
        assert.equal(fs.existsSync(settingsPath), false);
        assert.equal(fs.existsSync(sharedSettingsPath), false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('handles malformed JSON gracefully', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.claude');
      const settingsPath = path.join(settingsDir, 'settings.local.json');
      const sharedSettingsPath = path.join(settingsDir, 'settings.json');

      fs.mkdirSync(settingsDir, { recursive: true });
      fs.writeFileSync(settingsPath, '{ invalid json !!!');

      try {
        const result = wireClaudeHooks({ settingsPath, sharedSettingsPath });
        assert.equal(result.changed, true);
        // Should recover and write valid JSON
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.ok(settings.hooks.PreToolUse);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- wireCodexHooks ---

  describe('wireCodexHooks', () => {
    test('creates config and wires the full Codex hook bundle plus status line', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.codex', 'config.json');

      try {
        const result = wireCodexHooks({ settingsPath });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 7);
        assert.equal(result.added[0].lifecycle, 'PreToolUse');

        const config = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(config.hooks, undefined, 'Codex ignores config.json hooks, so none are written there');
        const { hooks } = JSON.parse(fs.readFileSync(path.join(tmpDir, '.codex', 'hooks.json'), 'utf8'));
        assert.ok(hooks.PreToolUse);
        assert.ok(hooks.UserPromptSubmit);
        assert.ok(hooks.PostToolUse);
        assert.ok(hooks.SessionStart);
        assert.ok(config.statusLine);
        assert.equal(hooks.PreToolUse[0].hooks[0].command, require('../scripts/hook-runtime').codexPreToolHookCommand());
        assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, require('../scripts/hook-runtime').codexUserPromptHookCommand());
        assert.equal(hooks.PostToolUse[0].hooks[0].command, require('../scripts/hook-runtime').codexCacheUpdateHookCommand());
        assert.equal(hooks.PostToolUse.length, 2);
        assert.match(hooks.PostToolUse[1].hooks[0].command, /observe-tool-result/);
        assert.equal(hooks.PostToolUseFailure, undefined);
        assert.equal(hooks.SessionStart[0].hooks[0].command, require('../scripts/hook-runtime').codexSessionStartHookCommand());
        assert.equal(config.statusLine.command, require('../scripts/hook-runtime').codexStatuslineCommand());
        const toml = fs.readFileSync(path.join(tmpDir, '.codex', 'config.toml'), 'utf8');
        assert.match(toml, /\[hooks\.user_prompt_submit\]/);
        assert.match(toml, /hook-auto-capture/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('idempotent for codex', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.codex', 'config.json');

      try {
        wireCodexHooks({ settingsPath });
        const result2 = wireCodexHooks({ settingsPath });
        assert.equal(result2.changed, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('replaces legacy codex hooks, takes them out of config.json and keeps other tools', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.codex');
      const settingsPath = path.join(settingsDir, 'config.json');
      const hooksPath = path.join(settingsDir, 'hooks.json');
      const legacy = { type: 'command', command: '/tmp/generate-pretool-hook.sh' };

      fs.mkdirSync(settingsDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({
        model: 'keep-me',
        hooks: { PreToolUse: [{ hooks: [legacy, { type: 'command', command: 'other-tool pre' }] }] },
      }));
      fs.writeFileSync(hooksPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [legacy] }] } }));

      try {
        const result = wireCodexHooks({ settingsPath });
        assert.equal(result.changed, true);
        assert.ok(result.added.some((entry) => entry.command.includes('replaced legacy ThumbGate hook')));

        const { hooks } = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
        assert.equal(hooks.PreToolUse.length, 1);
        assert.equal(hooks.PreToolUse[0].hooks[0].command, require('../scripts/hook-runtime').codexPreToolHookCommand());
        const config = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(config.model, 'keep-me');
        assert.deepEqual(config.hooks, { PreToolUse: [{ hooks: [{ type: 'command', command: 'other-tool pre' }] }] });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('updates only the codex status line when hooks are already present', () => {
      const tmpDir = makeTmpDir();
      const settingsDir = path.join(tmpDir, '.codex');
      const settingsPath = path.join(settingsDir, 'config.json');

      fs.mkdirSync(settingsDir, { recursive: true });

      try {
        wireCodexHooks({ settingsPath });
        const seededConfig = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        seededConfig.statusLine = { type: 'command', command: 'thumbgate statusline --old' };
        fs.writeFileSync(settingsPath, JSON.stringify(seededConfig, null, 2) + '\n');

        const result = wireCodexHooks({ settingsPath });
        assert.equal(result.changed, true);
        assert.deepStrictEqual(result.added, [{
          lifecycle: 'statusLine',
          command: require('../scripts/hook-runtime').codexStatuslineCommand(),
        }]);

        const config = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(config.statusLine.command, require('../scripts/hook-runtime').codexStatuslineCommand());
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dry-run for codex reports changes without writing config', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.codex', 'config.json');

      try {
        const result = wireCodexHooks({ settingsPath, dryRun: true });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 7);
        assert.equal(fs.existsSync(settingsPath), false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- wireGeminiHooks ---

  describe('wireGeminiHooks', () => {
    const inTmp = (fn) => () => {
      const tmpDir = makeTmpDir();
      try { fn(path.join(tmpDir, '.gemini', 'settings.json')); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    };
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

    test("wires Gemini CLI's own event names, never Claude Code's", inTmp((settingsPath) => {
      const result = wireGeminiHooks({ settingsPath });
      assert.equal(result.changed, true);
      assert.deepEqual(result.added.map((h) => h.lifecycle), ['BeforeTool', 'BeforeAgent']);
      assert.deepEqual(Object.keys(read(settingsPath).hooks), ['BeforeTool', 'BeforeAgent']);
    }));

    test('idempotent for gemini', inTmp((settingsPath) => {
      wireGeminiHooks({ settingsPath });
      assert.equal(wireGeminiHooks({ settingsPath }).changed, false);
    }));

    test("replaces the PreToolUse and UserPromptSubmit entries older releases wrote and keeps the user's hooks", inTmp((settingsPath) => {
      const mine = { matcher: 'write_file', hooks: [{ type: 'command', command: './my-lint.sh' }] };
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'x', hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate-hook gate-check' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'thumbgate-hook hook-auto-capture' }] }],
        BeforeTool: [mine],
      } }));
      wireGeminiHooks({ settingsPath });
      const settings = read(settingsPath);
      assert.equal(settings.theme, 'x');
      assert.deepEqual(Object.keys(settings.hooks).sort(), ['BeforeAgent', 'BeforeTool']);
      assert.deepEqual(settings.hooks.BeforeTool[0], mine);
      assert.equal(settings.hooks.BeforeTool.length, 2);
    }));

    test("keeps the user's command when it shares a matcher group with ours", inTmp((settingsPath) => {
      const audit = { type: 'command', command: './my-audit.sh' };
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'thumbgate-hook gate-check' }, audit] }],
        BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: 'old/thumbgate gate-check' }, audit] }],
      } }));
      wireGeminiHooks({ settingsPath });
      const { hooks } = read(settingsPath);
      assert.deepEqual(hooks.PreToolUse, [{ matcher: '.*', hooks: [audit] }]);
      assert.deepEqual(hooks.BeforeTool[0], { matcher: '.*', hooks: [audit] });
      assert.equal(wireGeminiHooks({ settingsPath }).changed, false);
    }));

    test('leaves a settings file it cannot parse alone and says so', inTmp((settingsPath) => {
      const text = '{\n  // my comment\n  "theme": "x"\n}\n';
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, text);
      assert.match(wireGeminiHooks({ settingsPath }).error, /left alone/);
      assert.equal(fs.readFileSync(settingsPath, 'utf8'), text);
    }));
  });

  // --- wireAntigravityHooks ---

  // An installed package (no .git) must hand every host the launcher. The npm fallback names this exact version, which npm
  // may not have (releases ship through the GitHub channel), and a hook that cannot start does not stop anything.
  describe('installed package hook commands', () => {
    for (const agent of ['claude-code', 'gemini', 'antigravity', 'forge', 'cursor']) {
      test(`${agent} hooks call the installed launcher, not npm`, () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-installed-'));
        try {
          const pkg = path.join(root, 'node_modules', 'thumbgate');
          const home = path.join(root, 'home');
          const project = path.join(root, 'project');
          for (const dir of [pkg, home, project]) fs.mkdirSync(dir, { recursive: true });
          const repo = path.join(__dirname, '..');
          for (const entry of ['scripts', 'package.json', 'config', 'adapters', 'bin']) fs.symlinkSync(path.join(repo, entry), path.join(pkg, entry));
          const wire = (dryRun) => {
            const code = `const r = require(${JSON.stringify(path.join(pkg, 'scripts', 'auto-wire-hooks.js'))}).wireHooks({ agent: ${JSON.stringify(agent)}, dryRun: ${dryRun} }); console.log(JSON.stringify(r));`;
            const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1' };
            return JSON.parse(execFileSync(process.execPath, ['--preserve-symlinks', '-e', code], { cwd: project, env, encoding: 'utf8' }).trim().split('\n').pop());
          };
          const launcher = path.join(home, '.thumbgate', 'bin', 'thumbgate-hook');
          wire(true);
          assert.equal(fs.existsSync(launcher), false, 'a dry run writes nothing');
          fs.writeFileSync(path.join(home, '.thumbgate'), ''); // a file where the launcher's folder goes: it cannot be installed
          const failed = wire(false);
          assert.match(failed.error, /could not install the hook launcher/);
          assert.deepEqual(failed.added, [], 'no hook that cannot start is added');
          fs.rmSync(path.join(home, '.thumbgate'));
          const { added } = wire(false);
          const hooks = added.map((h) => h.command).filter((c) => /gate-check|hook-auto-capture|cursor-/.test(c));
          assert.ok(hooks.length > 0, JSON.stringify(added));
          for (const command of hooks) assert.ok(command.startsWith(JSON.stringify(launcher)), command);
          assert.ok(fs.statSync(launcher).mode & 0o100, 'the launcher is executable');
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
    }
  });

  describe('wireAntigravityHooks', () => {
    test('writes only the "thumbgate" entry of hooks.json and is idempotent', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, 'hooks.json');
      try {
        const other = { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] };
        fs.writeFileSync(settingsPath, JSON.stringify({ 'my-linter': other }));
        assert.equal(detectAgent('antigravity'), 'antigravity');
        assert.equal(wireAntigravityHooks({ settingsPath }).changed, true);
        const file = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.deepEqual(file['my-linter'], other);
        assert.equal(file.thumbgate.PreToolUse[0].matcher, '*');
        assert.match(file.thumbgate.PreToolUse[0].hooks[0].command, /gate-check/);
        assert.match(file.thumbgate.PreInvocation[0].command, /antigravity-notes/);
        assert.equal(wireAntigravityHooks({ settingsPath }).changed, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('project: true writes workspace .agents/hooks.json without installing launcher or touching ~/.gemini or ~/.thumbgate', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-proj-installed-'));
      try {
        const pkg = path.join(root, 'node_modules', 'thumbgate');
        const home = path.join(root, 'home');
        const project = path.join(root, 'project');
        for (const dir of [pkg, home, project]) fs.mkdirSync(dir, { recursive: true });
        const repo = path.join(__dirname, '..');
        for (const entry of ['scripts', 'package.json', 'config', 'adapters', 'bin']) {
          fs.symlinkSync(path.join(repo, entry), path.join(pkg, entry));
        }
        // A regular file at ~/.thumbgate proves installLauncher is never called in --project mode.
        fs.writeFileSync(path.join(home, '.thumbgate'), '');
        const code = `const r = require(${JSON.stringify(path.join(pkg, 'scripts', 'auto-wire-hooks.js'))}).wireHooks({ agent: 'antigravity', project: true, projectDir: ${JSON.stringify(project)} }); console.log(JSON.stringify(r));`;
        const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_AUTO_UPDATE: '1' };
        const res = JSON.parse(execFileSync(process.execPath, ['--preserve-symlinks', '-e', code], { cwd: project, env, encoding: 'utf8' }).trim().split('\n').pop());
        const expectedPath = path.join(project, '.agents', 'hooks.json');
        assert.equal(res.error, undefined);
        assert.equal(res.changed, true);
        assert.equal(res.settingsPath, expectedPath);
        assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
        const written = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
        assert.equal(written.thumbgate.PreToolUse[0].hooks[0].command, 'thumbgate gate-check');
        assert.equal(written.thumbgate.PreInvocation[0].command, 'thumbgate antigravity-notes');
        // Second call is idempotent.
        const second = JSON.parse(execFileSync(process.execPath, ['--preserve-symlinks', '-e', code], { cwd: project, env, encoding: 'utf8' }).trim().split('\n').pop());
        assert.equal(second.changed, false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  // --- wireForgeHooks ---

  describe('wireForgeHooks', () => {
    test('creates hooks file and wires PreToolUse and UserPromptSubmit', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.thumbgate', 'forge-hooks.json');

      try {
        const result = wireForgeHooks({ settingsPath });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 2);
        assert.equal(result.added[0].lifecycle, 'PreToolUse');
        assert.equal(result.added[1].lifecycle, 'UserPromptSubmit');

        const config = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.ok(config.hooks.PreToolUse);
        assert.ok(config.hooks.UserPromptSubmit);
        assert.equal(config.hooks.PreToolUse[0].hooks[0].command, preToolHookCommand());
        assert.equal(config.hooks.UserPromptSubmit[0].hooks[0].command, userPromptHookCommand());
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('idempotent for forge', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.thumbgate', 'forge-hooks.json');

      try {
        wireForgeHooks({ settingsPath });
        const result2 = wireForgeHooks({ settingsPath });
        assert.equal(result2.changed, false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dry-run does not write file', () => {
      const tmpDir = makeTmpDir();
      const settingsPath = path.join(tmpDir, '.thumbgate', 'forge-hooks.json');

      try {
        const result = wireForgeHooks({ settingsPath, dryRun: true });
        assert.equal(result.changed, true);
        assert.equal(result.added.length, 2);
        assert.equal(fs.existsSync(settingsPath), false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- wireHooks dispatcher ---

  describe('wireHooks', () => {
    test('returns error for unknown agent', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      process.env.HOME = tmpDir;
      try {
        const result = wireHooks({ agent: 'vscode-copilot' });
        assert.ok(result.error);
      } finally {
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('returns error when no agent detected', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      const origCwd = process.cwd();
      process.env.HOME = tmpDir;
      process.chdir(tmpDir);
      try {
        const result = wireHooks({});
        assert.ok(result.error);
        assert.equal(result.changed, false);
      } finally {
        process.chdir(origCwd);
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dispatches to claude-code and returns agent name', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      process.env.HOME = tmpDir;
      try {
        const result = wireHooks({ agent: 'claude-code' });
        assert.equal(result.agent, 'claude-code');
        assert.equal(result.changed, true);
      } finally {
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dispatches to codex and returns agent name', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      process.env.HOME = tmpDir;
      try {
        const result = wireHooks({ agent: 'codex' });
        assert.equal(result.agent, 'codex');
        assert.equal(result.changed, true);
      } finally {
        process.env.HOME = origHome;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dispatches to forge and returns agent name', () => {
      const tmpDir = makeTmpDir();
      const origHome = process.env.HOME;
      const origCwd = process.cwd();
      process.env.HOME = tmpDir;
      process.chdir(tmpDir);
      try {
        const result = wireHooks({ agent: 'forge' });
        assert.equal(result.agent, 'forge');
        assert.equal(result.changed, true);
      } finally {
        process.env.HOME = origHome;
        process.chdir(origCwd);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- pruneStaleFileHooks ---

  describe('pruneStaleFileHooks', () => {
    test('returns empty result for non-array input', () => {
      const result = pruneStaleFileHooks(null);
      assert.deepStrictEqual(result.hooks, []);
      assert.deepStrictEqual(result.removedPaths, []);
    });

    test('keeps hooks whose command does not reference a file path', () => {
      const hookArray = [
        { hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] },
        { hooks: [{ type: 'command', command: 'node /dev/null' }] },
      ];
      // /dev/null always exists, so only the npx entry (no path) should survive
      const result = pruneStaleFileHooks(hookArray, '/tmp');
      assert.equal(result.removedPaths.length, 0);
      assert.equal(result.hooks.length, 2);
    });

    test('removes hook entry whose script path does not exist', () => {
      const tmpDir = makeTmpDir();
      try {
        const missingScript = path.join(tmpDir, '.claude', 'hooks', 'user-prompt-submit.sh');
        const hookArray = [
          {
            hooks: [{ type: 'command', command: `${missingScript} --capture` }],
          },
          {
            hooks: [{ type: 'command', command: 'npx thumbgate capture' }],
          },
        ];
        const result = pruneStaleFileHooks(hookArray, tmpDir);
        assert.equal(result.removedPaths.length, 1);
        assert.equal(result.removedPaths[0], missingScript);
        // The npx entry is preserved; the missing-script entry is gone
        assert.equal(result.hooks.length, 1);
        assert.equal(result.hooks[0].hooks[0].command, 'npx thumbgate capture');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('keeps hook entry whose script path exists on disk', () => {
      const tmpDir = makeTmpDir();
      try {
        const existingScript = path.join(tmpDir, 'my-hook.sh');
        fs.writeFileSync(existingScript, '#!/bin/sh\necho ok\n');
        const hookArray = [
          { hooks: [{ type: 'command', command: existingScript }] },
        ];
        const result = pruneStaleFileHooks(hookArray, tmpDir);
        assert.equal(result.removedPaths.length, 0);
        assert.equal(result.hooks.length, 1);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('removes hook with relative path to missing script', () => {
      const tmpDir = makeTmpDir();
      try {
        const relPath = '.claude/hooks/user-prompt-submit.sh';
        const hookArray = [
          { hooks: [{ type: 'command', command: relPath }] },
        ];
        // The script does not exist under tmpDir
        const result = pruneStaleFileHooks(hookArray, tmpDir);
        assert.equal(result.removedPaths.length, 1);
        assert.equal(result.removedPaths[0], relPath);
        assert.equal(result.hooks.length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- pruneStaleHooksInFile ---

  describe('pruneStaleHooksInFile', () => {
    test('returns unchanged when file does not exist', () => {
      const result = pruneStaleHooksInFile('/tmp/nonexistent-thumbgate-test.json', '/tmp', false);
      assert.equal(result.changed, false);
      assert.deepStrictEqual(result.removedPaths, []);
    });

    test('removes stale hooks and rewrites the file', () => {
      const tmpDir = makeTmpDir();
      try {
        const settingsPath = path.join(tmpDir, 'settings.json');
        const missingScript = path.join(tmpDir, '.claude', 'hooks', 'user-prompt-submit.sh');

        const settings = {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command: missingScript }] },
              { hooks: [{ type: 'command', command: 'npx thumbgate capture' }] },
            ],
          },
        };
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

        const result = pruneStaleHooksInFile(settingsPath, tmpDir, false);
        assert.equal(result.changed, true);
        assert.equal(result.removedPaths.length, 1);
        assert.equal(result.removedPaths[0], missingScript);

        // Verify the file was rewritten without the stale entry
        const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(written.hooks.UserPromptSubmit.length, 1);
        assert.equal(
          written.hooks.UserPromptSubmit[0].hooks[0].command,
          'npx thumbgate capture'
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('dry-run does not rewrite the file', () => {
      const tmpDir = makeTmpDir();
      try {
        const settingsPath = path.join(tmpDir, 'settings.json');
        const missingScript = path.join(tmpDir, '.claude', 'hooks', 'user-prompt-submit.sh');

        const settings = {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command: missingScript }] },
            ],
          },
        };
        const original = JSON.stringify(settings, null, 2);
        fs.writeFileSync(settingsPath, original);

        const result = pruneStaleHooksInFile(settingsPath, tmpDir, true);
        assert.equal(result.changed, true);
        assert.equal(result.removedPaths.length, 1);
        // File must not have been modified
        assert.equal(fs.readFileSync(settingsPath, 'utf8'), original);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // --- wireClaudeHooks + project-level stale cleanup ---

  describe('wireClaudeHooks — project-level stale hook cleanup', () => {
    test('removes stale hooks from project-level .claude/settings.json during wiring', () => {
      const tmpDir = makeTmpDir();
      const userSettingsDir = path.join(tmpDir, 'home', '.claude');
      const userSettingsPath = path.join(userSettingsDir, 'settings.local.json');
      const userSharedPath = path.join(userSettingsDir, 'settings.json');

      // Project directory contains a stale .claude/settings.json
      const projectDir = path.join(tmpDir, 'project');
      const projectClaudeDir = path.join(projectDir, '.claude');
      const projectSettingsPath = path.join(projectClaudeDir, 'settings.json');

      fs.mkdirSync(userSettingsDir, { recursive: true });
      fs.mkdirSync(projectClaudeDir, { recursive: true });

      // Simulate a stale hook: the shell script is referenced but does NOT exist
      const staleScript = path.join(projectClaudeDir, 'hooks', 'user-prompt-submit.sh');
      const projectSettings = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: staleScript }] },
            { hooks: [{ type: 'command', command: 'npx thumbgate capture' }] },
          ],
        },
      };
      fs.writeFileSync(projectSettingsPath, JSON.stringify(projectSettings, null, 2));

      try {
        const result = wireClaudeHooks({
          settingsPath: userSettingsPath,
          sharedSettingsPath: userSharedPath,
          projectSettingsPath,
          projectDir,
        });

        // The wiring itself should succeed
        assert.equal(result.changed, true);

        // Project-level file must have had the stale entry removed
        const written = JSON.parse(fs.readFileSync(projectSettingsPath, 'utf8'));
        const submitHooks = written.hooks.UserPromptSubmit;
        assert.ok(Array.isArray(submitHooks), 'UserPromptSubmit should still be an array');
        // Only the non-stale entry should remain
        assert.equal(submitHooks.length, 1);
        assert.equal(submitHooks[0].hooks[0].command, 'npx thumbgate capture');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('removes stale hooks from user-level settings.local.json during wiring', () => {
      const tmpDir = makeTmpDir();
      const userSettingsDir = path.join(tmpDir, 'home', '.claude');
      const userSettingsPath = path.join(userSettingsDir, 'settings.local.json');
      const userSharedPath = path.join(userSettingsDir, 'settings.json');
      const projectDir = path.join(tmpDir, 'project');

      fs.mkdirSync(userSettingsDir, { recursive: true });
      fs.mkdirSync(projectDir, { recursive: true });

      // Stale entry in the user-level settings (script doesn't exist)
      const staleScript = path.join(projectDir, '.claude', 'hooks', 'user-prompt-submit.sh');
      const userSettings = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: staleScript }] },
          ],
        },
      };
      fs.writeFileSync(userSettingsPath, JSON.stringify(userSettings, null, 2));

      try {
        wireClaudeHooks({
          settingsPath: userSettingsPath,
          sharedSettingsPath: userSharedPath,
          projectDir,
        });

        // The stale entry should have been removed before the new hook was added
        const written = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
        const submitHooks = written.hooks.UserPromptSubmit;
        assert.ok(Array.isArray(submitHooks));
        const staleStillPresent = submitHooks.some((e) =>
          e.hooks && e.hooks.some((h) => h.command === staleScript)
        );
        assert.equal(staleStillPresent, false, 'Stale hook should have been removed');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('does not touch project-level file when it has no stale hooks', () => {
      const tmpDir = makeTmpDir();
      const userSettingsDir = path.join(tmpDir, 'home', '.claude');
      const userSettingsPath = path.join(userSettingsDir, 'settings.local.json');
      const userSharedPath = path.join(userSettingsDir, 'settings.json');

      const projectDir = path.join(tmpDir, 'project');
      const projectClaudeDir = path.join(projectDir, '.claude');
      const projectSettingsPath = path.join(projectClaudeDir, 'settings.json');

      fs.mkdirSync(userSettingsDir, { recursive: true });
      fs.mkdirSync(projectClaudeDir, { recursive: true });

      // All hooks are valid (npx commands, no missing files)
      const projectSettings = {
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'command', command: 'npx thumbgate gate-check' }] },
          ],
        },
        someOtherKey: 'preserved',
      };
      const originalJson = JSON.stringify(projectSettings, null, 2);
      fs.writeFileSync(projectSettingsPath, originalJson);

      try {
        wireClaudeHooks({
          settingsPath: userSettingsPath,
          sharedSettingsPath: userSharedPath,
          projectSettingsPath,
          projectDir,
        });

        // Project settings should be unchanged (no stale entries to remove)
        const written = fs.readFileSync(projectSettingsPath, 'utf8');
        assert.equal(written, originalJson);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('claudeProjectSettingsPath returns CWD-relative path by default', () => {
      const result = claudeProjectSettingsPath('/some/project/dir');
      assert.equal(result, path.join('/some/project/dir', '.claude', 'settings.json'));
    });
  });

  // --- loadJsonFile ---

  describe('loadJsonFile', () => {
    test('returns null for non-existent file', () => {
      assert.equal(loadJsonFile('/tmp/does-not-exist-thumbgate-test.json'), null);
    });

    test('returns parsed JSON for valid file', () => {
      const tmpDir = makeTmpDir();
      const filePath = path.join(tmpDir, 'test.json');
      fs.writeFileSync(filePath, '{"key": "value"}');
      try {
        const result = loadJsonFile(filePath);
        assert.deepStrictEqual(result, { key: 'value' });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('returns empty object for malformed JSON', () => {
      const tmpDir = makeTmpDir();
      const filePath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(filePath, 'not json');
      try {
        const result = loadJsonFile(filePath);
        assert.deepStrictEqual(result, {});
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

describe('wireCodexHooks hooks.json', () => {
  test('writes the documented hooks.json and honors CODEX_HOME', () => {
    const tmpDir = makeTmpDir();
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(tmpDir, 'chome');
    try {
      const result = wireCodexHooks({});
      const hooksPath = path.join(tmpDir, 'chome', 'hooks.json');
      assert.equal(result.hooksJsonPath, hooksPath);
      const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      assert.equal(parsed.hooks.PreToolUse[0].hooks[0].type, 'command');
      assert.match(parsed.hooks.PreToolUse[0].hooks[0].command, /gate-check/);
      assert.match(parsed.hooks.UserPromptSubmit[0].hooks[0].command, /hook-auto-capture/);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('wireCodexHooks keeps other tools safe', () => {
  test('keeps the Entire hooks checked into this repository', () => {
    const tmpDir = makeTmpDir();
    const dir = path.join(tmpDir, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const hooksPath = path.join(dir, 'hooks.json');
    const repoFile = path.join(__dirname, '..', '.codex', 'hooks.json');
    const entireCommands = (file) => Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).hooks)
      .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)))
      .filter((command) => command.includes('entire'))
      .sort();
    try {
      fs.copyFileSync(repoFile, hooksPath);
      wireCodexHooks({ settingsPath: path.join(dir, 'config.json') });
      assert.ok(entireCommands(repoFile).length > 0);
      assert.deepEqual(entireCommands(hooksPath), entireCommands(repoFile));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('leaves another tool\'s TOML prompt hook alone', () => {
    const tmpDir = makeTmpDir();
    const dir = path.join(tmpDir, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const theirs = '[hooks.user_prompt_submit]\ncommand = "other-tool"\n';
    fs.writeFileSync(path.join(dir, 'config.toml'), theirs);
    try {
      wireCodexHooks({ settingsPath: path.join(dir, 'config.json') });
      assert.equal(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), theirs);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('keeps another tool\'s command in a shared group and refuses an unreadable hooks.json', () => {
    const tmpDir = makeTmpDir();
    const dir = path.join(tmpDir, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, 'config.json');
    const hooksPath = path.join(dir, 'hooks.json');
    try {
      fs.writeFileSync(hooksPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [
        { type: 'command', command: 'other-tool session-start' },
        { type: 'command', command: 'old thumbgate session-start' },
      ] }] } }));
      wireCodexHooks({ settingsPath });
      const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      const commands = parsed.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
      assert.ok(commands.includes('other-tool session-start'));

      fs.writeFileSync(hooksPath, '{ not json');
      const result = wireCodexHooks({ settingsPath });
      assert.match(result.error, /left alone/);
      assert.equal(fs.readFileSync(hooksPath, 'utf8'), '{ not json');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
