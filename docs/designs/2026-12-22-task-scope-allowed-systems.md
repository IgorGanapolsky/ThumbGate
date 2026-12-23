# Limit which MCP systems a task scope can reach

Status: retrospective design, 2026-12-22. PR #6824. The code was written before this document, then revised after the Goldfish reviews; this describes the revised code. Origin: a 23 Sep 2026 Last Watchdog interview with an HPE executive, whose example was an agent limited to exactly three systems.

## Terms

- **Task scope**: what an agent declares with the MCP tool `set_task_scope`. It lists file paths the task may edit and can carry a time limit (a lease). It is stored per session.
- **MCP server**: a connected tool provider. Its tools are named `mcp__<server>__<tool>`, for example `mcp__Slack__slack_send_message`.
- **System**: in this design, an MCP server, named by `<server>`.
- **Gates engine**: `scripts/gates-engine.js`, which checks every tool call before it runs.
- **Structural gate**: a check built into the gates engine that runs before the configurable gates and denies the call. The existing **local-only gate** (denies remote git and publish while a scope is local-only) is one.
- **Lease**: an optional expiry (`ttlMs`) on a task scope. Expiry never lifts a limit; the path checks and this gate keep applying.
- **Posture and hard block**: by default most denials are shown as warnings; a gate id in `DEFAULT_HARD_BLOCK_GATE_IDS` stays a real denial.
- **Hook, server, standalone install**: the PreToolUse hook (`scripts/hook-pre-tool-use.js`) and the stdio MCP server (`adapters/mcp/server-stdio.js`) are separate processes that share state only through files. A standalone install runs the hook without the separate gate-check hook; a paired install runs the gates engine through gate-check too, which applies this gate.
- **remote-devices**: the MCP server that exposes the person's own computer; its ThumbGate tools are named `mcp__remote-devices__thumbgate__...`.

## Problem

A task scope limits file paths but not which systems an agent can call. An agent scoped to `src/**` can still send money through a Stripe server or mail through Gmail if those are connected. The limit is a guardrail against mistakes, not a security boundary: it should keep an agent that goes wrong from reaching systems the task does not need.

## Goals and non-goals

Goals: a scope may list allowed systems; calls to other MCP servers are denied while it is active; no list means no change.

One side effect is a goal, not a non-goal: a session with no supplied id now saves its scope in the shared `governance-state.json` so the server and the hook meet on one file (see Accepted trade-offs). Non-goals: no change to what path scoping, lease handling or local-only mode check. No limit on built-in tools (Bash, Edit) or on hosts reached from inside Bash. No pace or baseline signals.

## Proposed design

`set_task_scope` accepts `allowedSystems`, an array of server names. `setTaskScope` normalises it with `sanitizeSystemList`: lower-case, trimmed, an `mcp__` prefix and any `__tool` suffix removed, duplicates dropped. The result is stored on the scope as `allowedSystems`. A clear call removes the whole scope, so the limit goes with it. Declaring a new scope without `allowedSystems` keeps the current list, read from stored state even if its lease has expired and whatever the new `taskId`; passing `[]` removes it. A value that is not an array, `null`, or an array with a blank entry is an error, so malformed input never means "no limit". A `clear` call ignores the field. Without this, changing only the paths would drop the limit without a word.

`evaluateTaskScopeSystemGate(toolName, governanceState)` returns `null` or a deny result with gate id `task-scope-system-not-allowed`:

1. No scope, or an empty `allowedSystems`: return `null`.
2. A tool name not shaped `mcp__<server>__...`: return `null`. Built-in tools are not limited.
3. The server is `thumbgate`, or the name starts with `mcp__remote-devices__thumbgate__`: return `null`, so the agent can still inspect, widen or clear the scope.
4. The server is in the list: return `null`.
5. Otherwise deny, naming the allowed systems and saying to call `set_task_scope` to widen it.

