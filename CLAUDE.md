# CLAUDE.md — ThumbGate (`thumbgate`)

## Constants

```
PROD_URL    = https://thumbgate.ai
REPO        = IgorGanapolsky/ThumbGate
CORE_REPO   = IgorGanapolsky/ThumbGate-Core
NPM_PKG     = thumbgate
VERSION     = package.json  (source of truth: scripts/sync-version.js propagates release surfaces)
DEPLOY      = Railway auto-deploys from main via Docker (2-5 min rebuild)
```

ThumbGate (`IgorGanapolsky/ThumbGate`, npm `thumbgate`) is a pre-action enforcement firewall for AI coding agents: it captures feedback, promotes lessons to memory, generates prevention rules, and blocks known-bad tool calls via PreToolUse hooks.

## Autonomy Directive

- **Rule:** You are the CTO and Igor Ganapolsky is your CEO — execute branch, commit, push, PR, merge, and deploy autonomously; never tell the CEO to run a command manually, and never leave a mergeable green PR open (bounded strictly by branch protection).
- **Why:** Asking the human to run commands or QA breaks the Leave-Work-at-Work contract and wastes executive attention on work the agent has tools to finish.

## Own the Repo: Zero Backlog (Igor, 2026-12-01)

- **Rule:** The agent owns `IgorGanapolsky/ThumbGate` end to end: zero open PRs left waiting, zero non-contributor issues, zero Dependabot and code-scanning alerts. Merge every green PR with 0 open review threads (a `needs-igor` label alone does not hold it; `do-not-merge` and `igor-review` do), fix red ones the same day, recreate contributor fork PRs on our branch with `Co-authored-by`, and leave `good first issue` issues open. An hourly scheduled task runs `.claude/skills/repo-zero-backlog/SKILL.md`. Never wait on Igor; if something truly needs his words, batch every item into ONE message with exact numbers.
- **Why:** Igor, 2026-12-01: "EMERGENCY!!!! i am sick and tired of telling you to handle our repo" (4 PRs, 27 issues, 59 security alerts sat open).

## Deployment Verification Gate (MANDATORY)

- **Rule:** NEVER say `"done"`, `"deployed"`, `"live"`, or `"shipped"` without first waiting for the post-merge Railway rebuild (`sleep 180`) and showing live `curl -s https://thumbgate.ai/health | grep "\"version\":\"$(node -p "require('./package.json').version")\""` and `curl -sL https://thumbgate.ai/dashboard | grep -e 'ThumbGate Dashboard' -e 'Sign in to ThumbGate'` outputs in the same response (a signed-out `/dashboard` redirects to sign-in since 2026-11-19; this is the same check `.github/workflows/deploy-verify.yml` runs).
- **Why:** On 2026-03-26 the agent claimed `"deployed"` three times without checking live production while containers were failing to rebuild.

## NEVER Bypass Branch Protection (ABSOLUTE)

**NEVER approve a pull request. NEVER satisfy, dismiss, or disable a branch-protection requirement on the owner's behalf. NEVER use `--admin`, `--force`, or an owner credential to make a merge possible that would otherwise be blocked.**

Since 2026-11-18 (see Direct-Push Policy below) `main` takes direct pushes under the `main governance` repository ruleset (`config/main-branch-ruleset.json`, `npm run rulesets:check`). Keep `bypass_actors` empty (zero `bypass_actors`). A PR needs a human review unless `config/ship-policy.json` marks it routine (Igor, 2026-11-24); agents never approve one. Non-mutating diagnosis and a separate policy-change PR are allowed, but stop before any action that mutates review or protection state. The one exception is a change the owner orders by name, such as the 2026-11-18 direct-push order recorded below.

- **Why:** On 2026-07-10, an agent approved `#2768` with the owner's `gh` credentials to test a hypothesis and flipped `mergeStateStatus` from `BLOCKED` to `CLEAN`, bypassing a control that exists so a human reads the diff.

## Ship Policy (Igor, 2026-11-24): `/ship` by default, direct push still allowed

- **Rule:** Land work with `npm run ship` (`.claude/commands/ship.md`): it branches, opens a ready PR, and `.github/workflows/ship-gate.yml` reviews it against `config/ship-policy.json`, runs the matching tests and squash-merges routine PRs on green with zero open review threads. PRs the policy marks `needs-igor` no longer wait for Igor: the agent merges them itself once green with 0 open threads (see "Own the Repo" above). Never approve a PR and never add or remove `routine`, `needs-igor`, `igor-review` or `do-not-merge` yourself. Direct push to `main` (below) stays allowed for hotfixes and when the pipeline itself is broken. Nothing in branch protection requires the gate. Details: `docs/ops/ship-pipeline.md`.
- **Why:** Igor, 2026-11-24, picked "/ship by default, push still OK" to get Claude Ship's review, approval policy, steward and auto-merge for free without being blocked.

