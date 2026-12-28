---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-retroactive-6633-6759.md
doc_sha256: b9bed9840a11b498503f5427096f5eb71f6df4f62ec6ca90964a9dc84604071e
reviewer_run: 43e27ef4-8534-4e96-b3c9-1ca57324fa2d
verdict: GO
blockers: 0
---

## Adversarial Design Critic Review (`egm-design`, Mode: REVIEW)

Audited `docs/designs/2026-12-28-retroactive-6633-6759.md` against `feature-spec-standard.md` and cross-checked all stated invariants, edge cases, error contracts, security controls, and tests against the linked implementation, workflow, and test files.

**Standard Compliance (`feature-spec-standard.md`):** Passes. Problem statement, goals/non-goals, CUJs, architecture/contracts, alternatives considered (3 per module with concrete technical trade-offs and zero unlinked maintainer attributions), risks/mitigations, and accepted trade-offs are all present and coherent.

---

### Findings

#### 1. **Major** — Split-brain guard fails open on empty or non-ISO HTTP 200 `updated_at` responses
* **Affected Scope:** `scripts/rotate-stripe-webhook-secret.js:457-465, 542-573`; `docs/designs/2026-12-28-retroactive-6633-6759.md:29, 49, 163`
* **Finding & Recommendation:** `readSecretUpdatedAtSafe` returns `updatedAt || null` on HTTP 200, conflating an empty 200 payload (`""`) with a verified HTTP 404, and does not fail closed when `Date.parse(updatedAt)` is non-finite. Return `updatedAt` only when `typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))`; otherwise return `SECRET_STATE_UNKNOWN`, reserving `null` strictly for caught `isNotFoundError(err)`.
* **Resolution:** Fixed in `scripts/rotate-stripe-webhook-secret.js` (`readSecretUpdatedAtSafe`), documented in `docs/designs/2026-12-28-retroactive-6633-6759.md`, and covered by a new regression test in `tests/stripe-webhook-rotation.test.js` verifying empty `""` and `"null"` HTTP 200 responses trigger `reconciliationRequired: true` without deleting `we_new`.

#### 2. **Major** — Non-primitive `timestamp` values leak unredacted objects and bypass time-window filtering in `gate-blame.js`
* **Affected Scope:** `scripts/gate-blame.js:38-50, 271-275, 313`; `docs/designs/2026-12-28-retroactive-6633-6759.md:139-141, 145`
* **Finding & Recommendation:** `isUsableTimestampValue(v)` returned `true` for objects, `NaN`, `Infinity`, and booleans, allowing unredacted objects into `chain.timestamp` and shadowing valid `ts`/`createdAt`. Restrict `isUsableTimestampValue(v)` to `(typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim().length > 0)`.
* **Resolution:** Fixed in `scripts/gate-blame.js` (`isUsableTimestampValue`), updated the input contract in `docs/designs/2026-12-28-retroactive-6633-6759.md`, and added a regression test in `tests/gate-blame.test.js`.

#### 3. **Major** — Unenforced post-rotation Railway redeploy cutover and workflow-trigger drift
* **Affected Scope:** `.github/workflows/rotate-stripe-webhook-secret.yml:1-38`; `docs/designs/2026-12-28-retroactive-6633-6759.md:21, 42, 131, 162, 174, 233`
* **Finding & Recommendation:** `.github/workflows/rotate-stripe-webhook-secret.yml` is `workflow_dispatch`-only (not scheduled) and does not dispatch `deploy-railway.yml` or emit a `$GITHUB_STEP_SUMMARY` deploy reminder.
* **Resolution:** Added a `$GITHUB_STEP_SUMMARY` follow-up step to `.github/workflows/rotate-stripe-webhook-secret.yml` reminding the operator to immediately dispatch `deploy-railway.yml` after any live (`dry_run: false`) rotation, and updated `docs/designs/2026-12-28-retroactive-6633-6759.md` to accurately describe manual `workflow_dispatch` execution and the manual Railway redeploy cutover.

#### 4. **Nit** — CLI `stderr` drops `deletedEndpointIds` and `disabledEndpointIds` on partial failure / reconciliation
* **Resolution:** Interpolated `deletedEndpointIds` and `disabledEndpointIds` directly into `reconErr`, `wrapped`, `fallbackErr`, `rollbackCleanErr`, `step5Err`, and `partialErr` error messages so CLI `stderr` logs them verbatim.

#### 5. **Nit** — Inconsistent URL redaction across `summarizeWebhookEndpoints` and `disableLegacyWebhookEndpoints`
* **Resolution:** Applied `redact(endpoint.url)` uniformly to all endpoint URL fields in `summarizeWebhookEndpoints` and `disableLegacyWebhookEndpoints`.

#### 6. **Nit** — Duplicated supplemental secret-redaction regex across both scripts
* **Resolution:** Recorded in `## Accepted trade-offs` — keeping `scripts/secret-redaction.js` untouched avoids expanding blast radius during retroactive remediation, with future consolidation noted.

#### 7. **Nit** — `withEnv` test helper restores `process.env` synchronously before async promises settle
* **Resolution:** Updated `withEnv` in `tests/stripe-webhook-rotation.test.js` to restore `process.env` in `.finally()` when `fn()` returns a Promise.

#### 8. **Nit** — `stripeRequest` resolves `null` on HTTP 200 JSON `"null"`, causing uncaught `TypeError` in callers
* **Resolution:** Normalized 2xx parsed JSON in `stripeRequest` to `parsed && typeof parsed === 'object' ? parsed : {}` and added a regression test.

#### 9. **Nit** — Minor internal specification phrasing drift (single PR vs stacked PRs; zero-count rendering)
* **Resolution:** Aligned delivery phrasing throughout `docs/designs/2026-12-28-retroactive-6633-6759.md` to stacked/sequential `<= 1,000`-line PRs and documented zero-count omission in `renderGateBlame()`.

---

Verdict: GO
Blockers: 0
Majors: 3
Nits: 6
