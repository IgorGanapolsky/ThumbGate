# npm staged release recovery
Author: Codex
Date: 2026-12-14
Status: Proposed

## Problem
The prepared ThumbGate package declares dual-use but .github/workflows/publish-npm.yml directly publishes through OIDC. npm currently returns E404; its restriction scope remains unconfirmed. DISCLOSURE incorrectly says runtime updates use npm only. The workflow also treats upload and public availability as one operation.
The source baseline is 99c7dd90208132802b5c8f27ce84ce53846ce8d9. Success means a tested code change that can stage through the existing publisher after reinstatement, requires human 2FA, and produces public-release evidence only after verification. This change cannot itself restore the account or prove revenue.

## Goals and boundaries
Keep workflow filename and OIDC identity, package/name, version source, provenance, release safety checks, package scans, runtime smoke, customer-pin checks and normal review gates. No direct publication, token fallback, account mutation, automatic stage approval, runtime-update behavior change, or new schedule.
Uploads remain paused unless repository variable THUMBGATE_NPM_STAGING_ENABLED equals true after provider clearance. Build/package validation still runs while paused. A successful paused run is never publication evidence.

## Plan
### Workflow and credentials
Retain name Publish to NPM and filename publish-npm.yml. Remove the release-published trigger, which duplicates the main push. Use package-wide concurrency publish-npm-thumbgate, with cancellation disabled. Require refs/heads/main. workflow_dispatch offers operation stage (default) or verify; verify additionally requires numeric staging_run and a strict semver version. Other branches fail before mutations.
Use Node24 and npm>=11.15.0. Remove NPM_TOKEN and fallback inputs. OIDC is used only for stage publish; owner review/approval occurs in npm. The build, paused path and verification have contents:read and actions:read. Only a separate enabled staging job gets id-token:write and contents:read. Separate reservation and release jobs get contents:write, never id-token. The three privileged jobs use clean checkouts and no dependency installations or lifecycle scripts. Use a verified source SHA and checkout with persisted credentials disabled except for the source tag push. Keep the permission split visible in tests. No credentials are embedded in artifacts.
Copy the small standalone receipt verifier from the trusted workflow checkout to RUNNER_TEMP before any checkout selected by a receipt. Validate inputs/run metadata/receipt with that trusted copy.

### Stage path
1. Run existing release safety, package-boundary and local scanner checks. Query the public version; only HTTP404 means publicly unavailable. Timeout,403,5xx, invalid JSON and mismatched metadata fail closed. A404 says nothing about pending stages.
2. When uploads are disabled, summarize paused and exit without tag, staging or release mutations. When enabled, use the existing publish plan. Reject an existing vVERSION tag at a different commit; never move it. Resolve annotated tags to commits. Already-public versions skip uploading and do not generate unverified receipts. Before staging, the existing Create release tag step creates an absent vVERSION at the source SHA; it only reuses a matching tag and never rewrites another commit. These source tags are candidate identity, not a claim of npm availability. Public-release mutations below mean GitHub Release notes/receipts, not these candidate tags. The existing getNpmTag(version) selects latest for stable versions and next for prereleases; receipt tag always means that npm dist-tag.
3. Pack into RUNNER_TEMP with npm pack --json, retaining name/version/SHA512/filename. Smoke-test that exact tarball before upload. Check tracked files stay clean. Choose previousTag by git describe ordering from reachable vVERSION tags for prior versions with a matching gitHead in npm's public package document. Require a strict ancestor, exclude the candidate and any abandoned tag. Record the peeled previousSha too. Fail on missing predecessor for this existing package. Freeze that value before upload.
4. Before submitting, use GitHub REST POST git/refs and require a newly created matching ref. Atomically reserve a durable lightweight tag npm-stage-vVERSION at the release SHA. Require GITHUB_RUN_ATTEMPT equal to 1 on staging runs both before reservation and immediately before npm stage publish, even on a failed-job-only rerun. A rerun must execute zero writes. Verification reruns remain allowed. Test the stage-only rerun with fake npm. A pre-existing marker blocks another attempt regardless of where it points; a failed push/lookup is unknown and fails. No automatic deletion or replacement. This marker survives artifact expiry. Upload a small intent artifact before staging; upload failure stops the attempt.
5. Run npm stage publish . --tag NPM_TAG --provenance --json --ignore-scripts --fetch-retries=0, using the checkout so npm retains gitHead metadata. Capture JSON and process exit. There is exactly one registry write attempt; no automatic retry. The result must include the expected name/version, a bounded opaque stageId, and integrity identical to the pretested pack.
6. On accepted and matching output, write npm-stage-VERSION receipt artifact with schemaVersion1, state=staged, operation=stage, package=thumbgate, version, tag, sha, integrity, stageId, previousTag, previousSha, repository, workflow path, runId, runAttempt. Upload it with 90-day retention and print awaiting maintainer approval. Preserve intent/diagnostic output on failure; never call that output published.
A mismatch, lost acknowledgment, crash or failed receipt upload leaves the immutable intent marker and an unresolved stage. The recovery procedure is deliberately separate: an owner inspects the stage list with their authenticated session. If the version remains staged without a trustworthy receipt or successful source run, they reject it with 2FA and abandon that candidate; a later reviewed version follows the normal flow. If it is already public, mark this workflow verification unresolved and audit it separately; never synthesize a receipt or reclassify a failed run as successful. Expired receipts follow the same rule. The immutable marker remains; agents do not reset it or reuse the version. If neither a pending stage nor a public version exists the marker still stays and the owner needs a new reviewed version. OIDC cannot query or approve pending stages.

