# Root cleanup round 5: move the release- and policy-pinned root folders

Status: proposed, 2026-12-16. Follows `docs/designs/2026-12-15-root-cleanup-round-2.md` and PR #6492 (rounds 3 and 4, root from 81 to 72 entries).

## Problem

The owner looks at the repository root on GitHub and sees too many entries. After rounds 3 and 4 the root has 72 tracked entries. Four of the remaining folders are not read at the root by any outside tool. They stay only because the release path or the ship policy names their paths:

| Root entry | What pins it today |
| --- | --- |
| `specs/` (5 files) | `config/ship-policy.json` `evidence.contractPaths` (`specs/**`) |
| `conformance/` (1 file) | `config/ship-policy.json` (`conformance/**`), `package.json` `files`, `scripts/provider-attestation-conformance.js` |
| `openapi/` (1 file) | `Dockerfile` (`COPY openapi/`), `config/ship-policy.json` (`openapi/**`), `package.json` `files`, `bin/cli.js`, `src/api/server.js`, `scripts/build-claude-mcpb.js`, `scripts/deploy-scope.sh`, `scripts/prove-adapters.js` |
| `assets/` (1 file, `assets/static/leash-beta.html`) | `Dockerfile` (`COPY assets/`), `src/api/server.js` (`/leash-beta` route) |

`config/ship-policy.json` is a zero-threshold design-review path and `Dockerfile` is in the release area of `config/design-review-policy.json`, so this round needs a reviewed design.

A second problem: nothing at the root explains why the remaining entries are there, so even the deliberate ones read as clutter.

## Goals and non-goals

Goals:

- Move the four folders without changing any runtime behavior: the same HTTP routes answer, the same npm files ship, the same Docker image contents exist at new paths, the same ship-gate evidence classification applies at the new paths.
- Add `docs/REPOSITORY_LAYOUT.md`, a table of every remaining root entry and what reads it, linked from `README.md`, and make `tests/root-entries.test.js` fail when the page and the allow list disagree.

Non-goals:

- Moving entries that a tool, host or registry reads at the root (agent folders, `Dockerfile`, `server.json`, registry files, `REVIEW.md`, `SKILL.md`, `gate-program.md`, `action.yml`, `opencode.json` and the rest of `tests/root-entries.test.js` `ALLOWED`).
- Changing ship-policy behavior. The `evidence.mode` stays `observe`; only three path globs change.

## Plan

1. `specs/` moves into the existing `docs/specs/`. No file names collide (`docs/specs` holds `TEMPLATE.md` and three flat `.md` specs; `specs/` holds `README.md` and four numbered folders). `docs/specs/README.md` gets its relative links one level deeper and its stale `rules/` link pointed at `config/gates/`. `tests/spec-template.test.js` validates every top-level `.md` in `docs/specs` against the spec template, so the moved index `README.md` joins its `LEGACY_SPECS` exemption set with a comment.
2. `conformance/` moves to `config/conformance/`. `config/` is already a whole-folder entry in `package.json` `files`, so the explicit `conformance/provider-attestation/` entry is removed and the vectors still ship. The verifier's default path and its test follow.
3. `openapi/` moves to `config/openapi/`. The `Dockerfile` line `COPY openapi/ ./openapi/` is removed because `COPY config/ ./config/` already carries it. The `openapi/` `files` entry is removed for the same reason. Every reader (`bin/cli.js`, `src/api/server.js` `/openapi.json` and `/openapi.yaml`, `scripts/prove-adapters.js`, `tests/openapi-parity.test.js`) reads `config/openapi/openapi.yaml`. `scripts/build-claude-mcpb.js` drops `openapi` from `RUNTIME_COPY_PATHS` because `config` is already copied. `scripts/deploy-scope.sh` drops the `openapi/` alternative because `config/` already matches.
4. `assets/static/leash-beta.html` moves to `src/api/static/leash-beta.html`, next to the server that serves it. The `/leash-beta` route reads `path.resolve(__dirname, 'static/leash-beta.html')`. The `Dockerfile` line `COPY assets/ ./assets/` is removed because `COPY src/ ./src/` carries it. `src/` is a whole-folder npm entry, so a new negation `!src/api/static/` placed after `src/` keeps the page out of the npm package (it was never in it).
5. `config/ship-policy.json` `evidence.contractPaths` changes `openapi/**`, `specs/**` and `conformance/**` to `config/openapi/**`, `docs/specs/**` and `config/conformance/**`, so a PR that edits those files is still classified as a contract change.
6. `docs/REPOSITORY_LAYOUT.md` lists every `ALLOWED` entry in tables grouped by what reads it. `README.md` links it from the "More" list (the README stays under its 1,500-word ceiling by trimming two phrases). A new test in `tests/root-entries.test.js` parses the first table column and fails on any entry missing from the page or listed but not allowed.

Expected result: the root goes from 72 to 68 entries, and the npm package still has 853 files.

## Alternatives

