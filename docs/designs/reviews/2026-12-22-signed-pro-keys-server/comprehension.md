---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-22-signed-pro-keys-server.md
doc_sha256: 7d64ce2779ed37cebf109af0363676cf40ed8bb44a936d413cf4bce059264f2c
reviewer_run: a1e1ffb6a3ead882d
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, read only the doc)

Summary the reviewer gave back: Pro keys shaped `tg_` are Pro forever, so a buyer can cancel and keep Pro. The merged client treats a new `tg_s_` + 32 hex marker key as Pro only while it holds a signed 7-day token. This slice adds the server half: marker prefix on new subscription keys when signing is configured, a signer, `POST /v1/license/refresh`, a per-IP limiter and counters, shipped dormant behind two Railway variables.

Blockers: none.

Majors and how each was resolved in the revised doc:
1. Overview says switched off by two Railway variables, Switching on says a public key must ship first; unclear if ordering is enforced and what happens to `tgk_fd49d8ab2055`. Resolved: Switching on step 1 now says setting the variables early is safe because `isSigningConfigured` verifies a probe against the shipped keys, and the shipped key is left in place but never used for signing.
2. "not one of pro, team, enterprise" versus the known-tier list; two meanings of "tier". Resolved: the doc states an unknown value such as `Gold` gets row 7, and the 200 body and token carry the derived tier.
3. "No file I/O before the shape check" versus the store stat and cache. Resolved: the doc says no I/O before the limiter and shape check; the stat and read start at row 3.
4. No statement of what the client does for each status. Resolved: new section "What the client does with each answer".
5. `legacySubscriptionKeys` definition unclear and blind if no marker key exists. Resolved: it now counts every active unmarked subscription key regardless of age.
6. Trial sequencing has no owner or mechanism, Entire and PR 6779 undefined. Resolved: Overview defines Entire and phase 2; sequencing stays an owner step by design (no code blocks the trial) and is recorded in Switching on and Risks.
7. Why `X-Real-IP` is trusted and who checks the edge. Resolved: Risks lists the forged-header and redirect checks as staged edge checks.

Nits (undefined terms, ordering of rows 5 to 9, probe cache wording, counter list) were addressed where cheap: terms defined, counter list spelled out, and the probe cache is keyed by config so unsetting the variables takes effect at once.

Verdict: GO. No Blocker.