### Owner promotion and verification
The staging summary supplies the exact stage ID and inspection/approval commands. Before 2FA approval the maintainer checks that the staging run succeeded and the package name, version and stage ID in npm stage view match the receipt. Download the pending tarball with npm stage download and compare its SHA512 to the tested integrity in that receipt. Do not approve on any mismatch. Require the CLI UUID format for the stage ID. Immediately before approval check the pending tag against the receipt and confirm the version is newer than the live version on that tag. Reject a superseded pending stage. This remains an explicit human check because concurrency cannot cover the owner's wait. The staging summary includes the values to compare.
Verification is a separate manual dispatch after the version is publicly available. It performs no npm writes and is safe to retry. Validate the source GitHub run: same canonical repository, exact workflow path, allowed event push/workflow_dispatch, head_branch main, completed/success, exact numeric run ID/attempt and head SHA matching the receipt. Require schema, staged state, valid stageId, expected version/tag, SHA512 and previousTag. A paused/verify run cannot qualify because it lacks a stage receipt. Download only the named receipt artifact from that run; expired, absent, ambiguous or digest-invalid artifacts fail closed. Fetch the selected artifact archive by ID through gh api, require its API digest to be sha256 and match the downloaded bytes before extraction, then read only the single npm-stage-receipt.json entry (at most32KiB) using Python zipfile. Archive size is capped at1MiB; extra entries, duplicates, encryption, missing digest, expiry and mismatch fail. GitHub's download action alone only warns on a digest mismatch, so it is not the gate here. Validate JSON/schema and source-run binding before checkout. Source run/artifact list failures or pagination beyond100 entries fail closed rather than selecting partial results.
After those checks, checkout the validated source SHA and prove it is in origin/main ancestry, package.json version matches, and peeled vVERSION and npm-stage-vVERSION both equal the receipt SHA. Never use the newer verification dispatch SHA as the release identity.
Run existing release checks. Require exact gitHead using a new --require-exact option in verify-npm-githead.js; other callers retain ancestor acceptance. Then require registry name, version, exact gitHead, dist.integrity and intended dist-tag to match the receipt. Preserve the existing clean published-runtime smoke and strict public-pin checks. node scripts/check-npm-published-versions.js verifies that publicly advertised pinned package versions exist on npm. No release mutation or success receipt precedes all these checks.
Use the validated SHA and recorded previousTag in release-notes.js, whose existing --previous-tag option prevents a newer tag becoming the comparison base. Confirm previousTag is a strict ancestor and still matches previousSha and the public gitHead, including at release time. Run the release job only after verification succeeds and recheck public metadata and tag refs before any write. Existing GitHub Releases must still target the immutable vVERSION tag. Only then write/upload notes and publication receipt.

### Disclosure
The replacement describes these actual mechanisms without changing them:
- bin/postinstall.js: npm install prints a banner only; package.json prepare separately installs checkout Git hooks.
- scripts/runtime-auto-update.js: init/MCP/hooks may refresh ~/.thumbgate/runtime, checking every4h and every1h when pending; THUMBGATE_NO_AUTO_UPDATE=1, THUMBGATE_AUTO_UPDATE=0 or config autoUpdate:false disable periodic refresh. It installs production dependencies and may run native rebuilds.
- scripts/channel-update.js: when npm is not ahead, GitHub release assets can supply updates; THUMBGATE_CHANNEL_BASE_URL overrides the HTTPS base and redirects remain HTTPS. SHA256 checks compare downloaded bytes with channel metadata; they are not npm provenance or an independent signature.
- scripts/install-shim.js: a missing runtime can be bootstrapped from the GitHub channel. THUMBGATE_UPDATE_CHANNEL=0 disables that channel; periodic-update opt-outs do not cover every cold bootstrap or explicit update.
- scripts/cli-telemetry.js: update-result events obey consent, off by default.
Do not claim a scanner cause, universal provenance or removal of all updating.

## Critical user journeys
- Given unresolved publisher access and no staging variable, a main push validates and reports paused with no mutation.
- Given clearance, a new version and clean tested package, one stage attempt records intent then a stage receipt; no public release is claimed.
- Given a crash after acceptance, the durable marker prevents a blind rerun and the operator reconciles the existing stage.
- Given owner promotion, verification on a later main revision uses the staged source/bytes and only records publication after all public checks pass.
- Given wrong run/source/tag/digest, absent package or dependency failure, verification fails without release mutation.

