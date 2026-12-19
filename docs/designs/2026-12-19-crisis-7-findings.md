# Crisis Fix: 2026-12-19 Audit (7 Guardrail & UX Findings)

## Problem
Claude Enterprise's 2026-12-19 audit uncovered 7 defects in ThumbGate's pre-action hooks, override UX, context injection, and feedback distillation:
1. `skills/thumbgate-unblock/SKILL.md` conflicted with `tg-sec-agent-self-unblock`, which also blocked read-only `thumbgate unblock` (`list`, `--help`, `-h`, `--all`, `--dry-run`).
2. `"admin override, go ahead"` failed with `"no recent block to override"` when `hook-pre-tool-use.js` denied without recording recent blocks, when session IDs differed/were absent, or after 15 minutes; deny hints lacked a concrete `override <gateId> for 1h: <reason>` fallback.
3. Dashboard/chat overrides printed `"for now"` without expiry and were omitted from `thumbgate unblock`, splitting the CLI (`admin-overrides.json`) and browser/chat (`override-disabled-rules.json`) stores.
4. Off-topic recurring failure rules injected on unrelated Bash/Read/Grep calls; `"logged, not blocked"` repeated on every call; `permission-change-approval` falsely flagged routine `chmod +x ~/.local/bin/<script>`; per-call `additionalContext` lacked a hard 400-byte default cap reported by `doctor`.
5. `capture_feedback` fell back to `"The failure centered on: Last action: Bash"` despite explicit `whatWentWrong`/`whatToChange`, bound unrelated read commands (`tcc-read`) as blocking keys, and did not gate promotions through `rule-preview`.
6. `thumbgate unblock` displayed all-time gate counts with no time window or redacted last refused command.
7. `tg-sec-persistence` blocked pure deletions and comment-only `Edit` calls on shell startup files (`~/.zshenv`, etc.).

## Proposed Design
- **Unblock & persistence (`scripts/security-baseline.js`, `scripts/unblock.js`, `skills/thumbgate-unblock/SKILL.md`)**: Allow read-only `thumbgate unblock` forms (`list`, `--all`, `--help`, `-h`, `--dry-run`, `--days`, `--json`) through `tg-sec-agent-self-unblock` while keeping mutating agent self-unblocks denied; align `SKILL.md` around `--dry-run` preview + person-approval routes. In `evaluateToolCall`, inspect structured `Edit` diffs on shell startup files via a line-multiset check and allow edits that add zero non-comment lines.
- **Overrides & hook wiring (`scripts/admin-override.js`, `scripts/person-approval.js`, `scripts/hook-pre-tool-use.js`, `bin/cli.js`)**: Route `scripts/hook-pre-tool-use.js` denials through `adminOverride.dashboard.applyPersonOverrides` so standalone plugin denials record recent blocks (with `session` + `cwd`), append `override <gateId> for 1h: <reason>`, and honor active overrides. Extend `OVERRIDE_RECENT_MS` to 30m with unscoped/same-`cwd` fallback (never borrowing another named session's blocks). Unify CLI/chat/dashboard active grants with <= 24h expiry in `listAllActiveGrants`, suppress repeated disabled-gate notices after once per session (still audit-logging every call), and show 7-day default counts (`--all` for all-time) plus redacted last refused commands via `scripts/block-log.js`.
- **Context noise & chmod (`scripts/action-lesson-filter.js`, `scripts/gates-engine.js`, `scripts/context-budget.js`)**: Require exact action-type and domain matches in `fitsAction`, deduplicate recurring constraints once per session via `filterRecurringConstraints` called from `scripts/gates-engine.js`, exempt routine non-world-writable `chmod` targets in `~/.local/bin/<script>` via `isRoutineChmodTarget`, and enforce a configurable 400-byte UTF-8 per-call cap (`THUMBGATE_CONTEXT_CALL_BYTES`) reported by `thumbgate doctor`.
- **Feedback distillation (`scripts/feedback-history-distiller.js`, `scripts/feedback-loop.js`, `scripts/auto-promote-gates.js`)**: Prefer substantive `whatWentWrong`/`whatToChange` directly over `lastAction`, classify behavioral/reply feedback separately so benign prior read/search commands never become blocking keys, and run `rule-preview` inside regression checks to quarantine overbroad rules to `warn`.

## Detailed Implementation Plan
1. Update `scripts/security-baseline.js` with `isReadOnlyUnblockArgs`, `isSafeShellStartupEdit`, and `isRoutineChmodTarget`, and align `skills/thumbgate-unblock/SKILL.md`.
2. Update `scripts/admin-override.js`, `scripts/person-approval.js`, `scripts/hook-pre-tool-use.js`, and `bin/cli.js` for concrete override hints, recent-block recording/matching, unified <= 24h grant listing, and once-per-session disabled-gate notices.
3. Update `scripts/block-log.js` and `scripts/unblock.js` for 7-day default window, `--all`, `--help`, `--dry-run`, and redacted last-refused commands.
4. Update `scripts/action-lesson-filter.js`, `scripts/gates-engine.js`, and `scripts/context-budget.js` for strict scope/domain filtering, per-session recurring-rule dedupe, `~/.local/bin` routine chmod exemption, and 400-byte per-call cap + `doctor` reporting.
5. Update `scripts/feedback-history-distiller.js`, `scripts/feedback-loop.js`, and `scripts/auto-promote-gates.js` for explicit feedback preservation, behavioral classification, and `rule-preview` false-positive quarantine.
6. Add `tests/crisis-7-findings-2026-12-19.test.js` covering all 7 findings and verify all existing suites + CI policy checks.

## Alternatives
- Allowing agents to self-unblock non-catastrophic gates directly was rejected because `#6342` requires human authorization for relaxing any gate; aligning `SKILL.md` on `--dry-run` + chat/terminal person approval preserves the security invariant while removing the contradiction.
- Falling back globally across all sessions in `"admin override, go ahead"` was rejected to avoid cross-session approval leakage; restricting fallback to unscoped or same-`cwd` blocks preserves session isolation.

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
