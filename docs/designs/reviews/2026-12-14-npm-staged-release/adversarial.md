---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-npm-staged-release.md
doc_sha256: 9db113f4d993ce06e7a9bfda5eeba3a5c404d0c40b2719e0955637c1a0384569
reviewer_run: /root/npm_critical
verdict: GO
blockers: 0
---

The adversarial review found no blocker and three major risks. A failed version can otherwise become the release-notes base, so pin the nearest confirmed public ancestor by name and exact gitHead, including a moved-tag regression test. Human approval can happen out of order beyond the workflow concurrency limit. The maintainer must check the active dist-tag immediately before approval and retire superseded candidates. Finally, the test job should not have deployment credentials. Reserve package writes for a distinct staging job and GitHub writes for isolated trusted jobs without dependency installation. The reviewer also flagged the same-SHA marker race. Use a create-only ref API and require an exact successful response.
