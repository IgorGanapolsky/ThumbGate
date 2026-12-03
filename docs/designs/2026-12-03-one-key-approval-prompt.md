# One-key approval prompt for approval gates

Status: proposed. Author: Claude (Elephant). Date: 2026-12-03. PR: #5676.

## Problem

In strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`), a gate with `action: "approve"` (for example `sandbox-privileged-container` and `sandbox-host-persistence` in `config/gates/default.json`) holds the call. `formatOutput` in `scripts/gates-engine.js` prints it as `permissionDecision: "deny"` with "APPROVAL REQUIRED ... Ask the human to confirm". The person sees a log line, and saying "yes" in chat does not release the call: the retry is denied again. tinyNature (one of Igor's WhatsApp product assistants; ask in /mnt/project-files/whatsapp-agents/tinynature-prompt-2026-12-03.md) asked for a one-key approval instead.

Claude Code already supports this: a PreToolUse hook that returns `permissionDecision: "ask"` makes Claude Code show its own permission prompt. ThumbGate already uses it in one place, `evaluateSelfProtectHardFloor`, for a settings edit that only adds a PreToolUse hook. That path shows the prompt only when the input has a Claude Code `transcript_path` (under `.claude/`), is not a plugin-hook duplicate (`thumbgate_plugin_hook !== true`), the run is not autonomous (`isAutonomousRun()`), and `permission_mode` is one of `default`, `acceptEdits`, `auto` (`PROMPTING_PERMISSION_MODES`).

Constraint (Codex review P1 on #5676, https://github.com/IgorGanapolsky/ThumbGate/pull/5676 review comment 4789842443): the gate loop returns on the first matching approval gate. If that result becomes "ask" and the person approves, any blocking check that would have run after it (a later block gate, an owner extra-gates block, lesson context, financial authorization) is skipped. Approval of one gate must never let a different blocking check through.

## Goals and non-goals

- Goal: a held approval-gate call becomes a one-key prompt where Claude Code shows that prompt to a person.
- Goal: no other blocking check is ever skipped by the approval.
- Non-goal: changing default (warn-by-default) mode, deny gates, lesson checks, or other agents. Non-goal: remembering approvals across calls.

## Proposed design

1. `ownerSeesPrompt(input)`: the self-protect condition above, factored into one helper; the self-protect path calls it too, so both stay identical.
2. `askOwner(result, input, rerun)`: `result` is `posturedResult`, the gate result after the strict/warn enforcement posture is applied. If `result.decision !== 'approve'`, or `THUMBGATE_APPROVAL_PROMPT=0`, or `!ownerSeesPrompt(input)`, return `formatOutput(result)` exactly as today (deny). Otherwise call `rerun(result.gate)`, which runs the whole hook pipeline again for the same input with that gate id added to `approvedGateIds`, and parse its JSON output. If `hookSpecificOutput.permissionDecision === 'deny'`, return that output unchanged (the other check wins). Otherwise return `formatOutput({ ...result, decision: 'ask', message })`, where `message` is `APPROVAL REQUIRED: <this gate's message>`, followed on new lines by the re-run's `permissionDecisionReason` (present when the re-run itself is an ask, that is, a second approval gate; the self-protect ask cannot appear here because the hard floor returns before the gate loop in both runs) and its `additionalContext` (warnings and lesson context). The person sees one Claude Code prompt whose reason reads `[GATE:<first id>] APPROVAL REQUIRED: <message>` and then every other gate's text, so nothing is approved unseen.
3. Both gate loops (`evaluateGatesAsyncInner`, `evaluateGatesInner`) skip a gate when `gate.action === 'approve' && options.approvedGateIds` includes its id. Only approval gates can be set aside; a block gate with the same id is never skipped.
4. `runAsyncCore(rawInput, runOptions)` and `runCore(rawInput, runOptions)` pass `runOptions.approvedGateIds` into the gate evaluation options and call `askOwner` where they return a blocking result. The re-run goes through the full pipeline (hard floor, sequence guard, gates, lesson context, financial authorization), so every later check runs.
5. A second approval gate in the re-run: the re-run itself returns "ask" (after its own re-run with both ids set aside), which is not a deny, so the outer call returns one "ask" whose reason contains both gates' text (step 2). Gate ids are not guaranteed unique (`loadGatesConfig` appends built-in, lesson, extra-gates, profile and harness gates as they are), so the re-run sets aside one instance, not every gate with the id: each loop copies `approvedGateIds` into a local `setAside` list and skips only the first approval gate matching each listed id, removing it from the list. A second gate reusing the id (an owner's stricter copy, say) still matches in the re-run, and its text reaches the prompt. Each level sets aside exactly one more matched gate, so recursion ends after at most the number of approval gates that match.
6. After the prompt: on approve, Claude Code runs the tool call (the hook is not called again for that call). On reject, Claude Code does not run it and tells the agent the person declined. The prompt is offered only in `default` and `acceptEdits` modes, where Claude Code shows a hook "ask" to the person as its permission prompt. It is not offered in `auto` mode (no evidence that a person rather than the classifier or a prompt-tool answers there) or when `CI` or `GITHUB_ACTIONS` is set (no person present): those keep the deny.

