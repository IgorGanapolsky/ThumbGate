---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-signed-pro-keys-server.md
doc_sha256: d30aba2b62303d47c43ed2476061533d33dedd60b022466a0add107cf3e263ba
reviewer_run: a52c3b12485cf5f45
verdict: GO
blockers: 0
---

# Implementation readiness review (Goldfish, round 3, final text)

The reviewer read the doc, the persona and standard, the adversarial report, and the code the doc names (`scripts/billing.js`, `scripts/entitlement.js`, `src/api/server.js`, `scripts/license-refresh.js`, `tests/api-server.test.js`). It confirmed the anchors: the new-key line in `provisionApiKey` and the `rotateApiKey` key line, untouched reuse branches, `loadKeyStore` swallowing bad stores (so the stricter `loadKeyStoreChecked` is needed), the `buildIntakeAlertRateLimitKey` refactor being byte-identical so existing hashing tests are unaffected, `issueLicense` signature, the `/v1/metrics/real` branch sitting before the global auth check, and the client already POSTing to `/v1/license/refresh`.

Earlier rounds: round 1 found 0 Blockers and 4 Majors (no test seam for trusted keys, undefined counter mapping, unnamed billing test file, unhealthy-store counter value); round 2 found 0 Blockers and 2 Majors (phasing broke `test:license` between commits, `getTrustedClientIp` contract open). All were fixed in the doc.

Adversarial review: 0 Blockers and 8 Majors; all 8 confirmed resolved in the final text (reuse-path bypass, counter blind spot, writers overwriting a corrupt store, unauthenticated scan, limiter bypass, weak cache, "active and paid" overstated, missing Risks section).

Blockers: none. Majors: none.

Nits left as implementation decisions (each has one obvious reading): delete a leftover fragment at the end of the limiter paragraph and export the helpers through the existing `__test__` object; a 429 body of `{error:'rate_limited'}`; `hasOtherActiveKey` excludes the record itself and is computed by the route; `resolveTtlSeconds(env)` returns seconds; the three file-count constants are measured at build time (about +1); check the `test:license` parity mechanism once while implementing.

Verdict: GO. No Blocker, no Major.
