# Concepts brief: contact guard hook wiring

Idea: part 1 (PR 6833) shipped `scripts/contact-guard.js`, a library that decides whether an agent's email or message to a person may go out. It is not called by anything. Part 2 calls it from the PreToolUse hard-floor path in `scripts/gates-engine.js` and records an allowed send so the next check knows who last wrote to that person.

Decisions made (Igor, 2026-12-23: "never limit any of our agents. all of our agents fully unleashed"):
- Default mode is `warn`: the checks produce advice and the send runs. `block` is an opt-in the owner sets per machine or per customer. `off` disables everything.
- Do-not-contact blocks in every mode but `off`, because it records a person's own request to be left alone.
- Out of scope: new checks, a Gmail API lookup, changes to the engine's own block-or-warn policy for other gates.
