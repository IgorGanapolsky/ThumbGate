# Concepts brief: Kiro hooks for ThumbGate

Autonomous run (no one to answer questions). Assumptions, from the repository and Kiro's 21 Dec 2026 findings file:

- Kiro (AWS agent IDE and CLI) runs command hooks from `.kiro/hooks/*.json` (kiro.dev/docs/hooks). PreToolUse can block a tool call; per the Hook actions page, "any other exit code" than 0 blocks and stderr goes to the agent. Prompt Submit gets the prompt in `USER_PROMPT`; stdout on exit 0 is added to the agent's context.
- `thumbgate init --agent=kiro` (main, 1.103.0) writes only the MCP entry and a steering file, so Kiro is advisory and typed thumbs are never stored.
- Existing pieces reused: `scripts/pax-hook-gate.js` verdict mapping, `scripts/gates-engine.js` `runAsync`, `thumbgate hook-auto-capture`, `scripts/lesson-search.js` `searchLessons`.
- Out of scope: new gates, changes to what blocks by default, any change to the engine.
- Success: a force push proposed in Kiro exits non-zero with the reason; "thumbs down" typed in Kiro adds a feedback row; compass shows Kiro counts.
