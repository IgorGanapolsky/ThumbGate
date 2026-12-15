---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-npm-staged-release.md
doc_sha256: 933fa96cb03f322383a59e52004ba26828e7118cf82373f340278b8784455763
reviewer_run: /root/npm_recheck
verdict: GO
blockers: 0
---

A fresh reviewer accepted the revised design with no blockers. The initial review by /root/npm_egm_comprehension of b8c31d0a5684754555dca56babdb949e7f34098be5353cede64af99f4f4e8fef recorded NO-GO. The release tag and previous tag now have explicit selection rules. The later review called for precise owner checks before approval, defining the customer pin check and a recovery path when a marker exists without a stage. The revision addresses those by requiring a passing source run, identity and integrity comparison before approval, naming the exact command, and retiring even an absent candidate after a failed attempt.

## Initial review (historical)
## What this proposes
Convert the existing npm publishing workflow into a paused-by-default process with separate staging, human approval, and public verification phases. An enabled staging run validates the package, records a durable intent marker, makes one staging attempt, and saves a receipt tying the result to the source commit and tested package integrity. A maintainer approves the stage through npm with 2FA; a later manual verification run checks the originating run, receipt, source, tags, and publicly available package before creating release evidence. The change also corrects the runtime-update disclosure without changing runtime behavior.

## How the existing system works, per this document
The prepared thumbgate package declares dual use, and its existing GitHub Actions workflow publishes directly through OIDC while treating upload and public availability as the same operation. npm currently returns E404, but the restriction's scope is unknown. The existing release process includes safety checks, package scans, runtime tests, pin checks, and GitHub tag/release operations that this change intends to preserve. DISCLOSURE currently claims runtime updates use npm alone, although the document identifies additional update and setup mechanisms.

## Document identity
The reviewer read the complete document and no other project files. Raw file SHA256 reported: 1d3f3d3f32e0b0374fa6d5317759e9ea8faa83014c7c0707c2982164a12eb0b8. Front matter uses the design gate's normalized document hash for that committed revision.

## Findings
1. Blocker — Ordinary version tag creation is not explicit. The document creates npm-stage-vVERSION but only checks an existing vVERSION; verification later requires both. State which phase creates vVERSION, and distinguish that from public-release mutations.
2. Major — Owner reconciliation has no completion condition. A stage accepted without a receipt/successful source run, or an expired receipt, cannot meet verification prerequisites. Define whether recovery restores eligibility, abandons the version, or uses another documented procedure.
3. Major — Disclosure mechanisms need relationships. Explain init/MCP/hook refresh, four-hour checks, cold bootstrap, and GitHub overrides/redirects with trigger, changed content, controlling opt-out and source mapping.
4. Nit — Previous tag needs a deterministic selection rule when multiple ancestral tags qualify.
5. Nit — Define NPM_TAG selection and that receipt tag means npm dist-tag, not a Git tag.

## Resolution status
Open pending document corrections and a new fresh comprehension review. The original verdict is NO-GO and is not changed by the author's intention to fix it.
