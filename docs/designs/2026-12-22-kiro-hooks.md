# Kiro hooks: gate check, typed thumbs capture, steering sync

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-22
*   **Brief:** [concepts_brief.md](reviews/2026-12-22-kiro-hooks/concepts_brief.md)

## Overview

ThumbGate checks every tool call an AI coding agent is about to run against its gates and stores a person's thumbs up or down as lessons. Kiro, an AWS agent IDE and CLI, runs user-defined command hooks. This change adds three small commands that connect Kiro's hooks to the existing gate engine and lesson store, and writes the hook file during `thumbgate init --agent=kiro`. It adds no gates and does not change which gates block by default.

Terms: *ThumbGate 1.103.0* is this repository's version. *Kiro's own review* is the findings file Kiro produced on 21 Dec 2026 (`thumbgate-for-kiro-findings-2026-12-21.md`, attached to the request for this change; not linked here because it is not in the repository). A *thumb* is a typed thumbs up or thumbs down. *Lessons* are stored thumbs in the feedback directory (`.thumbgate/` in the project; `resolveFeedbackDir`). A *hold* is a pause that a thumbs down places on the action it rated: the gate `thumbs-down-hold` warns or refuses that action until the person types a release phrase such as "go ahead". `hook-auto-capture` is the existing command that stores a thumb, places and releases holds and attaches the last command; `capture_feedback` is ThumbGate's MCP tool for saving a thumb with a written correction; `thumbgate compass` prints a short pipeline report (`getPipelineCompass`); `thumbgate doctor` checks the wiring; `searchLessons` is the library call behind `thumbgate lessons`. A *hard gate* is a gate whose verdict is deny (force push, secret read, catastrophic delete); every other gate is *warn-only* and exits 0 with advice. *Pax* is another agent (Pydantic AI Pax) whose adapter, `scripts/pax-hook-gate.js`, already turns an engine verdict into an exit code; this change reuses its `verdictToPax`. *Auto-promote* is `scripts/auto-promote-gates.js`, which turns a stored thumbs down that carries a command and a correction into a gate.

## Problem

Kiro's own review on 21 Dec 2026 found three gaps. `init --agent=kiro` writes an MCP entry and a steering file only, so ThumbGate in Kiro is advisory: nothing stops a force push the agent chooses to run. A thumbs down typed in a Kiro chat is never stored, because no hook calls ThumbGate. The Kiro steering export (`kiro-sync-steering`) is absent from 1.103.0 (nothing else in the repository references it), so Kiro's steering file went stale after 17 Dec; this change restores it. Also `init --agent=kiro --dry-run` and `--wire-hooks` print "Could not detect AI agent".

## Goals

*   A hard gate (force push, secret read, catastrophic delete) proposed through a mapped Kiro tool (shell, file write, file edit, file read) makes the hook exit non-zero, so Kiro blocks the call and shows the reason. Unmapped tools and unusual payload shapes are not covered (see Accepted trade-offs), and keeping the agent from editing the hook file is best-effort only.
*   A typed "thumbs up" or "thumbs down" (or the emoji) in Kiro is stored exactly as in Claude Code; a bare thumbs down asks the agent to ask "What should I do instead?".
*   `thumbgate kiro-sync-steering` writes `.kiro/steering/thumbgate-lessons.md` from stored lessons.
*   `thumbgate compass` shows Kiro counts: thumbs captured, gate checks, blocks.

## Non-Goals

*   New gates, or any change to the engine's block-or-warn policy. Warn-only results stay exit 0.
*   Auto-promoting a repeated thumbs down into a gate: the existing auto-promote path already does this once a thumb carries a command and a corrective action.

## Plan

Three commands in the CLI, one module, one hook file.

