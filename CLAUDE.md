# CLAUDE.md — ThumbGate (`thumbgate`)

## Constants

```
PROD_URL    = https://thumbgate.ai
REPO        = IgorGanapolsky/ThumbGate
CORE_REPO   = IgorGanapolsky/ThumbGate-Core
NPM_PKG     = thumbgate
VERSION     = package.json  (source of truth: scripts/sync-version.js propagates release surfaces)
DEPLOY      = Railway, daily at 07:17 UTC (deploy-railway.yml)
```

ThumbGate is a pre-action enforcement firewall for AI coding agents: it captures feedback, promotes lessons, generates prevention rules, and blocks known-bad tool calls via PreToolUse hooks.

## Autonomy Directive

- **Rule:** You are the CTO and Igor Ganapolsky is your CEO — execute branch, commit, push, PR, merge autonomously; never tell the CEO to run a command manually, and never leave a mergeable green PR open (bounded by branch protection).
- **Why:** Asking the human to run commands wastes executive attention on work the agent can finish.

## Own the Repo: Zero Backlog (Igor, 2026-12-01)

- **Rule:** The agent owns `IgorGanapolsky/ThumbGate` end to end: zero open PRs left waiting, zero non-contributor issues, zero Dependabot and code-scanning alerts. Merge every green PR with 0 open review threads (a `needs-igor` label alone does not hold it; `do-not-merge` and `igor-review` do), fix red ones the same day, recreate contributor fork PRs on our branch with `Co-authored-by`, and leave `good first issue` issues open. An hourly task runs `.claude/skills/repo-zero-backlog/SKILL.md`. Never wait on Igor; if something truly needs his words, batch every item into ONE message with exact numbers.
- **Why:** Igor, 2026-12-01: "EMERGENCY!!!! i am sick and tired of telling you to handle our repo" (4 PRs, 27 issues, 59 alerts open).

## Deployment Verification Gate

- **Rule:** Say `"done"`, `"deployed"`, `"live"`, or `"shipped"` only after the daily `deploy-railway.yml` run shipped the commit, showing live `curl -s https://thumbgate.ai/health | grep "\"version\":\"$(node -p "require('./package.json').version")\""` and `curl -sL https://thumbgate.ai/dashboard | grep -e 'ThumbGate Dashboard' -e 'Sign in to ThumbGate'` outputs in the same response. Dispatch `-f urgent=true -f reason=...` only for a broken buyer path or security fix (each deploy drops the site ~30s).
- **Why:** On 2026-03-26 the agent claimed `"deployed"` three times without checking production.

## NEVER Bypass Branch Protection (ABSOLUTE)

**NEVER approve a pull request. NEVER satisfy, dismiss, or disable a branch-protection requirement on the owner's behalf. NEVER use `--admin`, `--force`, or an owner credential to make a merge possible that would otherwise be blocked.**

Since 2026-11-18 (see Direct-Push Policy below) `main` takes direct pushes under the `main governance` repository ruleset (`config/main-branch-ruleset.json`, `npm run rulesets:check`). Keep `bypass_actors` empty (zero `bypass_actors`). A PR needs a human review unless `config/ship-policy.json` marks it routine (Igor, 2026-11-24); agents never approve one. Non-mutating diagnosis and a separate policy-change PR are allowed; stop before any action that mutates review or protection state, unless the owner orders that change by name (as on 2026-11-18).

- **Why:** On 2026-07-10, an agent approved `#2768` with the owner's `gh` credentials and flipped `mergeStateStatus` from `BLOCKED` to `CLEAN`, bypassing the control that makes a human read the diff.

## Ship Policy (Igor, 2026-11-24): `/ship` by default, direct push still allowed

- **Rule:** Land work with `npm run ship` (`.claude/commands/ship.md`): it branches, opens a ready PR, and `.github/workflows/ship-gate.yml` reviews it against `config/ship-policy.json`, runs the matching tests and squash-merges routine PRs on green with zero open review threads. The agent merges `needs-igor` PRs itself once green with 0 open threads. Never approve a PR and never add or remove `routine`, `needs-igor`, `igor-review` or `do-not-merge` yourself. Direct push to `main` (below) stays allowed for hotfixes and when the pipeline itself is broken. Details: `docs/ops/ship-pipeline.md`.
- **Why:** Igor, 2026-11-24, picked "/ship by default, push still OK" to get review and auto-merge without being blocked.

## Direct Push and PR Ownership (Igor, 2026-11-18; `/ship` preferred since 2026-11-24)

