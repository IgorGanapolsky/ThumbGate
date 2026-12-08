# The supported approval routes cannot unlock ThumbGate's own protection files

## Terms

The **self-protect floor** is the set of files ThumbGate refuses to let an agent edit: gate config (`config/gates/`, `config/budget.json`, `config/enforcement.json`, `config/mcp-allowlists.json`), learned-rule stores (`.thumbgate/` and `.claude/memory/feedback/` files such as `auto-promoted-gates.json`, `prevention-rules.md`, `secret-approvals.json`), hook scripts (`scripts/hook-*.js|sh`) and agent settings (`.claude/settings*.json`, `.codex/config.toml`). The exact patterns are `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN` and `SELF_PROTECT_HOOK_TARGET_PATTERN` in `scripts/gates-engine.js`. It is enforced by `matchSelfProtectHardFloor` and by the self-protect branch of `matchGate` (both in that file).

A **protected approval** is an entry in `governance-state.json` (`protectedApprovals`, written by `approveProtectedAction`) that lifts a refusal for matching globs. Lifetime: 1 hour by default; the caller's `ttlMs` is clamped between 1 minute and 24 hours.

The **person path** is `scripts/person-approval.js`: Claude Code's `UserPromptSubmit` hook receives the text the person typed into the chat, and `grantFromPrompt` turns `approve <file> — <why>` into a grant. A model produces tool calls, not the person's prompt, which is why this path is the trust anchor (see the trust assumption under Risks).

**Break glass** (`breakGlassEmergency`, CLI `thumbgate break-glass`) is the existing audited recovery grant: it approves only the hook-settings files (`BREAK_GLASS_SETTINGS_GLOBS`) for at most 5 minutes.

**Agent-reachable routes** are the supported ways an agent can ask for a grant: the MCP tool `approve_protected_action` and `POST /v1/gates/protected-approval`.

## Problem

Today an agent can unlock the floor for itself through the supported routes. The MCP tool and the REST route call `approveProtectedAction` with whatever `pathGlobs` the caller sends, and the floor then returns "no match" when an active approval covers the file. An agent refused an edit to `config/gates/default.json` calls `approve_protected_action({pathGlobs:['config/gates/default.json'], reason:'...'})` and retries, so the self-protect gate protects nothing against the agent it exists to constrain. A second, smaller flaw: for a Bash command, `affectedFiles` come only from `git add/commit/push`, so a person grant for any one file (say `docs/a.md`) makes the approval check true for `git add docs/a.md && cp x ~/.thumbgate/governance-state.json`, and the floor is skipped for the whole command.

A first draft refused such grants by inspecting glob text and sample paths. Adversarial review showed any deny-list of globs is bypassable (`**/auto-promoted-gates.json`, `config/b*`, `.thumbgate/projects/**`, case variants), so this design decides by provenance. An earlier attempt (PR 5839, closed) added more human approval routes and was rejected because it left this hole open and added two more agent-reachable routes.

## Goals and non-goals

Goals: (1) no call to the MCP tool or the REST route, whatever its arguments, can produce a grant that lifts the floor; (2) the only writers of floor-lifting grants are the person's chat approval and break glass; (3) the grants file is itself on the floor, so the Edit, Write and Bash tools (as the floor already checks them) cannot forge a grant; (4) one person grant cannot cover a Bash command that also writes a floor file.

Non-goals, stated plainly so the claim is not larger than the control: this does **not** stop an agent that runs arbitrary code as the same OS user. Such an agent can `require('./scripts/gates-engine')` and call the raw function with `source: 'person'`, write a script that does it, or create a symlink to the grants file; the floor matches path text and cannot see through that. Stopping it needs an authenticated grant store the agent's process cannot read or write (a separate OS user or sandbox), which is a different project and the recorded follow-up. What this change delivers is that the supported, documented approval routes stop being a one-call self-unlock.

## Plan