- **Move `marketing/` into `docs/marketing/`.** Rejected after a trial: `docs/marketing/` is an internal-orchestration path that `tests/no-internal-orchestration-leaks.test.js` forbids tracking (it is gitignored for generated sales packs). `marketing/` holds public distribution files that thumbgate.ai links to, so it stays and is documented.
- **Put `openapi/` under `docs/`.** Rejected: the hosted API serves the file, and `docs/` is neither copied into the Docker image nor shipped in npm. `config/` is both.
- **Put the leash page under `public/`.** Rejected: everything in `public/` is served by path, which would add a second URL for the page. `src/api/static/` keeps the single `/leash-beta` route.
- **Keep the paths and add only the layout page.** Rejected: the owner asked for the root to reach its real floor; these four have no outside reader.
- **Delete `vercel.json` or `netlify.toml`.** Rejected: `vercel.json` turns Vercel's automatic git deploys off, and Netlify reads `netlify.toml` at the root for previews. Both are documented instead.

## Files

Every file this change edits, by path:

- `Dockerfile`
- `config/ship-policy.json`
- `package.json`
- `README.md`
- `bin/cli.js`
- `src/api/server.js`
- `scripts/build-claude-mcpb.js`
- `scripts/deploy-scope.sh`
- `scripts/prove-adapters.js`
- `scripts/provider-attestation-conformance.js`
- `scripts/rrsi-doctor.js` (guidance strings `specs/NNN...` become `docs/specs/NNN...`)
- `docs/REPOSITORY_LAYOUT.md` (new)
- `docs/specs/README.md` (moved from `specs/README.md`, links updated)
- `docs/specs/provider-execution-attestation-v1.md`
- `docs/agents/README.md`
- `docs/agents/agents-reference.md`
- `tests/root-entries.test.js`
- `tests/spec-template.test.js`
- `tests/provider-attestation-conformance.test.js`
- `tests/openapi-parity.test.js`
- `tests/deployment.test.js`
- `tests/api-server.test.js`
- `tests/no-real-estate-outbound.test.js`
- `.changeset/root-cleanup-round-5.md` (new)
- Renames with no content change: `specs/001-pretooluse-firewall/spec.md`, `specs/002-dream-mode-and-cuda-gates/spec.md`, `specs/004-infoq-interception-gap/README.md`, `specs/005-youtube-faceless/README.md` into `docs/specs/`; `conformance/provider-attestation/vectors.json` to `config/conformance/provider-attestation/vectors.json`; `openapi/openapi.yaml` to `config/openapi/openapi.yaml`; `assets/static/leash-beta.html` to `src/api/static/leash-beta.html`.

## Detailed Implementation Plan

1. `git mv` the folders as in the Plan. Remove the emptied `specs/`, `conformance/`, `openapi/` and `assets/`.
2. Edit each file in Files. In `package.json`, delete the `conformance/provider-attestation/` and `openapi/` entries, add `!docs/specs/README.md` next to the other negations and `!src/api/static/` directly after `src/` (npm applies a negation only after the entry it narrows).
3. In `tests/deployment.test.js`, the test "runtime Docker image copies the canonical OpenAPI spec" asserts `COPY config/ ./config/` and that `config/openapi/openapi.yaml` exists, instead of the removed `COPY openapi/` line.
4. Remove `assets`, `conformance`, `openapi` and `specs` from `ALLOWED` in `tests/root-entries.test.js`, and add the layout-page test.
5. Verify, and paste the output into the PR:
   - `node --test tests/root-entries.test.js tests/spec-template.test.js tests/provider-attestation-conformance.test.js tests/openapi-parity.test.js tests/ship-policy.test.js tests/no-real-estate-outbound.test.js tests/deployment.test.js tests/rrsi-doctor.test.js tests/doc-word-count.test.js`
   - `node --test --test-name-pattern="leash|openapi|OpenAPI" tests/api-server.test.js` (the `/leash-beta`, `/openapi.json` and `/openapi.yaml` routes)
   - `npm run docs:references`, `npm run docs:drift`, `node scripts/sync-version.js --check`
   - `npm pack --dry-run --json` entry count is 853 on both `origin/main` and the branch, with `config/openapi/openapi.yaml` and `config/conformance/provider-attestation/vectors.json` present and no `src/api/static/` or `docs/specs/README.md`.
   - Remove a row from `docs/REPOSITORY_LAYOUT.md` and confirm the new test fails naming it, then restore.
6. Ship through the normal PR with `Design-Doc: docs/designs/2026-12-16-root-cleanup-round-5.md` in the body.

## Risks

- **Docker image misses the spec or the leash page.** Both now ride inside folders the `Dockerfile` already copies (`config/`, `src/`). The deployment test checks the `config/` copy and the file's presence; the API route tests read the files from their new paths. After the next daily deploy, `curl -s https://thumbgate.ai/openapi.yaml | head -1` and `curl -sI https://thumbgate.ai/leash-beta` confirm it live.
- **Ship-gate evidence classification drifts.** The gate reads the policy from the base branch, so this PR itself is judged by the old globs; after merge, the new globs match the new paths. `tests/ship-policy.test.js` builds its own fixtures and passes unchanged.
- **External links to the old GitHub paths** (`blob/main/openapi/openapi.yaml`, `blob/main/specs/...`) break. No page on thumbgate.ai links them (checked with `git grep`); the public URL `thumbgate.ai/openapi.yaml` is unchanged.
- **The Claude desktop extension bundle loses the spec.** `scripts/build-claude-mcpb.js` copies `config`, which now contains `openapi/`, so the bundle keeps it.
