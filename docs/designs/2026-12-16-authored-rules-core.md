# Authored shell rules

## Problem

Teams already know some commands need human approval. A project can block production deployments outside its release train before the first incident. After the hook records the rule, a later edit to warn must leave that block active. The [guide](../authored-rules.md) covers configuration and recovery.

## Proposed design

- **Scope.** On every PreToolUse call, combine `~/.thumbgate/rules.json` with each project’s `.thumbgate/rules.json`. Walk up to 64 logical and resolved parents of the project variables (`CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR`), host working directory, workspace roots and process directory. A nested repository cannot drop an outer scope. A tool’s own working directory adds a location for checking shell operands and never selects the rules.
- **Validation.** Each version 1 file permits up to 200 shell rules. Require a unique, unreserved ID, a JavaScript pattern of up to 400 characters, an action and a reason of 1–500 characters. Reject unknown fields, empty or overly broad matches, backreferences and unsafe repeats. Run empty-string and everyday-command probes under a 100 ms validation limit.
- **Retention.** The version 2 ledger at `~/.thumbgate/authored-rules-ledger.json` stores versions by scope and ID. Skip identical versions. Replace a weaker action for an otherwise identical rule. Append other changes and display the first reason. Retain rules after removal. Dashboard and receipt reads never record changes.
- **Persistence.** Only hooks with changes acquire the writer lock, with up to three attempts. Read the latest ledger under the lock, merge versions, rename the new file atomically and validate it before releasing the lock. Create the directory with mode 0700 and the file with 0600. Audit changes in `rules-audit.jsonl` on a best-effort basis.
- **Recovery.** Refuse tool calls on invalid or unreadable state, symlinked rule files, more than 1,000 versions or failed saves. Preserve file reads and repair of broken rules under existing editor permissions. A person retires rules outside the hook.
- **Priority.** Keep mandatory reviews first. Check authored blocks before approvals and both before advisory reviews or task-scope warnings. Require an available human approver or deny, including on Cursor fallback. Process authored warnings after built-in gates and receipt checks. Preserve authored refusals in `scripts/admin-override.js` even when the dashboard grants a temporary exception. Carry hard enforcement on the decision so it cannot affect a different configuration with the same ID.
- **Execution.** Route read-only calls through the engine when rules or recorded scopes apply. Check literal and normalized shell commands and aliases. Each pattern gets 100 ms inside the VM within a shared 500 ms request budget. Errors, timeouts and commands over 65,536 code units count as matches. Fresh calls get a fresh budget.
- **State protection.** Check editor targets, shell paths and ancestors, redirects, interpreters, transfers and extraction. Resolve relative operands against both host and tool directories. File selection filters do not narrow explicit operands. Allow ordinary reads and unrelated operations.

## Risks and alternatives

Processes outside the hook running as the same user can rewrite local state. A separate privileged writer would cost more to install. A caller-supplied boolean cannot establish consent. Even a full shell grammar cannot resolve all runtime values. Moving a project changes its key. Hosts with only a moving working directory can lose context. Explicit configuration paths and tenant-scoped loads omit authored rules. Whole-config load failure can leave the engine without a decision.

Earlier Linux measurements on Node 24 gave median latency of 79 ms without rules, 217 ms with rules and 214 ms with only the ledger over 15 calls per condition. Five nested files with 199 slow rules each took about 0.9 seconds and ended in denial. Repeat these measurements before release.

## Files and implementation plan

1. Verify `scripts/authored-rules.js` with the [hook regression suite](../../tests/authored-rules.test.js), including concurrent writers, validation, aliases, recovery, state protection and deadlines.
2. Test priority and approval behavior in both evaluators of `scripts/gates-engine.js` and the Cursor fallback in `scripts/read-only-fast-path.js`.
3. Run `npm run test:authored-rules` and check the package boundaries. Keep the web-only PNG on the site and the SVG in the npm package. Verify the public bundle limits, [Hermes notes](../../adapters/hermes/HERMES.md), guide and changeset.
4. Preserve independent comprehension, adversarial and readiness reports under `docs/designs/reviews/2026-12-16-authored-rules-core/` before requesting a verdict.