`thumbgate kiro-gate` reads Kiro's PreToolUse JSON from stdin (`hook_event_name`, `cwd`, `session_id`, `tool_name`, `tool_input`). `kiroToolToClaude` maps Kiro tool names that fully match (anchored, case-insensitive, no substring matching, first group wins) `shell|bash|execute_bash|run_command|run_in_terminal` (shell), `fs_write|write|write_file|create_file`, `str_replace|edit|fs_edit` and `fs_read|read|read_file` onto the Claude tool shapes the gates already match (`Bash`, `Write`, `Edit`, `Read`); unknown tools keep their own name. It calls `runAsync` from `scripts/gates-engine.js` with `thumbgate_host: 'kiro'`, then reuses `verdictToPax` from `scripts/pax-hook-gate.js`: a deny exits 2 with the reason on stderr; anything else exits 0 and warnings go to stdout (Kiro adds stdout to the agent's context on exit 0 and shows stderr only on a non-zero exit). The whole `kiro-gate` command is wrapped so that any crash (module load, stdin read, engine) exits 2 and not 1. `kiro-gate` does not enforce holds itself; a hold is a gate in the engine like any other, so a hold the capture hook placed is enforced by the same `runAsync` call. Bad or empty JSON, a payload with no `tool_name`, or an engine error fails closed (exit 2) and is counted as a block. The event name is matched loosely (`PreToolUse`, `preToolUse`, `pre_tool_use` and `Pre Tool Use` are the same event); any other event exits 0. Before the engine runs, `selfProtectReason` makes a best-effort attempt to keep the agent from switching the hooks off: any Write or Edit whose path, normalised against `cwd`, is `.kiro` or under `.kiro/hooks` is denied with no content exception, and a shell command that names `.kiro` and either mutates files (`rm`, `mv`, `find`, `sed -i` and similar), runs an interpreter one-liner (`python -c`, `node -e`) or runs `git clean|checkout|restore|reset|stash` is denied. This is a speed bump, not a sandbox: a determined agent with arbitrary code execution can still reach the file, and the person owns the file and the CLI (`init`) rewrites it.

