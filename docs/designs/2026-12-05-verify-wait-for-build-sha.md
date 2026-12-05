# Change: deploy-verify waits for the exact build SHA before proving production

Status: proposed, 2026-12-05. Base commit: `c39f8b069` on `main`.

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

In the health wait step of `.github/workflows/deploy-verify.yml`:

1. Match both `"version":"<version>"` and `"buildSha":"<GITHUB_SHA>"` in the `/health` body.
2. Poll up to 40 times at 15 seconds (about 10 minutes, after the existing 180 second sleep).
3. Every 4th attempt, read the tip of `main` with `git ls-remote origin refs/heads/main`. If it differs from `GITHUB_SHA`, print a notice, set outputs `ok=true` and `superseded=true`, and exit 0. The newer commit's own run verifies production.
4. Skip the authenticated proof step when `steps.health.outputs.superseded == 'true'`. The dashboard, marketing and learn steps are cheap reads and still run.
5. If the budget runs out without a match and `main` has not moved, exit 1 with the existing failure message, now naming the build SHA.

## Alternatives

- Raise `--max-attempts` in the verifier script: leaves the workflow wait wrong and hides which phase failed.
- Drop the SHA requirement from the proof: it exists so a stale container cannot pass production proof.
- Cancel older runs with a `concurrency` group: the repo already has other workflows depend on per-commit results, and cancelled runs would still need a pass or fail signal for the commit.

## Detailed Implementation Plan

1. Edit the step `Verify /health serves expected version` (id `health`) as in Plan items 1 to 3. `GITHUB_SHA` is already in the job environment; the checkout uses `fetch-depth: 0` and has `origin`.
2. Add `if: steps.health.outputs.superseded != 'true'` to the step `Verify authenticated production search and export`.
3. Verify with `node --test tests/deployment.test.js`, a YAML parse, then watch the next push's run on `main` finish green at `buildSha` equal to its SHA.

## Files

- `.github/workflows/deploy-verify.yml`
- `docs/designs/2026-12-05-verify-wait-for-build-sha.md`
- `docs/designs/reviews/2026-12-05-verify-wait-for-build-sha/concepts_brief.md`
