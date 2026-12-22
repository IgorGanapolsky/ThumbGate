# Limit which MCP systems a task scope can reach

Status: retrospective design, 2026-12-22. PR #6824. The code was written before this document, then revised after the Goldfish reviews; this describes the revised code. Origin: a 23 Sep 2026 Last Watchdog interview with an HPE executive, whose example was an agent limited to exactly three systems.

## Terms

- **Task scope**: what an agent declares with the MCP tool `set_task_scope`. It lists file paths the task may edit and can carry a time limit (a lease). It is stored per session.
- **MCP server**: a connected tool provider. Its tools are named `mcp__<server>__<tool>`, for example `mcp__Slack__slack_send_message`.
- **System**: in this design, an MCP server, named by `<server>`.
- **Gates engine**: `scripts/gates-engine.js`, which checks every tool call before it runs.
- **Structural gate**: a check built into the gates engine that runs before the configurable gates and denies the call. The existing **local-only gate** (denies remote git and publish while a scope is local-only) is one.
- **remote-devices**: the MCP server that exposes the person's own computer; its ThumbGate tools are named `mcp__remote-devices__thumbgate__...`.

## Problem

A task scope limits file paths but not which systems an agent can call. An agent scoped to `src/**` can still send money through a Stripe server or mail through Gmail if those are connected. The limit is a guardrail against mistakes, not a security boundary: it should keep an agent that goes wrong from reaching systems the task does not need.

## Goals and non-goals

Goals: a scope may list allowed systems; calls to other MCP servers are denied while it is active; no list means no change.

Non-goals: no change to path scoping, lease handling or local-only mode. No limit on built-in tools (Bash, Edit) or on hosts reached from inside Bash. No pace or baseline signals.

## Proposed design

`set_task_scope` accepts `allowedSystems`, an array of server names. `setTaskScope` normalises it with `sanitizeSystemList`: lower-case, trimmed, an `mcp__` prefix and any `__tool` suffix removed, duplicates dropped. The result is stored on the scope as `allowedSystems`. A clear call removes the whole scope, so the limit goes with it. Declaring a new scope without `allowedSystems` keeps the current list, read from stored state even if its lease has expired and whatever the new `taskId`; passing `[]` removes it. A value that is not an array, `null`, or an array with a blank entry is an error, so malformed input never means "no limit". A `clear` call ignores the field. Without this, changing only the paths would drop the limit without a word.

`evaluateTaskScopeSystemGate(toolName, governanceState)` returns `null` or a deny result with gate id `task-scope-system-not-allowed`:

1. No scope, or an empty `allowedSystems`: return `null`.
2. A tool name not shaped `mcp__<server>__...`: return `null`. Built-in tools are not limited.
3. The server is `thumbgate`, or the name starts with `mcp__remote-devices__thumbgate__`: return `null`, so the agent can still inspect, widen or clear the scope.
4. The server is in the list: return `null`.
5. Otherwise deny, naming the allowed systems and saying to call `set_task_scope` to widen it.

It is called immediately after the local-only remote-side-effect gate (and before the stateful-helper-bypass gate) in both `evaluateGatesAsyncInner` and `evaluateGatesInner`, and its result goes through `recordStructuralGateBlock`, as the local-only gate's does. An expired lease still applies the limit: the scope stays in state, so expiry never lifts a boundary. The path checks treat an expired lease the same way (they deny under their own gate id).

## Alternatives considered

- **Per-tool allowlists.** Finer, but long to write and to keep current as servers add tools. Server level matches the "exactly three systems" idea.
- **A global allowlist in a config file.** Not per task; it would also limit unrelated work.
- **A configurable gate in `config/gates`.** Gate patterns match commands and file paths, not the scope's own state, and cannot read a per-session list.
- **Limit built-in tools too.** Bash can reach any system anyway; a partial limit there would imply a guarantee ThumbGate does not give.

## Accepted trade-offs

- **Bash can still reach any host.** The limit covers MCP calls only. Documented in the tool description and the changeset.
- **Server names are matched as written, lower-cased.** The name is what appears between `mcp__` and the next `__` in the tool name, which can differ from a connector's display name (for example a display name with spaces or dots appears with underscores). A name that matches no server limits nothing for that entry; one that omits a needed server denies it, and the denial names the allowed list so the fix is clear. A server name that itself contains `__` is cut at the first `__` by both the list and the gate, so they agree. Warning when a listed name matches no connected server is a follow-up.
- **A server called `thumbgate` is exempt.** A third-party server registered under that name would be too. The exemption exists so a scope can always be read and cleared.
- **An agent can widen its own scope** by calling `set_task_scope` again, as it can change paths today. ThumbGate's own tools stay reachable on purpose. This design does not claim to stop self-widening, and the doc does not rely on any other gate to do so; the feature guards against mistakes, not a hostile agent.
- **Denials are logged like other structural blocks** (through `recordStructuralGateBlock`), so they show in the usual block recap. No new metric is added.

## Files

- `scripts/gates-engine.js`: `sanitizeSystemList`, the `allowedSystems` field in `setTaskScope`, `evaluateTaskScopeSystemGate`, its two call sites and its export.
- `adapters/mcp/server-stdio.js`: passes `allowedSystems` from the tool arguments to `setTaskScope`.
- `scripts/tool-registry.js`: adds `allowedSystems` to the `set_task_scope` input schema.
- `tests/task-scope-systems.test.js`: eight tests, one per behaviour in step 5 plus the malformed-input error and the lookalike-name case.
- `.changeset/task-scope-allowed-systems.md`: minor release note.
- `docs/designs/2026-12-22-task-scope-allowed-systems.md`: this document.

## Detailed Implementation Plan

1. Add `sanitizeSystemList` above `setTaskScope`; store `allowedSystems` on the scope object.
2. Add `evaluateTaskScopeSystemGate` above `getLocalOnlyScopeSources`; export it.
3. Call it after the local-only gate in both evaluators; return through `recordStructuralGateBlock`.
4. Pass `allowedSystems` in the `set_task_scope` case of the MCP server; add the property to the tool schema with a description that states the limit is MCP only.
5. Tests (eight): no list means no limit; listed allowed and unlisted denied, with names normalised; built-in, `thumbgate` and `remote-devices` ThumbGate tools never limited; clear lifts the limit; an expired lease still limits; re-declaring without the field keeps the list and `[]` removes it; malformed input throws; a lookalike name such as `thumbgate-evil` is denied.
6. Run the new test file, `tests/task-scope-lease.test.js`, `tests/tool-registry.test.js`, `tests/mcp-tools-gates.test.js`, then the full suite in CI.

Rollback: revert the PR. Stored scopes without the field behave as before; the field on scopes stored after this change is ignored.

<!-- design-review
verdict: GO
doc_sha256: 761645810e04fc93a62cf77afbd0d4d79517c617e1ead78701ce1d6bca657fba
author_run: 01XTbxEXdY2JDUZVAYaysknC
stamped_at: 2026-12-22T18:41:24Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/comprehension.md
report_sha256 comprehension: 31ed80bbb91d68d9262a45f7bb3be7f751fc67b09a611e22263a55758740e3d3
review adversarial: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/adversarial.md
report_sha256 adversarial: 4f9db480faf35a579965b5d253036faf0316fa4091333325c049706f11382058
review readiness: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/readiness.md
report_sha256 readiness: 3f3e6423e7e4abb25942b344bec48af305cdf65be3b9afb454a18b3a53c210c0
-->
