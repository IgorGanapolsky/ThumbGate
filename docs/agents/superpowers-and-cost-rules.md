# Superpowers skills and Claude cost rules

Moved verbatim out of `CLAUDE.md` and `AGENTS.md` (the Grok rule below, from #6454, too) so those files stay under the limits in `tests/doc-word-count.test.js`. The rules are unchanged and still binding.

## Superpowers Skills: Which One, When (Igor, 2026-12-15)

- **Rule:** The Superpowers plugin (obra/superpowers v7.1.0, MIT) is installed on Igor's Claude account, so its skills load as `superpowers:*` in cloud sessions. Use the one that matches the step, no more: a multi-step TG row starts with `superpowers:writing-plans` (one short plan, no plan files committed); any code or bugfix starts with `superpowers:test-driven-development` (red, then green, then the `verify` skill); any failing test, red check or odd behavior starts with `superpowers:systematic-debugging` before a fix is proposed; any "done", "fixed", "passing" or "deployed" claim goes through `superpowers:verification-before-completion` together with the repo's `verify` skill and the Completion Claim Contract; a review comment gets `superpowers:receiving-code-review` before it is applied; `superpowers:finishing-a-development-branch` is skipped here because `npm run ship` owns landing. Use `superpowers:brainstorming` only for new features, and the Elephant-Goldfish `/design-review` stays the gate for the changes listed in Design Reviews above.
- **Limits that win over any skill:** one PR per task titled `[TG-n]`, never a new GitHub Actions workflow, push once per finished unit (Actions Minutes rule), and no worktrees or parallel subagents unless 2 or more independent read-heavy jobs pay for their tokens (`superpowers:dispatching-parallel-agents`, Explore subagent for search). Where a skill says to commit plan or spec files, or to ask the person a question, this repo's rules (no stray docs, decide and act) win. Never copy Superpowers text into the repo; borrow ideas and cite the source.
- **Why:** Igor, 2026-12-15: "set this up and use it fully". The skills fix the usual failure modes (code first, guess-fixes, unproven "done"); the limits keep Actions minutes and tokens inside budget.

## Agent Fan-Out (Igor, 2026-12-04)

- **Rule:** Every outside agent always has an assigned ThumbGate task; any pass that finds one idle assigns it a task directly in that same pass. Claude hands work to outside agents first and keeps only code, PRs and verification (`.claude/skills/agent-fan-out/SKILL.md`, `docs/ops/agent-operations-sop.md`). Never top up an agent's paid credits.
- **Why:** On 2026-11-28 Claude hit its usage limit while outside agents sat idle; on 2026-12-04 four sat idle behind a single dispatcher.

## Actions Minutes: Push Less (Igor, 2026-12-11)

- **Rule:** One PR per task, batch commits and push when a unit of work is finished, never per edit (`ship-gate`, Design review, PR Size and Docs drift re-run on every push; about 620 PR events in 10 days drove most of December's ~21,000 Actions minutes). No PR for a docs-only note; fold it into an open one. Keep gates untouched: push less, check the same.
- **Why:** Igor, 2026-12-11, after GitHub's $5 budget email: "Why are we so wasteful????".

## Claude Cost and Context Rules (Igor, 2026-12-14, from the official Claude Code docs)

- **Rule:** (1) Pick the model and effort at the start and do not switch mid-task: each model has its own prompt cache and a switch re-reads the whole history uncached. (2) Delegate read-heavy search to the `Explore` subagent (Haiku) and EGM reviewers, not the main thread; verbose test or log output goes to a subagent or through `| tail -n 100`. (3) `/clear` between unrelated tasks; `/compact` only at a natural break. (4) Never leave a session idle with a scheduled loop running: each firing resends the full context. (5) A long task keeps a ledger (`task-state-ledger` skill): branch, last verified SHA, next step. (6) Measure before trimming: run `/usage` and `/context` at the start and end of a long session; a cold `Prompt cache (main)` line means `/clear` or resume on purpose, not keep going. (7) Every scheduled or unattended `claude -p` run sets `--max-turns` and `--max-budget-usd`, and `--bare` when it needs no hooks or CLAUDE.md. `scripts/mac-dispatch-loop.js` adds no caps by default, so put them in `MAC_DISPATCH_CLAUDE_ARGS`. (8) Disable MCP servers a task does not use (`/mcp`) and prefer `gh`/CLIs over MCP. `.claude/settings.json` sets `ENABLE_PROMPT_CACHING_1H=1`; the docs say it is ignored while a subscription draws on usage credits, where the cache drops to 5 minutes.
- **Why:** Igor, 2026-12-14: a usage limit stopped all work for about a day.

## Grok Does the Reading (Igor, 2026-12-14)

- **Rule:** Research, PR review, content drafts and daily self-critique go to Grok first: ThumbGate Scout runs scheduled routines on its own tokens (2:00 AM PR review, 4:30 AM research, 11:00 AM content, 3:30 PM self-critique, 9:30 PM CI and issues, plus lead sweeps) and writes each result under `[ROUTINE <name> <date>]` in the Scout chat (https://grok.com/bot/75c72db4-8498-4859-bd56-2b05f31f602e, BrowserOS only). Claude only prompts Grok, spot-checks its claims with a cheap command, and acts on the output (code, PRs, posts). One lean pickup run collects results; do not add per-routine Claude runs. Never upgrade or pay for Grok.
- **Why:** Igor, 2026-12-14: "make grok spend tokens, don't burn your own tokens if not necessary".
