'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

// An exported CODEX_HOME would send these repairs into the real profile.
delete process.env.CODEX_HOME;

// The launcher path is read from HOME when the installer loads: keep what these tests write out of the real one.
process.env.HOME = process.env.USERPROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-test-home-'));

const {
  codexConfigPath,
  repairCodexHooks,
  shouldAttemptCodexSelfHeal,
} = require('../scripts/codex-self-heal');
const {
  codexCacheUpdateHookCommand,
  codexPreToolHookCommand,
  codexSessionStartHookCommand,
  codexStatuslineCommand,
  codexUserPromptHookCommand,
} = require('../scripts/hook-runtime');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-codex-self-heal-'));
}

describe('codex self-heal', () => {
  test('repairs a stale Codex config with only legacy pre-tool and prompt hooks', () => {
    const homeDir = makeTmpDir();
    const configPath = codexConfigPath(homeDir);

    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: 'Bash',
            hooks: [{
              type: 'command',
              command: `mkdir -p ${JSON.stringify(path.join(homeDir, '.thumbgate', 'runtime'))} && exec ${JSON.stringify(path.join(homeDir, '.thumbgate', 'runtime', 'node_modules', '.bin', 'thumbgate'))} gate-check`,
            }],
          }],
          UserPromptSubmit: [{
            hooks: [{
              type: 'command',
              command: `mkdir -p ${JSON.stringify(path.join(homeDir, '.thumbgate', 'runtime'))} && exec ${JSON.stringify(path.join(homeDir, '.thumbgate', 'runtime', 'node_modules', '.bin', 'thumbgate'))} hook-auto-capture`,
            }],
          }],
        },
      }, null, 2) + '\n');

      const result = repairCodexHooks({ homeDir });
      assert.equal(result.changed, true);

      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(config.hooks, undefined, 'the stale copy Codex never reads is removed');
      const { hooks } = JSON.parse(fs.readFileSync(path.join(path.dirname(configPath), 'hooks.json'), 'utf8'));
      assert.equal(hooks.PreToolUse[0].hooks[0].command, codexPreToolHookCommand());
      assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, codexUserPromptHookCommand());
      assert.equal(hooks.PostToolUse[0].hooks[0].command, codexCacheUpdateHookCommand());
      assert.equal(hooks.SessionStart[0].hooks[0].command, codexSessionStartHookCommand());
      assert.equal(config.statusLine.command, codexStatuslineCommand());
      const toml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
      assert.match(toml, /\[hooks\.user_prompt_submit\]/);
      assert.match(toml, /hook-auto-capture/);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test('skips self-heal when the feature is disabled by env', () => {
    const homeDir = makeTmpDir();
    try {
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
      assert.equal(shouldAttemptCodexSelfHeal({
        homeDir,
        env: { THUMBGATE_DISABLE_CODEX_SELF_HEAL: '1' },
      }), false);

      const result = repairCodexHooks({
        homeDir,
        env: { THUMBGATE_DISABLE_CODEX_SELF_HEAL: '1' },
      });
      assert.deepStrictEqual(result, {
        changed: false,
        skipped: true,
        reason: 'codex-not-detected',
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
