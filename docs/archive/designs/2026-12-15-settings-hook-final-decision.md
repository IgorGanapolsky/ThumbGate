# Final decisions in the settings hook

## Problem

A project can install the PreToolUse hook by itself or alongside gate-check. In the standalone path a security baseline can ask for confirmation before a later check can deny the call. A second hard-floor evaluation with incomplete session information can reject a valid one-time approval. A purchase reservation can also be consumed twice by paired hooks or remain usable after an approved prompt. A host might execute immediately after the user answers, with no second hook invocation.

## Plan

Keep each denial final. Use the full session and tool identity for the unconditional hard floor once. Preserve the ordinary blocking API with its default protections. Extract the existing declarative matching loop and canonical retry into a helper that only handles declarative gates. The full blocking API continues to call it after the unconditional checks. The standalone hook may use the helper directly only after its full hard floor succeeded. The read-only shortcut and fallback after a non-economic evaluation error retain the ordinary blocking check with financial consumption deferred. No tool payload flag can request a skipped check. A failed or invalid hard-floor evaluation for a detected economic action still denies.

In the standalone path keep the baseline ask reason until all later checks have run. A deny overrides the ask. After all checks, call the existing financial finalizer before returning either ask or allow. Deny an economic call if authorization fails or throws. Guard unexpected exceptions during evaluation so the outer advisory fallback cannot permit an unfinalized economic action. Keep the same resolved tool input from preview through consumption. Register the optional PR commit gate and attach available lesson or claim context after authorization. Preserve the reason even when returning context. In paired mode retain the plugin flag that delegates baseline evaluation to gate-check. Set the repository's gate-check invocation to defer final consumption to its paired plugin hook, as the existing plugin configuration does. Do not change standalone gate-check defaults, the ordering of independent host processes or economic action detection.

## Alternatives and trade-offs

Returning ask early skips later restrictions. Waiting for a retry risks replay. Consuming at preview burns reservations on independent denials. Consume at the final decision because the host can execute on confirmation. Canceling a prompt can require a new reservation. A separate host hook can also deny independently after consumption. Avoid claiming atomicity across host processes. No ledger migration, new credentials, network calls or changes to protected merge policy are needed.

## Detailed implementation plan

1. Preserve the regular blocking floor for other callers. Separate declarative matching without duplicating the loop or adding an externally configurable bypass. Confirm tests for ordinary calls and the read-only shortcut.
2. Defer an ask only on the full standalone path. Keep financial preview non-consuming. Exercise both final output paths, including additional context. Confirm the paired settings use one consumer.
3. Exercise the real hook with local fixtures. A baseline ask followed by an independent denial must deny. A staged synthetic one-time grant must admit only its exact call. A fresh tool invocation after consumption must deny. An ask on an authorized economic fixture consumes its one reservation, and replay is denied. A later blocking check leaves the unused reservation available. A pending ask on a commit with registration enabled retains the reminder. Use subprocesses with temporary homes, mock the baseline or inject faults in tests when needed, and never execute the described tool input.
4. Run the settings hook, secret approval, gate engine, financial control and enforcement regression tests. Verify the design stamp, inspect the current GitHub head and monitor CI and Entire after push. Keep required human review. If checks regress, hold the PR and repair the branch. If the change is already published, revert the settings and code together.

## Files

- `scripts/gates-engine.js` owns unconditional, declarative and final checks.
- `scripts/hook-pre-tool-use.js` controls decisions, errors and reminder delivery.
- `.claude/settings.json` pairs the hooks.
- `tests/hook-settings-only-floor.test.js` covers subprocess behavior and settings.
- `.changeset/settings-hook-review.md` explains the release impact.
- `docs/designs/2026-12-15-settings-hook-final-decision.md` records this plan.
- `docs/designs/reviews/2026-12-15-settings-hook-final-decision/concepts_brief.md`, `docs/designs/reviews/2026-12-15-settings-hook-final-decision/comprehension.md`, `docs/designs/reviews/2026-12-15-settings-hook-final-decision/adversarial.md` and `docs/designs/reviews/2026-12-15-settings-hook-final-decision/readiness.md` record the assumptions and independent reviews.

## Integration contract and verification

A one-time secret grant permits a previously denied look-alike input for a specific session and call. A purchase reservation independently binds a provider action to a ledger entry. Neither substitutes for the other. Normalize tool aliases and argument keys with `canonicalizeToolCall` from `scripts/harness-tool-names.js` after resolving input. Use that same name and input for economic detection, preview and consumption. Test a supported alias against a reservation bound to its normalized action, then repeat it to verify denial. The canonical retry inside the declarative loop matches equivalent command spellings without running the command.

Paired installation requires the host to run both configured commands and honor either denial before executing the tool. With deferral, gate-check omits both financial checks. The plugin performs preview and consumption. A missing or crashed plugin on a host that ignores hook failures would leave that pair without financial enforcement. Install both commands together or use standalone gate-check without deferral. Treat arbitrary host failure as outside this change. Test both commands against one temporary reservation, including replay. In subprocess tests require a successful exit and valid JSON before interpreting a missing decision as allow.

Run `node scripts/design-review-gate.js verify docs/designs/2026-12-15-settings-hook-final-decision.md`. Check [PR #6435](https://github.com/IgorGanapolsky/ThumbGate/pull/6435) and [Entire Trail 2660](https://entire.com/gh/igorganapolsky/-/trails/2660/changes/ThumbGate/1647) against the resulting commit.

<!-- design-review
verdict: GO
doc_sha256: 7f599c2bba78911c7662a801cd1520fa3c98a502aa73c9d579ab0e7ebb41406a
author_run: codex-pr-6435-20261215
stamped_at: 2026-12-16T03:52:19Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-15-settings-hook-final-decision/comprehension.md
report_sha256 comprehension: e3479eca39ae7c1c8086fef8e03b7075fbb71e8bec363dda4deec34e3022c8fb
review adversarial: docs/designs/reviews/2026-12-15-settings-hook-final-decision/adversarial.md
report_sha256 adversarial: 6c172e0bf4483e5ef6f8583b47050b59fbdc86a9d99cda912cfe9907bcec495a
review readiness: docs/designs/reviews/2026-12-15-settings-hook-final-decision/readiness.md
report_sha256 readiness: 54ba9ad9936f6b73921a66f355239df7a382413fcde06b52f7a98910db5b91b2
-->