`thumbgate kiro-capture` reads the prompt from `USER_PROMPT` (stdin JSON as fallback). `classifyPrompt` from `scripts/kiro-thumbs-loop.js` must say it is an explicit thumb (a leading thumbs emoji, `:+1:`, `:-1:`, `thumbs up` or `thumbs down`; `+1` and `-1` only when they are the whole message, so "-1 is wrong, use index 0" is not a thumb); only then it runs `thumbgate hook-auto-capture` as a child, so storage, last-command attachment and promotion are the existing code. The prompt reaches the child as JSON on stdin (`{prompt, cwd, session_id?, hook_event_name, thumbgate_host}`; the Kiro session id is forwarded when the hook receives one so the last-command attachment is per session). `classifyPrompt` returns `{explicit, signal: 'up'|'down', ...}`. A prompt that is a hold-release phrase ("go ahead", "continue") is forwarded too, so a thumbs-down hold can be released from Kiro; it prints nothing. A "bare" thumbs down is a thumb with no correction text (only the thumb itself). A thumbs up prints "ThumbGate stored a thumbs up." If the child fails or times out (child limit 14 s, below the hook's 20 s so the message can still be printed), the hook prints, on stdout and exit 0, that the thumb was not saved, and records no event. Stdout is added to the agent's context on exit 0, so it prints one line: "ThumbGate stored a thumbs down." and, for a bare thumbs down, the instruction to ask "What should I do instead?" and save the answer with `capture_feedback`. Any other prompt prints nothing.

`thumbgate kiro-sync-steering [--home]` is run by the person (nothing refreshes it automatically; `init` does not run it); it calls `searchLessons('')` (a library call, so no Pro search limit applies), splits results into "Do not repeat" (negative) and "Keep doing", and rewrites `.kiro/steering/thumbgate-lessons.md` (or `~/.kiro/steering/` with `--home`) with `inclusion: always`. It is read-only on the store.

Counting: each gate check and capture appends one line `{at, host: 'kiro', kind, decision|signal}` to `host-events.jsonl` in the feedback directory; `hostCounts` totals them and `getPipelineCompass` adds `kiro: {captures, gateChecks, blocks}`; `formatPipelineCompass` prints a line only when a count is non-zero. Recording is wrapped in try/catch and never changes a decision.

The hook file is `{"version":"v1","hooks":[{"name":"ThumbGate gate check","trigger":"PreToolUse","action":{"type":"command","command":"thumbgate kiro-gate","timeout":20}},{"name":"ThumbGate thumbs capture","trigger":"PromptSubmit","action":{"type":"command","command":"thumbgate kiro-capture","timeout":20}}]}` (timeout in seconds; the exact text is `KIRO_HOOKS` in `scripts/kiro-hook-gate.js`), following https://kiro.dev/docs/hooks/ (file format), https://kiro.dev/docs/hooks/actions/ (for Pre Tool Use "the tool invocation is blocked" on any non-zero exit, stderr goes to the agent; for Prompt Submit stdout on exit 0 is added to the agent's context) and https://kiro.dev/docs/hooks/types/ (triggers, `USER_PROMPT`, the PreToolUse stdin fields).

`init --agent=kiro` additionally writes `.kiro/hooks/thumbgate.json` (`version: v1`, a PreToolUse hook running `thumbgate kiro-gate` and a PromptSubmit hook running `thumbgate kiro-capture`, 20 s timeout). It is its own file, so a person's other hooks are untouched; it is rewritten only if its text differs. The three Kiro files are `.kiro/settings/mcp.json`, `.kiro/steering/thumbgate.md` and `.kiro/hooks/thumbgate.json`. `init --agent=kiro --dry-run` prints what it would write and writes nothing; `--wire-hooks --agent=kiro` writes only the hook file. Both used to fail with "Could not detect AI agent" because the agent detection ran before the Kiro branch. `thumbgate uninstall` removes the hook file with the other Kiro artifacts, and the generated steering file.

## Alternatives

*   **Run `kiro-gate` through `pax-gate`.** Rejected: Kiro's payload field names differ (`tool_input` vs `args`, `hook_event_name` vs `event`) and its tool names differ; a separate mapper keeps the Pax adapter unchanged.
*   **Call `thumbgate lessons kiro` for the steering export.** Rejected: that command counts against the free lesson-search limit and prints text meant for people.
*   **Capture thumbs by telling the agent in the steering file to call `capture_feedback`.** Rejected: that depends on the model obeying; a hook runs every time.
*   **Kiro-native controls only (agent trust and deny lists) or an MCP-only approach.** Rejected: neither stores thumbs or reuses ThumbGate's learned gates, and an MCP tool runs only when the model calls it.
*   **Block with exit 1.** Kiro documents "any other exit code" as blocking; 2 matches every other ThumbGate adapter, and both satisfy the documented rule.

## Files

*   `scripts/kiro-hook-gate.js` (new: adapters, steering export, counts; gate-logic path)
*   `bin/cli.js` (edit: `kiro-gate`, `kiro-capture`, `kiro-sync-steering`, hook file in `setupKiro`, dry-run branch)
*   `src/pipeline-compass.js` (edit: Kiro counts in the report)
*   `scripts/kiro-thumbs-loop.js` (existing, read only: `classifyPrompt`)
*   `scripts/uninstall.js` (edit: remove the generated steering file and hook file), `package.json` (files list: both Kiro modules ship in the npm package)
*   `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js`, `tests/public-bundle-ratchet.test.js` (edit: file-count and size ceilings)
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
*   The hooks call `thumbgate` from PATH. Kiro's documented rule is that any non-zero PreToolUse exit blocks, which would make a missing binary (exit 127) block rather than skip. We did not verify this against a live Kiro, so the design does not rely on either behavior: the risk section treats a missing binary as possibly fail-open and the README tells people to check `thumbgate compass`. Documented in the adapter README.
*   **Documented, assumed, untested.** Documented by Kiro (links in the Plan): hook file format and location, the trigger names, `USER_PROMPT`, the PreToolUse stdin fields, stdout-to-context on exit 0, and "tool blocked on non-zero exit". Assumed: that the `timeout` value is in seconds and that stdin field names are snake_case as documented. Untested: everything in a live Kiro (no live run was possible). Only the first group is a reason to trust the design; the rest is why `init` and the README say to confirm with `thumbgate compass`, and a wrong trigger name or timeout unit means the gate is absent, not blocking.
*   Self-protect is best-effort. A shell command that does not name `.kiro` literally (a variable, a glob) passes it, and the engine's own `self-protect-config` gate separately blocks commands that name `thumbgate.json`. The steering and settings files are not protected; an agent that overwrites `.kiro/steering/thumbgate-lessons.md` can inject text into later sessions, which is why the file is documented as data. An agent running `thumbgate init` or `kiro-sync-steering` is not denied (they are the CLI that owns those files).
*   Steering content comes from the lesson fields `howToAvoid`, `whatWorked` and `summary` only, each capped at 200 characters; the captured last command (`failedCommand`) is a separate field and is not copied into the file. `--home` writes an unscoped lesson set that every workspace then loads.
*   Last-command attachment uses the Kiro session id when the hook receives one (stdin `session_id` or `KIRO_SESSION_ID`); when it does not, the shared `recent-commands` rule applies and may pick another session's command. Recorded as a known limit.
*   `init` does not refuse on Windows; the hook file would not work there (no `thumbgate` on PATH).
*   Kiro tool payload shapes beyond the ones mapped (for example a `fs_read` that carries an `operations` array, or `fs_write` variants keyed by a `command` subtype) may not populate the fields the gates read, so such calls can pass without a gate seeing the path. The mapper reads `path|file_path|filePath|target`, `content|file_text|text` and `old_str|new_str`; extending it needs real Kiro payload fixtures, which this session could not capture.
*   Rollout is the existing release channel (GitHub release plus `thumbgate.ai/install.sh`); rollback is deleting `.kiro/hooks/thumbgate.json`. Success is a non-zero `compass` Kiro line after a real session; there is no automated ground truth for the counts.
*   Not tested inside a live Kiro: the cloud session that wrote this cannot reach Kiro's installer host. A wrong trigger or tool name would leave calls ungated, not blocked, so the first real run must be checked with `thumbgate compass`.

## Risks and limits

*   **Two failure modes.** If the engine throws on every call, every Kiro tool call is blocked, including `thumbgate doctor`; the block message asks the agent to retry once and then tell the person to run `thumbgate doctor` in their own terminal. Recovery is the person deleting `.kiro/hooks/thumbgate.json` or running the command themselves. If `thumbgate` is missing from PATH or the 20 s timeout fires, the outcome depends on Kiro (see Accepted trade-offs): treat it as possibly fail-open.
*   **Latency.** One Node start per tool call is accepted; the engine path is the one the other adapters use.
*   **Steering file.** `.kiro/steering/thumbgate-lessons.md` is always-on context built from lesson text. Each line is capped at 200 characters with leading markdown stripped, the file is overwritten on every run (hand edits are lost) and should be gitignored by the person (nothing adds the entry); it is only as fresh as the last run. Lesson text came from people's thumbs and from captured last commands, so treat the file as data: anything in it that reads like an instruction is lesson content, not the person's instruction.
*   **Hook file overwrite.** `init` rewrites `.kiro/hooks/thumbgate.json` if its text differs, which replaces a person's edits to that file.
*   **Counts.** `host-events.jsonl` grows by one line per gate check and is not rotated; `compass` reads it whole. `blocks` counts gate-check lines whose decision is deny, including self-protect and engine-error blocks.
*   **Windows.** `thumbgate` on PATH is a `.cmd` shim there; not supported.

<!-- design-review
verdict: GO
doc_sha256: 1c979395bfd317282e3e424ee80bdc53c543f0de7e4f861d1d15ab297462f55b
author_run: session_01XTbxEaSJge7JiiZNMoTyWE
stamped_at: 2026-12-22T14:59:16Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-22-kiro-hooks/comprehension.md
report_sha256 comprehension: bc89f0ffe478d75172ff5e6fcac4b20ee58831503dc9c93875840aac78d68d5a
review adversarial: docs/designs/reviews/2026-12-22-kiro-hooks/adversarial.md
report_sha256 adversarial: c694164f93745172386ea93cbad66fc1cb5ceac8bb9b8581f36619bdbd21d78f
review readiness: docs/designs/reviews/2026-12-22-kiro-hooks/readiness.md
report_sha256 readiness: ea09d7ac520fb8efee94faf396cd87fb80043b9b3ab2066c038dba1411d9345f
-->
