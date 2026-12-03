# One-key approval prompt for approval gates

Status: proposed. Author: Claude (Elephant). Date: 2026-12-03. PR: #5676.

## Problem

In strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`), a gate with `action: "approve"` (for example `sandbox-privileged-container` and `sandbox-host-persistence` in `config/gates/default.json`) holds the call. `formatOutput` in `scripts/gates-engine.js` prints it as `permissionDecision: "deny"` with "APPROVAL REQUIRED ... Ask the human to confirm". The person sees a log line, and saying "yes" in chat does not release the call: the retry is denied again. tinyNature asked for a one-key approval instead.

Claude Code already supports this: a PreToolUse hook that returns `permissionDecision: "ask"` makes Claude Code show its own permission prompt. ThumbGate already uses it in one place, `evaluateSelfProtectHardFloor`, for a settings edit that only adds a PreToolUse hook. That path shows the prompt only when the input has a Claude Code `transcript_path` (under `.claude/`), is not a plugin-hook duplicate (`thumbgate_plugin_hook !== true`), the run is not autonomous (`isAutonomousRun()`), and `permission_mode` is one of `default`, `acceptEdits`, `auto` (`PROMPTING_PERMISSION_MODES`).

Constraint (Codex review P1 on #5676): the gate loop returns on the first matching approval gate. If that result becomes "ask" and the person approves, any blocking check that would have run after it (a later block gate, an owner extra-gates block, lesson context, financial authorization) is skipped. Approval of one gate must never let a different blocking check through.

## Goals and non-goals

- Goal: a held approval-gate call becomes a one-key prompt where Claude Code shows that prompt to a person.
- Goal: no other blocking check is ever skipped by the approval.
- Non-goal: changing default (warn-by-default) mode, deny gates, lesson checks, or other agents. Non-goal: remembering approvals across calls.

## Proposed design

1. `ownerSeesPrompt(input)`: the self-protect condition above, factored into one helper; the self-protect path calls it too, so both stay identical.
2. `askOwner(result, input, rerun)`: if `result.decision !== 'approve'`, or `THUMBGATE_APPROVAL_PROMPT=0`, or `!ownerSeesPrompt(input)`, return `formatOutput(result)` exactly as today (deny). Otherwise call `rerun(result.gate)`, which runs the whole hook pipeline again for the same input with that gate id added to `approvedGateIds`. If the re-run's output is a deny, return that deny (the other check wins). Otherwise return `formatOutput({ ...result, decision: 'ask', message: 'APPROVAL REQUIRED: ...' })`.
3. Both gate loops (`evaluateGatesAsyncInner`, `evaluateGatesInner`) skip a gate when `gate.action === 'approve' && options.approvedGateIds` includes its id. Only approval gates can be set aside; a block gate with the same id is never skipped.
4. `runAsyncCore(rawInput, runOptions)` and `runCore(rawInput, runOptions)` pass `runOptions.approvedGateIds` into the gate evaluation options and call `askOwner` where they return a blocking result. The re-run goes through the full pipeline (hard floor, sequence guard, gates, lesson context, financial authorization), so every later check runs.
5. A second approval gate in the re-run: the re-run itself returns "ask" (after its own re-run with both ids set aside), which is not a deny, so the outer call returns "ask". One prompt covers the call; each set-aside id grows the list, so recursion ends after at most the number of approval gates.

## Alternatives considered

- Convert "approve" to "ask" with no re-run (first version of #5676): rejected, Codex P1 above.
- Keep scanning in the gate loop after an approval match and defer its return: the loop has many return points (warn returns, post-loop memory guard, sentinel, broker receipt), and the hook-level checks after the loop (lesson context, financial authorization) would still be skipped. Rejected as more invasive and still incomplete.
- Opt-in only: considered. The prompt asks the same person the deny already told the agent to ask; nothing is loosened, so it is on where the prompt shows, with an opt-out.

## Risks and mitigations

- Double audit: the re-run records stats and audit events a second time for gates other than the set-aside one. Accepted (see trade-offs); it only happens on an approval-gate hit in strict mode in Claude Code.
- Latency: one more pipeline run, only on that same rare path.
- Agent-controlled input cannot set `approvedGateIds`: it is passed only through `runOptions` from `askOwner`, never read from the hook JSON.

## Accepted trade-offs

- Double audit on the approval path, instead of adding a dry-run mode to every audit call.

## Files

- `scripts/gates-engine.js`
- `tests/approval-prompt.test.js`
- `package.json` (adds the test to `test:gates`)
- `.changeset/approval-prompt.md`

## Detailed Implementation Plan

1. Add `ownerSeesPrompt` next to `PROMPTING_PERMISSION_MODES` and use it in the self-protect path.
2. Add `askOwner` as in the design.
3. Add the `approvedGateIds` skip line before the owner-override check in both gate loops.
4. Give `runCore` a `runOptions = {}` parameter; in both cores, spread `approvedGateIds: runOptions.approvedGateIds` into the options passed to `evaluateGates` / `evaluateGatesAsync`, and replace `return formatOutput(posturedResult)` in the blocking branch with `return askOwner(posturedResult, input, (gate) => run…Core(rawInput, { ...runOptions, approvedGateIds: [...(runOptions.approvedGateIds || []), gate] }))`.
5. Tests (`tests/approval-prompt.test.js`, real `thumbgate gate-check` child process, strict mode): "ask" for Claude Code in `default` mode; "deny" in `bypassPermissions`, with no transcript, and with `THUMBGATE_APPROVAL_PROMPT=0`; "deny" with `[GATE:later-block]` when an owner extra-gates block (`THUMBGATE_EXTRA_GATES`, appended after the built-in gates) also matches. That last test fails on the version without the re-run.
