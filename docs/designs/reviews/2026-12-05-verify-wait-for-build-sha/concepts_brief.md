# Concepts brief: deploy-verify waits for the exact build

Assumptions (autonomous run, no one to ask): production is one Railway service; each push to `main` triggers `deploy-verify.yml`; a Railway rebuild takes 3 to 10 minutes and sometimes queues longer.

- Concept: the production health endpoint reports `version` (from package.json) and `buildSha` (the commit built). Version repeats across many commits; buildSha is unique per commit.
- Failure seen: run 47440388624 (commit c39f8b0) passed the version wait because an older build (360e482) was still serving 1.80.0, then failed the authenticated proof, which does check the SHA. Every push that lands during a rebuild fails the same way, so the check was red all night.
- Decision: wait for version AND a served buildSha that contains this commit (equal or descendant); run the exact-SHA proof against the served SHA. No "superseded pass" (path filters mean no replacement run exists).
- Non-goal: weakening the authenticated proof. It keeps requiring the exact SHA.
