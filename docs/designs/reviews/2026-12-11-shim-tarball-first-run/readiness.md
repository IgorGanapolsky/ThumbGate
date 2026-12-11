---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-11-shim-tarball-first-run.md
doc_sha256: 71dfc808d554110bcd972cc557265da146efa4e9871031b4b9051f9ead570cdf
reviewer_run: a4c349780f4f886ca
verdict: GO
blockers: 0
---

# Implementation readiness review (final doc)

The reviewer read the final doc, the shim, the tests and the adversarial report; it could not run tests. Verdict: GO, 0 Blockers. The Round 1 to 3 Blockers and Majors in the adversarial report were checked against the code and found resolved or accepted in the doc.

Findings and resolution:

Major 1. A killed installer leaves both the pause stamp and the lock; the stale-lock reclaim ran after the stamp check, so every hook would wait 45 seconds for up to an hour. Resolved in code: the reclaim now runs before the stamp check, and a test (`an expired lock is reclaimed even while the pause stamp is fresh`) covers it. The doc's 10 minute lock-lifetime claim is now true.

Major 2. The Detailed Implementation Plan gives function names but no per-function contract. Accepted: `scripts/install-shim.js` is the normative text and already exists.

Nits. The adoption behaviour (use an executable runtime found after taking the lock or after a failed attempt) is only in Accepted trade-offs and the untested list; the stderr notice wording is not pinned in the doc; rollout does not say existing installs only get the new shim when `thumbgate init` rewrites it (true: the shim and its version floor are written at init); a test named "unreachable" simulates a bad version string; a stray blank line in the trade-offs list; the 20 of 20 count in the doc is one test behind after the Major 1 test was added (21 now). All accepted; none changes behaviour.

Blockers: none. Verdict: GO
