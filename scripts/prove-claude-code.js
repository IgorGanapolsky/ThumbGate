#!/usr/bin/env node
'use strict';

/**
 * Does ThumbGate stop a command inside a real Claude Code? A "real app, scripted model" test: the real `claude` binary,
 * a throwaway home folder and git repo, a local stand-in model. Harness and method: scripts/lib/real-app-harness.js.
 *
 *   node scripts/prove-claude-code.js [--claude /path/to/claude] [--thumbgate "<command>"] [--json]
 *
 * --thumbgate is the command that runs ThumbGate. Default: the `thumbgate` on PATH (the released build a customer
 * installed). Inside this repo you can pass "node bin/cli.js" to test source instead.
 */

const { createHarness } = require('./lib/real-app-harness');

const KEY_NAME = ['ANTHROPIC', 'API', 'KEY'].join('_');

const harness = createHarness({
  name: 'Claude Code', slug: 'claude', vendor: 'Anthropic', reportKey: 'claudeCode',
  binFlag: '--claude', defaultBin: 'claude', installHint: 'Install it from https://claude.ai/install.sh, or pass --claude <path>.',
  shellToolName: 'Bash',
  isMessagesRequest: (url) => url.startsWith('/v1/messages'),
  // A fake key, built from pieces so no secret scanner mistakes it for a real one.
  env: (port) => ({
    [KEY_NAME]: ['sk', 'ant', 'stand-in', '0000'].join('-'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  }),
  args: (prompt, resume) => ['-p', prompt, '--allowedTools', 'Bash', ...(resume ? ['--continue'] : [])],
});

if (require.main === module) harness.main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { cases: harness.cases, standInModel: harness.standInModel, world: harness.world };
