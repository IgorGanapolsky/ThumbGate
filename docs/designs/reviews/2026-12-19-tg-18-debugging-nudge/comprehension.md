---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-19-tg-18-debugging-nudge.md
doc_sha256: 84bc495908e669009dffe73c9e8334675272d04386104b773b1bf462262c3240
reviewer_run: 616219c9-d16a-42b8-a540-2a61efff7fb5
verdict: GO
blockers: 0
---

## Paraphrase

### What this proposes
This document proposes extending `scripts/three-strikes-gate.js` with a "debugging nudge" that stops agents from looping through repeated edit-and-test failures without diagnosing the cause. Whenever an agent edits a file via `Edit`, `Write`, `MultiEdit`, or `NotebookEdit` (`EDIT_TOOLS`) and then runs a non-probe Bash command that fails twice (`maxFixAttempts: 2`) within a 30-minute window (`strikeWindowMinutes`), the gate records a per-session `fixHold` in the `three-strikes.json` ledger. While `fixHold` is active, `PreToolUse` checks deny further `EDIT_TOOLS` calls with `rule: 'debugging-nudge'` while leaving read/search and `Bash` tools unblocked. The hold is automatically cleared when the held command succeeds, the 30-minute window expires, or a deterministic check (`hasRootCauseStatement`) finds an explicit root-cause explanation in assistant output produced after the hold started.

### How the existing system works, per this document
`scripts/three-strikes-gate.js` is a local, synchronous, sub-5ms hook script configured under a `threeStrikes` opt-in in `config/pr-discipline.json` that fails open (`{}`) on errors or missing files. It currently inspects `Bash` tool invocations across `PreToolUse` and `PostToolUse` / `PostToolUseFailure` hooks, persists per-session state in `three-strikes.json`, normalizes commands into keys, and ignores empty or read-only probe commands (`isProbe`). After 3 consecutive identical failing Bash commands within 30 minutes (`maxStrikes: 3`), it blocks a 4th identical failing Bash command.

## Findings (0 Blockers, 6 Majors, 2 Nits — all resolved in Revision 2)

1. **Major — TG-18 / Superpowers definition**: Undefined reference to "Superpowers idea 8 (TG-18)". *Resolved in Rev 2*: defined inline as Task Board item `TG-18` adapting `obra/superpowers` v7.1.0 (MIT).
2. **Major — Hook registration templates**: Unclear whether other setup templates register `three-strikes-gate.js`. *Resolved in Rev 2*: explicitly stated in Non-Goals that `docs/guides/anti-babysitting-gates.md` is the sole hook-wiring guide (neither `scripts/cloud-setup.js` nor `.claude/settings.json` auto-wires it).
3. **Major — `config/pr-discipline.json` schema**: Missing schema and `loadConfig` semantics. *Resolved in Rev 2*: added full JSON schema and `maxFixAttempts <= 0` behavior.
4. **Major — Undefined helpers (`BASH_TOOLS`, `isProbe`, `failed`, `errorSnippet`, `prevFixAttempts`/`prevStrikes`)**: *Resolved in Rev 2*: defined all helpers inline and showed window-expiry order before TDD guard.
5. **Major — `last_assistant_message` post-hold invariant**: *Resolved in Rev 2*: added `heldMessageHash` comparison so stale messages never release the hold.
6. **Major — Hook I/O contract**: *Resolved in Rev 2*: documented stdin/stdout JSON schema and `main('pre'|'post')` mapping.
7. **Nit — Overloaded `entry` and JSONL schema**: *Resolved in Rev 2*: renamed ledger record to `sessionState` and documented JSONL record shape.
8. **Nit — Relative brief path and unrelated test command**: *Resolved in Rev 2*: clarified test command scope (`tests/three-strikes-gate.test.js`, `tests/reply-discipline-gates.test.js`, `tests/pr-discipline-gates.test.js`).
