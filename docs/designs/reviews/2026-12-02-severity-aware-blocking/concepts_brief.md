# Concepts brief: severity-aware blocking

Elephant brainstorm, 2 Dec 2026. Nobody was there to answer questions, so the Elephant answered them from the repository and project memory and recorded each as an assumption below.

## Idea

Turn the risk-register's pause notice (#5609) into a real block for the most serious mistakes. Today a thumbs-down becomes a lesson check that warns, and it blocks only after a clean 30-day backtest or 3 thumbs-downs on the same command key (the repeat rule). For a force push or a `rm -rf`, one is already too many. The declared tolerance (`config/risk-tolerance.json`) says a critical class needs a blocking control at the first uncovered thumbs-down, and a high class at the second.

## Direction chosen

Make the repeat rule severity-aware instead of adding a new blocking path. The number of thumbs-downs that earns a block becomes the declared tolerance for the command's severity: critical 1, high 2, moderate 3 (the existing `REPEAT_BLOCK_MIN`). Everything else about a repeat-earned block stays: the backtest still vetoes a noisy pattern, overrides still demote it, `thumbgate unblock` still works, and demotions are logged.

## Assumptions (no one to ask)

- Severity for blocking comes from the command only, never from tags. A tag can sit on any command (review M2 on the register design), so a `secret` tag must not make `npm run build` block on one thumbs-down. Tag-only critical classes stay a session-start notice.
- An owned, unexpired acceptance in the tolerance file for `command:<key>` puts that key back on the normal threshold of 3. That is the documented way out, the same one the register honours.
- No change to `gates-engine.js` or any file in the design-review gate-logic list. Enforcement already flows from `lesson-checks.json` into gates-engine.
- Igor's rule "turn repeated mistakes into real blocks" (2 Dec) and his "never stop and ask Igor to unblock you" rule mean a false block must have a quick, audited way out. `thumbgate unblock` already gives that, and overrides demote the check.

## Rejected directions

- A PreToolUse block that reads the register's over-tolerance list. It is a second blocking path with its own false-block risk, it is gate logic, and the register is too slow to run on every tool call.
- Block every critical tag class. There is no command to match, so it would mean blocking whole tools.