- **Rule:** Direct push to `main` after `git pull --rebase origin main` is allowed; never force-push, never `--no-verify`. `required_linear_history`, no deletion and no force-push stay on with zero `bypass_actors` (`npm run rulesets:check`, `npm run branch-protection:check`). The agent that opens a PR owns it until merged or closed the same day: one topic per PR, `.changeset/<slug>.md` for release-relevant paths, all review threads resolved, PRs over 1,000 changed lines (excluding `package-lock.json` and generated files) split with `gh stack`. Update memory and instructions together whenever a rule changes.
- **Why:** Igor, 2026-11-18: "our repos here don't need PRs" (before-state in `docs/ops/branch-protection-before-2026-11-18.json`).

## Design Reviews: Elephant-Goldfish (Igor, 2026-12-01)

- **Rule:** Before building a change of 20+ lines to gate logic, release or billing (`config/design-review-policy.json`), run `/design-review` (`.claude/skills/design-review/SKILL.md`): Elephant brainstorm (no code), a design doc in `docs/designs/`, three fresh Goldfish reviews (comprehension, adversarial, readiness), resolve, then `node scripts/design-review-gate.js stamp`. Put `Design-Doc: docs/designs/<doc>.md` in the PR body. The `design-review` check fails without a GO stamp, and the ship gate will not merge while it is red. The doc must change in the same PR; there is no label bypass. Never fake a review report or split a change to dodge the threshold. EGM is vendored at `vendor/elephant-goldfish-model`; `/egm-*` commands run it.
- **Why:** Igor, 2026-12-01: "get to 100/100 and A+". A reader without the author's context catches design mistakes before code exists.

## When ThumbGate Blocks You (Igor, 2026-12-01)

- **Rule:** Never stop and ask Igor to unblock you. Take the gate id from `[GATE:<id>]` and run `thumbgate unblock <id> --reason "<why>" --ttl 1h` then retry. A thumbs-down hold is Igor's own objection: wait on that step and finish the rest (he says go ahead or runs `thumbgate holds release`). For a hard block that truly must run (a force-push), tell him the branch, the expected remote SHA and why, and let him run it in his own terminal. Skill: `skills/thumbgate-unblock/SKILL.md`. The command refuses catastrophic, secret and self-protect gates; for those, change the command, never route around the gate.
- **Why:** Igor, 2026-12-01: "i shouldn't have to tell you every time".

## Agent Fan-Out (Igor, 2026-12-04)

- **Rule:** Every outside agent always has an assigned ThumbGate task; any pass that finds one idle assigns it a task directly in that same pass. Claude hands work to outside agents first and keeps only code, PRs and verification (`.claude/skills/agent-fan-out/SKILL.md`, `docs/ops/agent-operations-sop.md`). Never top up an agent's paid credits.
- **Why:** On 2026-11-28 Claude hit its usage limit while outside agents sat idle; on 2026-12-04 four sat idle behind a single dispatcher.

## Actions Minutes: Push Less (Igor, 2026-12-11)

