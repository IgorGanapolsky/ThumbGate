# AGENTS.md reference sections

Moved from AGENTS.md on 2026-12-08 (word-count cap 3,000). Same rules, same authority.

## Spec-Driven Development (`/specs`) & Format Steals Index

- **Unified Specifications (`docs/specs`):** All feature specifications follow the 6-block EARS standard in [`docs/specs/README.md`](../specs/README.md) (`docs/specs/NNN-feature/spec.md`), paired with Architecture Decision Records in [`docs/adr/`](../adr/), OpenAPI contracts in [`config/openapi/`](../../config/openapi/), and conformance suites in [`config/conformance/`](../../config/conformance/).
- **Board Loop (Issues + PRs):** Run `npx thumbgate board-loop --apply --json` to classify open PRs, update `BEHIND` green Dependabot branches, and hand terminal-green PRs to the `/ship` gate. Never approve a PR.
- **On-Demand Format Steals & Honesty Doctors:** Detailed CLI references for all 25+ architectural format steals live in [`docs/agents/README.md`](./README.md) and `.agents/skills/*/SKILL.md` so `AGENTS.md` stays strictly within the `<= 3,000`-word adherence ceiling.
## Claw-Style Enterprise Agents (High-ROI Opportunity)

Claw-style autonomous agents (Automation Anywhere EnterpriseClaw, Nvidia OpenShell-inspired) feature device file system access, runtime dynamic tool creation, screen/UI interaction, and multi-platform orchestration — often in on-prem/air-gapped/hybrid environments.

**Governance infrastructure is still catching up** (per industry coverage). ThumbGate is the pre-action enforcement, feedback capture (thumbs → lessons → prevention rules), proof, and orchestration governance layer for these agents.

- Use new gate templates in "Claw-Style Enterprise Agent Governance" category (block dynamic tool creation, require review for screen interaction, enforce agent identity separation, gate file system access).
- Combine with Perplexity hybrid local-cloud (see adapters/perplexity/HYBRID.md + adapters/claw/CLAW.md): local for sensitive claw actions, cloud for heavy reasoning, ThumbGate gates the routing + actions.
- Capture feedback with `claw_action_type`, `agent_identity`, `hybrid_route` tags.
- Model candidates: automation-anywhere/enterprise-claw, nvidia/openshell-claw (for claw-style workloads).
- Position: ThumbGate as the "Switzerland" multi-vendor governance for claw agents across AA, custom, Perplexity PC hybrid, etc.
- High-ROI: Directly fills the gap for enterprise (healthcare, finance, manufacturing) where most data isn't cloud-native. Amplifies need for our local-first MCP/hooks + hybrid work.

Autonomously implemented: gates, candidates, adapters/claw/, docs, feedback capture. Dogfood on any claw-style agent sessions.
- Legacy names may appear only inside migration cleanup code or tests that remove old config keys. Public docs, GPT Actions guidance, launch copy, outreach, and PR text must be ThumbGate-only.

## Single-Writer Checkout Lease (Mandatory)

**Why (incident 2026-08-11):** two agents mutated the same checkout concurrently.
Agent A force-checked-out `main` and ran `git clean`, wiping Agent B's untracked
work; Agent B's `git add -A` then swept Agent A's untracked file into the wrong
branch. The checkout had no ownership marker, so neither collision was prevented.

**Rule: one live session owns a checkout at a time. Claim before mutating, hold
while working, release before exit.**

- Claim at session start: `npm run session:lease:claim` (or
  `THUMBGATE_SESSION_AGENT=<session-id> node scripts/session-lease.js claim` so a
  session identity survives across subprocesses).
- Verify before destructive ops (`git checkout -f`, `git clean`, `git reset
  --hard`): `npm run session:lease:check`. Exit 1 means another live agent owns
  the checkout — use a separate worktree (`git worktree add`) instead.
- Release on exit: `npm run session:lease:release`. Stale leases (dead PID) are
  reclaimed automatically by claim.
- Never `git add -A` in a shared checkout. Stage explicit paths
  (`git add <files>`) so you never sweep another session's untracked files.
- Prefer a dedicated worktree for every branch (per Operational Standards); the
  lease is per-checkout (`.git/thumbgate-session-lease.json`), so separate
  worktrees never contend.
- The pre-commit hook refuses commits while a live foreign agent holds the
  lease. Tests: `npm run test:session-lease`.

## Performance Budgets (2026-08-26 directive)

Performance is a design constraint, not late-stage cleanup. Budgets live in
`config/performance-budgets.json`; `node scripts/perf-budget-check.js` is the
single measurement tool (`--prod` for post-deploy endpoint timing — never a
merge gate), and `npm run test:perf-budget` enforces the local hot-path
budgets in CI.

- ALWAYS include `scripts/perf-budget-check.js` output in any PR that touches
  a file listed in the config's `hotPathFiles` (the PreToolUse decision path,
  the API server, the hook manifest). No numbers, no merge.
- ALWAYS instrument before optimizing: name the largest measured bottleneck
  before proposing a fix, and cite the measurement.
- Design reviews for customer-facing or per-tool-call surfaces must name their
  data movement, model calls, network round trips, and storage queries.
- Unit economics come from the sources named in the config's `unitEconomics`
  section — cost per completed task, never per request.

## Moat Reality

ThumbGate is not defended by a meaningful closed-source intelligence split today. The strict 2026-05-18 audit in `MOAT.md` found that 212 of 216 private Core scripts also shipped publicly, so the real moat is hosted operation, adapter compatibility, dashboard/DPO export, and workflow-hardening expertise.

Rules:
1. Do not describe the public repo as a thin shell or claim private Core holds the intelligence unless a fresh audit proves that boundary exists.
2. Public code is permissive on purpose. Evaluate new ranking, synthesis, and adaptive-gate intelligence explicitly before deciding whether it belongs in the public runtime or hosted operation.

## Code search (Graphify-Labs)

Local AST knowledge graph via [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) (`graphifyy` on PyPI). Not a vector store. Not a ThumbGate SKU.

```bash
npm run graphify:setup          # .graphify-venv + graphify-out/graph.json
npm run graphify:ready -- --require-graph
.graphify-venv/bin/graphify query "how does X connect to Y?"
.graphify-venv/bin/graphify path "<A>" "<B>"
.graphify-venv/bin/graphify explain "<concept>"
```

Rules:
- Prefer `query` / `path` / `explain` over raw grep for architecture questions when `graphify-out/graph.json` exists.
- After large code changes: `.graphify-venv/bin/graphify update . --no-cluster`
- `graph.html` / `GRAPH_REPORT.md` are review aids, not retrieval.
- Dirty `graphify-out/` is expected and gitignored — not a reason to skip Graphify.
- Do not dual-edit DIRTY lesson-store graph PR #3650.

Details: [`docs/agents/code-search.md`](./code-search.md). Skill: `.agents/skills/graphify/SKILL.md`.

Browser e2e runs on Flashwright (free Playwright fork, same API). Agents run `npm run test:e2e:playwright` (it sets `FLASHWRIGHT_SESSION=0`) and keep `isolation: 'strict'`. Details: [`docs/agents/browser-testing.md`](./browser-testing.md).

