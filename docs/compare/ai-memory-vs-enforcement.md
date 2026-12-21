# AI memory vs. enforcement

Version: v1.0.0 — 2026-12-20

> Memory remembers. ThumbGate enforces.

A December 2026 roundup of "15 repos that give your AI a memory" (Hexo,
x.com/hexobuilds/status/2134705120831045898) is a useful map of the memory
landscape — and, read closely, a map of its limit. Every project on the list
helps an agent *recall*. None of them sits in the execution path and *stops* a
command. That is the gap ThumbGate fills, and the two layers compose: keep
your memory stack, add an enforcement layer in front of the tool call.

## What the 15 actually are

The list mixes three different things. Sorting them honestly:

**Agent memory (recall for LLMs)**
- [mem0](https://github.com/mem0ai/mem0) — memory layer that extracts and
  retrieves facts from conversations, per user/session/agent.
- [cognee](https://github.com/topoteretes/cognee) — turns documents and
  conversations into a searchable knowledge graph.
- [graphiti](https://github.com/getzep/graphiti) — temporal knowledge graph;
  facts carry validity windows as data changes.
- [basic-memory](https://github.com/basicmachines-co/basic-memory) — agent
  memory as human-readable Markdown notes, exposed over MCP.
- [gbrain](https://github.com/garrytan/gbrain) — Markdown notes that form a
  knowledge graph an agent reads and writes.

**Knowledge bases / second brains (recall for humans, readable by agents)**
- [AFFiNE](https://github.com/toeverything/AFFiNE),
  [AppFlowy](https://github.com/AppFlowy-IO/AppFlowy) — open-source
  Notion-style workspaces where you own the data.
- [memos](https://github.com/usememos/memos),
  [joplin](https://github.com/laurent22/joplin),
  [logseq](https://github.com/logseq/logseq) — self-hosted / privacy-first
  notes, timelines, and linked knowledge bases.

**Setups and themes (not memory systems)**
- [gstack](https://github.com/garrytan/gstack) — an opinionated Claude Code
  setup with role-style tools (CEO, designer, QA).
- [obsidian-minimal](https://github.com/kepano/obsidian-minimal),
  [flexoki](https://github.com/kepano/flexoki),
  [obsidian-minimal-settings](https://github.com/kepano/obsidian-minimal-settings),
  [obsidian-hider](https://github.com/kepano/obsidian-hider) — an Obsidian
  theme, a color scheme, and two UI plugins. Good tools; they store no agent
  memory at all.

Star counts in the roundup are the post's own snapshot and are not repeated
here as verified figures.

## The shared limit: recall is advisory

All five real memory systems share one architecture: store → retrieve →
inject into context → hope the model complies. That works until it doesn't:

- The retrieved rule competes with everything else in the context window.
- A long session, a compaction, or a persuasive user prompt can outrank it.
- Nothing checks the *actual command* the agent is about to run. The memory
  layer never sees the tool call, so it cannot veto it.

"Never force-push to main" sitting in mem0, cognee, or a Markdown note is a
suggestion to the model. It is not a control.

## What ThumbGate does differently

ThumbGate is not a memory store and does not try to replace one. It is a
local **PreToolUse gate**: before a tool call executes, the hook inspects the
proposed command and returns allow, warn, or deny.

- **Default denies** cover the destructive classics (force-push, hard reset,
  `rm -rf` on home/root, `DROP TABLE`, secret exfiltration, gate-bypass
  attempts) in the released build.
- **Learned checks:** a 👎 on a recorded command becomes a local check the
  hook compares future commands against. New checks warn by default; strict
  mode can deny. The guardrail that learns your rules from your thumbs-downs.
- **Lesson graph:** corrections are stored as structured local lessons with
  provenance, so a rule can be audited, edited, or removed — the enforcement
  analogue of basic-memory's readable Markdown.
- **Codex bridge:** the same checks are exposed to other agent hosts (Codex
  included), so the rule follows the developer, not one vendor's session.

### Fact-check box (what does *not* block)

ThumbGate's Thompson-sampling / Bayesian reliability scoring does **not**
block commands. It is routing and reliability machinery — it ranks which
checks and lessons are trustworthy. Only the PreToolUse hook allow/warn/deny
decision stops a tool call. Any comparison that claims "Bayesian blocking" is
wrong, including ours if we ever write it.

Honest limits, stated plainly: reworded equivalents of a denied command are
not guaranteed to be caught; learned checks warn before they deny; and the
public npm release is `thumbgate@1.93.0` — judge the shipped artifact, not
the roadmap.

## Compose, don't choose

| Layer | Question it answers | Examples |
|---|---|---|
| Memory | "What do we know?" | mem0, cognee, graphiti, basic-memory, gbrain |
| Knowledge base | "Where did we write it down?" | AFFiNE, AppFlowy, logseq, joplin, memos |
| Enforcement | "May this command run?" | ThumbGate PreToolUse gates |

Use mem0 or graphiti so your agent stops starting from zero. Use ThumbGate so
the one rule it must never break is enforced at the moment of execution, not
merely remembered. Memory is not enforcement.
