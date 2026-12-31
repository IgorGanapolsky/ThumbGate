---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-26-gate-precision-force-with-lease.md
doc_sha256: 5a2d3fc9d651b58236bb207eb7cae2392111179d94f0a01c4fdde424bfd9aa9a
reviewer_run: f8ccfa0479093c1cf84796d9b60ee54f
verdict: GO
blockers: 0
---

# Comprehension review (document only)

**Restatement:** This document proposes exempting single-command `git push --force-with-lease` (and `--force-with-lease=<ref>[:<expect>]`, optionally with `--force-if-includes`) from `[GATE:force-push]` when every destination refspec and lease ref explicitly names a non-protected branch, while continuing to hard-deny plain `--force`/`-f`/`+refspec`, protected branches (`main`, `master`, `develop`, `trunk`, `prod`, `production`, `release`, `release/*`, `release-*`), `HEAD`/`@`, refspec-less pushes, dynamic shell expansions, and compound or wrapped commands. It adds a shared option-aware push parser in `scripts/security-baseline.js`, a fail-closed single-command exemption in `scripts/gates-engine.js`, a checked-in 52-command safe-vs-dangerous precision probe suite (`config/gate-precision-probes.json` and `scripts/gate-precision-probe.js`) piped to `node bin/cli.js gate-check`, and live false-positive/false-negative reporting in `thumbgate doctor` plus a strict `thumbgate doctor --precision` exit code mode.

## Findings and how each was resolved

Round 1 (`85f52ab7a50dfdff3c85713de8e8916f`, NO-GO, 2 Blockers) flagged raw draft prose/conflicting 52-case lists between Plan §3 and Phase 2, and missing layer-precedence and sibling-check explanations. Both blockers were resolved in Revision 2 (`5a2d3fc9d651...`).

Round 2 (`f8ccfa0479093c1cf84796d9b60ee54f`, GO, 0 Blockers) raised 6 Majors and 2 Nits, all resolved in Revision 3 (`6a8ab4c93354...`):

*   **Major 1 (Contradictory `--f*` flag prefix and `--follow-tags` carve-out):** Cleaned up to state exact `hasPlainForce` vs `hasLease` vs `ambiguous` behavior and removed the contradictory `--follow-tags` carve-out.
*   **Major 2 (Undefined `canonicalizeCommandForGates(raw)` and `if`/`else` branching in `matchGate`):** Defined `canonicalizeCommandForGates` in Overview and documented why pass 2 checks `raw` directly while pass 1 / divergent inputs check both.
*   **Major 3 (Inline `(?i)` regex syntax in `shared-tree.json`):** Explained `compileGatePattern` (`scripts/gates-engine.js:2298`) converts a leading `(?i)` at index 0 into JS `'i'` flag.
*   **Major 4 (Undecided `--doctor-mode` and skipped `gatePrecision` schemas):** Committed to one deterministic CLI exit contract (`--json` always emits JSON, exits 0 iff `ok`, `runPrecisionProbeSync` parses stdout before falling back to the error object) and one skipped schema (`{ skipped: true, reason: 'flag' | 'env' | 'nested' }`).
*   **Major 5 (Undefined `n`, `n.dyn`, `n.wordVars`, `DYN`, `ctx.pushAll`):** Defined all five inline in Overview §Existing Architecture.
*   **Major 6 (Unexplained `THUMBGATE_TEST_FIXTURE=1` and `cat`/`tee` inert-heredoc cleaner):** Defined both inline.
*   **Nits 7–8 (`expandFixturePlaceholders`, `DOC_EXAMPLE_SECRET_HASHES`, `shipped-gate-regex-audit-fixes.test.js:96`, `report`/`wiring`, `design-review-gate.js`):** Named and explained inline.
