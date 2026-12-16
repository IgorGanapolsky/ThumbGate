# CI providers: GitHub Actions, Depot, RWX, Buildkite

Status as of 2026-12-15 10:40 PM ET. Written by ThumbGate Scout. Trial configs live on draft PR #6437 (`claude/project-thread-t7v3cn`, opened by a Claude thread at 10:08 PM ET): `.rwx/ci.yml`, `.depot/workflows/ci-trial.yml`, `.buildkite/pipeline.yml`. This doc does not duplicate them.

## Rule: one primary, no triple runs

GitHub Actions stays the only CI that runs on every push and pull request, and the only required CI. The repo is public, so standard GitHub-hosted runners cost nothing here. Depot, RWX and Buildkite are trial comparisons of the same `npm test` suite. Nothing moves off GitHub Actions, and no GitHub Actions job is removed, until one provider has run the full suite green and faster than GitHub Actions.

## Accounts and trial terms

| Provider | Account | Terms found | End |
| --- | --- | --- | --- |
| Depot | org "Max Smith KDP LLC" (`gbx0xxh1kn`), trial email to iganapolsky@gmail.com, 2026-12-15 9:53 PM ET | Pricing page: "START A 7-DAY TRIAL" | About 2026-12-22 9:53 PM ET if the 7-day trial applies. The email gives no end date or end behavior. |
| RWX | org "Max Smith KDP LLC", igor@igorganapolsky.com | Docs: "Eligible new accounts receive $100 in trial credits"; pricing page: "Start with $100 free credit" | No end date published; credit-based. |
| Buildkite | org "Igor Ganapolsky", Free plan | Free plan: Linux AMD64 hosted agents, up to 2,000 vCPU minutes/month | No trial end; free tier. |

No payment details were entered and nothing was upgraded.

## What is connected

- **RWX**: GitHub app installed. It posts the commit status `RWX: ci.yml (pull request)` on #6437.
- **Depot CI**: runs on ThumbGate. A CLI run and an API-triggered run both executed, and the check `Depot CI trial / test` (app `depot-code-access`) appeared on #6437.
- **Depot GitHub Actions runners** (`runs-on: depot-ubuntu-latest` inside `.github/workflows`): **not confirmed connected**. No job has run on a Depot runner label. Do not switch any `runs-on` until a test job on a Depot runner label finishes.
- **Buildkite**: pipeline `thumbgate-ci-trial` on the Entire mirror of ThumbGate. Builds 4 and 5 reported to Entire trail #2662 as the `buildkite` gate.
- **Entire**: supports Depot, Buildkite and RWX as CI plugins for repos on Entire. Buildkite results show on the trail. No Depot or RWX result showed on trail #2662.

## Real timings of `npm test`

| Provider | Run | `npm test` step | Result |
| --- | --- | --- | --- |
| GitHub Actions | CI run 49703810848 (main, 9:42 PM ET) | 584 s | failure |
| GitHub Actions | CI run 49707596345 (10:09 PM ET), stopped early at `test:public-core-boundary` | 442 s | failure |
| GitHub Actions | CI run 49708537269 (main fb21407, 10:16 PM ET), reached `test:doc-word-count` | 954 s | failure |
| Depot CI | run 3vkhnqsncq on 2 vCPU `depot-ubuntu-latest`, reached `test:outreach-ledger` | 758 s (job 830 s) | failure, 20+ failing tests |
| Depot CI | run b68vgq0zd1 (Scout CLI run, 10:21 PM ET), stopped at `test:api` | 30 s | failure, partial run, not comparable |
| RWX | latest run on #6437 head 4c255eb | failed after 3 min | failure |
| Buildkite | builds 4 and 5 | duration not readable without Buildkite login | failure |

The suite is red on main right now, so no provider has a green full-suite time. On the runs that went deep into the suite, Depot (758 s) was faster than GitHub Actions (954 s) but slower than earlier GitHub Actions runs. That is one sample per provider, not a verdict.

## Where GitHub Actions time goes (run history, 2026-12-09 to 2026-12-16)

Wall-clock time per workflow run, from the GitHub API. The API returns at most 1,000 runs per workflow, so ship-gate and design-review cover only about the last 4.3 days.

| Workflow | Runs | Wall minutes | Median run |
| --- | --- | --- | --- |
| ship-gate.yml | 1,000 (capped) | 1,667 | 1.9 min |
| deploy-railway.yml | 210 | 376 | 2.2 min |
| ci.yml (full suite, manual or tags only) | 45 | 348 | 7.2 min |
| publish-claude-plugin.yml | 95 | 343 | 3.7 min |
| netlify-visual-check.yml | 303 | 335 | 0.9 min |
| design-review.yml | 1,000 (capped) | 332 | 0.3 min |

Inside ship-gate, the `test` job averaged 101 s over 10 sampled runs.

## Recommendation

1. Keep GitHub Actions as the primary and required CI.
2. Keep Depot CI manual (`workflow_dispatch` / `depot ci run`) so it never doubles a push.
3. Before #6437 merges, change `.rwx/ci.yml` so it does not run on every pull request (CLI or manual trigger only). As written it runs `npm test` on every PR next to GitHub Actions.
4. Keep Buildkite on the Entire mirror only, where it does not add a GitHub check.
5. Pick a primary trial provider only after one full green run. Then compare cached RWX runs, which is where RWX's cache-first design should win.

## Revert

Nothing in `.github/workflows` was changed, so there is nothing to revert there. To drop the trial configs after #6437 merges:

```
git rm -r .rwx .depot .buildkite && git commit -m "Remove CI trial configs"
```

If a workflow is later moved to Depot runners, revert it with:

```
git checkout origin/main -- .github/workflows/<file>.yml
```
