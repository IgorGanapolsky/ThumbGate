# ADR-002: Competitive mechanisms for self-improvement

- **Status:** Proposed
- **Date:** 2026-12-13
- **Decision scope:** Comparative research and implementation candidates; this ADR does not itself authorize implementation or copying competitor code.

## Relationship to the existing memory ADR

The existing `docs/adr/MEMORY-AND-SELF-IMPROVEMENT.md` was attempted through the required jsDelivr route twice, but that reader returned no content; the file was retrieved from the public repository's `main` branch. Its actual headings are:

- `## Context and constraints`
- `## 1. Scoped memory`
- `## 2. Replay gate before trusting a learned rule`
- `## 3. Versioned rules with rollback`
- `## 4. Failure detection and recovery for the hook`
- `## What we deliberately did not do`
- `## Phased plan`

This research is subordinate to that ADR. Preserve explicit-user-intent memory writes, disjoint project/user scopes, inspectable provenance, replay before learned-rule promotion, version history and rollback, and integration-specific enforcement/failure behavior. Do not expand an integration's authority or imply ThumbGate is a sandbox. Unknown competitor details below are marked **UNVERIFIED** rather than assumed true.

## Competitor mechanisms

### Hermes Agent

- **Mechanism:** Persistent markdown memory injected as a session-start snapshot; historical session search; procedural skills with progressive disclosure.
- **File/data structures:** Official memory docs identify `~/.hermes/memories/MEMORY.md` and `~/.hermes/memories/USER.md`, plus a local SQLite session database queried through FTS5 `session_search`. The precise limits `MEMORY.md` ≈2,200 characters and `USER.md` ≈1,375 characters are **UNVERIFIED** in the accessible official source. Skills are represented by `SKILL.md`; the exact requested headings `When to Use`, `Procedure`, `Pitfalls`, `Verification` are **UNVERIFIED**. Lint warnings at >60 reference files or >24k body characters are **UNVERIFIED**.
- **Trigger:** Memory snapshot loads at session start; historical search occurs when `session_search` is invoked. Skill-loading trigger details are **UNVERIFIED**.
- **Sources:** https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md ; https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/skills.md

### Letta

- **Mechanism:** MemFS represents agent long-term memory as a Git-backed filesystem, with memory labels mapped to files; `/remember` and `/init` are explicit CLI affordances; “dreaming” can consolidate memory in the background.
- **File/data structures:** Git repository; a memory label such as `persona` maps to `persona.md`; root-level `MEMORY.md` is loaded each turn, while subdirectories with their own `MEMORY.md` are out of context until needed. Agent skills live under `$MEMORY_DIR/skills`. Docs say local edits are uncommitted until committed/pushed and version history exists. A specific Git-diff review workflow is **UNVERIFIED**.
- **Trigger:** `/remember [text]` asks the agent to remember; `/init` initializes/re-initializes memory. Dreaming is documented to run after a configurable set number of completed agent steps or on context-window compaction; exact N is **UNVERIFIED**.
- **Sources:** https://docs.letta.com/concepts/memfs ; https://docs.letta.com/platform/cli/slash-commands ; https://docs.letta.com/configuration/memory

### mem0

- **Mechanism:** Requested research points to additive extraction of up to 10 scoped memories, entity nodes linked to memories by co-occurrence, and hybrid vector+BM25 retrieval with graph boost. Each exact implementation detail is **UNVERIFIED** in this research pass.
- **File/data structure:** Exact current source data structures and scope encoding are **UNVERIFIED**; do not infer a file layout from the product name.
- **Trigger:** Extraction/retrieval trigger and whether the limit is per call, user, or scope are **UNVERIFIED**.
- **Policy/code discrepancy:** The claim that documented ADD/UPDATE/DELETE policy does not match the visible current code path is **UNVERIFIED** here; the requested docs-versus-code comparison could not be reproduced, so this is not presented as established fact.
- **Source:** https://docs.mem0.ai

### LangMem

- **Mechanism:** LangMem offers a memory manager for extracting/updating memory from conversation context, and a store-backed manager for persistent long-term memory. Documentation distinguishes stateless manager behavior from stateful management through a store.
- **File/data structure:** Manager-produced memory updates and/or store-managed records; a namespace can scope stored memory. Exact serialized schema is **UNVERIFIED**. `AsyncPostgresStore` is a server-backed storage option, not evidence all LangMem use requires Postgres.
- **Trigger:** Manager is invoked with conversation and memory context to propose/extract updates; automatic background triggering is **UNVERIFIED**.
- **Sources:** https://langchain-ai.github.io ; https://github.com/langchain-ai

### claude-mem

- **Mechanism:** Claude Code lifecycle hooks capture session/tool activity; progressive disclosure lets an agent inspect an index/timeline and fetch more observation detail instead of receiving every detail up front.
- **File/data structure:** SQLite database at `~/.claude-mem/claude-mem.db`; docs cover `SessionStart`, `PreToolUse`, and `PostToolUse` (and other lifecycle events). Session-start context includes recent summaries and observations. The exact algorithmic sequence `index -> timeline -> observations` as a search pipeline is **UNVERIFIED**; docs support an index/timeline-style progressive-disclosure model, not that exact implementation ordering.
- **Trigger:** Session/tool lifecycle hooks, including SessionStart, PreToolUse, and PostToolUse.
- **Sources:** https://docs.claude-mem.ai/hooks-architecture ; https://github.com/thedotmack/claude-mem

