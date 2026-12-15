# Root cleanup, round 2: move test/doc-pinned entries, delete two unwired gate scripts

Date: 2026-12-15. Status: design for review.

## Problem

The repository root had 91 entries before round 1 and has 86 now. The owner called the root "in disarray" with "many garbage disorganized files". Round 1 (#6357, #6360, #6362, #6363, #6365) moved or removed what no workflow, policy or release file pinned. This round handles entries that are pinned only by tests, docs or a one-line path in a script, plus two gate scripts that nothing calls.

Evidence that the two scripts are unwired: a `git grep` for `cloud-egress-confirm` and `post-action-verification-window` outside `docs/designs/` matches only `scripts/gates/cloud-egress-confirm.js` itself. They are 130 and 362 lines and are listed in `docs/designs/tech-debt-audit-20261113.md` as an open "wire or delete" decision. Deleting gate logic is gate-area work (20+ lines), so it needs this design.

## Plan

Seven moves and two deletions. After each move, every reference is updated in the same PR and the tests that name the old path are run.

| From | To | Why it is safe to move |
| --- | --- | --- |
| `CODE_OF_CONDUCT.md` | `.github/CODE_OF_CONDUCT.md` | GitHub recognises `.github/`; referenced only by `CONTRIBUTING.md` and `tests/star-history.test.js` |
| `demo/` | `scripts/demo/` | two files; referenced only by `tests/scale-the-vibe-demo.test.js`; `scripts/demo/` already exists |
| `packs/` | `marketing/packs/` | eight files; referenced only by prose in `docs/research/agentic-asset-factory.md` |
| `infra/cloud-browser/` | `deploy/cloud-browser/` | zero references in code, tests, workflows or docs |
| `integrations/` | `scripts/integrations/` | Python helpers, zero references; `scripts/` ships through an explicit per-file list in `package.json`, so no new files reach the npm package |
| `distribution/` | `marketing/distribution/` | `scripts/sync-version.js` (two path strings), two tests, one public page link |
| `.sonar-hotspot-reviews.json` | `.github/sonar-hotspot-reviews.json` | one path string in `scripts/sonar-review-hotspots.js` |

Deletions: `scripts/gates/cloud-egress-confirm.js` and `scripts/post-action-verification-window.js`.

Result: the root goes from 86 to 79 entries. The entries that stay, with what pins each, are listed at the end so the next round knows which workflow or policy change would unlock them.

Ship as two PRs: (A) moves that touch no protected path; (B) the gate-script deletion plus the `distribution/` move, because `scripts/sync-version.js` is a release-area file. This document is linked from PR B and also covers PR A.

## Alternatives

1. Delete `packs/`, `infra/cloud-browser/` and `integrations/` outright. Rejected: they are unreferenced, not proven dead, and hold distinct work (asset packs, a cloud-browser image, Slack and PAX helpers). A move is reversible with one `git mv`.
2. Wire the two gate scripts instead of deleting them. Rejected for now: wiring changes live gate behaviour and needs its own design; the Nov 13 audit left it unresolved for a month. Deleting is reversible from git history.
3. Move `assets/static/leash-beta.html` as well. Rejected: `Dockerfile` copies `assets/` and `src/api/server.js` reads it; a wrong move breaks the production page for no visible gain.
4. Move `SECURITY.md` into `.github/`. Rejected: `scripts/build-claude-mcpb.js` copies it by root-relative path into the plugin bundle.
5. Do nothing more. Rejected: the complaint is about the visible root.

## Files

Moved (content unchanged): `CODE_OF_CONDUCT.md`, `demo/README.md`, `demo/scale-the-vibe-demo.sh`, everything under `packs/`, everything under `infra/cloud-browser/`, everything under `integrations/`, everything under `distribution/`, `.sonar-hotspot-reviews.json`.

Deleted: `scripts/gates/cloud-egress-confirm.js`, `scripts/post-action-verification-window.js`.

Edited (exact paths):
- `CONTRIBUTING.md` (link to the moved code of conduct)
- `tests/star-history.test.js` (path to the code of conduct)
- `tests/scale-the-vibe-demo.test.js` (demo path)
- `docs/research/agentic-asset-factory.md` (packs path)
- `scripts/sonar-review-hotspots.js` (allowlist path)
- `scripts/sync-version.js` (two `distribution/agensi/...` path strings; release area, protected)
- `tests/agensi-skill-listing.test.js` (path segments)
- `tests/rule-packs.test.js` (path segments and one comment)
- `public/learn/rule-packs.html` (links to the moved folder)

## Detailed Implementation Plan

1. Branch from `origin/main`. Use `git mv` for each source so history follows.
2. Update the references listed under Files. After each edit, `git grep` the old path again and confirm zero hits outside `docs/designs/`, `CHANGELOG.md` and history.
3. Delete the two gate scripts and confirm a `git grep` for their names returns only design docs.
4. Run and show output for: `node --test tests/star-history.test.js tests/scale-the-vibe-demo.test.js tests/agensi-skill-listing.test.js tests/rule-packs.test.js tests/capability-wiring-ratchet.test.js tests/test-suite-parity.test.js tests/public-package-parity.test.js tests/docs-drift-check.test.js`, then `node scripts/sync-version.js --check` and `node scripts/docs-drift-check.js`.
5. Compare the `npm pack --dry-run --json` file count against `origin/main`; it must not grow (the package-boundary ceiling is already exceeded on `main`, so no new file may ship).
6. Open PR A (moves without protected paths) and PR B (deletions and `distribution/`), let the ship gate run, merge when green with zero open threads.
7. Rollback: `git revert` the merge commit. All moves are renames, so the revert is clean.

## Entries that stay at the root, and what pins them

- Tool-discovery files and folders: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.mcp.json`, `.agents`, `.claude`, `.claude-plugin`, `.codex`, `.cursor`, `.cursor-plugin`, `.entire`, `.grok`, `.hermes`, `.opencode`, `.vscode`, `.well-known`.
- Platform config the host reads from the root: `Dockerfile`, `.dockerignore`, `railway.json`, `netlify.toml`, `vercel.json`, `sonar-project.properties`, `.gitguardian.yaml`, `.coderabbit.yaml`, `playwright.config.js`, `playwright.journeys.config.js`, `opencode.json`, `action.yml`.
- Registry listings: `glama.json`, `smithery.yaml`, `mcpize.yaml`, `server.json`.
- Package-pinned files: `DISCLOSURE` (required by `scripts/check-package-scan.js`), `THIRD_PARTY_NOTICES.md` (`package.json` files and legal-page tests), `SKILL.md` (22 tests), `README.md`, `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md` (bundled by `scripts/build-claude-mcpb.js`).
- Policy-pinned: `REVIEW.md` (`config/ship-policy.json`), `specs/` and `conformance/` (ship-policy), `proofs/` (`proofs.yml`), `verification/` (`.githooks/pre-commit`), `.github`, `.githooks`, `.changeset`.
- Workflow-pinned folders: `deploy`, `workers`, `adapters`, `plugins`, `dist`, `bench`, `commands`, `openapi`, `rules`.
- Runtime-read paths: `gate-program.md` (read from the user's working directory), `harnesses/` (read by `scripts/natural-language-harness.js`), `assets/` (`Dockerfile` and `src/api/server.js`), `src`, `bin`, `scripts`, `public`, `tests`, `docs`, `config`, `hooks`, `skills`, `vendor`.
- `VERIFICATION_EVIDENCE.md`: 14 code references and a diverging copy in `docs/`; needs its own pass.
