# Concepts brief: person escape hatches

Report (16 Dec 2026, 1.101.4): a person's own agent said break glass and the ThumbGate uninstall command were blocked, so the person could not turn ThumbGate off.

Reproduced on main: the `self-protect-kill` floor gate hard-denies every uninstall form with no route for the person; `self-protect-config` denies the break-glass CLI via Bash with a message that omits the chat route.

Assumptions (no one available to answer): the person is reachable through Claude Code's own approval prompt (the same mechanism PR 6506 used for user-owned hook edits); an approval prompt is a human checkpoint an agent cannot answer; break glass stays person-only (PR 5871) because the CLI itself refuses non-terminal callers, so an approval prompt would be a dead end and the fix is wording, not an `ask`.

Non-goals: no new grant store, no change to the kill, runtime-delete, env-override or hook-disable rules, no weakening in bypass-permissions or autonomous mode.
