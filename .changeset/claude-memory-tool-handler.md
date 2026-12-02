---
"thumbgate": minor
---

Opt-in handler for Claude's memory tool (`memory_20250818`) in `adapters/claude-agent-sdk/memory-tool.js`: paths stay under `/memories`, secrets are redacted before anything is written, file and view sizes are capped, `/memories/thumbgate-rules.md` shows the project's learned rules read-only, each operation is logged without its text, and `pruneStale` expires old notes.
