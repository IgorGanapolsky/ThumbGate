# Authored shell rules

## Problem

Teams already know some commands need human approval. A project can block production deployments outside its release train before the first incident. After the hook records the rule, a later edit to warn must leave that block active. The [guide](../authored-rules.md) covers configuration and recovery.

## Proposed design

- **Scope.** In the default local PreToolUse configuration, combine `~/.thumbgate/rules.json` with each project’s `.thumbgate/rules.json`. Walk up to 64 logical and resolved parents of the project variables (`CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR`), host working directory, workspace roots and process directory. A nested repository cannot drop an outer scope. A tool’s own working directory adds a location for checking shell operands and never selects the rules.
- **Validation.** Each version 1 file permits up to 200 shell rules. Require a unique, unreserved ID, a JavaScript pattern of up to 400 characters, an action and a reason of 1–500 characters. Reject unknown fields, empty or overly broad matches, backreferences and unsafe repeats. Run empty-string and everyday-command probes under a 100 ms validation limit.
- **Retention.** The version 2 ledger at `~/.thumbgate/authored-rules-ledger.json` stores versions by scope and ID. Skip identical versions. For an identical pattern and reason, block takes precedence over ask, then warn. Append other versions. Display the first recorded reason for that ID in scope, even when only a later version matches. For example, if a warning says “Release window” and a newer block says “Freeze”, the block displays “Release window”. Retain rules after removal. Dashboard and receipt reads never record changes.
- **Persistence.** Only hooks with changes acquire the writer lock, with up to three attempts. Read the latest ledger under the lock, merge versions and reject any result over 1,000 versions before replacing the ledger. Preserve the old snapshot on overflow. Rename accepted updates atomically and validate before releasing the lock. Create the directory with mode 0700 and the file with 0600. Audit changes in `rules-audit.jsonl` on a best-effort basis.
- **Recovery.** With the base configuration loaded, refuse tool calls on invalid or unreadable rule state, symlinked rule files, more than 1,000 versions or failed saves. Permit reads and allow Edit, Write or MultiEdit on the broken rules.json under existing permissions. A person repairs the ledger and retires rules outside the hook.
- **Priority.** Keep mandatory reviews first. Check authored blocks before approvals and both before advisory reviews or task-scope warnings. A mandatory sequence denial ends the call. When the enforcement policy demotes an unverified edit to a warning, queue it and continue checking. For example, an authored release block wins and suppresses the warning. An otherwise permitted commit shows the warning. Require an available human approver or deny, including when Cursor falls back to its local check after a timeout. A hook timeout must retain the authored marker and rule ID on a denial, without consuming a dashboard exception. Process authored warnings after built-in gates and checks for broker evidence that an operation was authorized. Preserve authored refusals in `scripts/admin-override.js` even when the dashboard grants a temporary exception. Carry hard enforcement on the decision so it cannot affect a different configuration with the same ID.
- **Execution.** Route read-only calls through the engine when rules or recorded scopes apply. Check literal and normalized shell commands and aliases. Each pattern gets 100 ms inside the VM within a shared 500 ms matching budget. Loading and filesystem work add to elapsed time. Errors, timeouts and commands over 65,536 code units count as matches. Fresh calls get a fresh budget.
- **State protection.** Check editor targets, shell paths and ancestors, redirects, interpreters, transfers and extraction. Resolve relative operands against both host and tool directories. File selection filters do not narrow explicit operands. Allow ordinary reads and unrelated operations.

## Risks and alternatives

Processes outside the hook running as the same user can rewrite local state. A separate privileged writer would cost more to install. A caller-supplied boolean cannot establish consent. Even a full shell grammar cannot resolve all runtime values. Moving a project changes its key. Hosts with only a moving working directory can lose context. Explicit configuration paths and tenant-scoped loads use their own policies and omit these rules. If the entire configuration fails to load, both evaluators return null. The host can proceed under its own policy. Authored rules cannot guarantee refusal in that case.

Earlier Linux measurements on Node 24 gave median latency of 79 ms without rules, 217 ms with rules and 214 ms with only the ledger over 15 calls per condition. Five nested files with 199 slow rules each took about 0.9 seconds and ended in denial. Repeat before release from an empty parent. Verify the first denial names a slow rule and the ledger contains exactly 995 versions. Hold release if the second end-to-end call in the 995-rule test takes five seconds or more, or returns anything except a denial from a slow rule.

## Files and detailed implementation plan

1. Edit `scripts/authored-rules.js` and [its regression suite](../../tests/authored-rules.test.js). Hold the actual writer lock while checking reads and failed updates. At 1,000 versions verify another project cannot overwrite the ledger. Test concurrent writers, validation, aliases, state protection and deadlines. The malformed-file test expects refusal except permitted recovery. The pending-review test checks both evaluators return null on a missing base gates configuration and confirms explicit paths and tenant policy omit local rules.
2. Update `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/admin-override.js` and `scripts/read-only-fast-path.js`. Run `npm run test:authored-rules` for priority, grant handling and Cursor fallback. Test `run` and `runAsync` with a pending sequence warning, a matching refusal and a nonmatching control. Call `timeoutVerdict` with an outstanding dashboard grant and verify that the refusal leaves the grant unused.
3. Edit `package.json` and `tests/package-boundary.test.js`. Exclude the unchanged `public/assets/brand/thumbgate-mark-inline-v3.png` from npm. Run `node --test tests/package-boundary.test.js tests/public-bundle-ratchet.test.js tests/public-core-boundary.test.js` to enforce the byte and 853-file limits. Update `docs/authored-rules.md`, `adapters/hermes/HERMES.md` and `.changeset/authored-rules.md`.
4. Record `concepts_brief.md`, `comprehension.md`, `adversarial.md` and `readiness.md` in `docs/designs/reviews/2026-12-16-authored-rules-core/`. Require three independent reviews and a verified verdict on this document before merging.

<!-- design-review
verdict: GO
doc_sha256: 0c6beb7e0ca57dd430e5084eab9157500a2b7f564b1e10a286bb9868f000ef1e
author_run: b48b8043-a8f0-40ee-8546-75220140ace0-r1036
stamped_at: 2026-12-16T11:18:54Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-authored-rules-core/comprehension.md
report_sha256 comprehension: 5b03a23d62279923262bb78d87f33f90eb9eef70bd7eac5c229957923ab52b55
review adversarial: docs/designs/reviews/2026-12-16-authored-rules-core/adversarial.md
report_sha256 adversarial: a5131ee49e8336a8ad89801f58e2ae859275de02d66a292331809ef6af29ee1b
review readiness: docs/designs/reviews/2026-12-16-authored-rules-core/readiness.md
report_sha256 readiness: 2a5bf5dfdbc9914a422e38f31a7d3621da7ebc07fec6d5fcee5c8cd049114c88
-->
