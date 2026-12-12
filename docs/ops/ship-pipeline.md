# Ship pipeline (free Claude Ship equivalent)

Igor chose on 2026-11-24: `/ship` is the default way agents land work on `main`; direct push stays allowed. Nothing here is a required check in branch protection, so nothing can block Igor.

| Claude Ship part | Free equivalent here |
| --- | --- |
| Claude Approvals (policy file) | `config/ship-policy.json` + `scripts/ship-policy.js`. Routine PRs merge without a human; sensitive paths, big diffs, unknown authors, forks, deleted tests and secret-looking lines get `needs-igor`. Read from `main` only, so a PR cannot loosen its own policy. |
| Auto-merge on green | `.github/workflows/ship-gate.yml` `merge` job: waits for every non-optional check, refuses while any review thread is open, squash-merges `--match-head-commit` the exact tested SHA, then dispatches `deploy-railway.yml` if the merge used `GITHUB_TOKEN`. |
| Code Review on every PR | Two layers: the gate's sticky deterministic review comment (policy reasons, risky added lines with file:line, missing tests), and CodeRabbit (`.coderabbit.yaml`, free on public repos). Open CodeRabbit threads block the merge until fixed or resolved. |
| PR Steward | `pr-stale-sweeper.yml` (every hour, now "steward"): never closes. Merge-updates branches 3+ commits behind `main` (read from the REST compare API, since `main` has no up-to-date rule and GitHub never reports `BEHIND`), creates its labels if missing, labels `needs-fix` (red > 24h), `stale` (draft idle > 3d), `needs-rebase` (conflict), and re-dispatches the gate for open `routine` PRs (resolving a thread fires no Actions event). The "ThumbGate PR steward (4x daily)" scheduled Claude Code session (1:41, 4:41, 7:41 and 10:41 PM ET, since 2026-11-25) merges main into every open PR including needs-igor ones, resolves conflicts, fixes red checks, splits PRs over 1,000 lines, closes exact duplicates, answers review threads, and pushes. |
| `/ship` | `npm run ship` / `.claude/commands/ship.md`: branch, push, open or reuse the PR, wait, report with exit codes an agent can loop on. |

Labels: `routine` and `needs-igor` are set by the gate and recomputed every run. `igor-review` (Igor) always requires Igor; the gate never removes it. `do-not-merge` (Igor) holds a PR. `automerge` lets a branch without a routine prefix through the prefix rule. Igor approving the head commit of a bot-authored PR overrides path and size rules, never a secret finding.

Cost: ThumbGate is a public repo, so GitHub-hosted Actions minutes are free. The gate runs `npm ci` plus the fast guards and the tests matching the changed files, one file at a time, with a 20 minute cap. The full `ci.yml` suite still runs only on `v*` tags or by hand.

Copy-only PRs: a PR whose every file is page copy, docs, `.changeset` notes or tests (`copyOnly.paths` in `config/ship-policy.json`, legal pages excluded) is held to the larger copy-only size limits (4,000 lines, 200 files) instead of 1,000 lines and 40 files, so a page sweep merges on green without Igor. Every other rule still applies.

Known gaps vs. real Claude Ship: the steward that edits code is an agent session four times a day (the label-and-update half runs every hour); review is CodeRabbit's free tier plus Codex, not Claude, and CodeRabbit's free tier rate-limits after a burst of PRs (Codex still reviews each new PR); the gate picks tests by file name and by which tests `require` or read a changed file, capped at 60, so an indirect dependency can still be missed until the release-tag suite; agents act with Igor's GitHub identity, so the gate cannot tell an agent label from Igor's (agents are told never to touch the override labels); ai-operations-agency is not set up (private repo, out of Actions minutes).

## Direct-push settings (moved from CLAUDE.md, 2026-12-04)

The `pull_request` and required-status-check rules are off in both classic protection and the `main governance` ruleset. `required_linear_history`, `deletion` and `non_fast_forward` stay on with zero `bypass_actors`; `npm run rulesets:check` and `npm run branch-protection:check` flag either removed rule coming back as drift. `.githooks/pre-push` runs the fast unit tests one file at a time under `nice -n 15`. `ci.yml`, `e2e.yml`, `sonarcloud.yml`, `changeset-check.yml` and `claude-code-review.yml` run on a `v*` tag or `workflow_dispatch` only (`codeql.yml` also keeps its weekly schedule); deploy, publish, rollback, Stripe and scheduled workflows are unchanged. Legacy PR flow (only if Trunk is used again): `npm run pr:manage` and `/trunk merge`, never raw `gh pr merge --auto`.

