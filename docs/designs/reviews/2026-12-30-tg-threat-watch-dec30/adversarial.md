---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-30-tg-threat-watch-dec30.md
doc_sha256: cbf4fb33c1353d2e07c0e9cfe0c07fa8d76f8d38e52aefc7cfefdbf2ee7b74a7
reviewer_run: fdff6f24-2eef-41fe-aea2-1c8537aa39b3
verdict: GO
blockers: 0
---

# Adversarial Design Review (egm-design)

## Review History

- **Round 1** (`9b4fc40e-2680-4846-8328-3b736103ae3f`, commit `0b682ce`, `doc_sha256: cb6367737e513e03982d81f1e448c12324f08f3bfb288485e4493cedb06cd4ad`): **NO-GO (4 Blockers, 3 Majors, 4 Nits)**. Found dead env-var exemptions under `gateMatchCandidates()` prefix stripping, semver `||`/hyphen/`npm:` alias bypasses, `gitWritePathspecs()` post-`--` dry-run / `--no-dry-run` / `git stage` / `:(exclude)` bugs, and `checkSupplyChain()` leading flags / missing runners / `npm exec -p`. All resolved in commit `87c4a86`.
- **Round 2** (`a4b51d81-0447-428b-bf24-efc7f691694f`, commit `87c4a86`, `doc_sha256: 5bcec69f4142141c4ef11ead351539d4aa07987a9463d5211c0e6d36d5158dca`): **NO-GO (2 Blockers, 3 Majors, 3 Nits)**. Caught `--transport` terminator consuming trailing space before outer `(?![\w-])` and `pnpm exec` triggering false-positive `tg-sec-unvetted-exec` prompts. All resolved in commit `63fbb2f`.
- **Round 3** (`fdff6f24-2eef-41fe-aea2-1c8537aa39b3`, commit `63fbb2f`, `doc_sha256: cbf4fb33c1353d2e07c0e9cfe0c07fa8d76f8d38e52aefc7cfefdbf2ee7b74a7`): **GO (0 Blockers, 2 Majors, 2 Nits)**. Verified both Round-2 Blockers resolved (88 probe cases + 90–110 KB adversarial inputs, max 3.81 ms).

## Round 3 Findings and Resolutions

1. **Major** — Stale and omitted `cmd` line numbers in `checkSupplyChain()` (`doc` cited `2461, 2465, 2500, 2513, 2526, 2531, 2534`; actual lines to update are `2461, 2464, 2475, 2478, 2497, 2526, 2532`, critically including `2475` `isNodePm`, `2478`, and `2497`).
   - **Resolution:** Updated exact line numbers in the final doc (`2461, 2464, 2475, 2478, 2497, 2526, 2532`).
2. **Major** — Lookahead #4 bypasses in Appendix regex (`[::]:8080`, 3+ spaced comma items in `--allowed-hosts`, `*:3000`, CLI `:` separator, JSON trailing comma `,` after camelCase `false`, `=00`).
   - **Resolution:** Added `(?::\d+)?` after `\[?::\]?`, `\*[^"'\s;&|)},]*`, bounded `{0,5}` spaced-comma list `(?:[^;&|({\n"',]{0,80},[ \t]*){0,5}`, `:` in CLI falsy separator `[=: \t]{1,10}`, `,` in camelCase/CLI falsy terminator, and `0+`. Re-verified via Node (`bad: 0`, `maxMs: 13`).
3. **Nit** — Self-contradictory dedupe wording (`seenNames` keyed by spec vs parsed name).
   - **Resolution:** Specified recording `parsed.name` in `seenDeniedNames` only *after* `checkBlockedNpmPackage()` returns `true` (so `apex-dev@4.0.0` never shadows `apex-dev@3.10.47`, and duplicate denies for the same malicious package name are suppressed).
4. **Nit** — `cmd === 'git'` line ref (`1859`, not `1860`), `yarn global` / `yarn workspace <pkg>` interleaved flags, and `npm -w app exec` / `yarn workspace app dlx` regex coverage note.
   - **Resolution:** Fixed line ref to `1859`, looped past interleaved flags in `nodePmSubcommand()`, and noted `npm -w app exec` / `yarn workspace app dlx` regex coverage limit under Accepted trade-offs.

Verdict: **GO** (0 blockers).
