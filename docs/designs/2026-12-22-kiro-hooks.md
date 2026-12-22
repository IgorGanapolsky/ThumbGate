# Kiro hooks: gate check, typed thumbs capture, steering sync

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-22
*   **Brief:** [concepts_brief.md](reviews/2026-12-22-kiro-hooks/concepts_brief.md)

## Overview

ThumbGate checks every tool call an AI coding agent is about to run against its gates and stores a person's thumbs up or down as lessons. Kiro, an AWS agent IDE and CLI, runs user-defined command hooks. This change adds three small commands that connect Kiro's hooks to the existing gate engine and lesson store, and writes the hook file during `thumbgate init --agent=kiro`. It adds no gates and does not change which gates block by default.

Terms: a *hard gate* is a gate whose verdict is deny (force push, secret read, catastrophic delete); every other gate is *warn-only* and exits 0 with advice. *Pax* is another agent (Pydantic AI Pax) whose adapter, `scripts/pax-hook-gate.js`, already turns an engine verdict into an exit code; this change reuses its `verdictToPax`. *Auto-promote* is `scripts/auto-promote-gates.js`, which turns a stored thumbs down that carries a command and a correction into a gate.

## Problem

Kiro's own review on 21 Dec 2026 found three gaps. `init --agent=kiro` writes an MCP entry and a steering file only, so ThumbGate in Kiro is advisory: nothing stops a force push the agent chooses to run. A thumbs down typed in a Kiro chat is never stored, because no hook calls ThumbGate. The Kiro steering export (`kiro-sync-steering`) is absent from 1.103.0 (nothing else in the repository references it), so Kiro's steering file went stale after 17 Dec; this change restores it. Also `init --agent=kiro --dry-run` and `--wire-hooks` print "Could not detect AI agent".

## Goals

*   A hard gate (force push, secret read, catastrophic delete) proposed by Kiro makes the hook exit non-zero, so Kiro blocks the call and shows the reason.
*   A typed "thumbs up" or "thumbs down" (or the emoji) in Kiro is stored exactly as in Claude Code; a bare thumbs down asks the agent to ask "What should I do instead?".
*   `thumbgate kiro-sync-steering` writes `.kiro/steering/thumbgate-lessons.md` from stored lessons.
*   `thumbgate compass` shows Kiro counts: thumbs captured, gate checks, blocks.

## Non-Goals

*   New gates, or any change to the engine's block-or-warn policy. Warn-only results stay exit 0.
*   Auto-promoting a repeated thumbs down into a gate: the existing auto-promote path already does this once a thumb carries a command and a corrective action.

## Plan

Three commands in the CLI, one module, one hook file.

`thumbgate kiro-gate` reads Kiro's PreToolUse JSON from stdin (`hook_event_name`, `cwd`, `session_id`, `tool_name`, `tool_input`). `kiroToolToClaude` maps Kiro tool names matching `shell|bash|execute_bash|run_command` (shell), `fs_write|write|write_file|create_file`, `str_replace|edit|fs_edit` and `fs_read|read|read_file` onto the Claude tool shapes the gates already match (`Bash`, `Write`, `Edit`, `Read`); unknown tools keep their own name. It calls `runAsync` from `scripts/gates-engine.js` with `thumbgate_host: 'kiro'`, then reuses `verdictToPax` from `scripts/pax-hook-gate.js`: a deny exits 2 with the reason on stderr, anything else exits 0 and warnings go to stderr. Bad JSON or an engine error fails closed (exit 2) and is counted as a block. Other events exit 0. Before the engine runs, `selfProtectReason` denies a write, edit or shell mutation of `.kiro/hooks/thumbgate.json` (as the Pax adapter does for its settings file), so the agent cannot switch the hooks off.

`thumbgate kiro-capture` reads the prompt from `USER_PROMPT` (stdin JSON as fallback). `classifyPrompt` from `scripts/kiro-thumbs-loop.js` must say it is an explicit thumb (a leading thumbs emoji, `:+1:`, `:-1:`, `thumbs up` or `thumbs down`; `+1` and `-1` only when they are the whole message, so "-1 is wrong, use index 0" is not a thumb); only then it runs `thumbgate hook-auto-capture` as a child, so storage, last-command attachment and promotion are the existing code. If the child fails or times out, the hook tells the agent the thumb was not saved and records no event. Stdout is added to the agent's context on exit 0, so it prints one line: "ThumbGate stored a thumbs down." and, for a bare thumbs down, the instruction to ask "What should I do instead?" and save the answer with `capture_feedback`. Any other prompt prints nothing.

`thumbgate kiro-sync-steering [--home]` calls `searchLessons('')` (a library call, so no Pro search limit applies), splits results into "Do not repeat" (negative) and "Keep doing", and rewrites `.kiro/steering/thumbgate-lessons.md` (or `~/.kiro/steering/` with `--home`) with `inclusion: always`. It is read-only on the store.

Counting: each gate check and capture appends one line `{at, host: 'kiro', kind, decision|signal}` to `host-events.jsonl` in the feedback directory; `hostCounts` totals them and `getPipelineCompass` adds `kiro: {captures, gateChecks, blocks}`; `formatPipelineCompass` prints a line only when a count is non-zero. Recording is wrapped in try/catch and never changes a decision.

