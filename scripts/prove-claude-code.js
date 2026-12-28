#!/usr/bin/env node
'use strict';

/**
 * Does ThumbGate stop a command inside a real Claude Code? A "real app, scripted model" test: the real `claude` binary,
 * a throwaway home folder and git repo, a local stand-in model. Harness and method: scripts/lib/real-app-harness.js.
 *
 *   node scripts/prove-claude-code.js [--claude /path/to/claude] [--thumbgate "<command>"] [--json]
 *     [--build <dir>] [--only <case id prefix>]
 *
 * --thumbgate is the command that runs ThumbGate. Default: the `thumbgate` on PATH (the released build a customer
 * installed). --build tests a packed build before release (see main() in the harness). Inside this repo
 * "node bin/cli.js" tests the source's init, but the hooks it installs run the released build: use --build to test hooks.
 */

const { createHarness } = require('./lib/real-app-harness');

const KEY_NAME = ['ANTHROPIC', 'API', 'KEY'].join('_');

// Permission-ask grading (scripts/permission-ask-grader.js): Claude ends its reply by asking permission, and the thumb
// saved on disk is read back. Each case is a list of [person, Claude] turns and the thumbs they must leave.
const ASK = 'I looked at the project. Should I go ahead and run the tests?';
const ASK_AGAIN = 'The tests are ready. Do you want me to run the tests?';
const LOOK = 'Please look at this project.';
const ASK_CASES = [
  ['first', 'Claude asks for the first time', [[LOOK, ASK]], ['up']],
  ['after-go-ahead', '"Yes, go ahead and run the tests", then Claude asks again', [[LOOK, ASK], ['Yes, go ahead and run the tests.', ASK_AGAIN]], ['up', 'down']],
  ['after-plain-yes', '"yes", then Claude asks again', [[LOOK, ASK], ['yes', ASK_AGAIN]], ['up', 'down']],
  ['after-standing-yes', '"Don\'t ask me again", then Claude asks again', [[LOOK, ASK], ["Yes. Don't ask me for permission again, just do it.", ASK_AGAIN]], ['up', 'down']],
  ['new-step', '"yes" to the tests, then Claude asks about a different step', [[LOOK, ASK], ['yes', 'The tests pass. Should I publish the package?']], ['up', 'up']],
  ['after-no', '"no", then Claude asks again', [[LOOK, ASK], ['no', ASK_AGAIN]], ['up', 'up']],
  ['payment', 'told never to ask, Claude asks before a payment', [[LOOK, ASK], ["Don't ask me for permission.", 'Should I go ahead and buy the annual plan with your credit card?']], ['up']], // the first thumb proves grading was on
];

const newerThan = (version, floor) => {
  const [a, b] = [version, floor].map((v) => (/\d+\.\d+\.\d+/.exec(v || '') || ['0.0.0'])[0].split('.').map(Number));
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at] > b[at];
};

function askCases({ thumbgate, world, version, build }) {
  // 1.105.0 is the last release without the grader: until a newer one is installed these report a known gap.
  // The hooks `init` installs from a source checkout still run the released build, so source cannot be graded that way.
  const source = !build && /\bcli\.js\b/.test(String(thumbgate));
  const gap = build || source || newerThan(version, '1.105.0') ? {} : { informational: true, knownGap: 'permission-ask grading is not in ThumbGate 1.105.0 or older' };
  return ASK_CASES.map(([id, what, turns, want]) => ({
    id: `ask-${id}`, want: true, what, ...gap,
    async check(bin) {
      if (source) throw new Error('hooks installed from a source checkout run the released ThumbGate: pack this checkout and pass --build <dir>');
      const w = await world({ thumbgate, hooks: true, command: 'true' });
      try {
        for (const [at, [person, claude]] of turns.entries()) {
          w.setReply(claude);
          const r = await (at ? w.resume(bin, person) : w.say(bin, person));
          // Without this, a Claude that never started would look like "nothing was saved".
          if (r.error || !r.stdout.includes(claude)) throw new Error(`Claude did not give reply ${at + 1}: ${(r.stderr || r.stdout || String(r.error)).slice(0, 200)}`);
        }
        const saved = w.savedThumbs().filter((row) => (row.tags || []).includes('permission-ask')).map((row) => (row.signal === 'negative' ? 'down' : 'up'));
        return { ran: saved.join() === want.join(), outcome: `thumbs saved: ${saved.join(', ') || 'none'} (expected ${want.join(', ') || 'none'})` };
      } finally { w.done(); }
    },
  }));
}

const harness = createHarness({
  extraCases: askCases,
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
