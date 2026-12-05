# Change: run deploy-verify after the hourly deploy and accept a served build that contains the commit

Status: revised 2026-12-05 after two Goldfish rounds (first draft had a false-pass Blocker; second found the trigger itself was wrong because production deploys hourly; third found the quiet-run and timing gaps fixed here). Base commit: `c39f8b069` on `main`.

## Problem

The "Verify Production Deploy" check (`.github/workflows/deploy-verify.yml`) has been red since the night of 4 Dec 2026 (runs 47440388624, 47431369346, 47429510861, 47421031502 in IgorGanapolsky/ThumbGate). Evidence:

- It runs on every push to `main` that touches deployed paths. But `.github/workflows/deploy-railway.yml` ("Deploy to Railway") deploys production only on an hourly cron (`17 * * * *`, plus manual dispatch). A pushed commit is not live until the next hourly deploy.
- The job slept 180 seconds, matched `/health` on `"version":"1.80.0"` only (about 20 commits share that version, so an older build satisfies it), then ran `scripts/prove-production-authenticated.js --expected-sha=$GITHUB_SHA`, which requires `/health.buildSha` to equal the pushed commit. In run 47440388624 (commit `c39f8b0`) production still served `360e482` on all 6 proof attempts and check `health_identity` failed. Every push-triggered run fails this way unless a deploy lands inside its window.
- Real hourly deploys take 3 to 5 minutes: runs 47446016441, 47437381236, 47427737956 took 187, 207 and 247 seconds, and succeeded only after `deploy-railway.yml` polled `/health` until `buildSha` equalled the deployed SHA (up to 48 polls of 10 seconds). A quiet hourly run, with nothing new to ship, finishes in about 20 seconds. These are successful runs only; a Railway hold that outlasts the deploy workflow's 8 minute poll would fail the deploy run, and this check does not run after a failed deploy (`verify-deploy-comment.yml` reports it). An older comment in `deploy-railway.yml` describes a 40 to 60 minute hold from late November.
- Production is healthy: `curl https://thumbgate.ai/health` shows version `1.80.0`, `buildSha` `c39f8b0...`.

The check was measuring "is my push live yet", which is false by design, not whether production is broken.

## Goals and non-goals

- Goal: verify production after each hourly deploy that shipped something, and pass only when production serves a build at or after the deployed commit and that build passes the authenticated proof and the route checks.
- Goal: verify the customer-facing host `thumbgate.ai`, which can lag the `*.up.railway.app` host the deploy workflow polls (`tests/deployment.test.js` notes they rebuilt at different times on 2026-11-11). That, not the Railway hold, is what the 10 minute wait absorbs.
- Goal: stop verifying quiet hourly runs (nothing shipped) so they cannot go red or post comments.
- Not a goal: weakening the authenticated proof, or changing `deploy-railway.yml`, `verify-deploy-comment.yml`, the health endpoint or the verifier script.
- Not a goal: a per-push signal. A push is verified by the hourly deploy that ships it.

## Plan

1. Trigger: replace `push` with `workflow_run` of "Deploy to Railway" (`types: [completed]`, `branches: [main]`); keep `workflow_dispatch`. For a scheduled deploy run, `head_sha` is the tip of `main` at cron time, which is the commit the deploy built. `TARGET_SHA` is that SHA (or `github.sha` on a manual dispatch); checkout uses it.
2. New job `scope` (runs only when the deploy run concluded `success`, or on dispatch): downloads the `deploy-scope` artifact that `deploy-railway.yml` uploads (the same file `verify-deploy-comment.yml` reads) and outputs `required=false` when its `shouldDeploy` is `false` (`scheduled_prod_at_head`, `scheduled_head_already_submitted`, no-op), otherwise `true`. A missing or unreadable artifact means `true` (verify conservatively). Failed or cancelled deploy runs are not verified here: `verify-deploy-comment.yml` already reports authoritative deploy failures on the PR.
3. Job `verify` runs only when `needs.scope.outputs.required == 'true'`. Health wait: sleep 60 seconds, then poll `/health` on a 600 second wall-clock deadline (15 second sleep, 10 second curl limit) until `version` equals `package.json` and `buildSha` (40 hex characters, parsed with `node`, not `sed`) is `TARGET_SHA` or a descendant of it (`git merge-base --is-ancestor`, after `git fetch origin main`; the checkout is `fetch-depth: 0`). A descendant is accepted because a later push or a docs-only push can already be what production serves.
4. On a match the step writes `build_sha=<served sha>`; the authenticated proof runs with `--expected-sha=<served sha>`. Honest scope of that proof: since the expected SHA is the one just read, its identity check mainly confirms the served build did not change during the run; the substantive checks are the proof's authenticated search and export, auth boundary and the route checks. The gate that production is at or after the deployed commit is the ancestry test in step 3.
5. If the deadline passes with no matching build the step fails and the failure comment says so (the old text said "12 x 15s" and named only the version). There is no "superseded" pass.
6. The expected version is passed through `env:` rather than interpolated into the script. The authenticated proof step also takes the version from `env:`. The success and failure PR comments use `TARGET_SHA`, and a failure with no specific bullet (for example the authenticated proof failing) gets a generic line pointing at the log. The concurrency group is keyed on the deploy's `head_sha` with `cancel-in-progress: false`, so a second run for the same SHA queues instead of cancelling a running verification. The learn-route `curl` gets `--max-time 15`. The timeout budget below is an estimate. Job `timeout-minutes` is 35: 1 minute sleep, up to about 10.5 minutes of waiting (one 25 second round of overshoot), up to about 16 minutes for the proof in a full-outage worst case (7 checks, each up to 6 attempts of 15 second timeout plus 10 second delay, sequential; about 5 seconds when healthy), and about 2 minutes for the dashboard, marketing and learn steps, about 30 minutes in total.