## Netlify PR previews (2026-12-04)

Every PR gets a free Netlify deploy preview of `public/` (project `thumbgate`, free plan), linked in a PR comment and posted as one line to Slack `#netlify`. Use it to check page changes before merge; production stays on Railway. Production builds on Netlify cost 15 of 300 monthly credits, so `deploy/netlify/ignore.sh` runs them only when `netlify.toml` or `deploy/netlify/` change. Setup: `deploy/netlify/README.md`.

## Linear keys on PRs (2026-12-05)

Linear's GitHub integration links a PR to an issue, and moves the issue on merge, only when the issue key (for example `AGENT-3702`) is in the PR title, the branch name or the body (`Closes AGENT-3702`). Linear's free plan has no automations, so this is the only free way to keep issues current without an agent re-checking them. When a task came from a Linear issue, put its key in the PR title or body and use Linear's suggested branch name (`agent-3702`) when you can. Never create an issue only to have a key to cite; the free plan caps the workspace at 250 issues.

## Verification receipt in the PR body

`npm run ship` puts a "Verification receipt" in the PR body when you pass no `--body-file` (`scripts/pr-receipt.js`, also `node scripts/pr-receipt.js --base origin/main`). It reports the evidence depth (none, unit, integration) from the tests the gate will pick, flags a touched contract surface (OpenAPI, specs, conformance, adapters, receipt and ledger code, gate configs), and says plainly what it does not verify. The idea comes from The New Stack on Claude Ship: review is the cheapest signal, not proof, and approval scope should widen only as verification gets deeper. The receipt also has a "ThumbGate activity on this branch" block read from the local audit log through `scripts/recap.js` (blocks, overrides, warnings, thumbs-down count, a row digest, and the exact window bounds) and the hosts that are advisory only. Blocks never become commits, so this is where a reviewer sees them. The log is per machine: with no records the receipt says so instead of implying nothing was blocked, and it never prints lesson text. It is a reviewer aid only and does not change any merge rule.

## Evidence depth in the gate comment

The ship-gate comment carries one line after the list of tests the gate ran: `Evidence depth: <none|unit|integration> (by test file name): N chosen tests, M baseline. Contract surface: <files|none>.` "Chosen" tests are the ones picked for the diff, not the always-run baseline (`fastTests`), and only files that already exist on `main` count, so a PR cannot add an empty test to raise its own depth. The depth comes from test file names (`e2e`, `integration`, `journey`, `smoke`, `conformance`, `proof` mean integration), so it says what kind of test ran, not that it exercises an older reader. A contract surface is any file matching `evidence.contractPaths` in `config/ship-policy.json`, including deleted and renamed ones. Design: `docs/designs/2026-12-07-ship-gate-evidence-depth.md`.

`evidence.mode` is `observe` (shipped): the line is informational and an extra note says when enforce mode would have sent the PR to a person. In `enforce`, a PR that would otherwise auto-merge goes to `needs-igor` when it touches a contract surface with less than integration evidence, and an evidence computation failure also goes to a person. An owner approval of the head commit still overrides it, and `hold` is never changed. Only the exact string `enforce` enables this. Enforce is advisory against an adversarial author, because editing an existing integration-named test still counts. It guards against honest oversight.

Flip to `enforce` in a separate reviewed policy PR only after at least 30 PRs or 14 days (whichever is later) of observe data, and only if the "would be sent to a person" note appears on at most 15% of PRs and a hand check of the five most recent such PRs finds no false holds. Read the data from the sticky comments or `node scripts/ship-policy.js evaluate --pr <n> --json` (the `evidence` field). `npm run ship` PR bodies carry the same depth in the "Verification receipt" block, computed on your branch.

## Production deploys: about one an hour (2026-12-12)

The production Railway service has a volume at `/data`, and Railway never runs two containers on one volume. Every deploy therefore stops the old container before the new one answers, which gave about 20 seconds of 502s on 2026-12-12 at 2:29 PM ET (`overlapSeconds` and the healthcheck cannot prevent it). The scheduled `deploy-railway.yml` already runs hourly. Do not dispatch it after every merge: batch merges and dispatch it by hand at most about once an hour, unless the fix is urgent.
