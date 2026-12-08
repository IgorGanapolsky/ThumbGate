# An agent cannot approve edits to ThumbGate's own protection files

## Terms

The **self-protect floor** is the set of files ThumbGate refuses to let an agent edit: gate config (`config/gates/`, `config/budget.json`, `config/enforcement.json`, `config/mcp-allowlists.json`), learned-rule stores (`.thumbgate/` and `.claude/memory/feedback/` files such as `auto-promoted-gates.json`, `prevention-rules.md`, `secret-approvals.json`), hook scripts (`scripts/hook-*.js|sh`) and agent settings (`.claude/settings*.json`, `.codex/config.toml`). The exact patterns are `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_HOOK_TARGET_PATTERN` in `scripts/gates-engine.js`. It is enforced by `matchSelfProtectHardFloor` and by the self-protect branch of `matchGate` (both in `scripts/gates-engine.js`).

A **protected approval** is an entry in `governance-state.json` (`protectedApprovals`, written by `approveProtectedAction`) that lifts a refusal for matching globs for up to 1 hour (24 hours at most).

The **person path** is `scripts/person-approval.js`: Claude Code's `UserPromptSubmit` hook receives the text the person typed into the chat (the model never produces that input), and `grantFromPrompt` turns `approve <file> — <why>` into a grant. An agent can write tool calls but cannot write the person's prompt, which is why this path is trustworthy.

**Break glass** (`breakGlassEmergency`, CLI `thumbgate break-glass`) is the existing audited recovery grant: it approves only the hook-settings files (`BREAK_GLASS_SETTINGS_GLOBS`) for at most 5 minutes and is unchanged by this design.

**Agent-reachable** callers are anything an agent can invoke as a tool: the MCP tool `approve_protected_action` and `POST /v1/gates/protected-approval`.

## Problem

Today an agent can unlock the floor for itself. The MCP tool and the REST route call `approveProtectedAction` with whatever `pathGlobs` the caller sends, and the floor then returns "no match" when an active approval covers the file. An agent refused an edit to `config/gates/default.json` calls `approve_protected_action({pathGlobs:['config/gates/default.json'], reason:'...'})` and retries, so the self-protect gate protects nothing against the agent it exists to constrain.

A first draft of this design refused such grants by inspecting the glob text and a list of sample floor files. The adversarial review showed that any deny-list of globs can be bypassed (`**/auto-promoted-gates.json`, `config/b*`, `.thumbgate/projects/**`, case variants), so this design decides by provenance instead of by guessing which globs reach the floor. A related earlier attempt (PR 5839, closed) added more human approval routes and was rejected because it left this hole open and added two more agent-reachable routes.

## Plan

