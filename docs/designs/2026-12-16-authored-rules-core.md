# Authored shell rules, part 1

PR #6466 supersedes #6464. At b521b058b, round 3 passed comprehension and received NO-GO for both adversarial review and readiness. This revision still needs independent review.

## Problem

A team may already know which commands require a person. It should be able to set a rule before the first incident. An agent with editor access must not be able to weaken a rule the hook has recorded.

For example, a team blocks production deployments outside its release train. Changing the rule to a warning later leaves the recorded block active. See the [configuration and recovery guide](../authored-rules.md).

## Proposed design

### Scope and validation

Each hook call combines the user file at `~/.thumbgate/rules.json` with project files at `.thumbgate/rules.json`. Collect roots from `THUMBGATE_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, the host payload's working directory and workspace roots, and the hook process directory. Ignore the tool's claimed working directory. Walk up to 64 levels of logical and resolved parents, including scopes retained in the ledger. A nested repository cannot drop an outer scope.

Version 1 accepts up to 200 rules. Require a unique, unreserved ID, a JavaScript pattern of at most 400 characters, an action and a reason of 1–500 characters. Reject unknown fields, empty matches, overly broad patterns, backreferences and unsafe repeats. The validator and its fixtures define the exact limits. Shell commands and their host aliases are the only match targets.

### Recording and recovery

Only a hook call records versions. Dashboard and receipt readers have no write path. Store the version 2 ledger at `~/.thumbgate/authored-rules-ledger.json` with mode 0600 in a 0700 directory. Each scope and ID holds a list of versions. Identical entries cost nothing. A stronger action with the same pattern and reason replaces its predecessor. Other edits add versions. Retain the first reason for display. Removing a file leaves recorded versions active.

Save by atomic rename, read back and merge missing versions, allowing three attempts. Audit changes in `rules-audit.jsonl` on a best-effort basis. Reject unreadable, invalid or symlinked rule files, invalid or unreadable ledgers, more than 1,000 retained versions and failed saves. Preserve read access and repair of the broken file subject to existing editor permissions. A person must retire overbroad rules outside the hook. Browser approval for retirement is future work.

### Decisions and timing

Check blocks before approval requests. Mandatory reviews retain priority. An advisory review cannot hide an authored block or approval. Show a prompt only where the host can get a person’s decision. Deny when approval is disabled or unavailable, including the Cursor fallback. Process warnings after built-in gates. Keep hard rules and state protections outside ordinary overrides.

The read-only fast path defers to the engine when rules or a retained scope apply. Check command text and normalized readings. Each pattern has 100 ms inside the VM and shares a 500 ms deadline with other rules on that request. An identical subsequent request starts fresh. Errors, timeouts and commands over 65,536 code units count as matches.

Protect the ledger and audit log against editor writes. Check shell operations involving state paths, their containing folders, redirects, interpreters, file transfers and extraction. A file selection filter does not restrict explicit operands supplied to an action. Preserve ordinary reads and unrelated file operations.

## Risks and alternatives

The boundary is a host invoking PreToolUse. Processes running as the same user outside it can rewrite local state. Lexical matching cannot resolve all runtime values. Moving a project changes its scope key, and a host supplying only a moving working directory can lose project context. Explicit configuration paths and tenant-scoped loads omit authored rules. A whole-config load failure can still leave the engine without a decision.

Use all roots because the nearest Git directory can hide a parent policy. A caller-supplied boolean cannot prove human consent. A separate privileged writer could protect the ledger at higher installation cost. A full shell grammar still cannot resolve runtime values. Defer both, along with matching other tools.

Earlier Linux measurements on Node 24 showed median latency of 79 ms without rules, 217 ms with rules and 214 ms with only the ledger across 15 calls per condition. Five nested files of 199 slow rules took about 0.9 seconds and ended in denial. Recheck those figures before release.

## Files and implementation plan

1. Validate and record rules in `scripts/authored-rules.js`. Exercise schema, scope aliases, inaccessible state, concurrent writes, tightening, invalid state and recovery.
2. Integrate with `scripts/gates-engine.js` and `scripts/read-only-fast-path.js`. Verify both engines, approval availability, review priority, fallback and repeated calls.
3. Run [the hook regression suite](../../tests/authored-rules.test.js) for the B, M, R2 and R3 cases, including normal operations, path handling, state protection and bounded execution. Also run the engine and Cursor fast-path suites.
4. Verify the npm manifest and test command in `package.json`, the package boundary and both public bundle checks. Keep the [Hermes notes](../../adapters/hermes/HERMES.md), guide and changeset consistent.
5. Obtain new comprehension, adversarial and readiness reviews. Preserve their evidence under `docs/designs/reviews/2026-12-16-authored-rules-core/` before requesting a verdict.