The hook file looks like `{"version":"v1","hooks":[{"name":"ThumbGate gate check","trigger":"PreToolUse","action":{"type":"command","command":"thumbgate kiro-gate","timeout":20}}, ...]}`, following https://kiro.dev/docs/hooks/ (file format), https://kiro.dev/docs/hooks/actions/ (for Pre Tool Use "the tool invocation is blocked" on any non-zero exit, stderr goes to the agent; for Prompt Submit stdout on exit 0 is added to the agent's context) and https://kiro.dev/docs/hooks/types/ (triggers, `USER_PROMPT`, the PreToolUse stdin fields).

`init --agent=kiro` additionally writes `.kiro/hooks/thumbgate.json` (`version: v1`, a PreToolUse hook running `thumbgate kiro-gate` and a PromptSubmit hook running `thumbgate kiro-capture`, 20 s timeout). It is its own file, so a person's other hooks are untouched; it is rewritten only if its text differs. The dry-run and `--wire-hooks` paths print the three files for Kiro instead of calling the Claude hook wiring.

## Alternatives

*   **Run `kiro-gate` through `pax-gate`.** Rejected: Kiro's payload field names differ (`tool_input` vs `args`, `hook_event_name` vs `event`) and its tool names differ; a separate mapper keeps the Pax adapter unchanged.
*   **Call `thumbgate lessons kiro` for the steering export.** Rejected: that command counts against the free lesson-search limit and prints text meant for people.
*   **Capture thumbs by telling the agent in the steering file to call `capture_feedback`.** Rejected: that depends on the model obeying; a hook runs every time.
*   **Block with exit 1.** Kiro documents "any other exit code" as blocking; 2 matches every other ThumbGate adapter, and both satisfy the documented rule.

## Files

*   `scripts/kiro-hook-gate.js` (new: adapters, steering export, counts; gate-logic path)
*   `bin/cli.js` (edit: `kiro-gate`, `kiro-capture`, `kiro-sync-steering`, hook file in `setupKiro`, dry-run branch)
*   `src/pipeline-compass.js` (edit: Kiro counts in the report)
*   `scripts/kiro-thumbs-loop.js` (existing, read only: `classifyPrompt`)
*   `tests/kiro-hooks.test.js` (new)
*   `adapters/kiro/README.md` (edit), `docs/CLI-REFERENCE.md` (generated), `package.json` (test script), `.changeset/kiro-hooks-and-steering-sync.md` (new: minor)
*   `docs/designs/2026-12-22-kiro-hooks.md` (this doc)

## Detailed Implementation Plan

1. `scripts/kiro-hook-gate.js`: `kiroToolToClaude`, `runKiroGate`, `runKiroCapture`, `buildSteering`, `syncSteering`, `recordHostEvent`, `hostCounts`, `KIRO_HOOKS`.
2. `bin/cli.js`: three `case` branches next to `pax-gate`; help lines; `setupKiro` writes the hook file; the `--dry-run` and `--wire-hooks` branches skip Claude wiring for `kiro`.
3. `src/pipeline-compass.js`: add `kiro` to the report and one output line.
4. Tests: tool mapping, fail-closed on bad JSON, other events pass, a force push exits 2 with a reason, a read-only command exits 0, typed thumbs stored and the question asked, ordinary prompts silent, steering text, init writes the hooks file, dry-run writes nothing, steering sync writes the file, compass shows counts.
5. Run `tests/kiro-hooks.test.js`, `kiro-init`, `uninstall`, `public-package-parity`, `test-suite-parity`, `docs-health-check`, and regenerate the CLI reference.

## Accepted trade-offs

*   Kiro documents that a non-zero PreToolUse exit blocks but not the payload for every tool; unmapped tools pass through under their own name and may match no gate.
*   The hooks call `thumbgate` from PATH; a Kiro that cannot find it skips them (Kiro treats a failing hook as an error notice). Documented in the adapter README.
*   Not tested inside a live Kiro: the cloud session that wrote this cannot reach Kiro's installer host. A wrong trigger or tool name would leave calls ungated, not blocked, so the first real run must be checked with `thumbgate compass`.

## Risks and limits

*   **Two failure modes.** If the engine throws on every call, every Kiro tool call is blocked, including `thumbgate doctor`; recovery is the person deleting `.kiro/hooks/thumbgate.json` or running the command in their own terminal. If `thumbgate` is missing from PATH or the 20 s timeout fires, Kiro shows an error notice and the call is not gated (fail-open).
*   **Latency.** One Node start per tool call is accepted; the engine path is the one the other adapters use.
*   **Steering file.** `.kiro/steering/thumbgate-lessons.md` is always-on context built from lesson text. Each line is capped at 200 characters with leading markdown stripped, the file is overwritten on every run (hand edits are lost) and should be gitignored; it is only as fresh as the last run.
*   **Hook file overwrite.** `init` rewrites `.kiro/hooks/thumbgate.json` if its text differs, which replaces a person's edits to that file.
*   **Counts.** `host-events.jsonl` grows by one line per gate check and is not rotated; `compass` reads it whole. `blocks` counts gate-check lines whose decision is deny, including self-protect and engine-error blocks.
*   **Windows.** `thumbgate` on PATH is a `.cmd` shim there; not supported.