1. Every grant records a `source`. `approveProtectedAction` stores `input.source` only when it is `person` or `break-glass` (the set `FLOOR_GRANT_SOURCES`, two values); anything else is stored as `agent`. Old entries without a `source` count as `agent`.
2. The floor honours only grants whose source is in `FLOOR_GRANT_SOURCES`. `hasActiveProtectedApproval(state, files, { floor: true })` filters on it, and both floor checks pass `floor: true`. Other readers of `protectedApprovals` (branch-governance release checks, the workflow sentinel) are unchanged and still accept any source, so agents keep approving non-floor protected files such as release-sensitive globs.
3. For Bash tool calls the floor no longer short-circuits on a grant at all (`toolName !== 'Bash'` in both floor checks): a person grant covers Edit and Write targets, and a shell command that mutates a floor file is judged on its own text. This fixes the one-grant-covers-the-whole-command flaw. Break-glass shell edits are still handled by `isBreakGlassSettingsCommand`.
4. `approveProtectedActionFromAgent(input)` calls `approveProtectedAction({ ...input, source: 'agent' })`. The MCP handler (`adapters/mcp/server-stdio.js`) and the REST route (`src/api/server.js`) call it. They still return success for an agent grant (the grant is real for non-floor files); a floor refusal already tells the agent to ask the person to type `approve <file>`.
5. Add `governance-state(.<suffix>).json` to `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, covering Edit and Write targets and shell commands the existing mutator check recognises (redirects, `cp`, `mv`, `node -e` and so on). ThumbGate's own code writes the file directly and is not a tool call.
6. `grantFromPrompt` (`scripts/person-approval.js`) passes `source: 'person'`; `breakGlassEmergency` passes `source: 'break-glass'`. These are the only two writers of floor-lifting `protectedApprovals` grants.
7. The floor can also be lifted through condition state: the condition `thumbgate_break_glass` (`BREAK_GLASS_CONDITION`) makes `isBreakGlassSettingsRecoveryAction` and `isBreakGlassSettingsCommand` allow edits to the hook-settings files. The MCP tool `satisfy_gate` accepts any condition name, so an agent could set it in one call. `satisfyCondition` therefore throws for `thumbgate_break_glass` unless the caller passes `source: 'break-glass'`, which only `breakGlassEmergency` does. `set_task_scope` writes scope state and never lifts the floor. The floor lifts this change controls are therefore: a `person` or `break-glass` grant in `protectedApprovals`, and the break-glass condition written by `breakGlassEmergency`. This is not a claim that the floor has no other gap; known adjacent gaps are listed under Risks.
8. The export tools (`prevention_rules`, `export_dpo_pairs`, `export_hf_dataset`, `export_databricks_bundle` and the REST DPO export) run outside the Edit/Write/Bash floor and take an agent-chosen output path inside the feedback directory, so an agent could overwrite a learned-rule file with them. `resolveSafePath` in `adapters/mcp/server-stdio.js` and `src/api/server.js` now rejects output paths (not `mustExist` inputs) that match `isSelfProtectConfigPath`, a normalising wrapper over `SELF_PROTECT_CONFIG_TARGET_PATTERN` exported from `scripts/gates-engine.js`.
9. `hookAutoCapture` in `bin/cli.js` passes only `promptEnvelope.prompt` (the stdin payload) to `grantFromPrompt`, never the prompt environment variables. `satisfyCondition` also requires a string condition id and compares it trimmed and case-folded, so a non-string `gateId` sent to `POST /v1/gates/satisfy` cannot reach the break-glass condition.
10. `tests/agent-cannot-self-approve.test.js` (the full list of bypass globs and shell forms lives there) builds real floor files and asserts the floor still refuses them after an agent grant for each bypass glob found in review, even with `source: 'person'` supplied; a legacy sourceless grant is ignored; the person path and break glass lift exactly their files; a shell write to the grants file is refused; a person grant for `docs/a.md` does not lift a Bash command that also writes the grants file; and the MCP handler and REST route use the agent-safe function.

## Alternatives

- Refuse floor-reaching globs in the wrapper (first draft): rejected; a glob deny-list is bypassable.
- Remove the MCP tool and the route: rejected; ordinary protected-file approvals are a real agent workflow and removal touches tool-registry, allowlists, profile router and readiness.
- Identify the caller at the MCP or REST layer: rejected; they cannot tell an agent from a person. The prompt hook is the one place a person's input arrives that the agent does not produce.
- Signed or separately stored grants with a key or file the agent cannot read: the real fix for a shell-capable same-user agent; rejected for this change because it needs a separate OS user or sandbox. Recorded as the follow-up.
- A person-only terminal or dashboard route (PR 5839): rejected; a pty fakes a TTY and an agent can call a loopback route with the bootstrap API key.

## Risks and accepted trade-offs

- Trust assumption: the person path takes the prompt only from the `UserPromptSubmit` hook's stdin payload (`promptEnvelope.prompt` in `hookAutoCapture`, `bin/cli.js`). Before this change `bin/cli.js` preferred the environment variables `CLAUDE_USER_PROMPT`, `THUMBGATE_USER_PROMPT`, `CODEX_USER_PROMPT` and `USER_PROMPT`, and the settings `env` block is editable by an agent: `settingsEditKeepsGuard` lets an Edit through the floor when it leaves `hooks`, `disableAllHooks` and `THUMBGATE_*` env keys unchanged, so an agent could plant `env.USER_PROMPT` and mint a person grant. Plan step 9 stops reading those variables for approvals. Cost: an agent runtime that supplies the prompt only through an environment variable (not stdin) can no longer approve in chat. For other agents wired to the same hook, prompt provenance is only as good as that agent's hook payload.
- The floor has other deliberate exits that are content-based, not grant-based: `settingsEditKeepsGuard` and `bashSettingsEditKeepsGuard` (edits to the settings files that leave the guard sections unchanged), `isBreakGlassSettingsRecoveryAction` and `isBreakGlassSettingsCommand` (break-glass window). They allow harmless settings edits and are unchanged; with the prompt variables no longer read, a harmless-looking settings edit cannot be turned into a grant.
- Non-goal, stated explicitly: the engine's own source (`scripts/gates-engine.js`, `scripts/person-approval.js`, `bin/cli.js`, the MCP and API servers) is not on the floor, because ThumbGate is developed in this repository with the same tools. In a consumer install those files live under `node_modules` or a global npm folder. An agent editing the engine source in a development checkout is outside this change.
- Behaviour change: because Bash no longer honours any grant on the floor, a person who types `approve <file>` can have the agent edit that floor file with Edit or Write, but not with a shell command (`sed -i`, `cp`). The agent should use Edit or Write; for settings files break glass still covers shell edits.
- The agent's reply from the MCP tool and the REST route is unchanged (`approved: true`), so an agent granting itself a floor file is not told that the grant does nothing on the floor; its next refused edit says so.
- The `governance-state` pattern matches the file name `governance-state.json` and the per-session copies `governance-state.<suffix>.json` that `loadGovernanceState` derives from the session id.
- Break glass is unchanged: an agent that can run `thumbgate break-glass` in a shell lifts the hook-settings part of the floor for at most 5 minutes, and edits made in that window persist (for example removed hooks). This is the largest remaining gap and is why the title claims only the supported routes. Making break glass person-only is the first follow-up PR, built right after this one merges.
- Grants written before this change have no `source`, so any floor grant from the old tool stops working at once. They last at most 24 hours and the person can re-approve in chat. No migration.
- Shell text matching has the limits every command-pattern floor check has (shell globs, quoted fragments, variables, symlinks, hard links). Those belong to the non-goal above.
- Known adjacent gaps, tracked as follow-ups and not claimed closed here: (a) an Edit that only adds a PreToolUse hook returns an `ask` decision rather than a deny, which in some permission modes is answered by the classifier, not the person; (b) the break-glass condition file `gate-state.json` is matched only under the default folder names, so a custom `THUMBGATE_STATE_DIR` leaves it unprotected from Edit and Write; (c) paths outside the repo are not collapsed for `//`, `/./` and `..` before the floor regex runs on Edit and Write targets (the new export-path check does normalise); (d) `bin/cli.js` still reads the prompt environment variables, first, for secret approve-once, thumbs feedback and thumbs holds, which do not lift the self-protect floor; (e) editing the engine source is not on the floor (above).
- Denied or ineffective agent grants are not audit-logged separately; a floor refusal is logged as a gate block.
- Success measure: the new test file plus the existing self-protect suites pass, and `tests/hook-self-protection.test.js` still passes.