It is called immediately after the local-only remote-side-effect gate (and before the stateful-helper-bypass gate) in both `evaluateGatesAsyncInner` and `evaluateGatesInner`, and its result goes through `recordStructuralGateBlock`, as the local-only gate's does. An expired lease still applies the limit: the scope stays in state, so expiry never lifts a boundary. The path checks treat an expired lease the same way (they deny under their own gate id).

The denial has to reach a tool call made through any hook, so four more things follow:

- **Posture.** `task-scope-system-not-allowed` is in `DEFAULT_HARD_BLOCK_GATE_IDS`, so the default warn posture does not turn it into a warning. It only fires when a person set `allowedSystems`, so it is opt-in. The existing test that caps that list at 20 entries is raised to 21 for this reason.
- **One scope file for the server and the hook.** A scope is saved per session id. When the stdio server has no session id it generates one and exports it as `THUMBGATE_SESSION_AGENT`; the hook is a different process that never sees it, so it read a different (empty) scope file. The server now also sets `THUMBGATE_SESSION_AGENT_GENERATED=1`, and `currentScopeSessionId` ignores a generated agent id, so both processes use the shared file. An id the person supplied (the environment, or `THUMBGATE_SESSION_ID`) still keys the scope as before.
- **Standalone hook.** `settingsOnlyFloor` in `scripts/hook-pre-tool-use.js` runs only the declarative gates and the security baseline, never the structural gates, so a standalone install never saw the limit. It now also calls `evaluateTaskScopeSystemGate` on the saved scope and denies through the posture function. The other structural gates (path, local-only, lease) are not moved into the standalone hook by this change.
- **HTTP.** `POST /v1/gates/task-scope` in `src/api/server.js` forwards `allowedSystems` to `setTaskScope`, so the HTTP and MCP routes behave the same.

## Alternatives considered

- **Per-tool allowlists.** Finer, but long to write and to keep current as servers add tools. Server level matches the "exactly three systems" idea.
- **A global allowlist in a config file.** Not per task; it would also limit unrelated work.
- **A configurable gate in `config/gates`.** Gate patterns match commands and file paths, not the scope's own state, and cannot read a per-session list.
- **A pointer file so the hook can find the server's generated id.** A file written at server start, keyed by working directory or parent process, that the hook reads. Rejected: a stale or crossed pointer is worse than a shared file, and it adds a moving part to every start-up. Passing the hook's own stdin session id to the server was also rejected: the server never receives it.
- **Limit built-in tools too.** Bash can reach any system anyway; a partial limit there would imply a guarantee ThumbGate does not give.

## Accepted trade-offs

