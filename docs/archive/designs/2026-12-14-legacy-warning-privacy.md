# Keep old feedback text out of warnings and shared rules

## Problem

ThumbGate learns a rule when someone corrects a coding agent. Version 1.101.2 appended a sentence quoting feedback or even the agent's reply to a learned rule's message. This attributed the text to the user. Commit 99c7dd9 stopped appending the sentence and cleans saved rules when the main loader reads them. Other readers can run first, including an explicit team share. They can expose the sentence without calling that loader. A read-only store may never be rewritten.

An auto-promoted gate is a rule learned from a correction. For this change, use the auto-promoted-gates.json file or its explicit override as the source of learned and locally mirrored team rules. The shared service stores team rules separately. A manual primary or custom policy stays outside the cleanup. Project catalog logic checks the source filename.

## Goals and limits

On the first use of an upgraded client, remove the generated attribution and everything following its opening marker from the learned message. Preserve command patterns, identifiers, decisions, ownership, ordering, limits and expiration. Test on synthetic data only. This change covers the named readers below. It cannot recall an earlier export, erase hosted audit history, edit prior user files outside the existing migration, or upgrade an installed client by itself. The command a rule protects can still appear by design. Normal feedback records are outside this migration. If a previous migration already removed the marker and left a fragment, the helper cannot reliably recognize that fragment.

## Plan

Use a tiny pure helper in the shipped package. The reserved delimiter is the literal string `. Last time the person said: "` including the period, space and opening straight double quote. Version 1.101.2 always emitted it before the quoted data. Cut at the first occurrence. This also handles inner quotation marks, repeated markers, embedded closing phrases and a truncated end. A truncation before the full marker contains none of the attributed text. Do not parse arbitrary prose. A deliberate exact match within a message can shorten the displayed description. Accept that tradeoff for learned and shared messages only. Keep manually configured primary policy outside the helper. Make no changes to rule matching or enforcement criteria.

## Detailed implementation plan

1. Add two pure functions to the shipped feedback sanitizer for string cleanup and wrapping a single gate object. For unchanged or non-string values return the original value. A cleaned gate is a shallow copy with only its message replaced. Reuse the existing package entry to keep the 843-file boundary intact. The existing migration may still write its own store when text changed. Use its existing error handling so a failed write leaves a clean in-memory result. Other read paths must never write to clean data.
2. Apply the helper on auto-promoted gates in the hook's secondary configuration loader, team local reader and team pull application, project catalog, lesson search, statistics, Obsidian export and the local prompt generator. Keep the existing scope checks and explicit opt-in for team sharing. Sanitize the message before the client shortens it. In the team service sanitize messages returned by the pull endpoint and new messages saved after the existing full validation, including secret checks, without editing old hosted records. On an otherwise unchanged push, compare the cleaned current message to the cleaned incoming one to prevent false revisions, audit charges or conflicts. For both changed and removed rules, copy and clean conflicts[].server before returning server results. Do so again in the client for an older service before returning the JSON result. Keep the existing owner-only audit trail intact. Preserve an empty sanitized message rather than falling back to the original text.
3. Add synthetic tests to the existing learned-warning test suite. Start every consumer with a raw store so an earlier write cannot hide a missed path. Capture the client request using injected fetch and a dummy link, never a live endpoint. Check the hook, exports, stats and team round-trip. Test changed and deleted conflicts in both directions and unchanged re-pushes with a historical server record. Verify ordinary messages, clipped text, repeated delimiters, inner quotes, blocked and warned actions, unchanged metadata and idempotence. Keep the existing disk migration test. Test prompt rendering using an exported pure renderer without running the optimizer CLI. Test the packaged helper using npm pack with lifecycle scripts disabled.
4. Run relevant tests, package boundary, and the repository test suite. Include a patch changeset. The release owner should ship under a new version through the existing release rules, after the npm staging safety work is in place. See [package boundary](../../../tests/package-boundary.test.js), [release workflow](../../../.github/workflows/publish-npm.yml) and [npm policy](https://docs.npmjs.com/policies/dual-use/). No changes to workflows, provider access or publishing here. Revert the patch if it changes enforcement or breaks loading. A revert cannot restore discarded description text or recall previously shared files.

## Alternatives

Cleaning only the main loader depends on access order and write permission. Cleaning only the web service leaves local hooks and offline exports exposed. A startup rewrite across every project would add unrequested writes and races. Limiting edits to the generated message at existing read boundaries keeps the operation local and deterministic.

## Files

- scripts/feedback-sanitizer.js
- scripts/auto-promote-gates.js
- scripts/gates-engine.js
- scripts/team-rules.js
- scripts/project-catalog.js
- scripts/lesson-search.js
- scripts/gate-stats.js
- scripts/obsidian-export.js
- scripts/self-harness-optimizer.js
- tests/learned-warning-says-why.test.js
- .changeset/legacy-warning-privacy.md
- docs/designs/2026-12-14-legacy-warning-privacy.md
- docs/designs/reviews/2026-12-14-legacy-warning-privacy/concepts_brief.md
- docs/designs/reviews/2026-12-14-legacy-warning-privacy/comprehension.md
- docs/designs/reviews/2026-12-14-legacy-warning-privacy/adversarial.md
- docs/designs/reviews/2026-12-14-legacy-warning-privacy/readiness.md

## Accepted trade-offs

Deploy the updated service before distributing the client. Only an upgraded server can guarantee that an unchanged cleaned push consumes no revision or audit allowance. An older server can still count a revision or send a legacy response. The client can clean such a response for local display, but cannot undo server effects. The suffix cleanup intentionally preserves the preexisting rule description, which can contain up to 120 characters of incident context. Review the rule before choosing to share it. This patch does not promise full anonymization.

<!-- design-review
verdict: GO
doc_sha256: 4c07de34d7e93f53799b6c61fedec2a350bafb02edb3aefb736b8dded3668457
author_run: codex-npm-recovery-6cca0550
stamped_at: 2026-12-15T00:24:27Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-legacy-warning-privacy/comprehension.md
report_sha256 comprehension: 783390b8698b148de7a39d7a93bb20708d1322fd72edece8f2888497a86374c9
review adversarial: docs/designs/reviews/2026-12-14-legacy-warning-privacy/adversarial.md
report_sha256 adversarial: 7230953301727d532abfc64c606ae2b3c41bae17fa336672f9f45d452974e66d
review readiness: docs/designs/reviews/2026-12-14-legacy-warning-privacy/readiness.md
report_sha256 readiness: 33c0f040b71ccd37a9844f227f417793c1030ae4c46faa86a72b0a3695b9a6b0
-->
