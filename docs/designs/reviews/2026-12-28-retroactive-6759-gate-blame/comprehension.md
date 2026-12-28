---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-retroactive-6759-gate-blame.md
doc_sha256: 31e9beecc94b98a4fad06ea7698190dcb6c9fac016632b2d267f21cd4845264d
reviewer_run: d036c8d3-5a10-4e56-a302-aba7d5daf72c
verdict: GO
blockers: 0
---

## Comprehension Review Summary (`egm-comprehension`)

Verdict: **GO** (`Blockers: 0`, `Majors: 4`, `Nits: 3`). Fresh reader accurately reconstructed the problem, existing system, narrowed single-pass display redaction, causal attribution contracts, and two-PR delivery plan (`PR 3a` + `PR 3b`).

### Findings & Resolutions
1. **Major — `negatedTokenIndices` undefined (`Tag Extraction`):** Resolved in next revision by documenting `NEGATABLE_SPANS`, `non` span vs 1-token fallback, `pre` scoped strictly to `prod`/`production` (+ optional `db`/`database`), and space-collapsing interaction with `stripRedactedMarkers`.
2. **Major — `addBoundedTag` vs step (6) `> 80`-char event tags:** Resolved in code and doc: steps 2–5 use `addBoundedTag` (`sanitizeLine(raw, 80)`), step 1 adds `gateIdFull` directly, and step 6 calls `sanitizeLine(raw)` without `maxChars` so `> 80`-char or redacted tags are dropped rather than truncated.
3. **Major — `latestGateBlame` Pass 1 untimestamped init, `decision` normalization, and Pass 2 session scoping:** Resolved in next revision by stating `candidate = null, candidateSortTs = -Infinity`, `sortTs`, trimmed/lowercased `decision` in both passes, and full `sessionOf` / Pass 2 session rules inline.
4. **Major — `CLOSED_ENCRYPTED_PEM_RE` and `UNCLOSED_PEM_RE` patterns omitted:** Resolved in next revision by specifying exact regex patterns, `.includes()` guard, and RFC 4880 PGP private key block coverage.
5. **Nits (3) — `firstShortTrimmedString` `> maxLen` behavior, `T` / `gateTokens` / `scripts/secret-scanner.js` path, and `git`/`rm` basename + both-flag rules:** All three resolved explicitly in the next revision.