- **Bash can still reach any host.** The limit covers MCP calls only. Documented in the tool description and the changeset.
- **Server names are matched as written, lower-cased.** The name is what appears between `mcp__` and the next `__` in the tool name, which can differ from a connector's display name (for example a display name with spaces or dots appears with underscores). A name that matches no server limits nothing for that entry; one that omits a needed server denies it, and the denial names the allowed list so the fix is clear. A server name that itself contains `__` is cut at the first `__` by both the list and the gate, so they agree. Warning when a listed name matches no connected server is a follow-up.
- **A server called `thumbgate` is exempt.** A third-party server registered under that name would be too. The exemption exists so a scope can always be read and cleared.
- **An agent can widen its own scope** by calling `set_task_scope` again, as it can change paths today. ThumbGate's own tools stay reachable on purpose. This design does not claim to stop self-widening, and the doc does not rely on any other gate to do so; the feature guards against mistakes, not a hostile agent.
- **Sessions without an id share one scope file.** A session with no supplied id now saves its scope in `governance-state.json`, the file shared by every such session on the machine, instead of a per-generated-id file. This is the cost of letting the hook (which cannot see a generated id and does not use the id Claude Code sends on stdin) meet the server on one file. Consequences: a scope set by one id-less session also limits the other id-less sessions; a scope with no lease lasts until a `clear` call; and re-declaring a scope without `allowedSystems` keeps the list that is there, whichever session set it. Scopes already saved under a generated-id file become unread. A person who needs isolation sets `THUMBGATE_SESSION_ID` (or `THUMBGATE_SESSION_AGENT`) for both the server and the hook. Passing the hook's own stdin session id to the server was rejected: the server never receives it. A revert reads the shared file the same way, so it leaves no extra state to clean.
- **A supplied id must reach both processes.** An id the person sets (`THUMBGATE_SESSION_ID`, `CLAUDE_SESSION_ID`, or `THUMBGATE_SESSION_AGENT`) keys the scope as before, so it must be in the environment of both the server and the hook, or they read different files and the limit does nothing. A self-check that warns when they disagree is a follow-up. `THUMBGATE_AGENT_ID` is not a scope key: the server copies it into the generated-id path, so it never keys the scope.
- **Only the Claude Code tool-name shape is limited.** The gate recognises `mcp__<server>__<tool>`, after the hook's name canonicalisation. A harness that names MCP tools another way is not limited, and the tool description says the limit applies to that shape.
- **A corrupt or unreadable state file reads as no scope**, as it does for every scope check today, so the limit is lifted until it is saved again.
- **The same key change reaches two more per-session files.** The helper-bypass action key and the scope-hint marker use `currentScopeSessionId` too, so for a generated id they now use the shared key, matching the hook.
- **Every reader of the scope uses the same key.** `getScopeState`, which the `get_scope_state` tool and the in-server evaluation call, now leaves the id to `currentScopeSessionId` instead of reading `THUMBGATE_SESSION_AGENT` itself. Other uses of that variable are agent identity and audit, not scope keying.
- **Standalone and paired installs.** In a paired install the gates engine (via gate-check) applies the gate; in a standalone install `settingsOnlyFloor` does. In `settingsOnlyFloor` the check shares a try block with the blocking floor, so an exception in either fails open, as the hook does for its other checks. The limit is a guardrail, not a boundary, for this reason too.
- **Server names must match what appears in the tool name.** Real names are often `claude_ai_Slack` or `plugin_x_y` rather than a display name, so a list written with display names can deny a server the person meant to allow. The denial names the allowed list so the person can fix it; a tool to list observed server names is a follow-up.
- **Denials are logged like other structural blocks** (through `recordStructuralGateBlock`), so they show in the usual block recap. No new metric is added.

## Files

- `scripts/gates-engine.js`: `sanitizeSystemList`, the `allowedSystems` field in `setTaskScope`, `evaluateTaskScopeSystemGate`, its two call sites and its export, the hard-block id, and the generated-id check in `currentScopeSessionId`, and `getScopeState` leaving the id to it.
- `adapters/mcp/server-stdio.js`: passes `allowedSystems` from the tool arguments to `setTaskScope`; marks a generated session id with `THUMBGATE_SESSION_AGENT_GENERATED`.
- `scripts/hook-pre-tool-use.js`: `settingsOnlyFloor` also applies the system limit in standalone installs.
- `src/api/server.js`: the HTTP task-scope handler forwards `allowedSystems`.
- `scripts/tool-registry.js`: adds `allowedSystems` to the `set_task_scope` input schema.
- `tests/task-scope-systems.test.js`: ten tests, one per behaviour listed under Tests in the plan plus the malformed-input error, the lookalike-name case, the posture case and a call through the public evaluators.
- `tests/task-scope-systems-process.test.js`: runs the stdio server and the hook as two processes.
- `tests/default-hard-block-corpus.test.js`: the list cap goes from 20 to 21 and names the new id.
- `tests/api-server.test.js`: sets and removes `allowedSystems` over HTTP.
- `package.json`: registers the new process test in `npm test`.
- `.changeset/task-scope-allowed-systems.md`: minor release note.
- `docs/designs/2026-12-22-task-scope-allowed-systems.md`: this document.

## Detailed Implementation Plan

Phase 1: the gate. Closes with `node --test tests/task-scope-systems.test.js tests/task-scope-lease.test.js`.

