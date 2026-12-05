# Change: deploy-verify waits for the exact build SHA before proving production

Status: revised 2026-12-05 after Goldfish round 1 (a false-pass Blocker in the first draft) and round 2 (found that production deploys hourly, so the trigger itself was wrong). Base commit: `c39f8b069` on `main`.

## Problem

The "Verify Production Deploy" check (`.github/workflows/deploy-verify.yml`) has been red since the night of 4 Dec 2026 (runs 47440388624, 47431369346, 47429510861, 47421031502). Evidence:

- `deploy-verify.yml` runs on every push to `main` that touches deployed paths. But `.github/workflows/deploy-railway.yml` deploys production only on an hourly cron (`17 * * * *`) or by hand, and its header says Railway holds each deployment 40 to 60 minutes before the container starts. A push is therefore not live for an hour or more.
- The job slept 180 seconds, then checked `/health` for `"version":"1.80.0"` only (about 20 commits share that version, so an older build satisfies it), then ran `scripts/prove-production-authenticated.js --expected-sha=$GITHUB_SHA`, which requires `/health.buildSha` to equal the pushed commit. In run 47440388624 (commit `c39f8b0`) production still served `360e482` for all 6 proof attempts, and check `health_identity` failed. Every push-triggered run fails this way unless a deploy happens to land inside its window.
- The deploy itself is verified elsewhere: `deploy-railway.yml` runs the same authenticated proof against its own SHA after deploying (its lines near 379 to 398), and `verify-deploy-comment.yml` runs after "Deploy to Railway" and checks `buildSha`. Production is healthy: `curl https://thumbgate.ai/health` shows `buildSha` `c39f8b0...`, version `1.80.0`.

So the check was measuring "is my push live yet", which is false by design, not whether production is broken.

## Goals and non-goals

- Goal: the verify job runs after a production deploy and only passes when production serves a build at or after the deployed commit and that build passes the authenticated proof.
- Not a goal: weakening the authenticated proof. It keeps requiring the exact SHA and version.
- Not a goal: changing the Railway deploy workflow, `verify-deploy-comment.yml`, the health endpoint, or the verifier script.

## Plan

1. Change the trigger of `.github/workflows/deploy-verify.yml` from `push` (with path filters) to `workflow_run` of "Deploy to Railway" (`types: [completed]`, `branches: [main]`), keeping `workflow_dispatch`. The job runs only when the deploy run concluded `success` or on a manual dispatch.
2. Define job env `TARGET_SHA` as the deploy run's `head_sha` (the main commit the hourly deploy built), or `github.sha` for a manual dispatch. Check out that commit, and use `TARGET_SHA` instead of `GITHUB_SHA` everywhere, including the PR-comment steps.
3. Health wait: the existing 180 second sleep becomes 60 seconds (the deploy workflow already waited for the deployment). Then poll `/health` for up to 600 seconds (wall clock, 15 second sleep, 10 second curl limit) until `"version"` matches and `buildSha` is `TARGET_SHA` or a descendant of it (`git merge-base --is-ancestor "$TARGET_SHA" "$served"` after `git fetch origin main`). A descendant is accepted because a later push can be what the hourly deploy actually shipped, and docs-only pushes also change the served SHA.
4. On a match, write `build_sha=<served sha>` to `$GITHUB_OUTPUT`. The authenticated proof gets `--expected-sha=<served sha>`, so it still requires an exact, real production build; the check passes only when production reports a build at or after `TARGET_SHA` and that build passes the proof.
5. If the deadline passes with no matching build, the step fails and the failure comment says the build containing this commit was not seen within 10 minutes (the old text said "12 x 15s" and named only the version). There is no "superseded" pass.
6. Job `timeout-minutes` goes from 15 to 35. Worst case sums to about 29 minutes: 1 minute sleep, up to about 10.5 minutes of waiting (the deadline is checked at the top of the loop, so it can overshoot by one 25 second round), the proof (7 checks, each up to 6 attempts at about 25 seconds, so up to about 16 minutes in a full-outage worst case; about 5 seconds when healthy), and about 2 minutes for the dashboard, marketing and learn steps.

## Alternatives

