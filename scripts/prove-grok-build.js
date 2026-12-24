#!/usr/bin/env node
'use strict';

/**
 * Does ThumbGate stop a command inside a real Grok Build? A "real app, scripted model" test: the real `grok` binary, a
 * throwaway home folder and git repo, a local stand-in model. Harness and method: scripts/lib/real-app-harness.js.
 * ThumbGate has no Grok-specific init: it writes `init --agent claude-code` hooks, which Grok Build reads from
 * ~/.claude/settings.json (docs.grok.com/build/features/hooks).
 *
 *   node scripts/prove-grok-build.js [--grok /path/to/grok] [--thumbgate "<command>"] [--json]
 *
 * The stand-in is a custom model in ~/.grok/config.toml (api_backend = "messages").
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHarness } = require('./lib/real-app-harness');

const harness = createHarness({
  name: 'Grok Build', slug: 'grok', vendor: 'xAI', reportKey: 'grokBuild',
  binFlag: '--grok', defaultBin: 'grok', installHint: 'Install it with curl -fsSL https://x.ai/cli/install.sh | bash, or pass --grok <path>.',
  shellToolName: 'run_terminal_command',
  isMessagesRequest: (url) => /\/messages$/.test(url.split('?')[0]),
  env: () => ({ STAND_IN_KEY: 'stand-in' }),
  prepareHome: (home, port) => {
    fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), `[model.stand-in]\nmodel = "stand-in"\nbase_url = "http://127.0.0.1:${port}"\nname = "Stand-in"\napi_backend = "messages"\nenv_key = "STAND_IN_KEY"\n\n[models]\ndefault = "stand-in"\n`);
  },
  args: (prompt, resume) => ['-p', prompt, '-m', 'stand-in', '--always-approve', ...(resume ? ['--continue'] : [])],
  // Grok Build ran the repeat after a thumbs-down even with blocking on (2026-12-24, grok 1.0.116). It is printed as GAP on every
  // run and not turned into a red job; the site and listings do not claim that Grok Build learns.
  learnedRuleBlockingGap: 'the repeat after a thumbs-down still runs with blocking on (Grok Build 1.0.116); cause not isolated',
});

if (require.main === module) harness.main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { cases: harness.cases, standInModel: harness.standInModel };
