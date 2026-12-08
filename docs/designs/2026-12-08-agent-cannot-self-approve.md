# An agent cannot approve edits to ThumbGate's own protection files

## Terms

The **self-protect floor** is the set of files ThumbGate refuses to let an agent edit: gate config (`config/gates/`), learned-rule stores, hook scripts (`scripts/hook-*.js|sh`), agent settings (`.claude/settings*.json`, `.codex/config.toml`) and the governance state that holds approvals. It is enforced by `matchSelfProtectHardFloor` in `scripts/gates-engine.js`. A **protected approval** is an entry in `governance-state.json` (`protectedApprovals`, written by `approveProtectedAction`) that lifts the refusal for matching globs for up to 1 hour. The **person path** is `scripts/person-approval.js`: the prompt hook reads a message the person typed (`approve <file> — <why>`) and calls `approveProtectedAction` directly. An agent cannot forge a prompt-hook message. **Agent-reachable** callers are anything an agent can invoke: the MCP tool `approve_protected_action` and `POST /v1/gates/protected-approval`.

## Problem

Today an agent can unlock the floor for itself. The MCP tool and the REST route both call `approveProtectedAction` with whatever `pathGlobs` the caller sends, and `matchSelfProtectHardFloor` then returns "no match" when an active approval covers the file. So an agent that is refused an edit to `config/gates/default.json` calls `approve_protected_action({pathGlobs:['config/gates/default.json'], reason:'...'})` and retries. The self-protect gate then protects nothing against the agent it exists to constrain. PR 5839 tried to add more human approval routes; review found it left this hole open and added two more agent-reachable routes (a dashboard route usable with the bootstrap API key, and a terminal route a pty can fake). That PR was closed. This design closes the hole on main first.

Scope limit: this stops the supported tool and API routes. It does not stop an agent that writes `governance-state.json` directly with a shell. That write is already a self-protect target (`governance-state` is covered by the floor) and is out of scope here.

## Plan

1. Add `approveProtectedActionFromAgent(input)` to `scripts/gates-engine.js`. It refuses (throws an error with `code: 'SELF_PROTECT_PERSON_ONLY'`) when any glob in `input.pathGlobs` can reach a self-protect file, then otherwise calls `approveProtectedAction` unchanged.
2. "Can reach" (`globReachesSelfProtectedFile`) is true when the glob text matches `SELF_PROTECT_CONFIG_TARGET_PATTERN` or `SELF_PROTECT_HOOK_TARGET_PATTERN`, contains `governance-state`, or when `matchesGlob` matches the glob against a fixed list of representative floor files (`AGENT_UNGRANTABLE_SAMPLES`). The sample step is what refuses wildcards such as `*`, `**`, `.claude/**`, `scripts/**` and `config/gates/*.json`.
3. The MCP handler (`adapters/mcp/server-stdio.js`, case `approve_protected_action`) and the REST route (`src/api/server.js`, `/v1/gates/protected-approval`) call `approveProtectedActionFromAgent`. The REST route maps the error to HTTP 403 with the same message. The MCP error reaches the agent as a tool error carrying the message that tells it to ask the person to type `approve <file>` in chat.
4. Unchanged: `approveProtectedAction` itself, so the person path (`person-approval.js`), `breakGlassEmergency` and the existing non-floor protected-file approvals (for example release-sensitive globs from branch governance) keep working, including for agents.
5. Test `tests/agent-cannot-self-approve.test.js` proves: every floor target and wildcard that reaches one is refused and grants nothing; a mixed list is refused whole; an ordinary file is still approvable; the person path still grants a floor file; the route and the MCP handler use the agent-safe function.

## Alternatives

- Remove the MCP tool and the route: rejected; ordinary protected-file approvals (release-sensitive globs, docs) are a legitimate agent workflow, and removal touches tool-registry, allowlists, profile router, readiness and intent-governed-execution.
- Refuse all agent approvals: same reason; breaks the non-floor workflow.
- Add a person-only terminal or dashboard route (PR 5839): rejected; a pty fakes a TTY and an agent can call a loopback route with the API key, so it reintroduces the hole.
- Check the caller's identity instead of the target: rejected; the MCP and REST layers cannot tell an agent from a person.

## Accepted trade-offs

- The sample-file list can miss a new floor location added later. Mitigation: the two target regexes are checked first and the test lists the patterns; a new floor pattern should add a sample.
- An over-broad glob such as `**` is refused for agents even when the agent only means a docs folder. They must name files.
- Direct writes to `governance-state.json` by a shell are covered by the existing floor, not by this change.

## Files

- `scripts/gates-engine.js`
- `adapters/mcp/server-stdio.js`
- `src/api/server.js`
- `tests/agent-cannot-self-approve.test.js`
- `.changeset/agent-cannot-self-approve.md`
- `docs/designs/2026-12-08-agent-cannot-self-approve.md`

## Detailed Implementation Plan

Phase 1: in `scripts/gates-engine.js`, directly above `approveProtectedAction`, add the `AGENT_UNGRANTABLE_SAMPLES` frozen array, `globReachesSelfProtectedFile(glob)` (strip a leading `./`, return false for empty, then the regex, `governance-state` and `matchesGlob` checks) and `approveProtectedActionFromAgent(input)` (filter `sanitizeGlobList(input.pathGlobs)` through `globReachesSelfProtectedFile`; throw an `Error` with `code = 'SELF_PROTECT_PERSON_ONLY'` and a message naming the blocked globs and telling the agent to ask the person to type `approve <file> — <why>`; otherwise return `approveProtectedAction(input)`). Export both from `module.exports`.

Phase 2: import `approveProtectedActionFromAgent` in `adapters/mcp/server-stdio.js` and `src/api/server.js`; switch the `approve_protected_action` case and the REST handler to it; in the REST handler wrap the call and rethrow `createHttpError(403, error.message)` for `SELF_PROTECT_PERSON_ONLY`.

Phase 3: add `tests/agent-cannot-self-approve.test.js` (state isolated under a temp `THUMBGATE_STATE_DIR`) and `.changeset/agent-cannot-self-approve.md` (patch). Run `node --test tests/agent-cannot-self-approve.test.js tests/tool-registry.test.js tests/person-approval.test.js tests/mcp-tools-gates.test.js tests/gates-engine.test.js`. Verify by calling the MCP handler with `.claude/settings.json` (error) and `docs/readme.md` (grant).