- Keep the push trigger and wait longer: production can take well over an hour to catch up, so runs would hold a runner that long and `cancel-in-progress` would cancel most of them before they finish.
- Skip the proof when `main` moved on (an earlier draft): rejected by review. Path-filtered pushes (docs-only) start no replacement run, so the commit would go green with no proof. Concurrency already cancels older runs when a newer matching push starts one, so that logic was either dead or unsound.
- Rely on the existing `concurrency` group alone: it handles the matching-push case but not the failing night's case, a single push whose rebuild is slow, nor a docs-only push that replaces the build.
- Raise `--max-attempts` in the verifier script: leaves the version-only wait in place and hides which phase failed.
- Drop the SHA requirement from the proof: it exists so a stale container cannot pass production proof.
- Query the Railway deployments API for this commit: needs a Railway token in CI that does not exist today; `/health.buildSha` is already the customer-visible truth.

## Risks and mitigations

- `/health.buildSha` is set by `deploy-railway.yml` as the environment variable `THUMBGATE_BUILD_SHA` (`railway variables set --skip-deploys`), not derived from the code in the container, so it can briefly name a build before its code runs. The same stamp is what the deploy workflow's own checks and `verify-deploy-comment.yml` already trust; this check adds no new trust, and the authenticated proof exercises real search and export behavior on the live container.
- A descendant build that reverts or breaks this commit's change passes the ancestry check but must still pass the exact-SHA proof and the route checks. A passing run means "production reports a build at or after this commit and it works", not "this commit's own change is live". That is the claim the deploy gate makes.
- Rolling-deploy flapping (one replica new, one old): the proof's `health_identity` check retries 6 times at 10 second spacing; a flap that outlasts it fails closed. A newer build landing between the wait and the proof can give a false red (the proof is pinned to the SHA seen at wait time); a re-run clears it.
- `git fetch` failure is tolerated (`|| true`); then only an exact match passes and the run waits or fails, never a false pass. `fetch-depth: 0` also fetches non-main refs, so a served SHA from an unmerged branch could pass ancestry if production ever deployed one; production deploys come only from `main` by `deploy-railway.yml`.
- A version bump after `TARGET_SHA` means `"version"` no longer matches `package.json` at `TARGET_SHA`, so the run times out red. The version bump commit is itself deployed and verified by its own later deploy run; accepted.
- Manual `workflow_dispatch` on an old SHA: it fails after 10 minutes when production serves a build that does not contain it; that is correct.
- Test coverage: `tests/deployment.test.js` asserts the workflow text (the `workflow_run` trigger, no `push`, `TARGET_SHA`, the `build_sha` hand-off, the ancestry check), not the shell behavior. The shell logic was exercised by hand (the `buildSha` extraction and `merge-base --is-ancestor`). Acceptance: the first run after the next hourly "Deploy to Railway" must log `at build <sha> (contains <sha>)` and the proof must pass.
- Rollback: revert this file; behavior returns to the push trigger.

## Accepted trade-offs

- A passing run proves production serves a build containing the commit, not that Railway built that exact commit; the proof checks the build that was actually served.
- Wait budget grows from 3 to 13 minutes in the worst case; runs that previously failed fast on a slow rebuild now wait.

## Detailed Implementation Plan

1. Edit the `on:` block, the header comment, the job `if:` and `env.TARGET_SHA`, the checkout `ref`, and the concurrency group (keyed on the deploy's `head_sha`) in `.github/workflows/deploy-verify.yml`.
2. Rewrite the step `Verify /health serves expected version and build` (id `health`) as in Plan items 3 to 5, and set `--expected-sha` of the authenticated proof step to `${{ steps.health.outputs.build_sha }}`.
3. Replace `context.sha` in both `github-script` steps with `process.env.TARGET_SHA`, update the failure comment text, set `timeout-minutes: 35`.
4. Update `tests/deployment.test.js` (the fail-closed test) for the trigger, `TARGET_SHA`, the `build_sha` hand-off and the ancestry check.
5. Verify with `node --test tests/deployment.test.js` (73 of 73) and a YAML parse, then the acceptance run in Risks.

## Files

- `.github/workflows/deploy-verify.yml`
- `tests/deployment.test.js`
- `docs/designs/2026-12-05-verify-wait-for-build-sha.md`
- `docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/concepts_brief.md` (the Elephant's brief, as the design-review process requires)
