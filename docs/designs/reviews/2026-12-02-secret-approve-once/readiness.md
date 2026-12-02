---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-02-secret-approve-once.md
doc_sha256: 6b72ca6179f165750d23fcf329ab7f04aff93d52e0b98b98ca7f3858d3b9e758
reviewer_run: subagent:aca2562e749559d5e
verdict: GO
blockers: 0
---

# Implementation readiness review (Goldfish), round 3 on draft 13

Verdict: GO, no blockers. Every file in the Files section exists and does what the doc says; every Plan test exists;
package.json ships the module and registers the test; the changeset exists; Part A, code storage, prompt hook, use,
gates-engine wiring, Cursor adapter and plugin hook match the doc.

Round 2 (draft 12, GO) majors, resolved in draft 13: a grant now re-checks cancelled/superseded/expired under the
lock and a use skips cancelled entries (test); issued codes are audited without the code (test); the Cursor adapter
sets its Symbol without loading the module; Cursor's silent prompt hook and the person-approval parser are documented;
tenant wording and the changeset's host list fixed.

Open after round 3, to do before announcing (Rollout section), as a follow-up:
- M1 the "per host" rollout split needs a host tag on the issued and grant audit rows; today only totals are
  observable.
- M2 shell writes the floor does not parse (`ln -s`, `rsync`, `curl -o`, `wget -O`, `tar -x`) reach the approvals file;
  this is a deliberate attack outside the threat model, but the doc's wording is wider than the floor. Add those
  commands for these names, with an `ln -s` test.
- Nits N1-N8 (JSDoc placement, order wording, lock give-up time vs stale time, twin pass without session check,
  expired pending code is a miss, warn budget can drop the "Allowed once" line in gate-check, test gaps, rename over a
  symlink).
