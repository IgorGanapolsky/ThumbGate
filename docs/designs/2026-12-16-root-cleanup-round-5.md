# Root cleanup round 5: move the release- and policy-pinned root folders

Status: proposed, 2026-12-16. Follows `docs/designs/2026-12-15-root-cleanup-round-2.md` and PR #6492 (rounds 3 and 4, root from 81 to 73 entries; `integrations/` stays at the root after an Entire finding).

## Problem

The repository root on GitHub shows 73 tracked entries after rounds 3 and 4, and nothing explains why the remaining ones are there, so even deliberate entries read as clutter. Three root folders have no outside reader. They stay only because the release path or the ship policy names their paths:

| Root entry | What pins it today |
| --- | --- |
| `specs/` (5 files) | `config/ship-policy.json` `evidence.contractPaths` glob `specs/**` |
| `openapi/` (1 file) | `Dockerfile` (`COPY openapi/ ./openapi/`), `config/ship-policy.json` `evidence.contractPaths` glob `openapi/**`, `package.json` `files` entry `openapi/`, and readers in `bin/cli.js`, `src/api/server.js`, `scripts/build-claude-mcpb.js`, `scripts/deploy-scope.sh`, `scripts/prove-adapters.js` |
| `assets/` (1 file, `assets/static/leash-beta.html`) | `Dockerfile` (`COPY assets/ ./assets/`) and the `/leash-beta` route in `src/api/server.js` |