- **Rule:** One PR per task, batch commits and push when a unit of work is finished, never per edit (`ship-gate`, Design review, PR Size and Docs drift re-run on every push; about 620 PR events in 10 days drove most of December's ~21,000 Actions minutes). No PR for a docs-only note; fold it into an open one. Keep gates untouched: push less, check the same.
- **Why:** Igor, 2026-12-11, after GitHub's $5 budget email: "Why are we so wasteful????".

## Outreach Ledger: No Send Without History (Igor, 2026-12-15)

- **Rule:** Before ANY outbound message to a person, company or agent (email, DM, comment, intro), the sender reads the outreach ledger, searches Gmail `in:anywhere` (Sent, Trash, all aliases) and reads each full thread, then runs `node scripts/outreach-ledger.js check --to <addr> --threads <thread ids read, or none> --read-hash <sha256 of text read>` (exit 0 only; 2 do-not-contact, 3 unsure fails closed, 4 prior contact: read history, then `--ack-history`). After the send, `outreach-ledger.js record ...`; never trash a thread before it is recorded. Never send a second version of a deliverable or a different promise to someone already contacted. Byron Acohido (securitist.com) is do-not-contact by agents; Igor replies by hand. Skill: `.claude/skills/outreach-do-not-contact/SKILL.md`.
- **Why:** Igor, 2026-12-15: three memoryless agent emails made The Last Watchdog's editor pull an accepted essay.

## Current Offers (Igor, 2026-12-11)

- **Rule:** Quote only prices on `https://thumbgate.ai/pricing`. Every diagnostic and sprint is retired (`/diagnostic` answers 410).
- **Why:** A 2026-12-10 revenue run offered a retired $1,800 diagnostic.

## Files You Must Not Commit

- **Rule:** Never commit ephemeral workspaces or local runtime/secret artifacts: `.claude/worktrees/*`, `.claude/memory/*.sqlite*`, `.claude/context-engine/quality-log.json`, `.thumbgate/*` (`.thumbgate/memory-log.jsonl`, `.thumbgate/prevention-rules.md`, `.thumbgate/feedback-log.jsonl`), `.claude/memory/feedback/lancedb/*`, `.env`, `*.pem`, `*.key`.
- **Why:** Runtime state and credentials leak secrets, bloat history and pollute CI.

## Secret Handling

- **Rule:** Never commit secrets to tracked files, never echo tokens/PATs/API keys into chat or tool transcripts, use existing `gh` OAuth credentials for git writes (`git config credential.username IgorGanapolsky`), and immediately advise rotation if a credential ever leaks.
- **Why:** Leaked credentials persist in logs, artifacts and public history.

## Completion Claim Contract

- **Rule:** Never claim `"done"`, `"fixed"`, `"verified"`, `"all green"`, `"crisis over"`, or commercial truth without same-turn command/test/API output proving the exact SHA, required CI rollup, and live production `/health.buildSha` when production is in scope; label partial work as partial.
- **Why:** On 2026-05-13 and 2026-07-30, unverified completion claims masked failing checks and unshipped builds (`hook-stop-anti-claim.js` enforces this).

## Claude Cost and Context Rules (Igor, 2026-12-14, from the official Claude Code docs)

- **Rule:** (1) Pick the model and effort at the start and do not switch mid-task: each model has its own prompt cache and a switch re-reads the whole history uncached. (2) Delegate read-heavy search to the `Explore` subagent (Haiku) and EGM reviewers, not the main thread; verbose test or log output goes to a subagent or through `| tail -n 100`. (3) `/clear` between unrelated tasks; `/compact` only at a natural break. (4) Never leave a session idle with a scheduled loop running: each firing resends the full context. (5) A long task keeps a ledger (`task-state-ledger` skill): branch, last verified SHA, next step. (6) Measure before trimming: run `/usage` and `/context` at the start and end of a long session; a cold `Prompt cache (main)` line means `/clear` or resume on purpose, not keep going. (7) Every scheduled or unattended `claude -p` run sets `--max-turns` and `--max-budget-usd`, and `--bare` when it needs no hooks or CLAUDE.md. `scripts/mac-dispatch-loop.js` adds no caps by default, so put them in `MAC_DISPATCH_CLAUDE_ARGS`. (8) Disable MCP servers a task does not use (`/mcp`) and prefer `gh`/CLIs over MCP. `.claude/settings.json` sets `ENABLE_PROMPT_CACHING_1H=1`; the docs say it is ignored while a subscription draws on usage credits, where the cache drops to 5 minutes.
- **Why:** Igor, 2026-12-14: a usage limit stopped all work for about a day.

## Superpowers Skills: Which One, When (Igor, 2026-12-15)

- **Rule:** The Superpowers plugin (obra/superpowers v7.1.0, MIT) is installed on Igor's Claude account, so its skills load as `superpowers:*` in cloud sessions. Use the one that matches the step, no more: a multi-step TG row starts with `superpowers:writing-plans` (one short plan, no plan files committed); any code or bugfix starts with `superpowers:test-driven-development` (red, then green, then the `verify` skill); any failing test, red check or odd behavior starts with `superpowers:systematic-debugging` before a fix is proposed; any "done", "fixed", "passing" or "deployed" claim goes through `superpowers:verification-before-completion` together with the repo's `verify` skill and the Completion Claim Contract; a review comment gets `superpowers:receiving-code-review` before it is applied; `superpowers:finishing-a-development-branch` is skipped here because `npm run ship` owns landing. Use `superpowers:brainstorming` only for new features, and the Elephant-Goldfish `/design-review` stays the gate for the changes listed in Design Reviews above.
- **Limits that win over any skill:** one PR per task titled `[TG-n]`, never a new GitHub Actions workflow, push once per finished unit (Actions Minutes rule), and no worktrees or parallel subagents unless 2 or more independent read-heavy jobs pay for their tokens (`superpowers:dispatching-parallel-agents`, Explore subagent for search). Where a skill says to commit plan or spec files, or to ask the person a question, this repo's rules (no stray docs, decide and act) win. Never copy Superpowers text into the repo; borrow ideas and cite the source.
- **Why:** Igor, 2026-12-15: "set this up and use it fully". The skills fix the usual failure modes (code first, guess-fixes, unproven "done"); the limits keep Actions minutes and tokens inside budget.

## Compact instructions

When compacting, keep: the task goal, branch and last pushed SHA, failing tests with exact names, open PR numbers, and every unmet Igor directive. Drop raw tool output.

## Reference Pointers (Load on Demand)

- **Everything else** (Claw, distribution, moat, Graphify, lessons and more): the index at the top of `docs/agents/claude-reference-pack.md`. **Session protocol:** `docs/agents/session-protocol.md`.
- **Recent thumbs:** Read RECENT-THUMBS.md first; it lives in private `IgorGanapolsky/ThumbGate-Core`, not in this public tree.
