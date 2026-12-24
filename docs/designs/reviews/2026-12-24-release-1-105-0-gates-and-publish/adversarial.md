---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-release-1-105-0-gates-and-publish.md
doc_sha256: 5cc39bdcfdb43ef10f55ceb4de52d36ac19b46b96166f23e3954bfae4facf763
reviewer_run: a217ddce36407555a
verdict: GO
blockers: 0
---

# Adversarial review

The reviewer read the document and the code it lists, and ran nothing. Where a finding describes a limit that is not fixed, the working details are left out of this public report and are kept in the maintainers' private list.

## Blockers

None.

## Major

1. **One reading limit raised no finding** (`scripts/security-baseline.js`). *Resolved in code:* it now raises one, with a test that failed before the change, and the Plan says so.
2. **A trade-off of allowing one exact call is wider than the goals say.** Claude Code behaves the same way today. *Not fixed in this release;* kept in the private list.
3. **One claimed test could not fail** (`tests/pax-hook-gate.test.js`). *Resolved in the document:* it now says what the test does not prove.
4. **The main alternative, reusing the Claude Code chain, was not weighed.** *Resolved:* added to Alternatives with the reason.

## Nits

5. One part of goal 1 is tested through the Pax and Kiro adapters only.
6. Hook time limits are not discussed. Kept in the private list.
7. A contact send that the adapters deny can still count as an attempt. Kept in the private list.

## Not verified by the reviewer

That the Kiro rule is identical to tag `v1.104.1`, that no other protected file changed, and the timing figure.