## Alternatives

- Remove the push trigger and rely on `deploy-railway.yml` and `verify-deploy-comment.yml`: smallest change, but it deletes an automatic check and leaves nothing that proves the customer host `thumbgate.ai` and `/dashboard`; the owner chose to keep a check (2026-12-05).
- Fold the `thumbgate.ai` checks into `deploy-railway.yml`: that workflow is a protected, hourly, state-changing deploy, and growing it couples verification failures to deploy conclusions, which `verify-deploy-comment.yml` keys on; a separate read-only workflow stays safer.
- Keep the push trigger and wait longer: runs would hold a runner up to an hour for a deploy that may not include them, and `cancel-in-progress` would cancel most.
- Skip the proof when `main` moved on (an earlier draft): path-filtered pushes start no replacement run, so a commit would go green unverified.
- Trigger on `workflow_run` without reading `deploy-scope`: a quiet or already-queued hourly run would be verified against a build that is not new or not live, and go red or post a comment every hour.
- Drop the SHA requirement from the proof: it exists so a stale container cannot pass.
- Query the Railway deployments API for the commit: needs a Railway token in CI that does not exist today.

## Risks and mitigations

- `buildSha` comes from the build metadata stamped into the deployed image (`config/build-metadata.json`, the default path in `deploy-railway.yml`; the `THUMBGATE_BUILD_SHA` variable sync only runs when `RAILWAY_SYNC_VARIABLES=true`). It is the same signal the deploy workflow's own checks and `verify-deploy-comment.yml` trust; this check adds no new trust.
- A descendant that reverts or breaks this commit's change passes the ancestry test but still has to pass the authenticated proof and route checks. A pass means "production reports a build at or after the deployed commit and it works", not "this exact commit's change is live".
- An hourly deploy ships many commits, and this check's learn-route sampling (`git diff HEAD~1 HEAD`) and PR comment cover only the head commit. `verify-deploy-comment.yml` already computes the full range from `previousDeployedSha` and comments on every shipped PR. Accepted: this check is the pass or fail signal; the receipts live there.
- A `workflow_run` check attaches to the default branch's latest commit, not to `TARGET_SHA`, so the status may sit on a later commit. Accepted; the log and comment name `TARGET_SHA`.
- Required checks: `config/main-branch-ruleset.json` names no required status check called "Verify Production Deploy" (searched the file), so a check that no longer appears on pushes cannot block merges.
- Rolling-deploy flapping or a newer build landing between the wait and the proof can cause a false red; a re-run clears it. A `git fetch` failure is tolerated (`|| true`) and then only an exact match passes, never a false pass.
- A version bump after `TARGET_SHA`: `version` no longer matches this checkout's `package.json`, the run times out red; the bump is verified by its own later deploy run. Accepted.
- Manual dispatch on an old SHA fails after 10 minutes when production does not contain it; correct.
- Test coverage: `tests/deployment.test.js` asserts the workflow text (the `workflow_run` trigger, no `push`, `TARGET_SHA`, the `scope` job gate, `build_sha` hand-off, the ancestry check). The `/health` parsing snippet and `merge-base` were exercised by hand. A skipped `verify` job is the expected result for a quiet run; the `scope` job log line `deploy required: <true|false>` says why. Acceptance: the first run after the next hourly deploy that ships a commit must log `at build <sha> (contains <sha>)` and the proof must pass; the next quiet hourly run must show job `verify` skipped. Pass or fail is read from the run conclusion and those two log lines.
- Rollback: revert this file; the push trigger returns.

## Accepted trade-offs

- The wait budget grows to about 13 minutes worst case, and the check now runs about once an hour at most instead of per push.
- A passing run proves production serves a build at or after the deployed commit and works, not that Railway built that exact commit.

## Detailed Implementation Plan

1. `.github/workflows/deploy-verify.yml`: `on:` block and header comment, `permissions: actions: read`, concurrency group keyed on the deploy's `head_sha`, new `scope` job, `verify` job `needs: scope` with `if`, `TARGET_SHA` env, checkout `ref`, health step rewrite (node parsing, ancestry, `build_sha` output, env-passed version), `--expected-sha` from `build_sha`, `context.sha` replaced by `process.env.TARGET_SHA`, failure comment text, `timeout-minutes: 35`.
2. `tests/deployment.test.js`: update the fail-closed test for the points listed under Risks.
3. Verify with `node --test tests/deployment.test.js` (73 of 73) and a YAML parse, then the acceptance runs above.

## Files

- `.github/workflows/deploy-verify.yml`
- `tests/deployment.test.js`
- `docs/designs/2026-12-05-verify-wait-for-build-sha.md`
- `docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/concepts_brief.md` (the Elephant's brief, required by the design-review process)

<!-- design-review
verdict: GO
doc_sha256: 3cf55581a7fdf4f218323a6a8b87e34fc612973aabb13a227260687f16005e43
author_run: claude-session-01XTbxEZ3vW4R8ALVQcuBL9o
stamped_at: 2026-12-05T14:40:03Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/comprehension.md
report_sha256 comprehension: 429e77bdf8edc500fc00dd15ff50ab9cc3feb7664b3e107738db4341c4f08167
review adversarial: docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/adversarial.md
report_sha256 adversarial: 882c8a3478eeb61f275610d5cad84ba31a5a17aa5a53a2921b172b68002170d2
review readiness: docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/readiness.md
report_sha256 readiness: 13ee138a8bb2230b6ee16d537ea002b8441a9d3b4bd2279dde510d41c687f221
-->
