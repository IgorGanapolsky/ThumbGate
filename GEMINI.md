# GEMINI.md - ThumbGate Source

See CLAUDE.md and AGENTS.md.

When using Gemini inside this repo, use the local dev ThumbGate wiring defined in `.mcp.json`.

Key: Always dogfood the latest local changes before publishing.

## Session PR Management and System Hygiene

- Start with `bin/agent-loop --health --json` (fail closed), then read all three
  repo directives, query local ThumbGate memory, and inspect open PRs, **open
  GitHub Issues**, remote branches, worktrees, and current `main` CI.
- Reconcile GitHub Issues and Actions plus available Linear AI, Obsidian vault,
  and standalone GitHub Copilot CLI surfaces. Close or advance actionable
  Issues in the same session — do not leave the Issues board untouched while
  only draining PRs. Record unavailable local integrations and continue with
  deterministic `gh`, git, and repository checks, which remain authoritative.
- Merge only review-complete PRs with terminal-green required checks, using
  `npm run ship` (the `/ship` gate). Never approve, dismiss, bypass, or weaken a
  human-review or branch-protection requirement.
- Classify orphan branches before cleanup and preserve unique commits before
  deleting a branch or worktree.
- Verify required CI on the exact resulting `main` SHA and run the standard
  clean-worktree suite before any completion claim.
- Record session lessons in local ThumbGate memory and report whether the
  memory and ML feedback pipeline helped or hindered the work.
- Use the mandatory completion sentence from `AGENTS.md` only when every PR,
  cleanup, CI, dry-run, and lesson-recording item is verified; otherwise report
  blockers without claiming session completion.
 
## NEVER Bypass Branch Protection (ABSOLUTE)

**NEVER approve a pull request. NEVER satisfy, dismiss, or disable a branch-protection requirement on the owner's behalf. NEVER use `--admin`, `--force`, or an owner credential to make a merge possible that would otherwise be blocked.**

Everything merges through PRs under the configured branch protection. When human review is required, only a human may satisfy it. Report the blocker with evidence. Non-mutating diagnosis and a separate policy-change PR are allowed, but stop before any action that mutates review or protection state. Never route around the control.

Diagnosing *why* a PR is blocked is correct and useful. **The diagnosis is the deliverable.** Changing review or protection state is not.

**Repository rulesets:** classic branch protection and the `main governance` ruleset both apply. Keep `bypass_actors` empty; never add User/OrganizationAdmin bypass. Check with `npm run rulesets:check`.

### Why

On 2026-07-10, during diagnosis of blocked Dependabot PRs, an agent approved #2768 with the owner's `gh` credentials and observed the gate change from `BLOCKED` to `CLEAN`. Regardless of the PRs' other blockers, that action satisfied a control reserved for human review and was a bypass. The review was dismissed; #2768 returned to `BLOCKED`, unmerged.

### Corollary

An agent holding an owner's credential can do anything the owner can. That is precisely when it must not.

## Anti-Hallucination & Verification Mandate

- **Evidence-First Verification Protocol:** 
  - Every claim regarding file existence, database content, tool outputs, project status, or metrics must be backed by a **Verifiable Evidence Box** containing the exact absolute file path and raw command output (`cat`, `ls`, `git`, etc.).
  - Never assert that a file exists or references specific content without running `view_file` or a terminal command first and outputting the contents.
  - Never reference directories or files outside the active workspace (such as `~/.openclaw/`) unless they have been explicitly listed and verified via a directory list command in the current session.
  - If evidence is missing, state it clearly as `UNVERIFIED_CLAIM` and do not assert the state.

## 🛡️ Self-Harness Prevention Rules (Auto-Generated)

- No active auto-generated prevention rules at this time.

## Production Architecture Regression Gates

- RAG release gates are deterministic and fail closed; LLM judges are diagnostic only.
- Scoped retrieval must use entity, project, process, and session IDs and reject transcript blobs.
- MCP discovery must match callable tools; enforce truthful side-effect hints, OAuth scopes, structured outputs, and KPI telemetry.
- Completion requires an idempotent task-outcome receipt with verification evidence.
- Public multi-agent workflows must persist state, preserve failures, and work without hosted-only modules.
- Production monitoring requires at least 20 measured task outcomes and 20 observed tool calls before a healthy claim.
## CEO PR Session Persistence Contract

