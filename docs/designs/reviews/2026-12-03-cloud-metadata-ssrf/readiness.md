---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-03-cloud-metadata-ssrf.md
doc_sha256: 6a18f0df5f3e851dc527b913b257eaf6cfecf933f78307eec75a3d9d16f08e65
reviewer_run: subagent:af393ef4f38b6ac61
verdict: GO
blockers: 0
---

# Readiness review (Goldfish), final pass on draft 5 (code PR)

Verdict: GO, 0 blockers, 0 majors. The five draft-4 nits are fixed (prefix wording, hand-off trade-off, size
ceiling wording, many-URL timing case, looksDeliberatelyEncoded arity). Doc matches code on chain position,
fail-open, warn telemetry and audit line, posture, off switch, finding shape, severities, deferToDeclarative,
package.json and the changeset.

Nits: NOT_FETCH_RE's bare `pull_?request` branch skipped camelCase `fetchPullRequest` (tightened to word
boundaries in the same change, matching the doc); no strict-mode engine test (added); telemetry test does not
check the warn audit line (optional).

## Earlier pass on draft 4 (subagent:a7493b3ac0da01e74, doc_sha256 ad5fb210ec318974b02a71bb4066189f95b33efd415b5c46a5e5b9d40e14e842)


Verdict: GO, 0 blockers, 0 majors. Adversarial M1-M9 and readiness round-1 majors 1-4 are fixed in code with tests;
doc and code agree on switches, fail-open, chain position, finding shape, severities, quiet list and hand-off.
package.json, ceilings and the changeset are in place.

Final-pass nits: the `[cloud-metadata-ssrf]` prefix also appears when a later gate warns (the usual case on curl);
the hand-off stays silent if a person disables sandbox-cloud-identity-read; only package-boundary carries the size
ceiling; add a many-URL timing case (done); stray second argument to looksDeliberatelyEncoded (removed).

Round 1 (subagent:a5e4e03a9bd81676c, draft 3, doc_sha256 820429b950fb59655f8633bc1e32f67ecd56856e78b1c05418bb03e0de06a1b9): GO, 0 blockers.
Majors: (1) the warn path wrote no audit line, so the rollout review had nothing to read; (2) the doc's PR #5656
claim did not match the reviewed tree (the branch predated the merge); (3) openssl and PowerShell were network CLIs
but not destination CLIs, so `openssl s_client -connect 2852039166:80` and `iwr 169.254.43518` were missed; (4) no
test for the M8 telemetry fix. Nits: medium severity untested; NO_PROXY read as a destination; open-uri, http.client
dot rule and fetch-field scheme default undocumented; camelCase exclusion; `||` chain skip; mergeAdvisories prefix;
no Tencent/Equinix/NAT64/nested-string tests.
Resolution: all fixed in code and tests (commit ab157fb), branch merged with main, doc draft 4.