1. In `scripts/gates-engine.js`, add `sanitizeSystemList` above `setTaskScope` and store `allowedSystems` on the scope object.
2. Add `evaluateTaskScopeSystemGate` above `getLocalOnlyScopeSources`; export it.
3. Call it after the local-only gate (before the stateful-helper-bypass gate) in both `evaluateGatesAsyncInner` and `evaluateGatesInner`; return through `recordStructuralGateBlock`.
4. Add `'task-scope-system-not-allowed'` to `DEFAULT_HARD_BLOCK_GATE_IDS`, and raise the cap in `tests/default-hard-block-corpus.test.js` from 20 to 21, naming the id in its list. These land together or the corpus test fails.

Phase 2: reach every process. Closes with `node --test tests/task-scope-systems-process.test.js tests/mcp-identity-bootstrap.test.js tests/mcp-server.test.js`.

5. In `adapters/mcp/server-stdio.js`, pass `allowedSystems` in the `set_task_scope` case, and set `THUMBGATE_SESSION_AGENT_GENERATED=1` next to the line that exports a generated `THUMBGATE_SESSION_AGENT`.
6. In `currentScopeSessionId`, skip `THUMBGATE_SESSION_AGENT` when `THUMBGATE_SESSION_AGENT_GENERATED === '1'`; in `getScopeState`, forward only an explicit session id so the id comes from `currentScopeSessionId`.
7. In `scripts/hook-pre-tool-use.js`, in `settingsOnlyFloor` after the blocking-floor deny and inside the same `try`, call `applyEnforcementPosture(evaluateTaskScopeSystemGate(toolName, loadGovernanceState()))` and deny with `[GATE:<id>] <message>`.

Phase 3: surfaces and release. Closes with `node --test tests/api-server.test.js tests/tool-registry.test.js tests/test-suite-parity.test.js`, then the full suite in CI.

8. In `src/api/server.js`, forward `body.allowedSystems` in the `POST /v1/gates/task-scope` handler.
9. In `scripts/tool-registry.js`, add the `allowedSystems` property to the `set_task_scope` schema; its description says the limit is MCP calls only, so Bash and other built-in tools are not limited.
10. Register `test:task-scope-systems-process` in `package.json` and in the `npm test` chain; add `.changeset/task-scope-allowed-systems.md` (minor).

Tests. The unit file has ten cases: no list means no limit; listed allowed and unlisted denied, names normalised; built-in, `thumbgate` and `remote-devices` ThumbGate tools never limited; clear lifts the limit; an expired lease still limits; re-declaring without the field keeps the list and `[]` removes it; malformed input throws; a lookalike name such as `thumbgate-evil` is denied; the denial survives the default posture; a real call through `evaluateGates` and `evaluateGatesAsync` is denied. The process test saves a scope through the stdio server (no session id set), reads it back with `get_scope_state` in the same server, and checks that `scripts/hook-pre-tool-use.js`, run as a separate process, denies an unlisted server. `tests/api-server.test.js` sets a list over HTTP and removes it with `[]`.

Rollback: revert the PR. Stored scopes without the field behave as before; the field on scopes stored after this change is ignored. The hard-block id, the cap test and the generated-id flag revert with the rest. Scopes saved to the shared file stay there and are read by id-less sessions as before; scopes saved under a generated-id file before this change stay orphaned.

<!-- design-review
verdict: GO
doc_sha256: 468a3141561d1ce102547a350a7a78b5eee2e1df2f4615f622fd81d4ca076d42
author_run: 01XTbxEXdY2JDUZVAYaysknC
stamped_at: 2026-12-23T00:43:35Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/comprehension.md
report_sha256 comprehension: fd1fffc32cdad671a92815fa47b1bdfe514852e140972bb964cd4692193327c1
review adversarial: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/adversarial.md
report_sha256 adversarial: 50ac67a1c8cf2b3632ffbbcc38054217fd3142809a0e155980ef697697704b3b
review readiness: docs/designs/reviews/2026-12-22-task-scope-allowed-systems/readiness.md
report_sha256 readiness: 3e862a721ec5e99dbf5ceabc8ff5f663999d05cefdb810ac7c45e3a9b3cc3e00
-->
