# Crisis Fix: 2026-12-19 Audit (7 Guardrail & UX Findings)

## Problem
An internal audit on 2026-12-19 identified 7 defects across ThumbGate's pre-action hooks (`hook-pre-tool-use.js` plugin hook, `gates-engine.js`, `security-baseline.js`), override UX, context injection (`hookSpecificOutput.additionalContext`), and MCP `capture_feedback` distillation:
1. `skills/thumbgate-unblock/SKILL.md` conflicted with the `tg-sec-agent-self-unblock` baseline gate (policy `#6342`: only humans relax gates), which also blocked read-only `thumbgate unblock` (`list`, `--help`, `-h`, `--all`, `--dry-run`).
2. Typing `"admin override, go ahead"` in `UserPromptSubmit` failed with `"no recent block to override"` when `hook-pre-tool-use.js` (running standalone without `gate-check`) denied without writing `override-recent-blocks.json`, when hook session IDs differed/were omitted, or after 15m; deny hints lacked a concrete `override <gateId> for 1h: <reason>` fallback.
3. CLI grants (`admin-overrides.json`) enforced `<= 24h` expiry while browser/chat disables (`override-disabled-rules.json`) rendered `"for now"` without expiry and were absent from `thumbgate unblock`.
4. Off-topic recurring lessons injected into `additionalContext` on unrelated `chmod`/read/`grep` calls; disabled-gate `"logged, not blocked"` notices repeated on every call; `permission-change-approval` falsely flagged routine `chmod +x ~/.local/bin/<script>`; `additionalContext` had no configurable 400-byte per-call cap reported by `thumbgate doctor` (the diagnostics CLI).
5. `capture_feedback` (the MCP feedback tool) fell back to `"The failure centered on: Last action: Bash"` despite explicit `whatWentWrong`/`whatToChange`, bound benign prior read commands (such as `tcc-read find ...`) as tool-blocking regex keys, and did not verify candidate rules with `rule-preview` (the audit-trail replay checker).
6. `thumbgate unblock` printed all-time gate counts with no time window or redacted last refused command.
7. `tg-sec-persistence` (the baseline gate guarding shell startup files) blocked pure deletions and comment-only `Edit` calls on `~/.zshenv` and sibling startup files.

## Proposed Design
- **Unblock & persistence (`scripts/security-baseline.js`, `scripts/unblock.js`, `skills/thumbgate-unblock/SKILL.md`)**: Allow read-only `thumbgate unblock` (`list`, `--all`, `--help`, `-h`, `--dry-run`, `--days`, `--json`) via `isReadOnlyUnblockArgs`, skipping value tokens after `--reason`/`--ttl`/`--by`/`--days`/`--revoke` so `--reason -h` cannot bypass; `unblock.js` rejects `-`-prefixed flag values consistently. Align `SKILL.md` on `--dry-run` preview + person approval (chat phrase, `!npx thumbgate unblock`, or dashboard). In `evaluateToolCall`, `isSafeShellStartupEdit` inspects structured `Edit` `old_string`/`new_string` (or `edits[]`) pairs and allows shell startup edits ONLY when non-comment lines in `new_string` are an ordered subsequence of `old_string` AND no control-flow/guard lines (`if`, `fi`, `return`, `exit`, `set`, etc.) are deleted.
- **Overrides & hook wiring (`scripts/admin-override.js`, `scripts/person-approval.js`, `scripts/hook-pre-tool-use.js`, `bin/cli.js`)**: Route `scripts/hook-pre-tool-use.js` denials through `adminOverride.dashboard.applyPersonOverrides` (the shared person-override layer) so standalone plugin denials record recent blocks (`session` + `cwd`), append `override <gateId> for 1h: <reason>`, and honor active overrides; untagged `'deny'` fallbacks are never overridable. Keep both legacy JSON stores on disk for compatibility and unify reads with `<= 24h` expiry in `listAllActiveGrants`. Extend `OVERRIDE_RECENT_MS` to 30m: match exact `session` first, then fall back only to unscoped (`session === ''`) or same-`cwd` blocks (never borrowing another named session's blocks when `cwd` differs or is absent). Suppress repeated disabled-gate notices per session+grant while audit-logging every bypassed call.
- **Context noise & chmod (`scripts/action-lesson-filter.js`, `scripts/gates-engine.js`, `scripts/context-budget.js`)**: Require exact action-type and scoped platform/domain match (`teams`, `cursor`, `dev-mods`, etc.) in `fitsAction`; deduplicate recurring constraints once per session in `filterRecurringConstraints` called from `scripts/gates-engine.js`. Exempt routine non-world-writable `chmod` targets in the active user's own `~/.local/bin/<script>` via `isRoutineChmodTarget` (rejecting `$`, `..`, globs, and other users' paths). Enforce a configurable 400-byte UTF-8 cap (`THUMBGATE_CONTEXT_CALL_BYTES`) on non-refusal `additionalContext` via UTF-8-safe truncation while preserving `[GATE:*] WARNING` lines intact, reported in `thumbgate doctor`.
- **Feedback distillation & unblock window (`scripts/feedback-history-distiller.js`, `scripts/feedback-loop.js`, `scripts/auto-promote-gates.js`, `scripts/block-log.js`)**: Prefer substantive `whatWentWrong`/`whatToChange` directly over `lastAction`. Classify feedback describing reply/manual-step mistakes or benign read/search commands not mentioned in the feedback prose as `lessonCategory: 'behavioral'` so no blocking key binds to `tcc-read`/read commands. Inside `regressionCheck`, replay candidate patterns via `rule-preview` over non-incident allowed audit entries and quarantine to `warn` whenever `alreadyAllowed > 0`. Default `thumbgate unblock` to a 7-day `blocks.log` window (`--all` for all-time) with redacted last refused commands.