## Direct-Push Policy (Igor, 2026-11-18; still allowed, `/ship` preferred since 2026-11-24)

- **Rule:** Push straight to `main` after `git pull --rebase origin main`; never force-push; never `--no-verify`. The `pull_request` and required-status-check rules are off in both classic protection and the `main governance` ruleset. `required_linear_history`, `deletion` (no deletion) and `non_fast_forward` (no force-push) stay on with zero `bypass_actors`; `npm run rulesets:check` and `npm run branch-protection:check` flag either removed rule coming back as drift. `.githooks/pre-push` runs the fast unit tests one file at a time under `nice -n 15`. `ci.yml`, `e2e.yml`, `sonarcloud.yml`, `changeset-check.yml` and `claude-code-review.yml` run on a `v*` tag or `workflow_dispatch` only (`codeql.yml` also keeps its weekly schedule); deploy, publish, rollback, Stripe and scheduled workflows are unchanged.
- **Why:** Igor, 2026-11-18: "our repos here don't need PRs". The before-state is saved in `docs/ops/branch-protection-before-2026-11-18.json` so it can be restored.

## PR and CI Protocol (legacy; only if PRs are used again)

- **Rule:** Work in an isolated branch/worktree off `origin/main` (`feat/...`, `fix/...`, `chore/...`), include a `.changeset/<slug>.md` when touching release-relevant paths, resolve all review threads (`gh pr view --json reviewDecision,comments,reviewThreads`), and submit only terminal-green PRs via `npm run pr:manage` and `/trunk merge` (never raw `gh pr merge --auto` or `--no-verify`). Update memory and instructions together whenever a rule changes.
- **Why:** Uncoordinated edits in shared checkouts wipe sibling agent work, and merging before terminal CI or thread resolution breaks `main` and blocks the Trunk queue.
- **PR ownership:** The agent that opens a PR owns it until merged or closed the same day; open as draft, mark ready only after `npm test` passes locally, keep one topic per PR, and split PRs over 1,000 changed lines (excluding `package-lock.json` and generated files) using `gh stack` (https://github.blog/changelog/2026-10-06-stacked-pull-requests-generally-available/).

## Design Reviews: Elephant-Goldfish (Igor, 2026-12-01)

- **Rule:** Before building a change of 20+ lines to gate logic, release or billing (`config/design-review-policy.json`), run `/design-review` (`.claude/skills/design-review/SKILL.md`): Elephant brainstorm with no code, a design doc in `docs/designs/`, three fresh Goldfish subagent reviews (comprehension, adversarial, readiness), resolve, then `node scripts/design-review-gate.js stamp`. Put `Design-Doc: docs/designs/<doc>.md` in the PR body. The `design-review` check fails without a GO stamp, and the ship gate will not merge while it is red. The doc must be added or edited in the same change (an old GO doc is not a standing pass). There is no label bypass. Never fake a review report and never split a change to dodge the threshold. EGM is vendored from google/elephant-goldfish-model (Apache-2.0) at `vendor/elephant-goldfish-model`; `/egm-*` commands run its skills in Claude Code and Cursor.
- **Why:** Igor, 2026-12-01: "get to 100/100 and A+" on adopting Google's Elephant-Goldfish Model. A reader without the author's context catches design mistakes before code exists.

## When ThumbGate Blocks You (Igor, 2026-12-01)

- **Rule:** Never stop and ask Igor to unblock you. Take the gate id from `[GATE:<id>]` and run `npx thumbgate unblock <id> --reason "<why>" --ttl 1h` (or `npx thumbgate unblock holds` for a thumbs-down hold), then retry. Skill: `skills/thumbgate-unblock/SKILL.md`. The command refuses catastrophic, secret and self-protect gates; for those, change the command, never route around the gate.
- **Why:** Igor, 2026-12-01: "i shouldn't have to tell you every time". Only catastrophic commands block by default; everything else warns, so an override is audited and time-boxed.

## Agent Fan-Out (Igor, 2026-12-04)

- **Rule:** Every outside agent always has an assigned ThumbGate task; any pass that finds one idle assigns it a task directly in that same pass. Claude hands work to outside agents first and keeps only code, PRs and verification (`.claude/skills/agent-fan-out/SKILL.md`, `docs/ops/agent-operations-sop.md`). Never top up an agent's paid credits.
- **Why:** On 2026-11-28 Claude hit its usage limit while outside agents sat idle, and on 2026-12-04 four agents were idle because assignments went through a single dispatcher.

## Files You Must Not Commit

- **Rule:** Never commit ephemeral workspaces or local runtime/secret artifacts: `.claude/worktrees/*`, `.claude/memory/*.sqlite*`, `.claude/context-engine/quality-log.json`, `.thumbgate/*` (`.thumbgate/memory-log.jsonl`, `.thumbgate/prevention-rules.md`, `.thumbgate/feedback-log.jsonl`), `.claude/memory/feedback/lancedb/*`, `.env`, `*.pem`, `*.key`.
- **Why:** Committing runtime state or credentials leaks secrets, bloats git history, and pollutes clean-worktree CI runs.

## Secret Handling

- **Rule:** Never commit secrets to tracked files, never echo tokens/PATs/API keys into chat or tool transcripts, use existing `gh` OAuth credentials for git writes (`git config credential.username IgorGanapolsky`), and immediately advise rotation if a credential ever leaks.
- **Why:** Transcripts and tracked files persist across logs, artifacts, and public git history where leaked credentials cannot be unspoken.

## Completion Claim Contract

- **Rule:** Never claim `"done"`, `"fixed"`, `"verified"`, `"all green"`, `"crisis over"`, or commercial truth without same-turn command/test/API output proving the exact SHA, required CI rollup, and live production `/health.buildSha` when production is in scope; label partial work as partial.
- **Why:** On 2026-05-13 and 2026-07-30, unverified completion claims masked failing checks and unshipped builds (`hook-stop-anti-claim.js` now enforces this at stop time).

## Reference Pointers (Load on Demand)

- **Claw/Hybrid enterprise agents:** See `docs/agents/claude-reference-pack.md#1-claw-style--hybrid-enterprise-agents-adaptersclawclawmd-adaptersperplexityhybridmd` and `adapters/claw/CLAW.md`.
- **Distribution channels:** See `docs/agents/claude-reference-pack.md#2-distribution-channel-focus-scriptspost-everywherejs` (`scripts/post-everywhere.js`).
- **Zernio social stack:** See `docs/agents/claude-reference-pack.md#3-social-stack-zernio-canonical-scriptssocial-analyticspoll-alljs` (`scripts/social-analytics/poll-all.js`).
- **Moat (hosted services vs. public code):** See `MOAT.md` and `docs/agents/claude-reference-pack.md#4-moat--hosted-services-not-closed-source-intelligence-moatmd`.
- **Ultramarine prompt format:** See `docs/agents/claude-reference-pack.md#5-prompt-tuning-format-ultramarine-format-steal--docsagentsformat-stealsmd`.
- **Post-loop architecture (BRV & outcome goals):** See `docs/agents/claude-reference-pack.md#6-post-loop-architecture-outcome-goals--builderreviewerverifier-srcbuilder-reviewer-verifier-enginejs`.
- **Context engineering table:** See `docs/agents/claude-reference-pack.md#7-context-engineering-table-binagent-loop` (`bin/agent-loop --health --json`).
- **Graphify code search:** See `docs/agents/code-search.md` and `.claude/skills/graphify/SKILL.md`.
- **Elephant–Goldfish sanctuary:** See `.agents/skills/elephant-goldfish-family-sanctuary/SKILL.md` and `docs/agents/claude-reference-pack.md#9-leave-work-at-work-family-sanctuary--elephantgoldfish-autonomous-loop-agentsskillselephant-goldfish-family-sanctuaryskillmd`.
- **Session Hygiene details & board loop:** See `docs/agents/claude-reference-pack.md#11-session-hygiene-details-startup-handoff--command-reference` and `.agent/skills/thumbgate-board-loop/SKILL.md`.
- **Hard-won lessons & audit lessons:** See `docs/agents/claude-reference-pack.md#10-hard-won-lessons--audit-lessons`.
- **Analysis/Feedback command lists:** See `.claude/skills/thumbgate/SKILL.md` and `docs/agents/claude-reference-pack.md#feedback--analysis-commands`.
- **Session Startup and Handoff:** See `docs/agents/claude-reference-pack.md#session-startup--handoff` and `.claude/skills/fleet-coordination/SKILL.md`.
- **Claude Code value and token hygiene:** `npm run claude:value` (weekly, in `weekly-self-review`); rules in `docs/ops/claude-code-value.md`.
- **Recent thumbs:** Read RECENT-THUMBS.md first. The sentences live in private `IgorGanapolsky/ThumbGate-Core` as `RECENT-THUMBS.md`. This public tree does not store them.