## Files

- `scripts/gates-engine.js`
- `scripts/person-approval.js`
- `bin/cli.js`
- `adapters/mcp/server-stdio.js`
- `src/api/server.js`
- `tests/agent-cannot-self-approve.test.js`
- `tests/gates-engine.test.js`
- `package.json`
- `.changeset/agent-cannot-self-approve.md`
- `docs/designs/2026-12-08-agent-cannot-self-approve.md`

## Detailed Implementation Plan

Authoritative; Plan above is the why. Phase 1, `scripts/gates-engine.js`: above `approveProtectedAction` add `const FLOOR_GRANT_SOURCES = new Set(['person', 'break-glass'])` and `approveProtectedActionFromAgent`; store `source` on the entry; give `breakGlassEmergency`'s grant `source: 'break-glass'`; make `hasActiveProtectedApproval` take `{ floor = false }` and filter by source; in the self-protect branch of `matchGate` and in `matchSelfProtectHardFloor` pass `{ floor: true }` and skip the check when `toolName === 'Bash'`; add the `governance-state` alternatives to the two config patterns; make `satisfyCondition` throw for `thumbgate_break_glass` unless `options.source === 'break-glass'`; export `approveProtectedActionFromAgent` and `matchSelfProtectHardFloor`.

Phase 2: `grantFromPrompt` adds `source: 'person'`; the MCP handler and REST route import and call `approveProtectedActionFromAgent`.

Phase 3: add the test file and register it in the `test:false-blocks-noise` list in `package.json`; update the one test in `tests/gates-engine.test.js` that models operator approval to pass `source: 'person'` and to assert an agent-sourced grant does not lift the floor; add the changeset (patch). Verify: `node --test tests/agent-cannot-self-approve.test.js tests/gates-engine.test.js tests/person-approval.test.js tests/tool-registry.test.js tests/mcp-tools-gates.test.js tests/hook-self-protection.test.js`.

<!-- design-review
verdict: GO
doc_sha256: 8a027dc6efce2ba590256641fc0e30558bc537d59ca82f4bc55aa2f16a7a3ddf
author_run: session_01XTbxEY3rGBTTxscyW5rpSt
stamped_at: 2026-12-08T06:02:53Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-agent-cannot-self-approve/comprehension.md
report_sha256 comprehension: f300b44c60fd4bb3d415ac5170a977fa3b1f2ab46289be20e0d1f1fb1c036287
review adversarial: docs/designs/reviews/2026-12-08-agent-cannot-self-approve/adversarial.md
report_sha256 adversarial: 77ffdb4121581761e04eef1032a587ff22f11fd8110678c7b1255efdd2d138ca
review readiness: docs/designs/reviews/2026-12-08-agent-cannot-self-approve/readiness.md
report_sha256 readiness: 4213152020b6e01f32df0de4242b32af6d5086fe38e65fa6e0699d0893aef42e
-->
