---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-30-deploy-signin-guard.md
doc_sha256: a249c7b1648ef2774181376cd93fa4ae995c087e910b1df15807445cfaa8ed92
reviewer_run: ac595b7412f93ab73
verdict: GO
blockers: 0
---
# Adversarial design review

No Blocker. Verdict GO. Four Majors, all resolved in the revised doc.

Major
1. A guard that fails right after Verify deployment health would skip the later authenticated and npm ownership checks. Resolved: the guard runs with continue-on-error and a final step fails the run; both steps carry the enabled condition.
2. The Slack failure pattern the doc cited does not exist in this workflow. Resolved: copies the Announce urgent deploy step (prefix check, continue-on-error, curl with || true) and says an unset webhook still fails the run.
3. The guard is blind to partial loss (for example a rotated key removing many sessions). Resolved: accepted trade-off, written down.
4. A baseline-free check (persistent false or a save error on the after probe) was not evaluated. Resolved: added to the script; the root cause of 24 December is stated as not proven.
5. A failed baseline fetch failed open silently. Resolved: it prints a ::warning:: and the after-fetch reuses the verify step's retried response.
6. An existing test would break (tests/mcp-oauth-flow.test.js:160 deepEquals the status). Resolved: listed in Files and updated.

Nit: public boolean as an accepted risk, ceilings named, dry run added, expiry between probes noted.