1. Every grant records a `source`. `approveProtectedAction` stores `input.source` only when it is `person` or `break-glass` (`FLOOR_GRANT_SOURCES`); anything else is stored as `agent`. Old entries without a `source` count as `agent`.
2. The floor honours only grants whose source is in `FLOOR_GRANT_SOURCES`. `hasActiveProtectedApproval(state, files, { floor: true })` filters on it, and both floor checks (`matchGate`'s self-protect branch and `matchSelfProtectHardFloor`) pass `floor: true`. Non-floor protected-file approvals (release-sensitive globs and the like) still accept any source, so agents keep that workflow.
3. `approveProtectedActionFromAgent(input)` calls `approveProtectedAction({ ...input, source: 'agent' })`, so a caller cannot claim another source. The MCP handler (`adapters/mcp/server-stdio.js`) and the REST route (`src/api/server.js`) call it. They still return success for an agent grant, which now unlocks nothing on the floor; the floor's refusal already tells the agent to ask the person to type `approve <file>`.
4. Add `governance-state(.<suffix>).json` to the floor patterns (see Accepted trade-offs), so an agent cannot write a `person` grant into the grants file itself.
5. `grantFromPrompt` (`scripts/person-approval.js`) passes `source: 'person'`; `breakGlassEmergency` passes `source: 'break-glass'`. These are the only two writers of floor-lifting grants.
6. `tests/agent-cannot-self-approve.test.js` builds real floor files (every store file in nested, home and `.claude/memory` forms, `config/budget.json`, nested `.claude`, hook scripts) and asserts the floor still refuses each of them after an agent grant for every bypass glob found in review (`**`, `**/auto-promoted-gates.json`, `config/b*`, `**/.claude/**`, case variants and more), even when the caller passes `source: 'person'`; that a legacy sourceless grant is ignored; that the person path and break glass still lift exactly their files; and that the MCP handler and REST route use the agent-safe function and the API server never calls the raw function.

## Alternatives

- Refuse floor-reaching globs in the agent-safe wrapper (the first draft): rejected by review; a deny-list over globs and sample paths is bypassable, and wildcards plus case variants make completeness unprovable.
- Remove the MCP tool and the route: rejected; ordinary protected-file approvals are a legitimate agent workflow and removal touches tool-registry, allowlists, profile router and readiness checks.
- Identify the caller at the MCP or REST layer: rejected; those layers cannot tell an agent from a person. Provenance at the one place a person's input is unforgeable (the prompt hook) avoids that.
- Add a person-only terminal or dashboard route (PR 5839): rejected; a pty fakes a TTY and an agent can call a loopback route with the bootstrap API key.

## Accepted trade-offs

- Grants written before this change have no `source`, so floor approvals still active from the old tool stop working at once. They are at most 24 hours old and the person can re-approve in chat. There is no migration or purge.
- Break glass stays as it was: an agent that can run `thumbgate break-glass` in a shell can still lift the hook-settings part of the floor for 5 minutes. This is a separate, existing path with its own audit trail and is not changed here; making it person-only is a follow-up.
- An agent that could write `governance-state.json` (or its per-session copies `governance-state.<session>.json`) could forge `source: 'person'`. That file was not on the floor before, so this change adds it: `governance-state(.<suffix>).json` joins `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, covering Edit/Write targets and shell commands that mutate it (redirects, `cp`, `mv`, `node -e` and the other mutators the command check already recognises). ThumbGate's own node code writes the file directly and is not a tool call, so it is unaffected. A shell command that builds the path at run time (string concatenation) can evade a text match; that is the same limit every command-pattern floor check has, not a new one.
- Agent-reachable denied attempts are not separately audit-logged; the floor refusal itself is already logged as a gate block.

## Files

- `scripts/gates-engine.js`
- `scripts/person-approval.js`
- `adapters/mcp/server-stdio.js`
- `src/api/server.js`
- `tests/agent-cannot-self-approve.test.js`
- `tests/gates-engine.test.js`
- `.changeset/agent-cannot-self-approve.md`
- `docs/designs/2026-12-08-agent-cannot-self-approve.md`

## Detailed Implementation Plan

Phase 1, `scripts/gates-engine.js`: above `approveProtectedAction` add `const FLOOR_GRANT_SOURCES = new Set(['person', 'break-glass'])` and `approveProtectedActionFromAgent(input)` (returns `approveProtectedAction({ ...input, source: 'agent' })`); in `approveProtectedAction` add `source: FLOOR_GRANT_SOURCES.has(input.source) ? input.source : 'agent'` to the stored entry; give `breakGlassEmergency`'s grant `source: 'break-glass'`; change `hasActiveProtectedApproval` to take `{ floor = false }` and, when set, keep only entries whose `source` is in `FLOOR_GRANT_SOURCES`; pass `{ floor: true }` from the self-protect branch of `matchGate` and from `matchSelfProtectHardFloor`; export `approveProtectedActionFromAgent` and `matchSelfProtectHardFloor`.

Phase 2: `grantFromPrompt` adds `source: 'person'`. `adapters/mcp/server-stdio.js` and `src/api/server.js` import and call `approveProtectedActionFromAgent`.

Phase 3: tests as in Plan step 6; update the one existing test in `tests/gates-engine.test.js` that models operator approval so it passes `source: 'person'` and also asserts an agent-sourced grant does not lift the floor; add the changeset (patch). Verify: `node --test tests/agent-cannot-self-approve.test.js tests/gates-engine.test.js tests/person-approval.test.js tests/tool-registry.test.js tests/mcp-tools-gates.test.js tests/hook-self-protection.test.js`.
