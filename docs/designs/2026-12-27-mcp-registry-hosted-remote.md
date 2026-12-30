# Publish the MCP Registry listing from the hosted remote

*   **Author:** Grok Bot / Antigravity (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-30 (revised from 2026-12-27 after Comprehension and Adversarial Goldfish reviews)
*   **Brief:** [concepts_brief.md](reviews/2026-12-27-mcp-registry-hosted-remote/concepts_brief.md)

## Problem

The official MCP Registry at `https://registry.modelcontextprotocol.io` lists `io.github.IgorGanapolsky/thumbgate` at `1.93.0`.

`.github/workflows/mcp-registry-publish.yml` currently starts only after a successful run of **Publish to NPM** and checks `https://registry.npmjs.org`. npm publishing is dropped (frozen at `1.93.0`), and the MCP Registry rejects npm package versions absent from npmjs.org, so `server.json` cannot publish newer versions while it lists an npm package.

Additionally, `server.json` previously carried the local-CLI description (`"Claude Code, Grok Build, Gemini CLI and Codex CLI shell gates tested. Trust Codex hooks once."`), which would misrepresent a hosted remote-only listing (`https://thumbgate.ai/mcp`) as local shell-hook enforcement.

## Plan

### Manifest (`server.json` & `config/product-facts.json`)

Replace the npm package entry in `server.json` with a hosted remote-only listing:

- Omit the `packages` key entirely (`server.packages === undefined`).
- Keep `name` (`io.github.IgorGanapolsky/thumbgate`), `title` (`ThumbGate`), `websiteUrl` (`https://thumbgate.ai`), `repository`, and `version` (strict `x.y.z`, kept equal to `package.json` by `scripts/sync-version.js`).
- Declare exactly one remote:
  ```json
  "remotes": [
    { "type": "streamable-http", "url": "https://thumbgate.ai/mcp" }
  ]
  ```
- Add `hostedMcpDescription` (`<= 100` chars) in `config/product-facts.json` and bind `server.json` `description` to it in `tests/product-facts.test.js`:
  `"Hosted ThumbGate MCP connector for feedback capture and lesson recall. Advisory; no local hooks."` (96 chars).
  This enforces the hosted-remote honesty invariant: `https://thumbgate.ai/mcp` stores feedback and returns lessons; it is not local PreToolUse shell-hook enforcement.

### Triggers, Concurrency, and Split Permissions

`.github/workflows/mcp-registry-publish.yml` uses:

- **Top-level `permissions: {}`** (least privilege) and **`concurrency: { group: mcp-registry-publish, cancel-in-progress: false }`** so overlapping runs never race immutable registry publishes.
- **Triggers:**
  1. `workflow_run` after **Deploy to Railway** (`.github/workflows/deploy-railway.yml`) completes — aligned directly with the workflow that deploys `https://thumbgate.ai` (daily `07:17 UTC` or urgent dispatch), avoiding the per-release failures and 6-minute cron collision that following `Publish GitHub tarball` (`07:23 UTC`) would cause.
  2. `workflow_dispatch` on `refs/heads/main`.
- **Job guard (`ready` job, `permissions: { contents: read }`):**
  - Requires `github.repository == 'IgorGanapolsky/ThumbGate'`.
  - For `workflow_dispatch`, requires `github.ref == 'refs/heads/main'`.
  - For `workflow_run`, requires `conclusion == 'success'`, `head_repository.full_name == 'IgorGanapolsky/ThumbGate'`, `head_branch == 'main'`, `path == '.github/workflows/deploy-railway.yml'`, and an explicit event allowlist (`event == 'push' || event == 'schedule' || event == 'workflow_dispatch'`).
  - Checks out `workflow_run.head_sha` (or `github.sha` on dispatch) with commit-pinned `actions/checkout`, `fetch-depth: 0`, `persist-credentials: false`, and commit-pinned `actions/setup-node` (Node 24).
- **Publish job (`publish`, `needs: ready`, `if: needs.ready.outputs.skip == 'false'`, `permissions: { contents: read, id-token: write }`):**
  - Runs only when readiness passes and `skip == 'false'`, keeping OIDC token minting off read-only and skip runs.
  - Downloads `mcp-publisher` `v1.7.9` (which fixes the OIDC audience to `https://registry.modelcontextprotocol.io`) into `"$RUNNER_TEMP/mcp-publisher_linux_amd64.tar.gz"` with `set -euo pipefail` and `curl -fsSL --proto '=https' --tlsv1.2 --max-time 60`, verifies its pinned SHA-256 (`ab128162b0616090b47cf245afe0a23f3ef08936fdce19074f5ba0a4469281ac`) with `sha256sum -c -`, and extracts only `mcp-publisher` into `"$RUNNER_TEMP/mcp-publisher-bin"` (never `$GITHUB_WORKSPACE`).
  - Runs `validate`, `login github-oidc`, `publish`, and post-publish `readback`.

### Readiness, SemVer 2.0.0, Manifest Normalization, and Read-Back (`scripts/mcp-registry-publish-guard.js`)

All readiness, version-ordering, normalization, and read-back logic lives in `scripts/mcp-registry-publish-guard.js` (Node builtins only) with unit tests in `tests/mcp-registry-publish-guard.test.js`:

- **Manifest & release invariants:** `server.json` `version` matches `/^\d+\.\d+\.\d+$/` and equals `package.json` `version`; `server.packages === undefined`; `server.remotes.length === 1` with `streamable-http` and `https://thumbgate.ai/mcp`; GitHub release `v<version>` exists and is neither draft nor prerelease (created by the release workflow / `publish-ide-marketplace.yml` release step).
- **Hosted server & commit binding (bounded retries: 3x10s, 15s timeout per fetch):**
  - `GET https://thumbgate.ai/health` must return matching `version` and non-empty `buildSha`. `buildSha` must match `HEAD` prefix, or be an ancestor of `HEAD` (`git merge-base --is-ancestor`) whose committed `server.json` matches `HEAD`'s `server.json` (preventing stale-commit or unshipped-manifest publishes).
  - `POST https://thumbgate.ai/mcp` (`initialize`, no auth) inspects `Content-Type` (`text/event-stream` parses SSE `data:` payloads skipping keepalives; JSON parses directly) and requires `result.serverInfo.name === 'thumbgate'` and `serverInfo.version === version`.
- **Exact-version & latest-version registry checks (`/v0.1/servers/<encoded-name>/...`):**
  - First query `/versions/<encoded-version>` (accepting `200` or `404`; other statuses fail closed):
    - `200`: verify exact name/version, active status (`_meta["io.modelcontextprotocol.registry/official"].status === 'active'`), and normalized manifest equality. Identical active record -> `skip=true`; different manifest or `deprecated`/`deleted` status -> fail closed.
    - `404`: query `/versions/latest` (`200` required), validate exact name and strict SemVer 2.0.0 (`parseSemver`), and compare with deterministic SemVer 2.0.0 ordering (`compareSemver` — `1.10.0 > 1.9.0`, `1.10.0 > 1.10.0-rc.1`, rejects `v`-prefix and leading zeros; never `localeCompare`). Listed newer -> `skip=true`; listed older -> `skip=false`.
- **Normalized manifest comparison (`normalizeManifest`):** Recursively sorts object keys, strips `_meta` and `$schema` at every nesting level, deletes absent/empty `remotes[].headers`, coerces omitted `packages`/`remotes` to `[]`, and compares `name`, `version`, `title`, `description`, `websiteUrl`, `repository`, `remotes`, `packages`, and any non-empty publisher-controlled fields.
- **Post-publish read-back (`readback`):** Polls both `/versions/<encoded-version>` and `/versions/latest` up to 6 attempts (10s delay, 15s fetch timeout) until both return HTTP 200, `manifestsMatch(listed, server)` holds, and official `_meta` reports `status === 'active'` and `isLatest === true`.

### Downstream Contracts and Docs

- `scripts/prove-glama-mcp-start.js`, `tests/glama-mcp-start-contract.test.js`, and `tests/prove-glama-mcp-start.test.js`: enforce remote-only `server.json` (`packages === undefined`, single `streamable-http` remote, no retired names or local-hook claims), assert the full `ready` job `if:` guard conjunctions and SHA-256 verification, and keep `smithery.yaml`'s stdio `npx -y thumbgate serve` contract intact.
- `tests/product-facts.test.js`: enforces `server.json` `description === config/product-facts.json#hostedMcpDescription` (`<= 100` chars, no local shell-gate/hook claims).
- `docs/ops/listings.md`: aligns top summary and MCP Registry table row to describe the hosted-remote publish after `Deploy to Railway` and notes that `mcpRegistry` will be removed from `FROZEN_SURFACES` in `scripts/docs-drift-check.js` once the first remote publish succeeds live.
- `.changeset/mcp-registry-hosted-remote.md`: patch changeset for release-relevant manifest/workflow updates.

## Alternatives

- Keep the npm package in `server.json` and wait for npm. Rejected because npm publishing is dropped at `1.93.0` and the registry rejects unpublished npm versions.
- Trigger on **Publish GitHub tarball**. Rejected after adversarial review: tarball push runs fire before Railway deploys `thumbgate.ai`, and its `07:23 UTC` cron collides with Railway's `07:17 UTC` build/cutover window.
- Publish the `.mcpb` bundle from GitHub releases. Rejected because the registry requires SHA-256 matching on every uploaded bundle and the hosted remote listing needs zero local binary install.
- Migrate namespace to `ai.thumbgate/thumbgate` (domain-verified). Rejected for now because changing the server name breaks existing registry consumers subscribed to `io.github.IgorGanapolsky/thumbgate`.

## Files

- `.github/workflows/mcp-registry-publish.yml`
- `scripts/mcp-registry-publish-guard.js`
- `tests/mcp-registry-publish-guard.test.js`
- `config/product-facts.json`
- `server.json`
- `package.json`
- `scripts/prove-glama-mcp-start.js`
- `tests/glama-mcp-start-contract.test.js`
- `tests/product-facts.test.js`
- `tests/prove-glama-mcp-start.test.js`
- `docs/ops/listings.md`
- `.changeset/mcp-registry-hosted-remote.md`
- `docs/designs/2026-12-27-mcp-registry-hosted-remote.md`
- `docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/concepts_brief.md`
- `docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/comprehension.md`
- `docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/adversarial.md`
- `docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/readiness.md`

## Detailed Implementation Plan

1. Add `hostedMcpDescription` in `config/product-facts.json` and update `server.json` to remote-only (`https://thumbgate.ai/mcp`, no `packages`, honest hosted description).
2. Implement `scripts/mcp-registry-publish-guard.js` (strict SemVer 2.0.0, manifest normalization, `buildSha`/release readiness, exact+latest lookup, retried `active`+`isLatest` read-back) and unit tests in `tests/mcp-registry-publish-guard.test.js`.
3. Update `.github/workflows/mcp-registry-publish.yml` to follow `Deploy to Railway`, split `ready` and `publish` jobs with `permissions: {}` at top level, add `concurrency`, and SHA-256-verify `mcp-publisher` `v1.7.9` into `$RUNNER_TEMP`.
4. Update `scripts/prove-glama-mcp-start.js`, `tests/glama-mcp-start-contract.test.js`, `tests/product-facts.test.js`, `package.json`, and `docs/ops/listings.md`.
5. Complete Comprehension, Adversarial, and Readiness Goldfish reviews, stamp the design doc (`GO`), and verify all tests + `design-review-gate.js check` + `pr-size-check.js`.

## Accepted trade-offs

- **Namespace vs. domain ownership:** Retaining `io.github.IgorGanapolsky/thumbgate` authenticates via GitHub OIDC (repo ownership) rather than `thumbgate.ai` domain DNS/HTTP verification, keeping backwards compatibility for existing MCP Registry consumers.
- **Directory stdio fallback:** Directories that only inspect `server.json` `packages` will see the hosted remote; stdio discovery remains documented in `smithery.yaml` and `README.md`.
- **Drift-check unfreeze timing:** `mcpRegistry` stays in `FROZEN_SURFACES` in `scripts/docs-drift-check.js` until the first post-merge hosted-remote publish updates the live registry above `1.93.0`, preventing false daily drift alerts during cutover.

<!-- design-review
verdict: GO
doc_sha256: cf8714521401f7d8c21b778afe83052fe0d9452b6cfcd81959afcde51fca7d8c
author_run: d7588621-19dc-43cd-9376-c86998995bb5
stamped_at: 2026-12-30T18:35:28Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/comprehension.md
report_sha256 comprehension: c46b23721f5dbeaf46af81f09525713281ac17a1508b4c52eb51e05933ed1715
review adversarial: docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/adversarial.md
report_sha256 adversarial: 936c07746239f96f18ff78b3e7004526d7551275ddcb1eb8017b07ef25331522
review readiness: docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/readiness.md
report_sha256 readiness: 3230d1c762ccec5b974e550c3f8abb6bd995bb0ab71aaf2f9e5515dff3f956c3
-->
