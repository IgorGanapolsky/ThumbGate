---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-26-gate-precision-force-with-lease.md
doc_sha256: 2c940b17cdadd189b6cd7ef4a0b69dd0f8ddd8312254e3ab50ff3416c5485d32
reviewer_run: 0c50c4e6a88be5662c44be17b6425537
verdict: GO
blockers: 0
---

# Implementation Readiness Review (`egm-implementation-readiness`)

- **Document:** `docs/designs/2026-12-26-gate-precision-force-with-lease.md` (Revision 9)
- **Document SHA-256:** `2c940b17cdadd189b6cd7ef4a0b69dd0f8ddd8312254e3ab50ff3416c5485d32`
- **Adversarial Review Checked:** `docs/designs/reviews/2026-12-26-gate-precision-force-with-lease/adversarial.md` (GO, 0 Blockers)
- **Verdict:** **GO**
- **Blockers:** **0**
- **Findings Summary:** 0 Blockers, 1 Major, 4 Nits

## Executive Readiness Assessment

The plan passes the Implementation Readiness Standard (`implementation-readiness-standard.md`) and the Zero-Decision Rule:

1. **Actionability & Zero-Decision Compliance:** Every non-trivial logic detail is pre-determined and directly codeable without architectural guesswork:
   - Exact exported helper names, signatures, regexes, option tables, dynamic pre-scan rules, and 18-field return shape in `scripts/security-baseline.js`.
   - Exact single-command tokenizer rules (including `inToken` empty-quote tracking), wrapper/git-path allowlists, `originalCommand` agreement check in `matchGate`, `GIT_GLOBAL_OPTION_AFTER_GIT` update, and `THUMBGATE_SHARED_TREE=1` gate-insertion ordering in `scripts/gates-engine.js`.
   - Exact `(?i)`-prefixed pattern with anchored destination-refspec and lease-option alternations in `config/gates/profiles/shared-tree.json`.
   - Authoritative 52-case inventory (26 safe, 26 dangerous) with verbatim `id`, `category`, `axis`, `expect`, `command`, and `obligation` for `config/gate-precision-probes.json`.
   - Complete env sanitization, POSIX `PATH` filtering, `THUMBGATE_NO_DELEGATE=1`, temp-repo lifecycle (`try/finally` + `SIGTERM`/`SIGINT`), bounded concurrency, timeout/buffer bounds, scoring formulas, CLI flags, exit codes, and fallback error schema for `scripts/gate-precision-probe.js` and `bin/cli.js`.
2. **Codebase Anchor Verification:** All referenced line numbers, symbols, config files, and lockstep package ceilings (`tests/package-boundary.test.js:651,1200`, `tests/public-bundle-ratchet.test.js:341`, `tests/public-core-boundary.test.js:352`) were independently verified against the worktree. Both proposed regexes (`GIT_GLOBAL_OPTION_AFTER_GIT` and `shared-tree-force-default-branch`) passed validation across all cited positive and negative edge cases.
3. **Design-Review Policy Coverage:** All protected `gate-logic` paths (`scripts/gates-engine.js`, `scripts/gate-precision-probe.js`, `config/gates/profiles/shared-tree.json`) are explicitly listed in `## Files` per `config/design-review-policy.json`.
4. **Phasing & Checkpoints:** Work is cleanly split into 3 incremental, buildable, testable phases with concrete verification commands and safe rollback.

## Findings

### Blockers (0)

None.

### Major (1)

1. **Additional `doctor`-spawning tests (`tests/cli.test.js:1613`, `tests/context-budget.test.js`, `tests/hold-teach-doctor.test.js`, `tests/mcp-wiring-user-level.test.js`):** Pass `timeoutMs: 60000` on `tests/cli.test.js:1613` so live 52-probe execution does not hit `runCliSync`'s 20s `SIGKILL` timeout on 2-vCPU CI runners, and opt unrelated `doctor` subtests out via `THUMBGATE_DOCTOR_NO_PRECISION: '1'` if parallel `npm test` contention surfaces.

### Nits (4)

1. Use one consistent per-case item shape (`{ id, category, axis, expect, actual, gate, reason, ok }`) and options object (`{ pkgRoot, suitePath, concurrency, perProbeTimeoutMs }`) across `scripts/gate-precision-probe.js` and its tests.
2. Require `eqIdx < 0` on allowlisted boolean long push flags in `parseGitPushArgs` so malformed forms like `--quiet=1` set `ambiguous = true`.
3. Update both the ceiling and assertion message on `tests/package-boundary.test.js:1200-1201`.
4. Guard `gatePrecision` in `bin/cli.js` text mode with the deterministic error object fallback if `runPrecisionProbeSync` ever throws unexpectedly.