## Detailed Implementation Plan
1. Update `scripts/security-baseline.js` (`isReadOnlyUnblockArgs`, `isSafeShellStartupEdit`, `isRoutineChmodTarget`) and `skills/thumbgate-unblock/SKILL.md`.
2. Update `scripts/admin-override.js`, `scripts/person-approval.js`, `scripts/hook-pre-tool-use.js`, and `bin/cli.js` for concrete hints, recent-block recording/matching, unified `<= 24h` grants, and once-per-session override notices.
3. Update `scripts/block-log.js` and `scripts/unblock.js` for 7-day default window, `--all`, `--help`, `--dry-run`, and redacted last-refused commands.
4. Update `scripts/action-lesson-filter.js`, `scripts/gates-engine.js`, and `scripts/context-budget.js` for scope/domain filtering, per-session dedupe, `~/.local/bin` chmod exemption, and 400-byte UTF-8 cap + `doctor` reporting.
5. Update `scripts/feedback-history-distiller.js`, `scripts/feedback-loop.js`, and `scripts/auto-promote-gates.js` for explicit feedback preservation, behavioral classification, and `rule-preview` quarantine.
6. Add `tests/crisis-7-findings-2026-12-19.test.js` and `.changeset/crisis-7-findings-2026-12-19.md`, and run regression suites plus `changeset:check`, `pr-size-check`, and `design-review-gate`.

## Risks & Mitigations
- **Flag-smuggling bypass (`--reason -h`)**: Mitigated by skipping value-flag operands in `isReadOnlyUnblockArgs` and rejecting `-`-prefixed flag values in `unblock.js`.
- **Shell guard deletion/reordering in `~/.zshenv`**: Mitigated by enforcing ordered-subsequence matching and blocking deletion of control-flow lines (`if`/`fi`/`return`/`exit`/`set`).
- **Over-truncating warnings**: Mitigated by preserving `[GATE:*] WARNING` lines in `capContextBytes` and never truncating refusals (`deny`/`block`/`ask`).
- **Untagged `'deny'` blanket override**: Mitigated by marking `gate === 'deny'` non-overridable.

## Non-Goals
- Merging or migrating the on-disk JSON file paths of `admin-overrides.json` and `override-disabled-rules.json` (kept dual-store on disk for backward compatibility).
- Allowing autonomous agents to relax hard-block or security-baseline gates without human approval.

## Alternatives
- Allowing agents to self-unblock non-catastrophic gates directly was rejected because `#6342` requires human authorization for any gate relaxation; aligning `SKILL.md` on `--dry-run` + chat/terminal approval keeps the security floor intact.
- Falling back across all sessions in `"admin override, go ahead"` was rejected to prevent cross-session leakage; restricting fallback to unscoped or same-`cwd` blocks preserves isolation.

## Files
- `scripts/gates-engine.js`
- `scripts/hook-pre-tool-use.js`
- `scripts/security-baseline.js`
- `scripts/unblock.js`
- `scripts/admin-override.js`
- `scripts/person-approval.js`
- `scripts/action-lesson-filter.js`
- `scripts/context-budget.js`
- `scripts/block-log.js`
- `scripts/feedback-history-distiller.js`
- `scripts/feedback-loop.js`
- `scripts/auto-promote-gates.js`
- `bin/cli.js`
- `skills/thumbgate-unblock/SKILL.md`
- `tests/crisis-7-findings-2026-12-19.test.js`
- `.changeset/crisis-7-findings-2026-12-19.md`

<!-- design-review
verdict: GO
doc_sha256: 2320715ac752941850be0fdc574b382f0557482158fdc82ca242fe08d5311f2e
author_run: b58d6286-3653-4f82-a2ec-bbb28477b276
stamped_at: 2026-12-19T18:20:23Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-19-crisis-7-findings/comprehension.md
report_sha256 comprehension: 0263cd578bd9a9bf2d4d3f04e4df81ef3312f03b5bd3333be950ec3eb105f98f
review adversarial: docs/designs/reviews/2026-12-19-crisis-7-findings/adversarial.md
report_sha256 adversarial: 1bcacf74c93820bc0eca50c6a1baddbede87b58d42dcbabfdf1028114cc04ad8
review readiness: docs/designs/reviews/2026-12-19-crisis-7-findings/readiness.md
report_sha256 readiness: feb4889704cc09e2026161c886a496bf34bf22c80b4a4a08e58f684c7f6c4726
-->