### openclaw-self-healing

- **Mechanism:** Startup preflight, configuration backup, and watchdog remediation using `openclaw doctor --fix` are described by the project README.
- **File/data structure:** README names `gateway-preflight.sh`, checks gateway/Node/config prerequisites, and says known-good configs are backed up. Backup path, retention, and restoration semantics are **UNVERIFIED**.
- **Trigger:** Preflight runs only if an operator wires it into gateway LaunchAgent/systemd startup; installer does not schedule it automatically. README says watchdog invokes `doctor --fix` for config-schema errors. Exact safeguards in code are **UNVERIFIED**.
- **Rollback caveat:** Automatic rollback is **NOT ESTABLISHED** by the available source; mention of backups does not demonstrate automatic restoration. Project also warns it is not actively maintained and not verified against OpenClaw 2.0 (2026.9+).
- **Source:** https://github.com/Ramsbaby/openclaw-self-healing

## Ranked mechanisms worth copying

Ranks are a prioritization proposal, not a performance result. Metrics are instrumentation ideas; no baseline, benchmark, or efficacy number is claimed.

| Rank | Mechanism | Competitor evidence | What it looks like in ThumbGate | Difficulty | Measurable success metric |
|---:|---|---|---|:---:|---|
| 1 | Disjoint, bounded memory context | Hermes Agent (separate `MEMORY.md` / `USER.md`; exact caps **UNVERIFIED**) | Keep project and user namespaces separate as in existing memory ADR; inject only bounded, current, relevant facts | M | Count cross-scope reads/writes and injected memory bytes by scope; cross-scope leakage in tests |
| 2 | Explicit memory capture affordance | Letta (`/remember`; CLI docs) | Treat a remember command or explicit user correction as the only write trigger; attach provenance | S | Count writes with an explicit user-intent event and writes without one |
| 3 | Versioned, inspectable memory changes | Letta (Git-backed MemFS and version history) | Keep prior versions and show a local diff before memory/rule promotion; retain rollback semantics from existing ADR | M | Fraction of writes with before/after version, provenance, and inspectable diff |
| 4 | Session-start snapshot | Hermes Agent (session-start memory snapshot) | Freeze selected memory view for the session; new writes affect later sessions, not already-built context | S | Record snapshot version/hash, selected bytes, and within-session snapshot changes |
| 5 | Staged retrieval / progressive disclosure | claude-mem (summaries, index/timeline-style context, later observation detail) | Retrieve a compact index first, fetch selected records only when needed | M | Record retrieved records and bytes/tokens per query; evaluate recall on labeled test set without claiming an existing score |
| 6 | Searchable local session history | Hermes Agent (SQLite FTS5 `session_search`) | Offer local full-text search over past sessions separately from durable scoped memory | M | Measure query latency and relevant-result recall on a labeled test set; baseline **UNVERIFIED** |
| 7 | Proposed memory updates through a manager | LangMem (manager extracts/updates from supplied conversation context) | Generate a typed candidate diff for validation/review rather than silently mutating trusted rules | M | Count schema-valid, accepted, rejected, and replay-passing proposals |
| 8 | Explicit preflight and visible repair status | openclaw-self-healing (preflight and documented `doctor --fix`) | Run non-mutating prerequisite checks first; expose repair actions/results and never silently relax a deny rule | M | Count checks, failures, repair outcomes, and unreviewed policy changes |

## What we will NOT copy

- **Hosted/server-dependent stores as a default.** Do not make LangGraph `AsyncPostgresStore` or Letta multi-device sync a required dependency. ThumbGate's memory ADR prioritizes local memory unless the user explicitly chooses otherwise, and local inspectability/reliability matters for a pre-tool hook. Letta docs describe hosted cloud-agent repositories; the exact multi-device-sync capability is **UNVERIFIED** here. Optional, explicit external storage can be reconsidered separately.
- **Autonomous skill writing as the first step.** A generated skill is lasting procedural guidance. First establish explicit intent, provenance, review, and evaluation; do not jump from observations to trusted autonomous writes. The specific claim that Hermes autonomously writes skills is **UNVERIFIED** and is not asserted here.
- **Self-healing that silently relaxes a deny rule.** That would bypass the existing replay gate and change policy authority without review. Fail visibly and use the integration-specific fallback; never interpret recovery failure as permission to weaken enforcement.

## Consequences and follow-up

This comparison yields patterns to evaluate, not claims that competitor performance transfers to ThumbGate. Before adoption, verify source/version, define data boundary and trigger, test against the existing replay corpus, and instrument the metric without claiming an unmeasured improvement. Keep proposed memory writes and learned rules subordinate to `docs/adr/MEMORY-AND-SELF-IMPROVEMENT.md`.