`evidence.contractPaths` is the only ship-policy key that names these folders. A PR touching a contract path is labeled a contract change in the ship-gate comment; with `evidence.mode` set to `observe` (today's value) that label is informational and holds nothing, and only `enforce` would hold a contract change that lacks integration-test evidence (`scripts/ship-policy.js` `evidenceFor`).

Any edit to `config/ship-policy.json`, however small, needs a reviewed design (it is a zero-threshold path in `config/design-review-policy.json`), and `Dockerfile` is in that policy's release area, so this round needs this document.

Other root entries were considered and stay: everything an outside tool, host or registry reads at the root (agent folders, `Dockerfile`, registry files, `REVIEW.md`, `SKILL.md`, `gate-program.md`, `action.yml`, `opencode.json`, the full list in `tests/root-entries.test.js` `ALLOWED`), plus `conformance/`, `marketing/`, `vercel.json` and `netlify.toml` for the reasons under Alternatives.

## Goals and non-goals

Goals:

- Move the three folders so the same HTTP routes answer with the same bodies, the npm package keeps the same set of 853 files (one path changes, `openapi/openapi.yaml` to `config/openapi/openapi.yaml`; the only content edits are the ones listed under Files), and the Docker image holds the same files at the new paths.
- Add `docs/REPOSITORY_LAYOUT.md`: tables of every remaining root entry and what reads it, linked from `README.md`, with a test that fails when the page and the allow list disagree.

Non-goals:

- Moving entries an outside tool, host or registry reads at the root.
- Changing ship-policy behavior. `evidence.mode` stays `observe`; the two path globs become three to follow the files.
- Keeping deep file paths inside the published npm package stable (see Risks).

## Plan

1. **`specs/` into `docs/specs/`.** No names collide: `docs/specs/` holds `TEMPLATE.md` and three flat specs; `specs/` holds `README.md` and four numbered folders (`001-...`, `002-...`, `004-...`, `005-...`). `docs/specs/README.md` gets its relative links one level deeper, its dead `rules/` link pointed at `config/gates/` and its OpenAPI link pointed at `config/openapi/`. `tests/spec-template.test.js` checks every top-level `.md` in `docs/specs/` against the five-heading template, so the moved index `README.md` joins that test's `LEGACY_SPECS` exemption set with a comment. The numbered specs sit in subfolders, which that test does not read, so they are checked against nothing, as before.
2. **`openapi/` into `config/openapi/`.** The `Dockerfile` drops `COPY openapi/ ./openapi/` because `COPY config/ ./config/` carries the file. `package.json` `files` drops `openapi/` because the existing whole-folder `config/` entry ships it. Every reader moves to `config/openapi/openapi.yaml`: `bin/cli.js` (the ChatGPT setup hint), `src/api/server.js` (`/openapi.json`, `/openapi.yaml`), `scripts/prove-adapters.js`, `tests/openapi-parity.test.js`. `scripts/build-claude-mcpb.js` drops `openapi` from `RUNTIME_COPY_PATHS` because it already copies `config`. `scripts/deploy-scope.sh` drops `openapi/` from `DEPLOYABLE_PATTERN` (the regex that decides whether a change needs a deploy) because `config/` already matches.
3. **`assets/static/leash-beta.html` into `src/static/leash-beta.html`.** The `/leash-beta` route in `src/api/server.js` will read `path.resolve(__dirname, '../static/leash-beta.html')`, replacing its read of `assets/static/leash-beta.html`. The `Dockerfile` drops `COPY assets/ ./assets/` because `COPY src/ ./src/` carries it. `src/static/` sits outside the `src/api/**` contract glob, so a copy edit to the page is not labeled a contract change. `src/` is a whole-folder npm entry, so `!src/static/` goes directly after `src/` in `files` and the page stays out of the npm package, as it was. A new assertion in `tests/package-boundary.test.js` locks this (see step 5).
4. **Ship-policy globs follow the files.** `evidence.contractPaths` changes `openapi/**` to `config/openapi/**`, and `specs/**` to `docs/specs/README.md` plus `docs/specs/0*/**`. The narrow pair matches exactly the five moved files, so `TEMPLATE.md` and the three older flat specs in `docs/specs/` do not become contract paths. (The policy's glob matcher supports `*`, `**` and `?`, not character classes.)
5. **npm `files` negation for the moved index.** npm adds the `README.md` of every folder it ships a file from. `package.json` `files` lists the single file `docs/specs/provider-execution-attestation-v1.md` (not the folder, so the numbered `docs/specs/0*/` folders stay out), which makes npm add `docs/specs/README.md` too, for 854 files. `!docs/specs/README.md` keeps it out; `npm pack --dry-run` confirms 853. A new test in `tests/package-boundary.test.js` asserts that the package has `config/openapi/openapi.yaml` and has no `openapi/openapi.yaml`, no `docs/specs/README.md` and nothing under `src/static/`, so the exclusions cannot regress silently (the file-count test only checks an upper bound).
6. **Layout page.** `docs/REPOSITORY_LAYOUT.md` groups the allowed entries into five tables (agents and editors; git, CI and bots; hosting; package, legal and registries; source folders, which holds `conformance`, `integrations` and `marketing` with their reasons). Each row's first cell holds one or more backticked entry names exactly as they appear in `ALLOWED` (no trailing slash), and its reason restates that entry's `ALLOWED` value. A new test in `tests/root-entries.test.js` collects the backticked names from the first cell of every table row and fails on any allowed entry the page misses or any listed name that is not allowed. `README.md` links the page from its "More" list; to stay under the 1,500-word ceiling that `tests/doc-word-count.test.js` enforces, the same list shortens "the ready-for-agent intake template" to "the agent intake template" and "Do **not** use `npm start` for MCP; it starts the HTTP API." to "`npm start` starts the HTTP API, not MCP."

Expected result: the root goes from 73 to 70 entries; `npm pack` stays at 853 files.

## Alternatives

- **Also move `conformance/` to `config/conformance/`.** Rejected in review (`docs/designs/reviews/2026-12-16-root-cleanup-round-5/adversarial.md`): `docs/specs/provider-execution-attestation-v1.md` lists the vectors' raw GitHub URL under "Permanent public links" for outside providers, and a raw URL cannot redirect. `conformance/` stays and the layout page says why.
- **Make `adapters/chatgpt/openapi.yaml` the only OpenAPI copy and delete `openapi/`.** Deferred: the two copies are parity-tested and the server and CLI already fall back to the adapter copy, so this would remove the folder too, but it changes which file is canonical for the GPT Actions import. That is a product decision for its own change; this round only moves the file.
- **Move `marketing/` into `docs/marketing/`.** Rejected after a trial: `tests/no-internal-orchestration-leaks.test.js` forbids tracked files in `docs/marketing/` (gitignored for generated sales packs), and `marketing/` holds public distribution files that thumbgate.ai links to.
- **Put `openapi/` under `docs/`.** Rejected: the hosted API serves the file, and `docs/` is neither copied into the Docker image nor shipped whole in npm. `config/` is both.
- **Put the leash page under `public/` or `src/api/static/`.** Rejected: `public/` serves every file by path, which adds a second URL for the page; `src/api/**` is a contract glob, which would label copy edits as contract changes.
- **Keep the paths and add only the layout page.** Rejected: these three folders have no outside reader, so keeping them leaves the root larger than its outside readers require, for no technical reason.
- **Delete `vercel.json` or `netlify.toml`.** Rejected: `vercel.json` turns Vercel's automatic git deploys off, and Netlify reads `netlify.toml` at the root for pull-request previews.

## Files

Protected files this change edits: `Dockerfile`, `config/ship-policy.json`.

Every other edited file, with its change:

- `package.json`: drop `openapi/` from `files`; add `!docs/specs/README.md` and `!src/static/` (after `src/`).
- `tests/package-boundary.test.js`: new test locking the packed paths (step 5).
- `README.md`: link the layout page; the two shortened phrases above.
- `bin/cli.js`, `src/api/server.js`, `scripts/prove-adapters.js`: read `config/openapi/openapi.yaml`; `src/api/server.js` also reads `../static/leash-beta.html`.
- `scripts/build-claude-mcpb.js`: drop `openapi` from `RUNTIME_COPY_PATHS`.
- `scripts/deploy-scope.sh`: drop `openapi/` from `DEPLOYABLE_PATTERN`.
- `scripts/rrsi-doctor.js`: two guidance strings say `docs/specs/NNN...` instead of `specs/NNN...` (visible in that doctor's output).
- `docs/REPOSITORY_LAYOUT.md` (new).
- `docs/specs/README.md` (moved from `specs/README.md`; links one level deeper, `rules/` link to `config/gates/`, OpenAPI link to `config/openapi/`).
- `docs/agents/README.md`, `docs/agents/agents-reference.md`: links to the moved specs and OpenAPI folder.
- `tests/root-entries.test.js`: drop `assets`, `openapi`, `specs` from `ALLOWED`; add the layout-page test.
- `tests/spec-template.test.js`: exempt the moved index.
- `tests/openapi-parity.test.js`, `tests/api-server.test.js`, `tests/deployment.test.js`: new paths; the Docker test asserts `COPY config/ ./config/` and that `config/openapi/openapi.yaml` exists.
- `tests/no-real-estate-outbound.test.js` (the outbound content scan): its scan list drops the removed `assets` folder; `src` stays in the list, so the moved page is still scanned. Its allow list gains this design doc and its readiness report, because both name that test file, as the round 2 doc does.
- `.changeset/root-cleanup-round-5.md` (new, `thumbgate: patch`): names the `openapi/openapi.yaml` to `config/openapi/openapi.yaml` package-path move.
- Renames with no content change: the four numbered `specs/` folders into `docs/specs/`; `openapi/openapi.yaml` to `config/openapi/openapi.yaml`; `assets/static/leash-beta.html` to `src/static/leash-beta.html`.

## Detailed Implementation Plan

1. `git mv` the folders as in the Plan; remove the emptied `specs/`, `openapi/` and `assets/`.
2. Make each edit listed in Files.
3. Verify and paste the output into the PR:
   - `node --test tests/root-entries.test.js tests/spec-template.test.js tests/provider-attestation-conformance.test.js tests/openapi-parity.test.js tests/ship-policy.test.js tests/doc-word-count.test.js tests/deployment.test.js tests/rrsi-regularizer.test.js tests/package-boundary.test.js tests/no-real-estate-outbound.test.js` (the regularizer test covers `scripts/rrsi-doctor.js`). Expect every test to pass.
   - `node --test --test-name-pattern="leash|openapi|OpenAPI" tests/api-server.test.js` for `/leash-beta`, `/openapi.json` and `/openapi.yaml`.
   - `npm run docs:references`, `npm run docs:drift`, `node scripts/sync-version.js --check`: each exits 0 with no drift reported.
   - `npm pack --dry-run --json`: 853 entries, `config/openapi/openapi.yaml` present, no `openapi/openapi.yaml`, no `docs/specs/README.md`, no `src/static/`.
   - Delete one row from `docs/REPOSITORY_LAYOUT.md`, confirm the new test fails naming that entry, restore.
4. Open the PR with `Design-Doc: docs/designs/2026-12-16-root-cleanup-round-5.md` in the body.
5. After the daily Railway deploy (`.github/workflows/deploy-railway.yml`, 07:17 UTC) ships the merge, the agent that merged checks `curl -s https://thumbgate.ai/openapi.yaml | head -1` (expect `openapi: 3.` followed by the minor version) and `curl -sI https://thumbgate.ai/leash-beta` (expect a 200 status and `content-type: text/html`). The OpenAPI route falls back to `adapters/chatgpt/openapi.yaml`, so that curl proves the route works, not that the moved file is present; `tests/deployment.test.js` proves the file.

Rollback: the fast fix for a broken route is a forward change to its reader in `src/api/server.js` or `bin/cli.js`, which are not protected paths (and the OpenAPI route already falls back to the adapter copy). A full `git revert` of the merge touches `config/ship-policy.json` and `Dockerfile`, so it goes through `/design-review` like any other change to them. A release published in between keeps `config/openapi/openapi.yaml` in that version's tarball.

## Risks

- **Deep paths inside the npm package change.** `package.json` has no `exports` map, so a consumer could have read `thumbgate/openapi/openapi.yaml`; after this change the file is at `thumbgate/config/openapi/openapi.yaml`. The file count and the file's contents are the same. No code in this repository reads the old package path and no file a consumer `require`s moves, so the changeset stays `patch`; it names the move so release notes show it. The public URL `https://thumbgate.ai/openapi.yaml` is unchanged.
- **Docker image misses a file.** Both moved runtime files ride in folders the `Dockerfile` already copies (`config/`, `src/`). The deployment test checks the `config/` copy and the spec file's presence; it is the only test that proves the OpenAPI file's new path, because the route tests also pass through the fallback. The leash route test reads the page from its new path. The server falls back to `adapters/chatgpt/openapi.yaml` if the `config/` copy were missing, and the two copies are parity-tested, so a missing file would still serve the same contract.
- **The desktop extension bundle and review zip gain the leash page.** `scripts/build-claude-mcpb.js` copies all of `src` (`RUNTIME_COPY_PATHS` and `REVIEW_PACKET_COPY_PATHS`), so both now contain `src/static/leash-beta.html` (about 10 KB of HTML that no extension code reads). Accepted.
- **Ship-gate labels.** The gate reads the policy from the base branch, so this PR is judged by the old globs; after merge the new globs cover the moved files. `tests/ship-policy.test.js` builds its own fixtures and passes unchanged. Leash-page edits now match `codePaths` `src/**`, so the gate warns when such an edit has no test change (a warning, not a hold).
- **Links to old GitHub paths** (`blob/main/openapi/...`, `blob/main/specs/...`). `git grep` over `public/` (the thumbgate.ai source) and `docs/` finds none.

<!-- design-review
verdict: GO
doc_sha256: b9b7f64c0af2559778de7dbba4ed7c72dbb538c45c6e8ecdb7bf960cf560361d
author_run: session_01XTbxEWGFpumcy22nUbPD6F
stamped_at: 2026-12-16T16:10:10Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-root-cleanup-round-5/comprehension.md
report_sha256 comprehension: c47d7ec8a1d0bdc0fb2616cab19d83980e969e3d38646ebe423d68e3432d154d
review adversarial: docs/designs/reviews/2026-12-16-root-cleanup-round-5/adversarial.md
report_sha256 adversarial: c111cadac68b417036052a86c83d6aee600a9f23b6af8fa376722cd0a3b07098
review readiness: docs/designs/reviews/2026-12-16-root-cleanup-round-5/readiness.md
report_sha256 readiness: 0a6d02548a5f54388717913815c0b372f2b2a93edcf8f86abd2428e44f314e2f
-->
