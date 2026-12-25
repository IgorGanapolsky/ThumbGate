# Concepts brief: contact-guard advice and send record on the standalone hook

Agreed in an autonomous run (no one to answer questions); assumptions are written below and come from the repository and from the review of PR 6890.

## Idea

PR 6890 wired the contact guard into `scripts/gates-engine.js`: `evaluateUnconditionalHardFloorRaw` returns its advice, and `run`/`runAsync` record an allowed send. `scripts/hook-pre-tool-use.js` takes that path only when paired with gate-check (the Claude Code plugin, `--with-gate-check` or `THUMBGATE_HOOK_PAIRED=1`). Settings-based installs on other hosts run the hook alone: it calls `runHardFloor()`, which keeps only the hard floor, so do-not-contact still refuses but the history, holder, unseen-reply and promise advice is dropped and no send is recorded. Codex review on PR 6890 raised both (two P2 findings).

## Assumptions

- The standalone hook is the only PreToolUse check on those hosts, so reaching its final allow means ThumbGate allowed the call (same assumption `run()` makes).
- A call held on an `ask` (`pendingAsk`) is not a send yet, so it is not recorded, matching `rememberContactSend`, which skips `ask`.
- In `block` mode the hard floor already refuses checks 1 to 4, so advice is only produced in `warn`.
- The guard must never break a call: every error fails open.

## Scope

One edit to `scripts/hook-pre-tool-use.js`, one test in `tests/contact-guard.test.js`. No change to the guard, the engine, the default mode or other gates.
