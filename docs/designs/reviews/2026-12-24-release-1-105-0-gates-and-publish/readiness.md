---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-24-release-1-105-0-gates-and-publish.md
doc_sha256: 9fe165760c92c4360d26f39c083ab3b6cbf9a71c233c27afb5ffae6a5817f731
reviewer_run: a91245bf5d1c76d89
verdict: GO
blockers: 0
---

# Readiness review

The reviewer read the final text and the code. It ran nothing. It found every Blocker and Major in the adversarial report resolved or stated as a limit, and found steps 5 and 6 workable as written.

**Blockers:** none. **Majors:** none.

**Nits,** none of which changes the gate code:

1. The preparation of the 1.104.1 HOMEs sits under "After publish". *Followed in execution:* they are prepared before the merge, as the step says.
2. Nothing says how to tell the site deploy has happened, and the VS Code pass condition is not restated. *Followed in execution:* the served `install.sh` is compared with `public/install.sh` first, and the released VSIX must show Running and list its tools.
3. The Rollback paragraph does not mention `thumbgate update --version`. *Accepted:* the plan offers no downgrade, and that path is untested.
4. No test shows `holds off` refused in Claude Code or Cursor directly. *Accepted* as a test gap for the next release.
5. The workflow test does not compare the waited address with the extension's, and the retained-file branch is not exercised by a first publish. *Accepted* as a test gap. The publish log is read for the wait before both stores.

## Earlier rounds on this text

Run aa7dec7acb138bc2b: GO with two Majors (update check preparation, a rollback that updated itself again). Both were edited. Run addeafaa74c9da479: **NO-GO**, one Blocker: the rollback told a person to reinstall an older version, which leaves the newer hook runtime in charge. The downgrade instructions were removed. Its two Majors (gate rollback, unstated test choices) were edited. Run aa459cc72e749bf30: GO with one Major on the publish workflow's rollback, edited.
