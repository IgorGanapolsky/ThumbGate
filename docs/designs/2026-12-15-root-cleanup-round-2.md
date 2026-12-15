# Root cleanup, round 2: move four test- and doc-pinned root entries

Date: 2026-12-15. Status: design for Elephant-Goldfish review (`.claude/skills/design-review/SKILL.md`).

## Goals and non-goals

Goal: shrink the visible repository root without breaking a workflow, the npm package, the production image or a live page.

Non-goals: touching entries pinned by workflows, `config/ship-policy.json`, the `Dockerfile`, Railway or the npm `files` list; wiring or deleting the two unwired gate scripts (see Alternatives); changing any behaviour.

## Problem

The root had 91 entries before round 1 and has 86 now. The owner called it "in disarray" with "many garbage disorganized files". Round 1 (PRs #6357, #6360, #6362, #6363, #6365: deleted seven dead files and the Gitar pilot, moved GUIDE, MOAT, WORKFLOW, brand-kit and eval, trimmed AGENTS.md and CLAUDE.md under their word limits) handled what nothing pinned. This round looks at entries pinned only by a test, a doc or a one-line path in a script.

An adversarial review of the first draft of this doc found that three candidates are not safe: `demo/` (its script resolves the repo root as `..`), `infra/cloud-browser/` (its README says it is a Railway service root, set in the Railway dashboard where grep cannot see it) and `integrations/` (moving it into `scripts/` would copy Python into the Docker image through `COPY scripts/` and into Sonar through `sonar.sources`). They stay at the root for now. The two unwired gate scripts (`scripts/gates/cloud-egress-confirm.js`, `scripts/post-action-verification-window.js`) also stay: `docs/designs/tech-debt-audit-20261113.md` records "wire or delete" as the owner's decision, and no owner decision to delete exists.

## Plan

Four moves. After each, every reference is updated in the same PR, and the tests that name the old path are run.

| From | To | Why it is safe |
| --- | --- | --- |
| `CODE_OF_CONDUCT.md` | `.github/CODE_OF_CONDUCT.md` | GitHub recognises `.github/`; referenced only by `CONTRIBUTING.md:5` and `tests/star-history.test.js:127` |
| `packs/` | `marketing/packs/` | eight files; the only reference is prose in `docs/research/agentic-asset-factory.md`; each pack's `server.json` holds the string `packs/TW-...` (line 9), updated to the new path; `marketing/` already exists |
| `distribution/` | `marketing/distribution/` | referenced by `scripts/sync-version.js:622-640`, `tests/agensi-skill-listing.test.js:11,34`, `tests/rule-packs.test.js:15` and one link in `public/learn/rule-packs.html:98` |
| `.sonar-hotspot-reviews.json` | `.github/sonar-hotspot-reviews.json` | one path in `scripts/sonar-review-hotspots.js:27` |

Result: 86 entries become 82.

Two PRs. PR A: `CODE_OF_CONDUCT.md`, `packs/`, `.sonar-hotspot-reviews.json` (no protected path). PR B: `distribution/`, because `scripts/sync-version.js` is a release-area file under `config/design-review-policy.json`; its body carries `Design-Doc:` for this document.

## Risks and limits

- `scripts/sync-version.js` wraps both agensi paths in `fs.existsSync`, so a missed path would pass `--check` silently. Verification therefore also checks that the two files exist at the new path and that `node scripts/sync-version.js` (write mode, then `git diff --stat`) reports no change.
- `marketing/packs/TW-*/server.json` also holds `"../../../bin/cli.js"` (line 6). From `packs/TW-X/` that already resolves outside the repo; from `marketing/packs/TW-X/` it resolves to the repo root and is correct. Nothing reads these files at runtime (`serve` ignores `--pack`), so this is left unchanged on purpose.
- No file under `distribution/` contains an absolute GitHub URL to its own path (checked with `git grep`), so the only broken deep links are the page edit in `public/learn/rule-packs.html` and any outside the repo that cannot be searched; GitHub does not redirect moved folders, so those stay broken until the owner of that listing updates them.
- The rule-packs page links to `github.com/.../tree/main/distribution/rule-packs`. The page edit goes live at the next deploy (daily 07:17 UTC), so for up to about a day the live page links to the old folder path. The same applies to any external listing text that deep-links the old path. Accepted: the folder is a catalogue, not a buyer path, and `CHANGELOG.md` history keeps the old strings by design.
- File count in the npm package must not grow; the package-boundary test already fails on `main` (844 files against a 843 ceiling) for an unrelated reason, so this change is checked by comparing `npm pack --dry-run --json` file counts before and after.
- Rollback: `git revert` of the merge commit. All moves are renames, so the revert is clean; the only residual effect is the same one-day link window.

## Alternatives

1. Move `demo/`, `infra/cloud-browser/` and `integrations/` now. Rejected after review (see Problem); each needs its own change (a script root fix, a Railway dashboard change, a non-`scripts/` destination).
2. Delete the two gate scripts. Rejected for this round: the audit records the decision as the owner's, they look security-relevant, and reversing a deletion costs more than leaving two orphans. They count against the ratchet limit of seven orphan scripts, which still holds.
3. Delete `packs/` and `distribution/`. Rejected: they hold sellable and listed content; a move keeps history.
4. Place `distribution/` under `docs/` instead of `marketing/`. Rejected: it is outbound listing material, and `marketing/` already holds `brand-kit` and now `packs`.
5. Move `SECURITY.md`, `THIRD_PARTY_NOTICES.md` and `assets/`. Rejected: `scripts/build-claude-mcpb.js` copies `SECURITY.md` by root path, the notices file is in the npm `files` list and legal-page tests, and `Dockerfile` plus `src/api/server.js` read `assets/`.

## Files

Moved by `git mv`: `CODE_OF_CONDUCT.md`, every file under `packs/`, every file under `distribution/`, `.sonar-hotspot-reviews.json`.

Edited (exact paths):
- `CONTRIBUTING.md` (link to the code of conduct)
- `tests/star-history.test.js` (path)
- `docs/research/agentic-asset-factory.md` (packs path)
- `marketing/packs/TW-MINIMAL-01/server.json` and `marketing/packs/TW-NEON-01/server.json` (the `packs/TW-...` string; other `server.json` files under `packs/` get the same one-line edit)
- `scripts/sonar-review-hotspots.js` (allowlist path)
- `scripts/sync-version.js` (two `distribution/agensi/...` strings; release area, protected)
- `tests/agensi-skill-listing.test.js` (path segments, lines 11 and 34)
- `tests/rule-packs.test.js` (path segments, line 15, and the comment)
- `public/learn/rule-packs.html` (links to the moved folder)
- `.changeset/move-distribution-folder.md` (new; patch note, since `scripts/sync-version.js` is a release-area path)
- `scripts/sync-version.js` comment on line 622 (same file, same edit)

## Detailed Implementation Plan

1. Branch from `origin/main`; `git mv` each source so history follows.
2. Update each file under Files. After each, `git grep` the old path; zero hits are expected outside `docs/designs/`, `CHANGELOG.md` and `.agents/`/`.claude/context-engine` snapshots.
3. Run and show: `node --test tests/star-history.test.js tests/agensi-skill-listing.test.js tests/rule-packs.test.js tests/capability-wiring-ratchet.test.js tests/test-suite-parity.test.js tests/public-package-parity.test.js tests/docs-drift-check.test.js`; `node scripts/sync-version.js --check`; `node scripts/docs-drift-check.js`; the existence check and the write-mode no-diff check from Risks.
4. Compare `npm pack --dry-run --json` file counts on `origin/main` and on the branch; they must match. None of `packs/`, `distribution/`, `marketing/` or `.github/` is in `package.json` `files`, so the count is unchanged by construction; the comparison confirms it. `tests/no-real-estate-outbound.test.js` scans `src`, `scripts`, `public`, `docs`, `sales`, `skills`, `.agents/skills` and `assets` but not `marketing/`, so moved outbound listing copy leaves that scan; accepted, since `distribution/` was never scanned under that name either, and it is listed in the report. A design doc `docs/designs/2026-12-11-standards-presets.md` proposes a new pack in `distribution/rule-packs/`; if that work lands first, it moves with the folder.
5. Open PR A and PR B. PR B needs a GO-stamped design (`node scripts/design-review-gate.js stamp`). The ship gate squash-merges when checks are green with zero open review threads; the agent merges `needs-igor` PRs itself under the repository's rules.
6. Afterwards check live: `public/learn/rule-packs.html` link after the next deploy, and `thumbgate.ai/health`.

## Root entries that stay, and what would unlock each

| Entry | Pinned by | Change that would unlock it |
| --- | --- | --- |
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.mcp.json`, `.agents`, `.claude`, `.claude-plugin`, `.codex`, `.cursor`, `.cursor-plugin`, `.entire`, `.grok`, `.hermes`, `.opencode`, `.vscode`, `.well-known` | tools discover them at the root | none (tool conventions) |
| `Dockerfile`, `.dockerignore`, `railway.json`, `netlify.toml`, `vercel.json`, `sonar-project.properties`, `.gitguardian.yaml`, `.coderabbit.yaml`, `playwright.config.js`, `playwright.journeys.config.js`, `opencode.json`, `action.yml` | hosts read them at the root | none, or per-host config-path settings |
| `glama.json`, `smithery.yaml`, `mcpize.yaml`, `server.json` | registry listings, `package.json` `files`, contract tests | registry-side path settings |
| `DISCLOSURE`, `THIRD_PARTY_NOTICES.md`, `SKILL.md`, `SECURITY.md` | `package.json` `files`, `scripts/check-package-scan.js`, 22 tests, `scripts/build-claude-mcpb.js` | a `files` change plus test edits (release area) |
| `REVIEW.md`, `specs/`, `conformance/` | `config/ship-policy.json` | a ship-policy change (zero-threshold design) |
| `proofs/`, `verification/`, `.githooks` | `proofs.yml`, `.githooks/pre-commit` | workflow or hook edits |
| `deploy`, `workers`, `adapters`, `plugins`, `dist`, `bench`, `commands`, `openapi`, `rules` | workflows, `package.json` `files`, tests | workflow and `files` edits |
| `demo/`, `integrations/` | `demo/scale-the-vibe-demo.sh` computes the root as `..`; `integrations/` is unreferenced but unsafe under `scripts/` | script and test edits; a non-`scripts/` destination |
| `infra/` | Railway service root recorded in its README, set in the Railway dashboard | a Railway dashboard change in the same window |
| `gate-program.md`, `harnesses/`, `assets/` | read at runtime by `bin/cli.js`, `scripts/natural-language-harness.js`, `Dockerfile` and `src/api/server.js` | code and `Dockerfile` edits (release area) |
| `VERIFICATION_EVIDENCE.md` | 14 code references and a diverging copy in `docs/` | its own pass |
| `src`, `bin`, `scripts`, `public`, `tests`, `docs`, `config`, `hooks`, `skills`, `vendor`, `marketing`, `evals`, `.github`, `.changeset`, `.thumbgate` | the product itself | none |

<!-- design-review
verdict: GO
doc_sha256: f3e8489a268f82fe32ecef3205a364d181137341aad38ecd5f27bff9540633da
author_run: session_01XTbxEWGFpumcy22nUbPD6F
stamped_at: 2026-12-15T21:44:33Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-15-root-cleanup-round-2/comprehension.md
report_sha256 comprehension: 9b84557ac62fb7d6381fedf204ab9c9acb2c285392d557ee182d9611fefed480
review adversarial: docs/designs/reviews/2026-12-15-root-cleanup-round-2/adversarial.md
report_sha256 adversarial: 6a0ee5b6a171a8c0bc704ae757669a705d120d2cf4b8e79837b1e53bbfe25189
review readiness: docs/designs/reviews/2026-12-15-root-cleanup-round-2/readiness.md
report_sha256 readiness: a75b22ff6906611ee3a3d89ac4aa2b0d2d4658888e198f2258fece87648bbc98
-->
