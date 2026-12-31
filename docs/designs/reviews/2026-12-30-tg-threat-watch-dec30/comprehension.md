---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-30-tg-threat-watch-dec30.md
doc_sha256: cb6367737e513e03982d81f1e448c12324f08f3bfb288485e4493cedb06cd4ad
reviewer_run: f8cf9d95-f8c6-4e69-ac0a-1e7478ab57bd
verdict: GO
blockers: 0
---

# Comprehension Review (egm-comprehension)

Reviewed commit `0b682ce` (`doc_sha256: cb6367737e513e03982d81f1e448c12324f08f3bfb288485e4493cedb06cd4ad`). Read design doc only, no repository files.

## Findings and Resolutions

1. **Major** — `checkSupplyChain()` internal state (`installing`, `isNodePm`, `packages`, `commandIndex`, `cmd`, `argv`), duplicate candidate findings, `tg-sec-unvetted-exec` / `knownMalicious` suppression, and `yarn dlx` / `bun x` runner gap.
   - **Resolution:** Revised doc specifies `packageRunner()` extension for `yarn dlx`, `bun x`, `pnpm exec`, and `npm exec -p`; documents how `packages` strips `-p`/`--package=`; deduplicates candidates; skips `knownMalicious()`, `typosquatOf()`, and `tg-sec-unvetted-exec` when `checkBlockedNpmPackage()` denies.
2. **Major** — Declarative vs baseline evaluation and combination model (`evaluateGates`, `gate-check`, `strictWarningsAsk`, `warn-budget.js`) underspecified.
   - **Resolution:** Added Terms section defining first-match-wins order in `config/gates/default.json`, baseline merge order in `gate-check`, `STRICT_ASK_WARNING`, and `warn-budget.js`.
3. **Major** — `parseSemver`, partial/compound ranges (`^1`, `~1.2`, `1.2.x`, `>=1.2.5 <2.0.0`, `||`, hyphen ranges), build metadata, prerelease comparison, and scoped/chained `npm:` aliases underspecified.
   - **Resolution:** Fully specified `parseSemver`, `compareSemver`, `||` union splitting, hyphen ranges, fail-closed compound/partial handling, and looped case-insensitive scoped/chained `npm:` alias stripping.
4. **Major** — `KNOWN_MALICIOUS_NPM_PACKAGES` omitted rule ID/`decision`/`tier`; schema fields (`tier`, `layer`, `toolNames`, `severity`) undefined.
   - **Resolution:** Explicitly specified `tg-sec-known-malicious-package`, `decision: 'deny'`, `tier: 'high'` and defined project terms.
5. **Major** — `gitWritePathspecs()` omitted `gitSub()` global stripping, failed on `git commit -am`, falsely denied `:!dir/orbitron.config.json`, missed `git stage`, and didn't mention `--pathspec-from-file`.
   - **Resolution:** Specified `gitSub()`, trailing value-taking short-flag handling (`-am`, `-sF`, etc.), `sub === 'stage'`, git pathspec magic `exclude`/`!`/`^` skipping, and documented `--pathspec-from-file` plus `git update-index`.
6. **Major** — Regex flags (`(?im)`), leading spaces after `^`, quoted/tabbed falsy values, multiple-indicator overrides, `--host` non-`127.0.0.1` overrides, and quoted `--transport` mismatches.
   - **Resolution:** Updated verbatim pattern to `(?im)`, allowed leading `[ \t]{0,20}` after `^`, removed dead env-var exemptions, tightened falsy/wildcard/`--host` override lookaheads, and allowed quoted `--transport`.
7. **Major** — Undefined project terms (`aegra dev`, `UI-TARS`, `FILE_GATE`, `SERVER_GATE`, `MCP_HOST_GATE`, `PR #6400`, `privilege-escalation`, `codeql-preflight.js`, `design-review-gate.js`, protected path, fresh `HOME` smoke check).
   - **Resolution:** Defined all terms inline in `Terms` and `Detailed Implementation Plan`.
8. **Nit** — Clarify deferred `knownMalicious()` scoped-package bug. **Resolved** in `Goals and non-goals` / `Accepted trade-offs`.
9. **Nit** — Stop `--dry-run` check at `--`. **Resolved** (scans only before `--`, last flag wins).
10. **Nit** — Resolve `minor/patch` to `patch`. **Resolved.**
11. **Nit** — Reject `--allowed-hosts 0.0.0.0` and tighten word boundary. **Resolved** (and removed dead env-var exemptions).

Verdict: **GO** (0 blockers).