### The hook pipeline the re-run repeats

`runAsyncCore` / `runCore`, in order: (1) unconditional hard floor (catastrophic commands, secrets, self-protection; `isAutonomousRun()` is true when `THUMBGATE_AUTONOMOUS` is set; `askOwner` additionally treats `CI`/`GITHUB_ACTIONS` as no person present); (2) sequence guard (reads governance state, writes nothing); (3) the gate loop over the merged gate list (built-in gates, proven lesson checks first, owner extra gates, profiles), whose post-loop steps are the memory guard, workflow sentinel and broker receipt; the owner-override check in the loop lets a gate named by `thumbgate unblock` through as a warning, and the approval skip sits just before it so a set-aside gate logs nothing; (4) security-scan warnings; (5) lesson context (can deny); (6) the blocking return, where `askOwner` sits; (7) financial authorization (finalize); (8) advisories and context for allow/warn. A re-run from step 6 executes 1 to 8 again, so every later check runs.

## Alternatives considered

- Convert "approve" to "ask" with no re-run (first version of #5676): rejected, Codex P1 above.
- Keep scanning in the gate loop after an approval match and defer its return: the loop has many return points (warn returns, post-loop memory guard, sentinel, broker receipt), and the hook-level checks after the loop (lesson context, financial authorization) would still be skipped. Rejected as more invasive and still incomplete.
- Opt-in only: considered. The prompt asks the same person the deny already told the agent to ask; nothing is loosened, so it is on where the prompt shows, with an opt-out.

## Risks and mitigations

- State written twice by the re-run: `recordStat` counters and `recordAuditEvent` entries for gates that warn in both runs; a Slack alert for a warn result in the re-run; nothing in the sequence guard (read-only). The set-aside gate itself logs nothing on the re-run. No counter decides a later block, so a duplicate changes reports, not decisions. Accepted (see trade-offs). This path needs strict mode, Claude Code and an approval-gate match.
- Financial reservation: if the call also carries a single-use financial reservation, the re-run reaches step 7 and consumes it before the person answers; a declined prompt burns it. Accepted (see trade-offs).
- Latency: one more pipeline run on that same path.
- Agent-controlled input cannot set `approvedGateIds`: the hook JSON is never read for it; it is spread from `runOptions` after `hookAuditOptions(input)`. `runAsync`/`run` accept `runOptions` only from in-process callers (`gate-check-core.js` passes `{ lexicalLessons }` only), which already run with full trust.

## Accepted trade-offs

- Duplicate stats, audit entries and warn alerts on the approval path, instead of threading a dry-run flag through every recorder.
- A declined prompt burns a financial reservation the call carried. This fails closed: the alternative (preview without consuming) would let an approved call run without ever consuming its single-use reservation, so it could be reused.

## Review resolutions

- Adversarial round 2 M-A (duplicate gate ids set aside together): fixed, one instance set aside per id (step 5); test with an owner copy of `sandbox-privileged-container`. M-B (who sees the prompt): `auto` mode and CI excluded (step 6); test. N-a: self-protect example removed. N-d: JSON comment added. N-b, N-c, N-e: accepted (the deny's reasoning stays in the gate log; extra tests are follow-ups; the tinyNature file is the source of the ask, not needed to judge the design).
- Adversarial B1 (second approval gate approved unseen): fixed in step 2; test "two approval gates" asserts both gate ids are in one prompt.
- Adversarial M1 (financial reservation): documented, accepted fail-closed (trade-offs).
- Adversarial M2 (stateful side effects): enumerated under Risks.
- Adversarial M3 (re-run warnings hidden): `additionalContext` carried into the prompt (step 2).
- Adversarial N1: the sync re-run spreads `...runOptions` too. N2: the sync `run` path is tested in the two-gate test. N3: covered under Risks (in-process callers only). N4, N5: steps 5 and 6.
- Comprehension Majors 1-5 and nits: pipeline listed above, field and message rule in step 2, prompt text in step 2, approve/reject in step 6, terms defined inline.

## Files

- `scripts/gates-engine.js`
- `tests/approval-prompt.test.js`
- `package.json` (adds the test to `test:gates`)
- `.changeset/approval-prompt.md`

## Detailed Implementation Plan

1. Add `ownerSeesPrompt` next to `PROMPTING_PERMISSION_MODES` and use it in the self-protect path.
2. Add `askOwner` as in the design.
3. In both gate loops, copy `approvedGateIds` into a local `setAside` list before the loop, and before the owner-override check skip the first approval gate whose id is in `setAside`, removing that id once.
4. Give `runCore` a `runOptions = {}` parameter; in both cores, spread `approvedGateIds: runOptions.approvedGateIds` into the options passed to `evaluateGates` / `evaluateGatesAsync`, and replace `return formatOutput(posturedResult)` in the blocking branch with `return askOwner(posturedResult, input, (gate) => run…Core(rawInput, { ...runOptions, approvedGateIds: [...(runOptions.approvedGateIds || []), gate] }))`.
5. Tests (`tests/approval-prompt.test.js`, real `thumbgate gate-check` child process, strict mode): "ask" for Claude Code in `default` mode; "deny" in `bypassPermissions`, in `auto` mode, under `CI`, with no transcript, and with `THUMBGATE_APPROVAL_PROMPT=0`; an owner gate reusing an approval gate's id still shows its text; "deny" with `[GATE:later-block]` when `later-block`, a fixture block gate the test writes to an owner extra-gates file (`THUMBGATE_EXTRA_GATES`, appended after the built-in gates), also matches (this test fails on the version without the re-run); and a command matching two approval gates gives one "ask" naming both, through `gate-check` and through the synchronous `run`.

<!-- design-review
verdict: GO
doc_sha256: a60ed9ce645124c234bfb0dc9d127f1fe35a2f9e1444497ff7b363fa00c26c73
author_run: session_01XTbxEXUkCG7sVRPLr18s8x
stamped_at: 2026-12-03T19:17:56Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-03-one-key-approval-prompt/comprehension.md
report_sha256 comprehension: eae8f5f967da2297f3a628482251f1af41b6236c6b14548aa5b400c7db390ea6
review adversarial: docs/designs/reviews/2026-12-03-one-key-approval-prompt/adversarial.md
report_sha256 adversarial: f77cf212f5b7c090649708ff8c30d637498bc1bb4d412fc9752f1e303ed3d288
review readiness: docs/designs/reviews/2026-12-03-one-key-approval-prompt/readiness.md
report_sha256 readiness: 6dc95d20fefdf47f8b4ae5205950fca306e73f864225a990fc3bbaec22a400ec
-->