## Alternatives
Direct interactive publishing would remove CI artifact binding and still needs2FA. Direct token fallback cannot solve dual-use policy or enforcement. One-line staging retains false immediate-public assumptions. A second workflow duplicates checks and changes the trusted filename; one workflow with explicit operations keeps the current identity. Runtime update removal changes customer behavior and is outside this fix.

## Accepted trade-offs
A durable intent marker can hold an attempt that failed before npm received it. This deliberately requires owner reconciliation because the alternative may repeat a write after uncertain acceptance.90-day artifact retention is not a claim about npm stage expiry; expiration requires recovery rather than a fabricated receipt.
Pack is run once for local smoke and again internally by directory staging; returned SHA512 must match exactly. A mismatch leaves a staged object unapproved and fails, rather than claiming the pretested bytes were uploaded.
Verification deliberately requires the intended dist-tag still points at the candidate. A superseded historical version fails that current-release check; this workflow never rewinds a tag.
Reinstatement, owner2FA and any required human PR review remain external completion gates. Tests use fake processes/network fixtures and do not stage/publish.

## Files
- .github/workflows/publish-npm.yml
- scripts/npm-oidc-cli-floor.js
- scripts/publish-decision.js
- scripts/verify-npm-githead.js
- scripts/npm-stage-receipt.js (new, CI-only)
- tests/npm-oidc-sept2026-publish.test.js
- tests/publish-decision.test.js
- tests/verify-npm-githead.test.js
- tests/npm-stage-receipt.test.js (new)
- tests/deployment.test.js
- tests/release-notes.test.js (assert verified source identity and previous tag)
- DISCLOSURE
- package.json (wire the new regression suite into test:deployment)
- .changeset/npm-staged-recovery.md (new)
- docs/designs/2026-12-14-npm-staged-release.md (this document)
- docs/designs/reviews/2026-12-14-npm-staged-release/concepts_brief.md
- docs/designs/reviews/2026-12-14-npm-staged-release/comprehension.md
- docs/designs/reviews/2026-12-14-npm-staged-release/adversarial.md
- docs/designs/reviews/2026-12-14-npm-staged-release/readiness.md

## Detailed Implementation Plan
Implement the standalone receipt helper with pure validators and small CLI commands for presence, intent, record, source validation and public verification. Inputs come from environment/files, with strict schemas, bounded values and no evaluation or shell interpolation of JSON. Node built-ins handle schemas, digests and registry reads; the hosted runner's Python zipfile reads the one bounded archive member. No new package dependency. Workflow handles artifact upload/download and existing commands; helper emits only validated GitHub outputs.
Update publish-decision's mismatched-tag branch to throw and its wording to describe staging, leaving output names compatible. Add exact mode to the existing gitHead verifier, keeping default behavior. Replace obsolete direct-publish workflow assertions with staged phase/order assertions and behavioral tests for the scripts extracted from YAML.
Regression tests cover paused/non-main runs, malformed/missing stage IDs, package/byte mismatch, wrong run/repo/workflow/attempt/SHA, receipt state, registry error versus404, wrong dist-tag, tagged different source, existing intent, missing predecessor and exact-mode ancestor rejection. Exercise failure process exits and retain the existing tag-race tests.
Wire tests/npm-stage-receipt.test.js into package.json test:deployment, preserving existing suites. Run focused suites, npm run test:deployment, npm test, and the design gate. Inspect the actual diff and normal PR checks. No live npm write is a test. Final reporting separates code prepared/merged, provider reinstated, approved, publicly installable, and revenue.

## Sources
- https://docs.npmjs.com/policies/dual-use/
- https://docs.npmjs.com/staged-publishing/
- https://docs.npmjs.com/cli/v11/commands/npm-stage/
- https://api-docs.npmjs.com/
- Existing linked source files are listed under Files; also scripts/release-notes.js, scripts/prove-packaged-runtime.js, scripts/check-package-scan.js, scripts/runtime-auto-update.js, scripts/channel-update.js and scripts/install-shim.js.


Additional artifact reference: https://docs.github.com/en/actions/tutorials/store-and-share-data (digest mismatch is a warning in the download action); archive digest metadata: https://docs.github.com/en/rest/actions/artifacts.

<!-- design-review
verdict: GO
doc_sha256: f06f892602a7508007030ed15326446cc632131217887c01ded3b2d11c5e4dd4
author_run: codex-npm-recovery-6cca0550
stamped_at: 2026-12-15T00:31:45Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-14-npm-staged-release/comprehension.md
report_sha256 comprehension: bffea5dbc138a47cf5ba82677e762be6e640d0881de85a50bd7a6997761a570d
review adversarial: docs/designs/reviews/2026-12-14-npm-staged-release/adversarial.md
report_sha256 adversarial: 205602bfa422e0ee932c58eb72a58de417caad6685882d7fb7e3d1986b9899f1
review readiness: docs/designs/reviews/2026-12-14-npm-staged-release/readiness.md
report_sha256 readiness: b08f1b57e547143fd60b07494201093129772dbdf1f383af5d1866252d5ff21c
-->