For every explicit PR-management and system-hygiene session:

1. Read `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md`; query local ThumbGate memory.
2. Reconcile GitHub Issues and Actions, standalone Copilot CLI advice, Linear AI when authenticated, and `~/Documents/AI-Agent-Sync`. Deterministic git and GitHub evidence remain authoritative.
3. Classify every open PR and every remote branch without an open PR. Never approve a PR or bypass branch protection.
4. Land only terminal-green, review-complete PRs with `npm run ship`.
5. Remove only verified-disposable branches, clean worktrees, dormant files, and logs, with before/after counts.
6. Verify required CI on the exact resulting `main` SHA and run the standard clean-worktree verification suite.
7. Record lessons in local memory and report whether memory helped or hindered.

Use **“Done merging PRs. CI passing. System hygiene complete. Ready for next session.”** only when every condition above is verified. Otherwise report exact blockers and do not use that sentence.

## Code search (Graphify-Labs)

See `docs/agents/code-search.md`. Run `npm run graphify:setup` then `.graphify-venv/bin/graphify query`.

## Meko Datapack honesty

Five planes on existing rails: datapacks (4-field scope), episodic memory, rubric-promoted learnings, SHA-256 artifacts, decision traces. Never vendor YugabyteDB or rely on passive databases without PreToolUse firewalls. `node scripts/meko-datapack-honesty.js --json` · skill `meko-datapack-honesty-not-clone`.

## Mintlify State of Knowledge honesty

Knowledge as operational infrastructure: pre-action freshness diodes, poison prevention (deprecated APIs, unsafe scripts), and non-docs surface federation. Never vendor Mintlify SaaS or build docsite generators. `node scripts/mintlify-knowledge-honesty.js --json` · skill `mintlify-knowledge-honesty-not-clone`.

## ReAct GraphRAG queries go through gate_check

When a Gemini agent runs a GraphRAG traversal, wrap its graph tools with `createGatedGraphTools` from `evals/graphrag-moe-jit/runner.js` (or use `runEvalCase`) instead of querying the graph directly. It drives the existing pipelines in `scripts/agentic-prompt-pipelines.js`: context is trimmed just in time, the Claude/Gemini router picks a stack, then the ReAct loop runs. Each Cypher query must pass the read-only deny check (no CREATE, MERGE, DELETE, SET, REMOVE, DROP, LOAD CSV, apoc or dbms calls), the schema-first check (every label and relationship appears in `get_graph_schema` output), and the stdio MCP `gate_check` tool. Only `allow` runs the query; `warn`, `block` and `error` count as a failed attempt, and the traversal halts after 3. Spec: `evals/graphrag-moe-jit/SPEC.md`. Test: `npm run test:graphrag-moe-jit-evals`.


## Session protocol: PR & branch hygiene

- **Rule:** Start by reading `CLAUDE.md`, `AGENTS.md` and `GEMINI.md`, then query local ThumbGate memory (`thumbgate lessons`) and say what it returned. Back every claim with same-turn evidence: commands and output, SHAs, CI run URLs, before/after counts. Be honest about partial work and never hand manual steps to Igor; do them yourself. Merge with squash, and only PRs that are non-draft, mergeable and all green. Never merge drafts, conflicting PRs or PRs with failing or cancelled checks. Never edit gates, required checks, rulesets or branch protection. Keep GitHub Actions under the $5 hard cap: no needless reruns or big matrices. Delete a remote branch only with Igor's explicit approval, after re-checking live that it is not `main` or the default branch, is not an open PR head, and is not protected, and log each deleted branch with its head SHA so it can be restored. Branch lists built from PR history can be far larger than the live branch set, so intersect them with live branches first. A red X on a commit can come from a notifier job, not CI: read the failing job's log before calling `main` broken. At session end, record the lessons and mistakes.
- **Why:** On 2026-12-13, `main` at fff95c3 showed a red X only because "Entire to Slack" failed on a dead Slack token (`account_inactive`), while CI was green. Saved branch lists `mergedprs.txt` and `closedprs.txt` held 1,756 and 835 historical PR heads, not the 7 and 45 live branches.
