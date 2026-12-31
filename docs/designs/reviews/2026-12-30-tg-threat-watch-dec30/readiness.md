---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-30-tg-threat-watch-dec30.md
doc_sha256: 8ee9329c86aa905022acd634c6d0d0b7cbdf7c14fd2602c7a9b253a920917686
reviewer_run: 08bb0c98-b746-4ec8-acdb-7af07d19bf2a
verdict: GO
blockers: 0
---

# Implementation Readiness Review (egm-implementation-readiness)

Reviewed commit `d525561` (`doc_sha256: 8ee9329c86aa905022acd634c6d0d0b7cbdf7c14fd2602c7a9b253a920917686`) alongside `adversarial.md` (Rounds 1–3) and linked repository files.

## `adversarial.md` Resolution Check

- **Round 3 Major #1 (`checkSupplyChain()` line numbers `2461, 2464, 2475, 2478, 2497, 2526, 2532`):** Resolved. Verified verbatim against `scripts/security-baseline.js`.
- **Round 3 Major #2 (Appendix lookahead #4 polish):** Resolved. Compiles via `compileGatePattern()` (`flags: im`); `[::]:8080`, `::`, `*:3000`, `host:*`, `=00`, CLI `:`, JSON trailing `,`, bare `=`, quoted/tabbed falsies, and up to 5 spaced comma items trigger; valid `::1` and `[::1]:8080` stay silent; 18 adversarial inputs (90–110 KB) peaked at `11 ms`.
- **Round 3 Nits #3–#4 & Rounds 1–2:** Resolved (`seenDeniedNames` post-deny recording, line `1859`, `yarn` loop, zero `STRICT_ASK_WARNING` hits).

## Implementation Notes Carried Directly Into Code

1. **Major** — Ensure `installing` checks `nodePm.sub` (not raw `argv[1]`) so `npm --prefix /tmp/x install codebuff-cli` sets `installing = true`, and verify `nodePmSubcommand()` handles `--cwd` in `packageRunner()` too.
2. **Major** — Keep `uvx` outside the npm-only denylist `if` by structuring as outer `if (commandIndex > 0)` -> inner npm denylist `if` setting `blockedRunner` -> sibling `if (!blockedRunner && runner.downloads && ...)` for `tg-sec-unvetted-exec`. Add a test asserting `uvx unknown-pkg` still returns `ask`.
3. **Major** — Collapse `gitWritePathspecs()` into a single pass before `'--'` that skips separate-value option arguments while tracking `dryRun`, so `git commit -m --dry-run orbitron.config.json` still denies. Add that regression test.
4. **Nit** — Match `--pathspec-fr` (not `--path`), handle `:\/?[!^]` short-form excludes, use `rest.some((a) => a === '--add' || /^--cacheinfo(?:=|$)/.test(a))` for `update-index`, strip `(?:\.[xX*])+` in `parsePartialMajorMinor()`, and use `"thumbgate": patch` in `.changeset/tg-threat-watch-dec30.md`.

Verdict: **GO** (0 blockers).
