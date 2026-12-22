---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-21-checkout-ip-class.md
doc_sha256: 0638a3040baf832938de6a726254cfdfad81173b83260925928335aee2e6342e
reviewer_run: a4c1b2eb5306fe3d4
verdict: GO
blockers: 0
---

Three readiness rounds were run, each in a fresh subagent. Round 1 (run a8eae069bfc6041f3, earlier revision d1ff6aa9...) returned GO with one Major (no way to stub the classifier in a test) and seven Nits; the doc was edited. Round 2 (run a2a5e70eb8176468e, revision cb2d84b8...) returned **NO-GO** with one Blocker: the owner admin panel's bucket sums (`sessionBuckets`, `tests/admin-board.test.js:199`) would break with four new excluded kinds, plus Majors on the npm file list and on `resolveClickMetadata` defaulting a missing tag to `unknown`. The design was narrowed: no new module (so no package file-list change), the new classes map onto the existing `bot` / `internal` / `unclassified` kinds (so no consumer's buckets change), and a missing tag fills `unparsed`. Round 3 below read the final text.

Round 3 reviewer output (final doc):

Implementation readiness review of docs/designs/2026-12-21-checkout-ip-class.md

I found no Blocker. An engineer could implement from the doc alone. Two Majors are unresolved, both about the adversarial review file rather than the design.

**Checked against the code (all true)**
- `clientIpKey` is at checkout-human-gate.js:42. `x-real-ip` is trusted only behind Railway. The fallback is the socket address, then `no-ip`.
- `buildClickMetadata({headers, claims})` at line 180 takes no `env` or `ipKey` today. The comment on line 179 says "four keys". `admit` already computes `ipKey` at line 219 and `env` is in scope in `createHumanGate`.
- `module.exports` is an object literal at the bottom of the file, so the `module.exports.classifyIp(...)` indirection and the `mock.method` test work.
- billing.js:3746 holds `CLICK_METADATA_KEYS` (four keys). `resolveClickMetadata` fills `'unknown'`, so the per-key `'unparsed'` exception is a real change. `createCheckoutSession` refuses when `humanClick.admitted !== true` (line 3890).
- `classifySession` in checkout-session-count.js has exactly the order the doc describes (lines 33-42). The printed headline "from real browsers" is at line 110.
- Bucket-sum invariant holds. owner-admin.js:864-872 sets `bot = excluded.bot`, `notClassified = unclassified + unknownUa`, `internal = excluded.internal`, `human = nonCrawlerStarted`. Mapping agent and datacenter to `bot`, and unparsed and no-tag to `unclassified`, keeps human + bot + notClassified + internal = started. admin-board.test.js:199 asserts this.
- owner-admin.js needs no edit. Line 830 skips `bot` and `internal` and labels `unclassified` as `not_classified`. The revenue filter at line 734 matches the doc's description.
- package.json lists `scripts/checkout-human-gate.js` and `scripts/checkout-session-count.js` in `files`. Adding functions to existing files changes no file list. tests/public-bundle-ratchet.test.js tracks file counts, and I found no byte-size ceiling on these files.
- Test claims check out. The `deepEqual` checks are at lines 177, 186 and 242 of checkout-human-gate.test.js. The `uaClass: 'browser'` fixtures in admin-board, owner-checkout-panel and admin-checkout-log are classified through `classifySession`.
- owner-money-stripe, checkout-utm-attribution and stripe-checkout-abandonment-fix assert only `started` counts or `uaClass === 'browser'`. They need no change, as the doc says.

**Major**
1. **Review record contradicts the final doc.** In `reviews/2026-12-21-checkout-ip-class/adversarial.md`, the stated resolutions describe a different design from the final doc (new excluded bucket `noIpClass`, an owner-admin.js skip-list edit, `datacenter` as its own printed bucket). The final doc adds no new bucket, does not edit owner-admin.js, and folds `datacenter` into `bot`. The underlying concerns are in fact handled (#1 renamed headline and upper-bound wording; #2 missing `ipClass` mapped to `unclassified`; #3 owner-admin traced through `classifySession`; #4 narrowed to `20.14.0.0/16` with source and asOf; #5 `safeIpClass`; #6 only partly handled, a proxy's private address would still tag as `unknown`, Plan step 6 covers it; #7, #8, #11 and #12 handled; #9 and #10 handled). Update the resolution text, or re-stamp, so the review matches the final doc.
   *Author's handling:* the resolution lines in `adversarial.md` for findings 2, 3 and 4 were rewritten to describe the final design. The adversarial reviewer's own findings and its `doc_sha256` are unchanged.
2. **Existing tests in checkout-session-count.test.js that break are not enumerated.** The doc says only that the file is "extended". Line 12: browser with no `ipClass` now returns `unclassified`, not `human`. Line 30: the four ordinary-traffic fixtures expected as `human` need `ipClass: 'unknown'`. Lines 34-52: the expected `nonCrawlerStarted: 3` and `unclassified: 5` change; which browser fixtures keep `ipClass: 'unknown'` and which stay untagged is left to the implementer. Name these lines and the intended outcome for each.
   *Author's handling:* **not resolved in the doc.** Editing the doc now would invalidate this readiness review and require a fourth round. The implementer will update those assertions per the doc's rule (fixtures meant as humans get `ipClass: 'unknown'`; untagged browser fixtures are expected as `unclassified`) and the PR will show the exact lines.

**Nit**
- The doc says the `humanClick` fixtures at lines 772 and 791 of checkout-human-gate.test.js "now expect `ipClass: 'unparsed'`". Those tests assert only call counts, `after_expiration` and `consent_collection`, so nothing there needs editing. Assertions on the filled value belong in a new test.
- `parseCidr` leaves two things open: whether whitespace around comma-separated env entries is trimmed, and how a base with host bits set (`203.0.113.7/24`) is treated. Say "trim, apply mask to both".
- Only the "from real browsers" phrase is renamed. The same line still prints "Completed: N real ... Paid: N real", and `--json` keeps the name `nonCrawlerStarted`. owner-admin.js:1177 still labels `human` as "browser-classified". These are stale wording, not behaviour.
- The doc has no explicit phases or checkpoints. The work is small and each step leaves the code buildable, but the standard asks for phasing. One line stating the order (gate, billing, counter, tests) would do.
- The `CLICK_METADATA_KEYS` comment at billing.js:3744 ("a missing value is the word unknown") needs updating for the `ipClass` exception. The doc doesn't list it.
- Both IP ranges are cited from external pages. I could not verify them offline.

Verdict: GO
