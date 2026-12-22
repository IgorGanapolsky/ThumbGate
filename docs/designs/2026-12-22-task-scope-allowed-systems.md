# Limit which MCP systems a task scope can reach

Status: proposed, 2026-12-22. PR #6824. The code was written before this document; this describes that code.

## Terms

- **Task scope**: what an agent declares with the MCP tool `set_task_scope`. It lists file paths the task may edit and can carry a time limit (a lease). It is stored per session.
- **MCP server**: a connected tool provider. Its tools are named `mcp__<server>__<tool>`, for example `mcp__Slack__slack_send_message`.
- **System**: in this design, an MCP server, named by `<server>`.
- **Structural gate**: a check built into the gates engine that runs before the configurable gates and denies the call.

## Problem

A task scope limits file paths but not which systems an agent can call. An agent scoped to `src/**` can still send money through a Stripe server or mail through Gmail if those are connected. A mistake inside the boundary is possible; the boundary should at least keep the agent from reaching systems the task does not need.

## Goals and non-goals

Goals: a scope may list allowed systems; calls to other MCP servers are denied while it is active; no list means no change.

Non-goals: no change to path scoping, lease handling or local-only mode. No limit on built-in tools (Bash, Edit) or on hosts reached from inside Bash. No pace or baseline signals.

## Proposed design

`set_task_scope` accepts `allowedSystems`, an array of server names. `setTaskScope` normalises it with `sanitizeSystemList`: lower-case, trimmed, an `mcp__` prefix and any `__tool` suffix removed, duplicates dropped. The result is stored on the scope as `allowedSystems`. A clear call removes the whole scope, so the limit goes with it.

`evaluateTaskScopeSystemGate(toolName, governanceState)` returns `null` or a deny result with gate id `task-scope-system-not-allowed`:

1. No scope, or an empty `allowedSystems`: return `null`.
2. A tool name not shaped `mcp__<server>__...`: return `null`. Built-in tools are not limited.
3. The server is `thumbgate`, or the name starts with `mcp__remote-devices__thumbgate__`: return `null`, so the agent can still inspect, widen or clear the scope.
4. The server is in the list: return `null`.
5. Otherwise deny, naming the allowed systems and saying to call `set_task_scope` to widen it.

It is called right after the local-only remote-side-effect gate in both `evaluateGatesAsyncInner` and `evaluateGatesInner`, and its result goes through `recordStructuralGateBlock`, as the local-only gate's does. An expired lease still applies the limit: the scope stays in state, so expiry never lifts a boundary.

## Alternatives considered

- **Per-tool allowlists.** Finer, but long to write and to keep current as servers add tools. Server level matches the "exactly three systems" idea.
- **A global allowlist in a config file.** Not per task; it would also limit unrelated work.
- **A configurable gate in `config/gates`.** Gate patterns match commands and file paths, not the scope's own state, and cannot read a per-session list.
- **Limit built-in tools too.** Bash can reach any system anyway; a partial limit there would imply a guarantee ThumbGate does not give.

## Accepted trade-offs

- **Bash can still reach any host.** The limit covers MCP calls only. Documented in the tool description and the changeset.
- **Server names are matched as written.** A server renamed by a connector would need the scope updated. The denial message names the allowed list, so the fix is clear.
- **An agent can widen its own scope** by calling `set_task_scope` again, as it can change paths today. ThumbGate's own tools stay reachable on purpose; stopping self-widening is the existing job of the self-protect gates, not this one.

## Files

- `scripts/gates-engine.js`: `sanitizeSystemList`, the `allowedSystems` field in `setTaskScope`, `evaluateTaskScopeSystemGate`, its two call sites and its export.
- `adapters/mcp/server-stdio.js`: passes `allowedSystems` from the tool arguments to `setTaskScope`.
- `scripts/tool-registry.js`: adds `allowedSystems` to the `set_task_scope` input schema.
- `tests/task-scope-systems.test.js`: five tests.
- `.changeset/task-scope-allowed-systems.md`: minor release note.
- `docs/designs/2026-12-22-task-scope-allowed-systems.md`: this document.

## Detailed Implementation Plan

1. Add `sanitizeSystemList` above `setTaskScope`; store `allowedSystems` on the scope object.
2. Add `evaluateTaskScopeSystemGate` above `getLocalOnlyScopeSources`; export it.
3. Call it after the local-only gate in both evaluators; return through `recordStructuralGateBlock`.
4. Pass `allowedSystems` in the `set_task_scope` case of the MCP server; add the property to the tool schema with a description that states the limit is MCP only.
5. Tests: no list means no limit; listed allowed and unlisted denied, with names normalised; built-in and ThumbGate tools never limited; clear lifts the limit; an expired lease still limits.
6. Run the new test file, `tests/task-scope-lease.test.js`, `tests/tool-registry.test.js`, `tests/mcp-tools-gates.test.js`, then the full suite in CI.

Rollback: revert the PR. Stored scopes without the field behave as before.
