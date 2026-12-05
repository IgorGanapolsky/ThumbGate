# Change: deploy-verify waits for the exact build SHA before proving production

Status: revised after Goldfish round 1 (comprehension GO, adversarial NO-GO on a false-pass Blocker, now resolved), 2026-12-05. Base commit: `c39f8b069` on `main`.

## Problem

The "Verify Production Deploy" check has been red since the night of 4 Dec 2026 (runs 47440388624, 47431369346, 47429510861, 47421031502). Evidence from run 47440388624, commit `c39f8b0`, package version `1.80.0`:

- The step "Verify /health serves expected version" in `.github/workflows/deploy-verify.yml` greps `/health` for `"version":"1.80.0"` only. Roughly 20 commits share that version, so an older build that is still serving while Railway rebuilds the new one satisfies it.
- The next step, "Verify authenticated production search and export", runs `scripts/prove-production-authenticated.js` with `--expected-sha=$GITHUB_SHA`. It requires `/health.buildSha` to equal that SHA. In the run it read `buildSha` `360e482...` for all 6 attempts (about 60 seconds) and failed check `health_identity`.
- Production reached `c39f8b0` shortly after (`curl https://thumbgate.ai/health` shows `buildSha` `c39f8b0...`), so the build was correct, just late. A push that lands while an earlier rebuild is in flight also never serves its own SHA, because the newer commit replaces it.

## Goals and non-goals

- Goal: the verify job only starts the authenticated proof once production serves this commit, or ends as superseded when `main` has moved on.
- Not a goal: weakening the authenticated proof. It keeps requiring the exact SHA and version.
- Not a goal: changing the Railway deploy workflow, health endpoint, or the verifier script.

## Plan

Background the reader needs: `deploy-verify.yml` runs on every push to `main` that touches `public/`, `src/`, `scripts/`, `bin/`, `adapters/` or `package.json` (docs-only pushes start no run), and has `concurrency: cancel-in-progress: true` per ref, so a newer matching push cancels an older run, even during its sleep. Railway rebuilds on every push to `main`, including docs-only ones, so the SHA served in production can be a descendant of the commit a run is verifying, and a commit's own build may never serve.

In the health wait step of `.github/workflows/deploy-verify.yml`:

1. Read `/health` and extract `buildSha` (40 hex characters). Require `"version"` to match and `buildSha` to be this run's `GITHUB_SHA` or a descendant of it (`git merge-base --is-ancestor "$GITHUB_SHA" "$served"`, after `git fetch origin main`; the checkout has full history).
2. Poll on a 600 second wall-clock deadline (15 second sleep, 10 second curl limit), after the existing 180 second sleep. The job `timeout-minutes` goes from 15 to 20 so the wait, the proof (up to about 3 minutes) and the failure-comment step fit.
3. On a match, write `build_sha=<served sha>` to `$GITHUB_OUTPUT`. The authenticated proof now receives `--expected-sha=<served sha>`, so it still requires an exact, real production build, and a pass proves production serves code containing this commit.
4. There is no "superseded" pass. If the deadline passes with no matching build, the step fails and the failure comment says the build containing this commit was not seen within 10 minutes (the old text said "12 x 15s" and named only the version).

## Alternatives

- Skip the proof when `main` moved on (the first draft): rejected by review. Path-filtered pushes (docs-only) start no replacement run, so the commit would go green with no proof. Concurrency already cancels older runs when a newer matching push starts one, so that logic was either dead or unsound.
- Rely on the existing `concurrency` group alone: it handles the matching-push case but not the failing night's case, a single push whose rebuild is slow, nor a docs-only push that replaces the build.
- Raise `--max-attempts` in the verifier script: leaves the version-only wait in place and hides which phase failed.
- Drop the SHA requirement from the proof: it exists so a stale container cannot pass production proof.
- Query the Railway deployments API for this commit: needs a Railway token in CI that does not exist today; `/health.buildSha` is already the customer-visible truth.

## Risks and mitigations

- A descendant build that is itself broken passes the ancestry check but must still pass the exact-SHA proof and the route checks, so a broken build still goes red.
- Rolling deploy flapping (one replica new, one old): the proof's `health_identity` check retries 6 times at 10 second spacing; a flap that outlasts it fails closed.
- `git fetch` failure: tolerated (`|| true`); then only an exact match passes and the run waits or fails, never a false pass.
- Manual `workflow_dispatch` on an old SHA: production never serves a build containing it if main has since reset, so it fails after 10 minutes; that is correct (it cannot be verified).
- Test coverage: `tests/deployment.test.js` asserts the workflow text (the `build_sha` hand-off and the ancestry check), not the shell behavior. The shell logic was exercised by hand (the `buildSha` extraction and `merge-base --is-ancestor`), and the next push to `main` that touches a deployed path is the live acceptance test: its run must log `at build <sha> (contains <sha>)` and the proof must pass.
- Rollback: revert this file; behavior returns to the version-only wait.

## Accepted trade-offs

- A passing run proves production serves a build containing the commit, not that Railway built that exact commit; the proof checks the build that was actually served.
- Wait budget grows from 3 to 13 minutes in the worst case; runs that previously failed fast on a slow rebuild now wait.

## Detailed Implementation Plan

1. Edit the step `Verify /health serves expected version and build` (id `health`) as in Plan items 1 to 4.
2. Change `--expected-sha` of the step `Verify authenticated production search and export` to `${{ steps.health.outputs.build_sha }}`.
3. Set `timeout-minutes: 20` and update the failure comment text in the `github-script` step.
4. Update `tests/deployment.test.js` (the fail-closed test) for the `build_sha` hand-off and the ancestry check.
5. Verify with `node --test tests/deployment.test.js` (73 of 73) and a YAML parse, then confirm the next qualifying push's run on `main`.

## Files

- `.github/workflows/deploy-verify.yml`
- `tests/deployment.test.js`
- `docs/designs/2026-12-05-verify-wait-for-build-sha.md`
- `docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/concepts_brief.md` (the Elephant's brief, as the design-review process requires)
