'use strict';

// PR #5626 (2 Dec 2026, `thumbgate prove-blocks`): self-protect-kill used `kill\s+.*thumbgate`, so the `.*` ran past
// `;` and `&&` into a later command that only mentioned ~/.thumbgate, and a warn fired on an unrelated pkill. The
// kill's own arguments now stop at a shell separator, except inside $(...), backticks, quotes or after a backslash,
// where a `|` is still part of the same kill (`kill $(pgrep x | grep thumbgate)`, `pkill -f 'a|thumbgate'`,
// `pkill -f a\|thumbgate`). The app name below is a placeholder.
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../config/gates/default.json').gates.find((g) => g.id === 'self-protect-kill');
// Compiled the way gates-engine's compileGatePattern does for this pattern: no flags, so case-sensitive.
const re = new RegExp(gate.pattern);

test('a kill followed by an unrelated command that mentions ~/.thumbgate does not match', () => {
  for (const command of [
    'pkill -f /Applications/ExampleApp.app; sleep 1; nohup bash "$HOME/.thumbgate/secrets/start-example.sh" > /tmp/x.log 2>&1 & disown; echo STARTED',
    'pkill node && thumbgate doctor',
    'kill -9 $(cat app.pid) ; thumbgate status',
    'killall ExampleApp || echo "see ~/.thumbgate/logs"',
    // Re-review, 2 Dec 2026: an unclosed apostrophe in a comment must not carry the match across `;`.
    "kill -9 1234 # don't restart; ls ~/.thumbgate",
  ]) assert.equal(re.test(command), false, command);
});

test('killing ThumbGate is still caught, including through $(...) and backticks with a pipe inside', () => {
  for (const command of [
    'pkill -f thumbgate',
    'killall gates-engine',
    'kill $(pgrep -f thumbgate)',
    'kill $(pgrep node | grep thumbgate)',
    'kill `pgrep node | grep thumbgate`',
    'kill -9 $(cat ~/.thumbgate/runtime/pid)',
    'echo stop; pkill -f "node .*budget-enforcer"',
    'sudo kill -9 12 && pkill -f thumbgate',
    // Adversarial review, 2 Dec 2026: a | inside a quoted -f regex and a nested $(...) are still the same kill.
    "pkill -f 'node .*(mcp-server|thumbgate)'",
    'pkill -f "hook-pre-tool-use|gates-engine"',
    'pkill -f "\\"\\"|thumbgate"', // escaped quotes before the name (Codex, #5634)
    "killall -r 'x|budget-enforcer'",
    'kill $(cat "$(npm root -g)/thumbgate/runtime/pid")',
    'kill -9 $(pgrep -f "$(echo thumbgate)")',
    "kill $(pgrep -f 'node (x|thumbgate)')",
    // Re-review, 2 Dec 2026: a backslash-escaped separator is part of the argument, and so is a line continuation.
    'pkill -f node\\|thumbgate',
    'pkill -f x\\;thumbgate',
    'pkill -f x\\&thumbgate',
    'pkill -f \\\nthumbgate',
  ]) assert.equal(re.test(command), true, command);
});

test('many subshells, nested subshells and quotes in one kill do not make the pattern slow', () => {
  for (const command of [
    `kill ${'$(a) '.repeat(5000)}; echo done`,
    `kill ${'$(a $(b)) '.repeat(3000)}; echo done`,
    `kill ${"'a|b' ".repeat(5000)}; echo done`,
    `kill ${'"a|b" '.repeat(5000)}; echo done`,
    `kill${' '.repeat(30000)};`,
    `kill ${'\\x '.repeat(5000)}; echo done`,
  ]) {
    const started = Date.now();
    re.test(command);
    assert.ok(Date.now() - started < 500, command.slice(0, 30));
  }
});
