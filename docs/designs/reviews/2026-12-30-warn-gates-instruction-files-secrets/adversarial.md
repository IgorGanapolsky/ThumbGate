---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-30-warn-gates-instruction-files-secrets.md
doc_sha256: 03a7f24a9c2badf85e3d91a3c3647d1b988877efacf9a6107acaa55d8446e004
reviewer_run: a4c41ffa683089381
verdict: GO
blockers: 0
---

## Adversarial design review, round 5 (`egm-design`)

Verdict GO: 0 blockers, 0 majors, 4 nits. The reviewer read the code and could not run it. Verified against code: the two gates are the last entries and the patterns match the document; `compileGatePattern` turns a leading `(?i)` into the `i` flag; `buildMatchSurfaces` behaves as described, so quoted mentions do not match; `strictWarningsAsk` asks on the word "secret"; `MAX_PER_SESSION` is 8; `evaluateDeclarativeBlocks` skips non-block gates; auto-promoted gates load after `default.json`.

Regex attack by reading: no exponential path found in the `gh` pattern (the `(?![-\s])` guard and the `{0,4}` bound hold); the prefix is linear; worst case `;a=;a=...` is about 7 million steps for 100,000 characters. The file pattern is linear per start; a 100 KB path is quadratic, which is not a real input.

Nits and resolution:
1. Add a `;a=` input to the timing test: done (`';a='.repeat(25000)`).
2. A 100 KB path is quadratic: accepted and disclosed in the document.
3. Strict mode may ask on a file path containing "secret": the document now says so.
4. References to test line numbers not checked: accepted.

Earlier rounds of this review (kept in git history) were NO-GO and found: an exponential-backtracking `gh` pattern (fixed, now bounded, with timing tests), a quadratic prefix (fixed), strict-mode asking on the word "secret" (documented), shadowing by `env-file-edit` and `deny-network-egress` (documented and pinned by tests), later-loaded learned gates being shadowed (documented, accepted), a wrong claim about the rotation script (corrected), and an unmeasurable noise bar (rewritten).
